# CLAUDE.md — switchboard

本地 MCP Server，讓多個 Claude Code session 互傳訊息。

## 運行

```bash
bun install
bun main.ts            # foreground
# or
powershell -File start-daemon.ps1  # detached background
```

常駐部署的安裝步驟見 README。Windows 用排程工作 `Switchboard Daemon`（`install-task.ps1`
註冊，以使用者身分、S4U、無主控台執行 `switchboard-daemon.cmd`）。**重啟要提權**，做法是結束佔用 9876 的
`bun` 行程，腳本三秒後會重新啟動它；`Stop-ScheduledTask` 只停掉腳本，daemon 本體不會跟著結束。
要連 Codex 常駐程式的控制 socket 就必須用這個做法，因為那個 socket 只開給啟動它的帳號；
不需要的話也可以掛成 WinSW 服務 `switchboard-daemon`（`switchboard-service.example.xml`，以 LocalSystem 執行）。
Linux 是 systemd user service（`switchboard.service.example`），`systemctl --user restart switchboard` 不用提權。
各種做法都要明寫 `SWITCHBOARD_DB`、`SWITCHBOARD_POLLER_STATE_DIR` 與
`SWITCHBOARD_CLAUDE_DIR`——服務帳號的 `os.homedir()` 不是你的家目錄。漏填第一個
會開到空資料庫，漏填第三個則是 socket 投遞找不到任何 session、alias 也不跟著
改名，而且兩者都不會報錯。

環境變數：
- `SWITCHBOARD_PORT` — 預設 9876
- `SWITCHBOARD_DB` — 預設 `<homedir>/.claude/switchboard.db`（用 `os.homedir()`，slash-normalized）
- `SWITCHBOARD_POLLER_STATE_DIR` — 預設 `<homedir>/.claude`，poller state/lock 檔案目錄
- `SWITCHBOARD_CLAUDE_DIR` — 預設 `<homedir>/.claude`，Claude Code 的家目錄：socket 投遞與 alias 鏡像讀 `sessions/`，啟動檢查讀 `settings.json`
- `SWITCHBOARD_PEER_RELAY_URL` — 預設 `http://127.0.0.1:3456`，本機 line-gateway；`send` 的目標寫 `<peer>:<alias>` 且本機查無此人時，交給它跨機轉送（`peer-relay.ts`）
- `SWITCHBOARD_CODEX_WS_URL` — 預設未設，Codex app-server 的 WebSocket 位址；有設才會叫醒 Codex 同伴（`codex-app-server.ts`）
- `SWITCHBOARD_OPENCODE_SERVICE_FILE` — 預設未設，OpenCode 2.x 背景服務的 `service.json` 路徑（通常 `~/.local/state/opencode/service.json`）；有設才會叫醒 OpenCode 同伴、名字跟著 session 標題，網址與密碼每次用到才讀（`opencode-server.ts`）
- `SWITCHBOARD_HUMAN_NAME` — 預設 `human`，瀏覽器操作台（`/ui`）寄信用的名字（`ui-console.ts`）

## 架構要點

- **Transport**：Streamable HTTP MCP，bind 127.0.0.1。Bun 環境用 `WebStandardStreamableHTTPServerTransport`（SDK 為 Bun/Deno/CF Workers 提供的 variant），不走 `node:http`。
- **State**：in-memory connection registry + SQLite（sessions, messages, session_status）
- **Time**：DB 內部存 UTC ISO 8601；API response 透過 `toTaipeiISOString` 轉 `Asia/Taipei +08:00`（跟 `claude-line-channel` 一致）
- **Online 判斷**：沒被釋放，而且符合其一：有 MCP connection、有人掛著 `/poll` 或 `/monitor`、`last_seen_at` 在 5 分鐘內（`online.ts`、`waiters.ts`）。完整規則見 `docs/spec.zh-TW.md` 1-6
- **Recall**：hard delete；broadcast 的 recall 會 group delete 整組
- **Retention**：已讀訊息 7 天後由 `retention.ts` 背景清掉；`set_status` 的狀態以 alias 為鍵，alias 最後一次被 active session 持有後 7 天清掉（每小時先把被持有的 alias 標成剛看到，再刪過期的）

## 測試

```bash
bun test              # all
bun test tests/db.test.ts
bun test tests/integration.test.ts
```

## 注意事項

