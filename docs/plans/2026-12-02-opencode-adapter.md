# OpenCode 同伴 實作計畫

> **給執行者：** 使用「執行計畫」skill 逐步完成此計畫。步驟使用 checkbox（`- [ ]`）格式追蹤進度。
> Issue：#38
> 規格在 `docs/specs/2026-12-02-opencode-adapter.zh-TW.md`，下面寫「規格 1-2」都指那一份；「現況規格」指 `docs/spec.zh-TW.md`。

**目標：** OpenCode 的 session 用跟 Claude Code 相同的工具上 Switchboard。身分由外掛在每次工具呼叫帶上，信到的時候由 Switchboard 經 OpenCode server 開一輪，名字跟著 session 的標題。

**方法：** daemon 多一個「依呼叫認人」的解析，其餘的註冊、寄信、叫醒流程全部復用；叫醒與名字鏡像各多一個 OpenCode 分支，照 `wakeCodex` 與 `mirrorSessionNames` 的形狀寫。兩支外掛做減法：headless 外掛只剩 `tool.execute.before`，TUI 外掛只剩替畫面上的 session 等信。

**工具 / 技術：** Bun、`bun:test`、`fetch`、OpenCode server 的 `POST /session/{id}/prompt_async` 與 `GET /session/{id}`。

**請先確認的決定：**

1. **「15 秒內掛過 `/poll`」做在 `UnreadWaiterRegistry.isPolling` 裡，與種類無關。** 等待結束時與 `/poll` 直接回 `unread` 時都記一次時間。代價是 Claude Code 的 Stop hook 剛結束的 15 秒內到的信不經 inbox socket，等下一次 `/poll` 才送到（晚到、不會掉）。改掉會影響任務 1、4。
2. **OpenCode server 的用戶端獨立成 `opencode-server.ts`**，比照 `codex-app-server.ts`。「這個標題算不算名字」是其中一個獨立函式 `opencodeTitleAsName`。改掉會影響任務 3、4。
3. **`/poll` 只在 `unread` 的回應多帶 `generation`。** TUI 只在有信時需要它；`timeout` 不帶，既有測試對 `timeout` 的完整比對不變。
4. **`/messages/read` 不改。** TUI 照 `inboxDeliveryText()` 的格式組文字，時間自己補上星期；`/messages/read` 不回寄件人的種類，所以 TUI 組的標籤少了 `kind`。要補的話得在 `/messages/read` 多回 `sender_kind`，既有測試（`HTTP message read returns unread messages…`）比對整個回應，會跟著改，留給維護者決定。

---

## 檔案盤點

| 檔案 | 動作 | 職責 |
|---|---|---|
| `waiters.ts` | 修改 | 15 秒寬限 |
| `opencode-server.ts` | 新增 | 查標題、開一輪、標題算不算名字 |
| `server.ts` | 修改 | 依呼叫認人、OpenCode 的註冊與釋放、叫醒、名字鏡像、拿掉廣播特例、`/poll` 帶 `generation` |
| `main.ts` | 修改 | 讀 `SWITCHBOARD_OPENCODE_URL` |
| `clients/opencode-plugin/*` | 改寫 | 兩支外掛與 README |
| `tests/fake-opencode-server.ts`、`tests/opencode-peer.test.ts` | 新增 | 假的 OpenCode server 與端到端測試 |
| `tests/waiters.test.ts`、`tests/codex-peer.test.ts`、`tests/integration.test.ts` | 修改 | 只改規格明文改掉的行為（見任務 5） |
| `docs/spec.zh-TW.md`、`README.md`、`README.zh-TW.md`、`CLAUDE.md` | 修改 | 併入本次規則 |

---

## 任務 1：15 秒寬限

**檔案：** `waiters.ts`、`tests/waiters.test.ts`

- [x] **步驟 1：寫測試**

| 測試名稱 | 斷言 |
|---|---|
| `a finished poll still counts as polling within the grace period` | 等待結束後 `isPolling` 仍為 true |
| `the grace period ends` | 寬限過後 `isPolling` 為 false |
| `notePoll counts a poll that never waited` | 只呼叫 `notePoll` 也算 |

- [x] **步驟 2：實作。** 建構子收 `pollGraceMs`（預設 0，`startServer` 傳 15 秒，可由 opts 覆寫）；既有測試不受影響。
- [x] **步驟 3：`bun test` 全部通過**

## 任務 2：依呼叫認人

**檔案：** `server.ts`

- [x] **步驟 1：實作。** 工具呼叫的處理開頭先解析呼叫者：照現況 `autoBind` → 參數帶 `opencode` 身分而連線已綁定時回錯誤 → 記下這條連線出現過 `opencode` 身分 → 出現過而這次沒帶時回錯誤 → 去掉兩個身分欄位。各工具改讀解析出來的 `callerId`，不直接讀 `currentSwitchboardId`。
- [x] **步驟 2：`register`、`unregister` 的 OpenCode 分支。** 啟用中的列原樣回傳，不改 `generation`；不存在或已釋放時用 `registerClientSession` 建立或重新啟用。不綁定連線。成功的呼叫更新 `last_activity` 與 `last_seen_at`。

