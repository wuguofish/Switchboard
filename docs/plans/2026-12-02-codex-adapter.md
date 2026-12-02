# Codex 同伴 實作計畫

> **給執行者：** 使用「執行計畫」skill 逐步完成此計畫。步驟使用 checkbox（`- [ ]`）格式追蹤進度。
> Issue：#34
> 規格在 `docs/specs/2026-12-02-codex-adapter.zh-TW.md`，下面寫「規格 3-2」都指那一份；「現況規格」指 `docs/spec.zh-TW.md`。

**目標：** Codex 的 thread 用跟 Claude Code 相同的工具上 Switchboard，信到的時候由 Switchboard 經 Codex app-server 叫醒它；Claude Code 可以從零開一條 Codex thread。

**方法：** 把 `codex-bridge` 裡跟 app-server 對話的那一段搬進來，其餘全部復用 Switchboard 現有的註冊、寄信、叫醒流程，只在「叫醒」的最後一步多一個 Codex 的分支。分三個 PR：文件、註冊與叫醒、開 thread。動手前先用任務 0 實測 Codex 的實際行為，不先替沒看過的狀況設計規則。

**工具 / 技術：** Bun、`bun:test`、Bun 內建的 `WebSocket` 用戶端、Codex app-server 的 JSON-RPC（`thread/start`、`thread/resume`、`turn/start`、`turn/completed`、`thread/unsubscribe`）。

**原則：** Codex 同伴的所有行為都與 Claude Code 工作階段相同；只有 Codex 本身的機制做不到的地方才允許不同（規格概述的差異表）。這次整合是減法。任務 0 發現新的機制限制時，先停下來跟維護者討論怎麼處理，不自行加規則。

**請先確認的決定：**

1. **`codex-bridge` 的 app-server 用戶端改寫成 TypeScript 搬進來，不是把 Python 原樣放進 repo。** 選這個是因為 Switchboard 是單一的 Bun 程式，叫醒要在收到信的同一個程式裡做；帶著一支 Python 程式等於又多一個要顧的行程。改寫範圍是 `CodexClient` 一個類別（約 250 行），行為照原樣。改掉會影響任務 2、3、5。
2. **Codex 同伴的身分就是 thread 編號。** 對應 Claude Code 的 session id，寄給這個名字就接回這條 thread。代價是推翻現況規格「thread 編號不進資料庫」。改掉會影響任務 3 到 5。
3. **回信由 Codex 自己用 `send`，Switchboard 不代寄；叫不醒時不另外寄通知信。** 選這個是因為要跟 Claude Code 完全同一套規則。代價是 Codex 那一輪失敗時，寄件人只知道「沒叫醒」或等不到回信，不會收到原因。改掉會影響任務 4。
4. **`start_codex_thread` 不等 Codex 跑完。** 選這個是因為結果走 `send` 寄回，跟其他同伴一致。需要同步等結果的用法暫時仍用原本的 `codex-bridge`。改掉會影響任務 5。
5. **拿掉廣播對 Codex 的特例**（離線不存副本）。選這個是因為 Codex 要跟其他同伴同一套規則。代價是還在用舊 waker 的 Codex 列，離線時會累積廣播。改掉會影響任務 4。
6. **新開的 thread 自己註冊，`start_codex_thread` 不替它取名。** 選這個是因為新開的 Claude Code 工作階段也是自己註冊。代價是派工的人要在訊息裡告訴它用什麼名字，並等它註冊完才能寄下一封信。改掉會影響任務 5。
7. **「冒名寄信」與 `/external/send` 的預設名字不在這次做。** 它們跟 Codex 無關，另開 issue。

---

## 檔案盤點