- 這個 daemon 沒有 auth，只 bind loopback，不能暴露到 0.0.0.0
- SessionStart hook（client-side）需要在 Claude Code 啟動時提示 session 呼叫 `register()` 和 `read_messages()`——見 workspace 的 `.claude/settings.local.json` 裡的 hook 設定（範本見 `client-hooks.example.json`）
- Claude Code session 的 alias 就是它的 session 名字：Claude Code 把名字寫在 `<claude 家目錄>/sessions/<pid>.json`，daemon 從那裡讀並跟著 `/rename` 改。`register(role)` 只剩非 Claude Code 的 client 與還沒命名的 session 在用

## 踩坑紀錄（Implementation notes）

改 `server.ts` 前先看這一段，省掉重踩一次的時間。

### 1. Bun.serve 預設 idleTimeout 會砍掉 MCP SSE 長連線

**症狀**：client 連上後 ~10 秒斷線，Claude Code 端看到 500 Internal server error，daemon stderr 看到 `[Bun.serve]: request timed out after 10 seconds. Pass idleTimeout to configure.`

**原因**：MCP Streamable HTTP 的 GET /mcp 是長存 SSE 串流，等 server 推 notification。Bun.serve 預設把超過 10s 沒活動的 request 砍掉，導致 client reconnect loop，最後爆 500。

**修法**：`Bun.serve({ idleTimeout: 255, ... })`。255 是 Bun 允許的上限（約 4.25 分鐘）。只要 push notification 間隔別超過這個數字就穩。如果未來真的會有長時間沒動靜，改成在 `connections.ts` 加一個 keepalive tick。

### 2. Bun 環境用 WebStandardStreamableHTTPServerTransport，不是 StreamableHTTPServerTransport

**原因**：SDK v1 的 `StreamableHTTPServerTransport`（`@modelcontextprotocol/sdk/server/streamableHttp.js`）是 Node `http.IncomingMessage` / `ServerResponse` 介面寫的，在 Bun 上要轉接。SDK 自己的 docstring 就寫：

> "For web-standard environments (Cloudflare Workers, Deno, Bun), use `WebStandardStreamableHTTPServerTransport` directly."

**正解**：`import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'`。它的 `handleRequest(req, { parsedBody })` 接 Fetch `Request` 回 `Response`，跟 `Bun.serve` 的 `fetch()` handler 無縫對接，不用 node:http。

**順便**：body 要先讀一次判斷是不是 `isInitializeRequest`，讀完後要把 `parsedBody` 當第二參數傳給 `handleRequest`，不然 transport 會 double-read body 報錯。看 `createMcpSession()` 那段就知道怎麼接。

### 3. Bun.serve 對空 ReadableStream 延遲送出 HTTP 200 header 會卡住 Go MCP client（如 Antigravity `agy`）

**症狀**：`agy` 掛上 `http://127.0.0.1:9876/mcp` 後工具清單一直沒出現，CLI log 持續印 `mcp_manager.go: MCP: 1 server(s) still connecting after 30s: switchboard`；但用 JS SDK `StreamableHTTPClientTransport` 寫的測試卻秒通。

**原因**：`agy`（Go `net/http`）在 `POST /mcp` (`initialize`) 之後會同步發 `GET /mcp`（`Accept: text/event-stream`）並等待收到 HTTP response headers 才算握手完成。`WebStandardStreamableHTTPServerTransport` 回傳的空 SSE `ReadableStream` 在推第一則 notification 前是 0 bytes，而 `Bun.serve` 在 stream 寫入第一個 chunk 前連 `HTTP/1.1 200 OK` 標頭都不會 flush 到 TCP socket 上（`curl -v` 逾時斷線瞬間才吐出 header）。因為 `antigravity` 列不登記 MCP 推播通知，這個 `GET /mcp` 永遠不會有第一個 byte，導致 Go client 無限等待 header。

**修法**：依 MCP Streamable HTTP 規範，對 `initialize` 認出 `antigravity-client` 的連線在 `GET /mcp` 直接回 `405 Method Not Allowed`（代表此端點不提供伺服器端 SSE 推播），`agy` 收到 `405` 立即完成握手送出 `tools/list`，同時省掉每 255s 被 `idleTimeout` 切斷的空 SSE 重連。

## Phase 2.5: Auto-wake with per-session identity（opt-in）

背景 poller + Stop hook auto-wake，讓 idle session 有新訊息時自動喚醒。身份綁定從 workspace 層級（Phase 2 的 `SWITCHBOARD_ROLE` env var）移到每個 Claude Code session 的 `session_id`，所以同一個 workspace 裡並行的多個 session 各自有獨立身份、獨立 poller。