## 任務 3：叫醒、名字鏡像、廣播

**檔案：** `opencode-server.ts`、`server.ts`、`main.ts`

- [x] **步驟 1：`opencode-server.ts`**：`sessionTitle(id)`（連不上或不存在回 `null`，逾時 3 秒）、`promptAsync(id, text)`（逾時 10 秒，非 2xx 丟錯）、`opencodeTitleAsName(title)`。
- [x] **步驟 2：`wakeIfUnwatched` 的 `opencode` 分支**：先同步檢查有沒有人在等，再鏡像名字、重讀那一列、`pendingDelivery`、`promptAsync`，成功才 `commitDelivery`。
- [x] **步驟 3：名字鏡像**：時機是 `register`、`list_sessions`、叫醒之前、寄信時用名字找不到收件人（MCP `send` 與 `/external/send`）；每一列兩次查詢之間最少隔 5 秒；只看啟用中的列；`set_alias` 遇到有標題的 session 回錯誤。
- [x] **步驟 4：拿掉 `NO_OFFLINE_BROADCAST_KINDS`。**

## 任務 4：測試

**檔案：** `tests/fake-opencode-server.ts`、`tests/opencode-peer.test.ts`

- [x] **步驟 1：寫測試**

| 測試名稱 | 斷言 |
|---|---|
| `two sessions on one connection send as themselves` | A、B、A 三封的寄件人依序是 A、B、A |
| `register creates a row and returns it unchanged the second time` | 回傳相同；`generation` 1 仍可用於 `/messages/read` |
| `register without a role or a title leaves the session anonymous` | `anonymous: true`，提示提到 session 標題 |
| `other tools need a registered row` | 未註冊時 `send` 等五個工具回錯誤 |
| `a bound connection cannot speak for an opencode session` | Claude Code 的連線帶 `opencode` 身分被拒，沒有寫入訊息，也沒有建立列 |
| `a connection that named an opencode session must name one on every call` | 之後沒帶身分的呼叫被拒，含 `list_sessions`、`register` |
| `the identity fields do not reach the tools` | 帶身分的 `set_status`、`list_sessions` 正常 |
| `mail to an opencode peer is queued as a turn carrying it` | 假 server 收到 `prompt_async`，文字是 `inboxDeliveryText` 的格式；信已讀 |
| `a turn the server refuses leaves the mail unread` / `an unreachable OpenCode server leaves the mail unread` | 信未讀 |
| `a session with a TUI poll is left to the TUI, during the poll and just after it` | 掛著與 15 秒內掛過時都沒有 `prompt_async`；`/poll` 回的 `generation` 讀得到信；寬限過後改由 server 送 |
| `a poll that answers at once counts as a TUI poll too` | 一進來就回 `unread` 的 `/poll` 也算掛過 |
| `the name follows the session title` | 改標題後 `list_sessions` 的名字跟著變；寄給新名字時找不到會先查一次標題；舊名字找不到 |
| `a default title is not a name` | `New session - …` 不取代名字 |
| `a title another session holds is not taken` | 撞名不改 |
| `set_alias is refused for a session with a title and allowed without one` | 工具錯誤／照常改名 |
| `titles are looked up at most once per interval for each session` | 間隔內只查一次 |
| `unregister releases the row` / `closing the connection keeps the rows` | 名字可被別人用、再註冊回得來 / 列仍啟用而且叫得醒 |
| `a broadcast reaches an opencode peer like any other peer` | 兩個 session 都開一輪；送不進去的副本留在信箱 |
| `without an OpenCode address nothing is forwarded or looked up` | 假 server 沒收到任何請求 |
| `a Claude Code session that just polled gets its mail late, not lost` | 沒人等時走 socket；`/poll` 剛結束時不走 socket，下一次 `/poll` 立刻回 `unread` |

- [x] **步驟 2：`bun test && bunx tsc --noEmit`，全部通過**

## 任務 5：改寫被規格改掉的既有測試

規格明文改掉的行為，對應的既有測試改寫，其餘既有測試不動：

| 測試 | 規格 | 改成 |
|---|---|---|
| `codex-peer`：`register does not create rows of other kinds on this path` | 2-1 | 迴圈拿掉 `opencode` |
| `codex-peer`：`unregister on a claimed opencode row still only unbinds`；`integration`：`closing or unregistering a claimed peer MCP transport…` | 1-3 | 改用 `external`，認領的行為仍有測試 |
| `integration`：`broadcast scope=… never queues offline opencode`、`an offline opencode peer gets no broadcast copy` | 3-4 | 離線的 `opencode` 也存副本 |

## 任務 6：外掛與文件

- [x] **步驟 1：** `switchboard.ts` 只留 `tool.execute.before`；`switchboard-tui.ts` 只留等信、讀信、通知、`promptAsync`；README 重寫。
- [x] **步驟 2：** TUI 外掛用另外的 tsconfig 對已安裝的 `@opencode-ai/plugin` 型別檢查一次。
- [x] **步驟 3：** 現況規格、兩份 README、`CLAUDE.md`。

## 驗收（規格「驗收」）

在真的 OpenCode 上驗，步驟寫在 `clients/opencode-plugin/README.md`，由維護者執行。