| 檔案 | 動作 | 職責 |
|---|---|---|
| `docs/spec.zh-TW.md`、`docs/specs/2026-12-02-codex-adapter.zh-TW.md`、`docs/plans/2026-12-02-codex-adapter.md` | 新增（PR 1） | 現況規格、本次規格、本計畫 |
| `README.md`、`README.zh-TW.md`、`CLAUDE.md` | 修改（PR 1，之後各 PR 收尾） | 修正現況規格 D1 到 D7；之後補「接 Codex」一節 |
| `codex-app-server.ts` | 新增（PR 2） | 從 `codex-bridge` 的 `CodexClient` 搬來：連線、開 thread、接 thread、開一輪、等結束、釋放 |
| `server.ts` | 修改（PR 2、3） | `register` 的建立分支；`wakeIfUnwatched` 的 Codex 分支；`start_codex_thread` 工具 |
| `main.ts` | 修改（PR 2） | 讀 `SWITCHBOARD_CODEX_WS_URL` |
| `clients/codex/README.md` | 新增（PR 2） | Codex 怎麼掛 MCP，以及可貼進 `AGENTS.md` 的說明 |
| `tests/fake-codex-app-server.ts`、`tests/codex-app-server.test.ts` | 新增（PR 2） | 測試用的假 app-server 與用戶端的測試 |
| `tests/integration.test.ts` | 修改（PR 2、3） | 註冊、叫醒、開 thread 的端到端測試 |

---

## 任務 0：先看 Codex 實際怎麼表現（不寫產品程式）

**輸入：** 一台開著的 Codex app-server、一台暫時的 Switchboard（`SWITCHBOARD_PORT`、`SWITCHBOARD_DB`、`SWITCHBOARD_POLLER_STATE_DIR`、`SWITCHBOARD_CLAUDE_DIR` 四個都指到暫存目錄，避免動到正式資料）。
**輸出：** 各步驟的結果寫回本節；規格 2-2、3-4 依結果補上。

- [x] **步驟 1：Codex 掛得上 Switchboard 的 MCP 嗎**

操作：請維護者執行 `codex mcp add switchboard --url <暫時的 Switchboard>/mcp`，重啟 app-server，開一條 thread 請 Codex 呼叫 `list_sessions`。
預期：Codex 列得出在線的同伴。
不成立時：停下來，跟維護者討論改走 HTTP 端點的做法，本計畫任務 3 之後要重寫。

- [x] **步驟 2：Codex 用現有的 `register` 會發生什麼**

操作：請 Codex 讀出 `CODEX_THREAD_ID`，呼叫 `register(role="測試名字", client_kind="codex", client_session_id=<編號>)`。
預期：回工具錯誤 `session not found for client identity`（現況只能認領）。這是任務 3 要補的洞，先確認錯誤樣貌。

- [x] **步驟 3：Codex 的 MCP 連線什麼時候斷**

操作：先用 `POST /register` 替那條 thread 建好列，請 Codex 呼叫 `register` 認領、再呼叫一次 `list_sessions`。之後觀察 Switchboard 的 log：這一輪結束後連線有沒有關閉、隔幾分鐘有沒有關閉、同一條 thread 下一輪用的是不是同一條連線。同時開第二條 thread 做同樣的事，確認兩條 thread 是不是各自一條連線。
記錄：連線關閉的時機、兩條 thread 是否共用連線。
用途：決定規格 2-2。連線每一輪都斷的話，那一列不能跟著連線釋放；多條 thread 共用一條連線的話，「一條連線綁一列」不成立，要跟維護者討論。

- [x] **步驟 4：一條 app-server 連線能同時跑兩條 thread 的輪嗎**

操作：在暫存目錄寫一支 Bun 腳本，開一條 WebSocket，對兩條 thread 各送 `thread/resume` 與 `turn/start`（「請只回覆 A」「請只回覆 B」），記錄每個通知帶的 `threadId`。
預期：兩條 thread 各自收到 `turn/completed`，事件分得開。
不成立時：`codex-app-server.ts` 照 `codex-bridge` 原本的做法，所有輪排成一列。

- [x] **步驟 5：thread 正在跑別人開的輪時，再送一輪會怎樣**