### 啟用流程

1. 把 `client-hooks.example.json` 的內容 **merge** 進 workspace 的 `.claude/settings.local.json`（保留現有 permissions array，只加 `hooks` 欄位）
2. `/hooks` reload 設定
3. Session 啟動時 `hook-session-start.ts` 從 hook stdin 讀到 cc_session_id，注入成 additionalContext，告訴 session 內的 Claude 它自己的 id
4. Claude 看到 additionalContext 後，自己決定要不要 `register(role, cc_session_id)`，以什麼名字上線（不上線 = 這個 session 匿名存在，不能被其他 session 找到）
5. 每次 turn 結束 Stop hook 把 stdin JSON pipe 給 `poller-shim.ps1`，shim 呼叫 daemon 的 `/poll` long-polling endpoint（~30-50 MB PowerShell vs. 舊版 `bun poller.ts` ~150 MB）
6. Daemon 偵測到新訊息 → `/poll` 回 `status=unread` → shim `exit 2` 喚醒 session → 自動 spawn 新 turn

### Runtime state files

- `<state_dir>/switchboard-poller-<cc_session_id>.state`（`state_dir` 預設 `<homedir>/.claude`，由 `SWITCHBOARD_POLLER_STATE_DIR` 覆寫）— 舊版 `bun poller.ts` 會寫，留作 fallback 自己的 parent-pid check 用。新版 `poller-shim.ps1` 不寫 state file。`canAutoWake`（決定 `delivered_notification`/`notified_count`）**只看** daemon 的 in-memory `waiters.isPolling`，不再讀 state file——state file 的 pid 可能被作業系統 reuse 造成假陽性

### 舊版 `bun poller.ts`（仍可用作 fallback）

舊的 Stop hook command `bun <switchboard-repo>/poller.ts` 仍然能 work — 會寫 state file，parent-pid alive check 也已就位。但每個 poller 子進程 ~150 MB，並行多個 session 時記憶體壓力大。預設改用 shim，舊版只推薦在 PowerShell 不可用的環境使用。

Phase 2 的 `switchboard-role.txt` 已刪除（靜態 config signal 不再需要）。

### 如何取消上線

- Session disconnect 時 `transport.onclose` 會自動 `releaseSession` → alias 變 NULL，`released_at` 蓋時戳；新 session 可以立即 claim 同一個 role 名字

### Troubleshooting

- **Session 沒被自動喚醒** → 確認 Claude 在第一輪有呼叫 `register(role, cc_session_id)`；DB 裡 `SELECT * FROM sessions WHERE client_kind = 'claude_code' AND client_session_id = 'xxx'` 應該看到 active row
- **Role collision** → 另一個 active session 正在用同樣的 role。換名字或等對方 disconnect
- **Orphan poller** → shim 啟動時往上 walk parent chain 找 `claude.exe`（或 `node.exe`），用它的 pid 當 liveness target，而**不是** immediate parent（那是 bash.exe，會 wait shim child 結束所以永遠活）。Claude Code 死 → shim 下個 loop tick 檢查 claude.exe pid 失敗 → exit 0。舊版 `bun poller.ts` 同樣有 parent-pid check，失靈時 fallback 24 小時 TTL
- **Shim 堆積（同一 cc_session_id 多個 shim 同時 polling）** → 每個 turn Stop hook 都會 fire 新 shim；新 shim 啟動時讀 `<state_dir>/switchboard-shim-<cc_session_id>.lock`，殺掉舊 shim 後寫入自己 pid。所以每個 cc 最多一個 shim 活著
- **暫時性 daemon 錯誤** → shim 遇到 curl 失敗（connection refused / 5xx / 解析錯）會 linear backoff retry（3s → 30s 上限），不會直接 `exit 0`。只有 `no-session`（session 已釋放）或 parent 死才 terminal exit。這樣 daemon 重啟 / 網路閃斷不會讓 session 到下次 turn 才收訊
- **重設** → 直接關掉 session 並刪 `switchboard.db`（Phase 2.5 migration guard 會處理 schema 重建）

### 限制（intentional）

- Anonymous session（沒 alias）無法 auto-wake（poller `loadConfigFromHookStdin` 會返回 null）
- 一個 role 同時只能綁一個 active session；要換手必須先 disconnect
- 第一次 register 需要 switchboard daemon 已啟動

### Phase 1 fallback

`register()` 不給 `cc_session_id` 仍會走 Phase 1 行為（每次 new row），保留給不跑 hook 的 ad-hoc client 用。