操作：請維護者在 Codex 桌面版對一條 thread 下一個會跑一兩分鐘的指令，期間用步驟 4 的腳本對同一條 thread 送 `turn/start`。
記錄：Codex 是拒絕、排隊，還是打斷前一輪。
用途：決定規格 3-4。Codex 自己處理得來就什麼都不加；處理不來就停下來跟維護者討論。

- [x] **步驟 6：接一條不存在的 thread 會回什麼**

操作：對隨機產生的編號送 `thread/resume`，記錄錯誤的 `code` 與 `message`。
用途：`codex-app-server.ts` 的錯誤訊息與 log 內容。

- [x] **步驟 7：Switchboard 沒開時，掛著它的 Codex 會怎樣**

操作：停掉暫時的 Switchboard，開一條新 thread 請 Codex 回覆 OK，記錄花了多久、有沒有錯誤訊息。
用途：寫進 `clients/codex/README.md`，讓使用者知道掛上去的代價。

- [ ] **步驟 8：把結果寫回本節，補上規格 2-2 與 3-4，commit**

### 實測結果（2026-12-02，Codex CLI 0.173.0）

做法：另外起一支暫時的 app-server，啟動時用 `-c 'mcp_servers.switchboard.url="…"'` 只對它加掛 Switchboard，不改 Codex 的設定檔；Switchboard 也是暫時的一支，前面放一支記錄每個 HTTP 請求的轉送程式。thread 都是用腳本對 app-server 開的。

| 步驟 | 結果 |
|---|---|
| 1 | 掛得上。thread 一載入就對 Switchboard 做 MCP 的 `initialize`、開串流、`tools/list`；Codex 呼叫 `list_sessions` 正常回傳 |
| 2 | 回工具錯誤 `Mcp error: -32603: session not found for client identity`，與預期相同 |
| 3 | **每條 thread 各自一條 MCP 連線**（各自的 `Mcp-Session-Id`）。**連線不會每一輪就斷**：它跟著 thread 的載入狀態走，同一條 thread 連續幾輪、甚至換一條 app-server 連線來接，用的都是同一條 MCP 連線。最後一個訂閱者 `thread/unsubscribe` 之後 **60 秒**，app-server 卸載 thread 並對 Switchboard 送 `DELETE /mcp` 正常關閉（兩條 thread 各量一次，都是 60 秒） |
| 3（附帶） | 列已存在時，Codex 用 `register(client_kind, client_session_id)` 認領成功，之後 `send` 的寄件人是它的名字；兩條 thread 互相寄信成功 |
| 4 | 可以。一條 app-server 連線上兩條 thread 的輪同時進行，通知都帶 `threadId`，分得開 |
| 5 | **Codex 自己處理得來。** 一輪進行中從另一條連線對同一條 thread 送 `turn/start`：被接受，回傳的是**同一個輪的編號**；新的輸入以一則使用者訊息插進進行中的那一輪，正在跑的指令照常跑完，Codex 接著依最新的輸入回答，整件事只有一個 `turn/completed` |
| 6 | 錯誤為 `{"code": -32600, "message": "no rollout found for thread id <編號>"}`，從 `message` 的開頭分得出來 |
| 7 | 沒有影響。Switchboard 連不上時，`thread/start` 49 毫秒、一輪 8.6 秒，與平常相同；app-server 的 log 記一行連線失敗 |

對規格的影響：

- **3-4（一輪進行中又有信）定案**：不排隊，信一到就轉送，Codex 會把它插進進行中的那一輪。行為與 Claude Code 的 inbox socket 相同，不需要補任何規則。
- **2-2（連線關閉之後）已定案**（維護者選定：連線關閉時不釋放 Codex 的列；Codex 自己呼叫 `unregister` 照常釋放；24 小時沒動靜就釋放的規則照常適用）。以下是當時的問題：MCP 連線關閉代表的是「thread 閒置 60 秒被卸載」，不是「thread 沒了」。如果照 Claude Code 的規則（連線關閉就釋放那一列），Codex 同伴每次閒置一分鐘就會失去名字。Claude Code 靠「行程還活著就把列救回來」補這一點，Codex 沒有對應的行程可以看。這是 Codex 機制造成的差異，怎麼處理由維護者決定，見規格 2-2。
- **從 Codex 桌面版開的 thread（後來補驗）**：桌面版開著時，另一支 app-server 接不起它開過的 thread（`already has an active writer`），切到別條 thread 也一樣；桌面版結束後就接得起來。細節在規格第 6 節。

- [x] **步驟 8：規格 2-2 定案並補上，連同本節一起 commit**

---

## PR 1：規格文件與說明修正

### 任務 1：文件

**檔案：**
- 新增：`docs/spec.zh-TW.md`、`docs/specs/2026-12-02-codex-adapter.zh-TW.md`、`docs/plans/2026-12-02-codex-adapter.md`
- 修改：`README.md`、`README.zh-TW.md`、`CLAUDE.md`、`server.ts`（只改一段提示文字）

- [x] **步驟 1：照現況規格的 D1 到 D7 逐項修正**

| 編號 | 改哪裡 | 改成 |
|---|---|---|
| D1 | `CLAUDE.md`「架構要點」的 Online 判斷 | 「沒被釋放，而且：有 MCP 連線、或有人掛著 `/poll`／`/monitor`、或 `last_seen_at` 在 5 分鐘內」 |
| D2 | 兩份 README「MCP 工具」的 `register` 列 | 參數補 `client_kind?`、`client_session_id?` |
| D3 | 兩份 README 的 `unregister` 列 | `status` 補 `unbound` |
| D4 | 兩份 README「保留 & 清理」 | 補一條「已釋放的列 30 天沒有動作、也沒有信指著它時刪除」 |
| D5 | 兩份 README「專案結構」 | 補上缺的七個檔案與 `clients/`、`skills/` |
| D6 | 兩份 README「需求」 | 改成「Windows 10/11 與 Linux（systemd）；macOS 尚未測試」 |
| D7 | `server.ts` 兩處 `SWITCHBOARD INBOX:` 訊息 | 結尾改成「— read them with read_messages (MCP) or POST /messages/read」；`tests/` 裡比對這段文字的斷言一起改 |

- [x] **步驟 2：跑測試**

執行：`bun test`
預期：全部通過（基準：254 pass、2 skip、0 fail）。

- [x] **步驟 3：把 D1 到 D7 從現況規格的清單刪掉，commit，開 PR**

逐檔 `git add`（這個 repo 有不該進版控的未追蹤檔，不用 `git add -A`）。
PR 標題：`docs: 現況規格、Codex 同伴規格與計畫`

---

## PR 2：Codex 註冊與叫醒

> 實作時與下面寫的不同之處：
> - Codex 相關的整合測試放在獨立的 `tests/codex-peer.test.ts`，沒有加進 `tests/integration.test.ts`。
> - `register` 只替 `codex` 建立列。`opencode`、`external` 維持只能認領，因為 OpenCode 的列由外掛持有（前置修正 #37 把它從 `codex` 分出來）。
> - `CodexAppServer` 沒有 `onDone` 回呼：這一輪結束時由用戶端自己釋放 thread，呼叫端不需要知道。
> - 任務 4 步驟 4 的實測是用腳本對暫時的 app-server 開 thread 來做，不是從 Codex 桌面版。結果：thread 自己註冊並設定狀態；閒置被卸載後收到信，`delivered_notification` 為 true，15 秒後收到它用 `send` 寄回的信，寄件人是它註冊的名字。
### 任務 2：把 `CodexClient` 搬進來

**檔案：** 新增 `codex-app-server.ts`、`tests/fake-codex-app-server.ts`、`tests/codex-app-server.test.ts`

- [x] **步驟 1：寫測試用的假 app-server**

用 `Bun.serve` 的 WebSocket 伺服器，回應 `thread/start`、`thread/resume`、`turn/start`、`thread/unsubscribe`，並依測試設定送出 `turn/completed`。可設定：某條 thread 不存在、下一輪被拒絕、一輪停住不結束；並記錄收到的每個請求。
訊息欄位以 `codex-bridge/server.py` 的 `_dispatch()` 與任務 0 的紀錄為準。

- [x] **步驟 2：寫測試（先看它失敗）**

| 測試名稱 | 斷言 |
|---|---|
| `starts a thread and returns its id` | 送出 `thread/start`（帶 `cwd`、`approvalPolicy: "never"`），回傳 thread 編號 |
| `resumes a thread and starts a turn` | 依序送出 `thread/resume`、`turn/start`；`startTurn` 在 Codex 回傳這一輪的編號時就完成 |
| `reports a thread that cannot be resumed` | `startTurn` 失敗，錯誤帶伺服器給的訊息 |
| `reports a rejected turn` | 同上 |
| `unsubscribes when the turn completes` | 收到 `turn/completed` 之後送出 `thread/unsubscribe` |
| `reconnects after the connection drops` | 假伺服器關掉連線後，下一次呼叫會重連並成功 |

執行：`bun test tests/codex-app-server.test.ts`
預期：失敗（模組不存在）。

- [x] **步驟 3：實作**

對外介面：

```ts
export interface CodexAppServer {
  startThread(opts: { cwd: string; model?: string }): Promise<string>          // 回傳 thread 編號
  startTurn(threadId: string, text: string): Promise<void>                     // Codex 接受這一輪時完成；被拒絕時丟錯。這一輪結束時自動釋放 thread
  stop(): void
}

export function connectCodexAppServer(wsUrl: string): CodexAppServer
```

連線、請求編號、等回應、分派通知、`thread/unsubscribe` 的時機都照 `CodexClient`。跟原版不同的只有兩點：`startTurn` 不等這一輪跑完；不同 thread 的輪是否同時跑，依任務 0 步驟 4 的結果。

- [x] **步驟 4：跑測試**

執行：`bun test tests/codex-app-server.test.ts`
預期：六個全部通過。

### 任務 3：`register` 建立 Codex 的列

**檔案：** 修改 `server.ts`（`register` 工具的認領分支）、`tests/integration.test.ts`

- [x] **步驟 1：寫測試（先看它失敗）**

| 測試名稱 | 斷言 |
|---|---|
| `register creates a codex row when the identity is new` | 帶 `role`、`client_kind: "codex"`、`client_session_id`；`list_sessions` 列得到，種類與名字正確 |
| `register needs a role to create a row` | 列不存在而且不帶 `role` 時回工具錯誤 |
| `register still claims an existing row` | 既有的認領測試不變、照樣通過 |
| `closing the connection keeps the codex row` | 關掉連線後，那一列仍是啟用中，別人用名字寄信仍然找得到 |
| `unregister releases a codex row` | Codex 的連線呼叫 `unregister` 回 `released`，名字可以被別人註冊 |
| `unregister on a claimed external row still only unbinds` | 回 `unbound`，列還在（現況不變） |
| `a codex peer sends and reads mail with the same tools` | 註冊後 `send` 給另一個同伴，對方看到的 `sender_alias` 是它的名字；別人寄給它的信用 `read_messages` 讀得到 |
| `register does not create claude_code rows on this path` | `client_kind: "claude_code"` 而且列不存在時回原本的錯誤 |

- [x] **步驟 2：實作**

認領分支裡，`findSessionByClientSessionId` 找不到、而且 `client_kind` 不是 `claude_code` 時：`role` 為空就丟錯，否則呼叫 `registerClientSession(db, { alias: role, client_kind, client_session_id })` 建立，之後照原本的流程綁定。
把 `ownsLifecycle` 拆成 `releaseOnClose` 與 `releaseOnUnregister` 兩個旗標（規格 2-2 的表）：Claude Code 兩者皆真；認領 `claude_code` 以外、由別人用 HTTP 註冊的列兩者皆假（現況）；Codex 自己建立或重新綁回自己的列時，前者假、後者真。
分辨「Codex 自己的列」與「別人用 HTTP 註冊後被認領的列」：種類為 `codex` 的列一律視為自己的；`external` 維持現況的認領。

- [x] **步驟 3：`bun test`，全部通過**

### 任務 4：叫醒 Codex 同伴

**檔案：** 修改 `server.ts`（`startServer` 的選項、`wakeIfUnwatched`）、`main.ts`、`tests/integration.test.ts`

- [x] **步驟 1：寫測試（先看它失敗）**

啟動測試伺服器時傳入 `codexWsUrl`，指向假 app-server。

| 測試名稱 | 斷言 |
|---|---|
| `mail to a codex peer starts a turn carrying the mail` | 假伺服器收到 `thread/resume` 與 `turn/start`；輸入文字等於 `inboxDeliveryText()` 對同一批信的輸出 |
| `delivered mail is marked read and delivered_notification is true` | Codex 同伴的未讀數為 0；`send` 的回傳為 `true` |
| `a turn that cannot start leaves the mail unread` | thread 不存在時未讀數仍為 1 |
| `a broadcast reaches a codex peer like any other peer` | 在線時觸發一輪；離線（叫不醒）時副本仍存在信箱，之後 `read_messages` 讀得到 |
| `a codex peer with an active /poll is not forwarded` | 有人掛著 `/poll` 時假伺服器沒有收到任何請求 |
| `without codexWsUrl nothing is forwarded` | 不傳 `codexWsUrl` 時假伺服器沒有收到任何請求，既有測試全部通過 |

- [x] **步驟 2：實作**

- `startServer` 的選項加 `codexWsUrl?`；`main.ts` 讀 `SWITCHBOARD_CODEX_WS_URL`。有設定才建立 `CodexAppServer`。
- `wakeIfUnwatched` 開頭原本是「不是 `claude_code` 就回 false」，改成依種類分派；`codex` 的分支：

```ts
async function wakeCodex(recipient: SessionRow): Promise<boolean> {
  if (!codex || !recipient.client_session_id || !recipient.alias) return false
  if (waiters.isPolling('codex', recipient.client_session_id)) return false
  const delivery = pendingDelivery(recipient)
  if (!delivery) return false
  try {
    await codex.startTurn(recipient.client_session_id, inboxDeliveryText(delivery))
  } catch (err) {
    process.stderr.write(`switchboard: codex wake skipped for ${recipient.alias}: ${err instanceof Error ? err.message : err}\n`)
    return false
  }
  commitDelivery(delivery)
  return true
}
```

- 廣播的收件人篩選拿掉 `recipient.client_kind !== 'codex' || isSessionOnline(...)` 這個條件（規格 3-6）。
- `pendingDelivery`、`commitDelivery`、`inboxDeliveryText` 都是現有函式，不改。

- [x] **步驟 3：跑全部測試**

執行：`bun test && bunx tsc --noEmit`
預期：全部通過。

- [x] **步驟 4：對真的 Codex 驗一次**

操作：用暫時的 Switchboard（設定同任務 0，加上 `SWITCHBOARD_CODEX_WS_URL`）。請維護者在 Codex 桌面版開的 thread 裡說「向 switchboard 註冊成 測試名字」，再從一個 Claude Code 工作階段用 `send` 寄信給「測試名字」，請它回信。
預期：那條 thread 出現新的一輪；寄信的工作階段收到它用 `send` 寄回的信，寄件人是「測試名字」。

- [x] **步驟 5：`clients/codex/README.md`、兩份 README 的「接 Codex」、更新現況規格，commit，開 PR**

`clients/codex/README.md`：掛法、可貼進 `AGENTS.md` 的說明（什麼時候註冊、用 `CODEX_THREAD_ID` 取得 thread 編號、怎麼回信）、任務 0 步驟 7 記下的代價。
現況規格：1-1、1-3、2-4、3-1、3-2 併入本次的規則；刪掉 G6、G11、G13；G3 改成只剩 Codex 以外的產品。

---

## PR 3：從零開一條 Codex thread

> 實作時與下面寫的不同之處：測試放在 `tests/codex-peer.test.ts`。第一輪被拒絕時多做一件事：釋放那條已經開好的 thread（`CodexAppServer.releaseThread`）。
> 步驟 4 的實測結果：`start_codex_thread` 1.3 秒回傳；新的 thread 只靠訊息裡的一句話就自己註冊並在 27 秒後用 `send` 回信；再寄第二封，9 秒後收到回信，寄件人是同一個名字。
### 任務 5：`start_codex_thread`

**檔案：** 修改 `server.ts`、`tests/integration.test.ts`

- [x] **步驟 1：寫測試（先看它失敗）**

| 測試名稱 | 斷言 |
|---|---|
| `start_codex_thread opens a thread and starts the first turn` | 假伺服器收到 `thread/start`（帶 `cwd`）與 `turn/start`；第一輪文字含呼叫者的名字與 `message`；回傳含 `thread_id` |
| `start_codex_thread reports a rejected first turn` | 工具錯誤帶伺服器的訊息與 `thread_id` |
| `start_codex_thread needs a registered caller` | 未綁定的連線回工具錯誤 |
| `start_codex_thread is not listed without codexWsUrl` | 工具清單沒有它 |

- [x] **步驟 2：實作，照規格「子流程：從零開一條 Codex thread」的順序**

第一輪的文字復用 `inboxDeliveryText()`，傳入一封「寄件人是呼叫者、內容是 `message`」的信。

- [x] **步驟 3：`bun test && bunx tsc --noEmit`，全部通過**

- [x] **步驟 4：對真的 Codex 驗一次**

操作：從一個 Claude Code 工作階段呼叫 `start_codex_thread(cwd=<某個目錄>, message="請向 switchboard 註冊成 測試名字，再用 send 回我一句 OK")`。
預期：收到「測試名字」寄來的 OK。再對同一個名字 `send` 一封信，確認接回同一條 thread。

- [x] **步驟 5：更新兩份 README 與現況規格，commit，開 PR**

---

## 上線

- 推上 GitHub 不等於上線。正式的 Switchboard 是系統服務，重啟會中斷所有連著的工作階段，**重啟的時機由維護者決定**。
- 啟用叫醒與開 thread 要在服務設定加上 `SWITCHBOARD_CODEX_WS_URL`；Codex 那一側要掛上 MCP。這兩步由維護者決定與執行。
- 啟用之後，原本的 `codex-bridge` 仍然可以用，兩邊互不影響。

## 驗收標準（整份計畫）

- [ ] Codex 的 thread 用 `register` 註冊後，`send`、`read_messages`、`list_sessions` 等工具的行為與 Claude Code 工作階段相同。
- [ ] 寄信給已註冊的 Codex 名字，不需要任何額外的程式在跑，那條 thread 就會開一輪收到信。
- [ ] 開這條 thread 的工作階段下線之後，另一個工作階段寄信給同一個名字，接回的是同一條 thread。
- [ ] Claude Code 用 `start_codex_thread` 開一條新的 thread，並收到它用 `send` 寄回的結果。
- [ ] Codex 同伴閒置時，Codex 那一側沒有為它載入的 thread（每一輪結束都有釋放）。
- [ ] 沒有設定 `SWITCHBOARD_CODEX_WS_URL` 時，既有測試全部通過，行為與現況相同。
- [ ] 這次新增的程式與文件裡沒有寫死的同伴名字。
