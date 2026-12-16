# Switchboard 規格文件（現況盤點）

Switchboard 是一支只聽本機（`127.0.0.1`）的常駐程式，讓同一台電腦上的 AI 工作階段用名字互相找到、互傳訊息，並在信到的時候把收件人叫醒。
這份文件記錄的是**現在實際的行為**，以程式碼為準，對照的版本是 `main` 的 `a7d0665`。改了行為就一起改這份文件。

> 相關文件：`README.zh-TW.md`（安裝與使用）、`CLAUDE.md`（開發注意事項）、`docs/plans/`（各次改動的計畫）
> 程式入口：`main.ts` → `server.ts` 的 `startServer()`

## 功能概述

Switchboard 提供三樣東西：

- **門牌**：一個工作階段用名字（alias）註冊之後，別人可以用這個名字寄信給它。
- **信箱**：點對點訊息與廣播存在 SQLite，程式重啟不會遺失；訊息有沒有被處理，以是否已讀為準。
- **門鈴**：信寫進信箱之後，Switchboard 會通知收件人。收件人是 Claude Code、Codex、OpenCode 時由 Switchboard 主動叫醒；其他產品要自己掛著連線等通知。

同伴分成五種（`client_kind`）：`claude_code`、`codex`、`opencode`、`antigravity`、`external`。對外有兩組介面：MCP 工具（`/mcp`）給有 MCP 連線的工作階段用，HTTP 端點給沒有 MCP 連線的程式用。

Claude Code 2.1.224 起，同一台機器上 Claude Code 之間可以用原生的 `SendMessage` 互傳，所以 Switchboard 的用途集中在原生管道到不了的地方：其他產品、廣播、另一台機器上的工作階段。

本文件不含下列項目，只在流程中標出它們的接點：

- Claude Code 的 SessionStart／Stop hook 與 `poller-shim.ps1` 的內部做法
- `clients/cc-channel/` 用戶端的內部做法
- line-gateway 的跨機簽章與通道
- 安裝成常駐程式的步驟（系統服務或排程工作，見 README）

## 相關資料結構及欄位

資料存在單一 SQLite 檔（WAL 模式），定義在 `schema.sql`。另有兩份只存在記憶體裡的登記表，程式重啟就清空。

| 資料結構 | 用途 | 主要欄位 |
|---|---|---|
| `sessions` 表 | 每個同伴一列（查詢／寫入對象） | `id`(主鍵)、`alias`(名字)、`client_kind`(種類)、`client_session_id`(同伴在自己那一側的編號)、`cwd`(工作目錄)、`created_at`、`last_activity`(最近動作)、`last_seen_at`(最近報到)、`generation`(世代)、`owner_token`(擁有者)、`owner_seen_at`(擁有者最近報到)、`released_at`(釋放時間) |
| `messages` 表 | 每封信一列 | `id`、`sender_id`(寄件人的列)、`recipient_id`(收件人的列)、`broadcast_id`(廣播編號)、`reply_to`、`content`(內容)、`created_at`、`read_at`(已讀時間)、`via_external_send`(是不是經 `/external/send` 進來的，1 或 0)、`from_kind`(跨機信經 `/external/send` 帶入的對面自報種類，無則為 NULL) |
| `session_status` 表 | 每個名字一句狀態 | `alias`(主鍵)、`status`、`updated_at`、`last_seen_at`(這個名字最後一次有人用的時間) |
| `ConnectionRegistry`（記憶體） | 哪些列目前有 MCP 連線 | `sessions.id` → 推送通知的函式 |
| `UnreadWaiterRegistry`（記憶體） | 哪些列目前有人掛著 `/poll` 或 `/monitor` 在等 | `sessions.id`、`client_kind`、`client_session_id`、選用的 `owner_token` 與 `generation` |
| Claude Code 的 `sessions/<pid>.json`（唯讀） | Claude Code 自己記的工作階段資料 | `sessionId`、`pid`、名字、`messagingSocketPath`(inbox socket)、`peerProtocol` |

- 寫入鍵值：**identity，即 `(client_kind, client_session_id)`**。同一組 identity 重複註冊會回到同一列。
- 啟用中的列（`released_at` 為 NULL）有兩個唯一限制：同一個 `alias` 只能有一列；同一組 identity 只能有一列。
- 時間一律存 UTC 的 ISO 8601 字串；對外回傳時轉成台北時間（`+08:00`）。
- `messages.broadcast_id`：廣播是每個收件人各存一列，這些列共用同一個值；點對點為 NULL。
- 須注意：**釋放**一列是把 `released_at` 寫入時間、`alias` 與 `owner_token` 清成 NULL，列本身還在。
- 須注意：`last_activity` 與 `last_seen_at` 是兩回事。只有 `last_seen_at` 用來判斷在線（見 1-6）；`last_activity` 只用在定時清理。
- 須注意：`client_session_id` 可為 NULL。沒有它的列不能重複註冊回同一列，也不能用 `/poll` 等信。
- 須注意：`messages.reply_to` 欄位存在、讀信時會回傳，但目前沒有任何介面會寫入它。
- 須注意：狀態跟著名字走，不跟著列走。設定它的工作階段下線後，接手同一個名字的人讀得到。

## 流程圖

```mermaid
---
title: Switchboard：主流程圖（一封信從寄出到被處理）
---
flowchart
  start(收到寄信請求) --> entry{從哪個入口進來？}
  entry -- "MCP 的 send" --> bound{這條連線已綁定某一列，或 _meta 帶著已註冊的 OpenCode / Antigravity 工作階段？}
  entry -- "HTTP 的 external/send" --> signed{"from 是去掉頭尾空白後不是空的字串？"}
  signed -- N --> err_unsigned(回應I，不寫入訊息)
  signed -- Y --> from_name[[決定外部寄件人]]
  bound -- N --> err_unbound(回錯誤，要求先註冊)
  bound -- Y --> resolve[[解析收件人]]
  from_name --> resolve
  resolve --> found{找得到收件人？}
  found -- N --> is_peer{"MCP 入口，而且收件人寫成 peer:alias？"}
  is_peer -- N --> err_target(回錯誤，找不到收件人)
  is_peer -- Y --> relay[[跨機轉送]]
  found -- Y --> insert[寫入 messages，read_at 為空]
  insert --> wake[[通知收件人]]
  wake --> reply(回傳 message_id 與 delivered_notification)
```

### 子流程：決定外部寄件人
```mermaid
---
title: Switchboard：子流程：決定外部寄件人
---
flowchart
  from_name(決定外部寄件人) --> lookup{有啟用中的列叫這個名字？}
  lookup -- Y --> reuse[用那一列當寄件人，不論它是哪一種]
  lookup -- N --> create[新增一列，種類為 external，沒有 identity]
  reuse --> done(寄件人確定)
  create --> done
```

### 子流程：解析收件人
```mermaid
---
title: Switchboard：子流程：解析收件人
---
flowchart
  resolve(解析收件人) --> by_alias{有啟用中的列叫這個名字？}
  by_alias -- Y --> is_remote_row{"那一列是 external，而且名字是 peer:alias 形式？"}
  by_alias -- N --> by_id{有任何一列的 id 等於它？}
  by_id -- Y --> ok(找到收件人)
  by_id -- N --> miss(找不到)
  is_remote_row -- N --> ok
  is_remote_row -- "Y，僅 MCP 入口" --> miss
```

### 子流程：通知收件人
```mermaid
---
title: Switchboard：子流程：通知收件人
---
flowchart
  wake(通知收件人) --> push[收件人有 MCP 連線時，推一則不含內容的新訊息通知]
  push --> release[收件人有人掛著 poll 或 monitor 時，讓那個等待立刻返回]
  release --> is_cc{收件人是 claude_code、codex 或 opencode，有 identity 與名字？}
  is_cc -- N --> judge[依在線判斷決定 delivered_notification]
  is_cc -- Y --> watched{目前有人為它掛著等？}
  watched -- Y --> judge
  watched -- N --> kind{種類}
  kind -- claude_code --> socket[[寫入 inbox socket]]
  kind -- codex --> codex_turn[經 Codex app-server 開一輪（3-6）]
  kind -- opencode --> oc_turn[經 OpenCode 背景服務開一輪（3-8）]
  socket --> judge
  codex_turn --> judge
  oc_turn --> judge
  judge --> done(通知結束)
```

### 子流程：寫入 inbox socket
```mermaid
---
title: Switchboard：子流程：寫入 inbox socket
---
flowchart
  socket(寫入 inbox socket) --> find{在 Claude Code 的 sessions 目錄找得到這個工作階段的 socket？}
  find -- N --> skip(不投遞，記下原因)
  find -- Y --> proto{peerProtocol 等於 1？}
  proto -- N --> skip
  proto -- Y --> accept{啟動時讀到的 crossSessionInbound 是 accept？}
  accept -- Y --> with_body[寫入所有未讀信的內容]
  accept -- N --> count_only[只寫入未讀數量]
  with_body --> sent{3 秒內寫入成功？}
  count_only --> sent2{3 秒內寫入成功？}
  sent -- Y --> mark[把這些信標成已讀]
  sent -- N --> skip
  sent2 -- Y --> done(已叫醒，信維持未讀)
  sent2 -- N --> skip
  mark --> done2(已叫醒，信已交付)
```

### 子流程：跨機轉送
```mermaid
---
title: Switchboard：子流程：跨機轉送
---
flowchart
  relay(跨機轉送) --> has_alias{寄件人有名字？}
  has_alias -- N --> err_anon(回錯誤，匿名不能跨機寄信)
  has_alias -- Y --> post[把信交給本機 line-gateway 的 peer/send，最長等 20 秒]
  post --> ok{gateway 回報成功？}
  ok -- N --> err_relay(回錯誤，不排隊也不重試)
  ok -- Y --> done(回傳 message_id、delivered_notification、via_peer)
```

### 子流程：HTTP 註冊
```mermaid
---
title: Switchboard：子流程：HTTP 註冊（POST register）
---
flowchart
  reg(收到註冊請求) --> valid{四個必填欄位都合格？}
  valid -- N --> 回應A(回 400（格式參考回應A）)
  valid -- Y --> exists{這組 identity 已經有一列？}
  exists -- N --> alias_free{名字沒有被別的啟用中的列佔用？}
  alias_free -- N --> 回應B(回 409（格式參考回應B）)
  alias_free -- Y --> create[新增一列，generation 為 1]
  exists -- Y --> check{依 1-2 檢查名字與擁有權}
  check -- 名字被別的列佔用 --> 回應B
  check -- 現任擁有者的 lease 還有效 --> 回應C(回 409（格式參考回應C）)
  check -- 通過 --> update[更新名字與工作目錄，清掉釋放時間，依規則調整 generation]
  create --> done(回傳 session_id、alias、generation)
  update --> done
```

### 子流程：等信
```mermaid
---
title: Switchboard：子流程：等信（GET poll）
---
flowchart
  poll(收到等信請求) --> row{找得到啟用中而且有名字的列？}
  row -- N --> no_session(回 no-session)
  row -- Y --> own{有帶 owner_token 與 generation？}
  own -- Y --> match{兩者都與現值相符？}
  own -- N --> renew
  match -- N --> 回應D(回 409（格式參考回應D）)
  match -- Y --> renew[更新 last_seen_at 與 last_activity]
  renew --> unread{已經有未讀信？}
  unread -- Y --> has_mail(回 unread 與數量)
  unread -- N --> wait[等到有新信、逾時或用戶端斷線]
  wait --> recheck{列還在，擁有權也沒變？}
  recheck -- N --> no_session
  recheck -- Y --> unread2{現在有未讀信？}
  unread2 -- Y --> has_mail
  unread2 -- N --> timeout(回 timeout)
```

### 子流程：Claude Code 名字鏡像
```mermaid
---
title: Switchboard：子流程：Claude Code 名字鏡像（每個請求與每次工具呼叫各跑一次）
---
flowchart
  mirror(讀取 Claude Code 的 sessions 目錄) --> each[逐一檢查種類為 claude_code 而且有 identity 的列]
  each --> rec{目錄裡有這個工作階段的紀錄？}
  rec -- N --> next(跳過這一列)
  rec -- Y --> alive{行程還活著？}
  alive -- N --> released{這一列已釋放？}
  released -- Y --> next
  released -- N --> name
  alive -- Y --> lease[列上沒有 owner_token 時，更新 last_seen_at]
  lease --> name{工作階段有名字，而且跟列上的不同？}
  name -- N --> next
  name -- Y --> taken{這個名字被別的啟用中的列佔用？}
  taken -- Y --> log(維持原狀，記一行 log)
  taken -- N --> rename[把列的名字改成工作階段的名字，同時清掉釋放時間]
```

## 回應與錯誤彙整

HTTP 端點共用下列回應格式。MCP 工具的錯誤則以工具錯誤回傳，內容是一句英文訊息。

| 代號 | 觸發時機 | 狀態碼／內容 |
|---|---|---|
| A | 請求內容不合格：不是 JSON、不是物件、必填欄位缺漏或空白、`client_kind` 不在五種之內（`/register` 另外不收 `opencode`、`antigravity`；`/messages/ack` 只收 `antigravity`）、`generation` 不是正整數、`message_ids` 不是非空白字串陣列 | 400／`{error}`，訊息會寫出欄位名稱 |
| B | 註冊時名字已被別的啟用中的列佔用 | 409／`{error: "alias already taken: <名字>"}` |
| C | 註冊時現任擁有者的 lease 還有效 | 409／`{code: "owner_conflict", error, current_generation}` |
| D | `generation` 與現值不符 | 409／`/messages/ack` 或有帶 `owner_token` 時為 `{code: "stale_generation", error, current_generation}`，其餘沒帶 token 時只有 `{error}` |
| E | `owner_token` 與現值不符 | 409／`{code: "owner_mismatch", error, current_generation}` |
| F | 找不到這組 identity 的啟用中的列 | 404／`{error: "session not found"}` |
| G | `/poll` 找不到列，或列沒有名字 | 200／`{status: "no-session"}` |
| H | `/monitor` 找不到列，或列沒有名字 | 404／`{status: "no-session"}` |
| I | `/external/send` 的內容不是 JSON 物件；`from`、`to`、`message` 有缺、不是字串、或是空的（`from`、`to` 去掉頭尾空白後算）；找不到收件人 | 400／`{error}` |
| J | 用了端點不支援的 HTTP 方法 | 405／純文字 |
| K | 沒有這個路徑 | 404／純文字 `Not Found` |

- 須注意：用戶端收到 **D、E、F** 應該當成「我已經不是這個身分」而停止工作，不要當成端點壞了而改走別的路。
- 須注意：`/poll` 與 `/monitor` 缺少必要參數、或參數值不合格時回的是**純文字**的 400，不是回應A 的 JSON；只有 `/poll` 的 `deliver` 參數與 `owner_token`／`generation` 沒有成對或格式不對時才是 JSON。
- 須注意：**F 與 K 都是 404**。F 的內容是 JSON，K 是純文字；連到還沒有某個端點的舊版 Switchboard 時拿到的是 K。

---

## 功能描述

### 1. 註冊與身分

#### 1-1. 一列是怎麼來的

| 來源 | `client_kind` | 有 identity | 說明 |
|---|---|---|---|
| MCP `register`，帶 `cc_session_id`，或由連線反查到是哪個 Claude Code 行程 | `claude_code` | 有 | 同一個工作階段重複註冊回到同一列 |
| MCP `register`，沒有任何身分資訊 | `claude_code` | 沒有 | 每次都是新的一列；有帶 `role` 而名字已被佔用時拒絕 |
| MCP `register`，帶 `client_kind: "codex"` 與 `client_session_id`（thread 編號） | `codex` | 有 | Codex 的 thread 註冊自己；列不存在時 `role` 必填 |
| MCP `register`，`_meta` 帶 OpenCode 的 session 編號（OpenCode 自己帶上，見 1-3） | `opencode` | 有 | OpenCode 的 session 註冊自己；名字見 1-4 |
| MCP `register`，`_meta` 帶 Antigravity 的頂層對話編號（Antigravity 自己帶上，見 1-3） | `antigravity` | 有 | Antigravity 的頂層對話註冊自己；建立或重啟時 `role` 必填 |
| HTTP `POST /register` | 呼叫的人指定，`opencode`、`antigravity` 除外 | 有 | 給沒有 MCP 連線的同伴。OpenCode 與 Antigravity 只經 MCP 註冊，帶這兩種回 400 |
| `POST /external/send` 的 `from` 是沒見過的名字 | `external` | 沒有 | 只是一個寄件人名字，沒有人會讀它的信箱 |
| 另一台機器寄來的信（由 line-gateway 呼叫 `/external/send`） | `external` | 沒有 | 名字是 `<peer>:<alias>` |

#### 1-2. 重複註冊的規則

同一組 identity 再次註冊時，依請求有沒有帶 `owner_token` 處理：

| 請求 | 現有的列 | 處理方式 | `generation` |
|---|---|---|---|
| 沒帶 `owner_token` | 任何狀態 | 後註冊的取得這一列，清掉原本的 `owner_token` | 加 1 |
| 沒帶 `owner_token`，但帶 `respect_owner: true` | 現任擁有者的 lease 還有效 | 拒絕（**回應C**） | 不變 |
| 帶 `owner_token`，與現任相同 | 啟用中 | 視為續租 | 不變 |
| 帶 `owner_token`，與現任相同 | 已釋放 | 重新啟用 | 加 1 |
| 帶 `owner_token`，與現任不同 | 現任的 lease 還有效 | 拒絕（**回應C**） | 不變 |
| 帶 `owner_token`，與現任不同 | 沒有擁有者，或現任的 lease 已過期 | 接手 | 加 1 |

- 擁有者的 lease 以 `owner_seen_at` 計算，有效時間 5 分鐘。帶 `owner_token` 的 `/register` 與 `/poll` 會更新它。
- 請求沒帶 `alias` 的情況只出現在 MCP 入口，這時沿用列上原本的名字。
- 請求沒帶 `cwd` 時不改動原本的值。
- 已釋放的列重新註冊後沿用同一個 `id`，所以先前寄給它的未讀信還在。
- 例外：OpenCode 與 Antigravity 的工作階段用 MCP `register` 時，啟用中的列原樣回傳，`generation` 不變；不存在或已釋放時才建立或重新啟用（`generation` 加 1）。

#### 1-3. MCP 連線與列的綁定

一條 MCP 連線最多綁一列。`send`、`broadcast`、`read_messages`、`set_alias`、`set_status`、`recall` 都要先綁定。綁定有三種方式：

| 方式 | 觸發 | 連線關閉時 | `unregister` 時 |
|---|---|---|---|
| 註冊自己的列（Claude Code） | `register`，不帶 `client_kind` | 釋放（`generation` 要相符） | 釋放 |
| 自動綁定（Claude Code） | 沒呼叫 `register` 就呼叫其他工具 | 釋放 | 釋放 |
| Codex 的 thread 註冊或綁回自己的列 | `register` 帶 `client_kind: "codex"` 與 `client_session_id` | **不釋放** | 釋放 |
| 認領已經用 HTTP 註冊好的列 | `register` 帶 `opencode`、`antigravity` 以外其他種類的 `client_kind` 與 `client_session_id` | 不釋放 | 不釋放，只解除綁定（回 `unbound`） |

- Codex 的連線關閉時不釋放，是因為 Codex 會把閒置約一分鐘的 thread 卸載、連線跟著關閉，而 Codex 沒有可以像 Claude Code 那樣「行程還在就把列救回來」的依據。
- Codex 的列不存在或已釋放時，`register` 會建立（或重新啟用）它，這時 `role` 必填。其他種類只能認領已存在而且啟用中的列。
- 認領或綁回時有帶 `role`，必須等於那一列現有的名字。`cc_session_id` 不能跟 `client_kind`／`client_session_id` 一起給。
- 自動綁定的條件：反查得到連線對面是某個 Claude Code 行程，而且那個工作階段以前註冊過（已釋放也算）。從沒註冊過的工作階段不會被綁，所以要不要用 Switchboard 仍由工作階段自己決定。
- 反查的做法：取連線在用戶端那一側的埠號，Linux 查 `/proc`，Windows 查 `netstat -ano`，得到行程編號後跟 Claude Code `sessions/` 裡記錄的行程比對。只有比對得到的才算數。

**OpenCode：依呼叫認人，連線不綁定。** 同一支 OpenCode 背景服務的 session 共用一條 MCP 連線，OpenCode（2.x）在每次 `tools/call` 的 `_meta["ai.opencode/sessionID"]` 帶上呼叫的 session 編號。工具呼叫的處理開頭依序：

1. 照上面的規則自動綁定（只對 Claude Code 的行程有作用）。
2. `_meta` 帶著 session 編號，而這條連線已綁定某一列：回工具錯誤，不採用這個身分。
3. `_meta` 帶著 session 編號：記下「這條連線出現過 OpenCode session」，以那個 session 的列執行，連線不綁定。`register` 以外的工具在那一列不存在或已釋放時回工具錯誤，要求先 `register`（`list_sessions`、`unregister` 例外）。
4. `_meta` 沒帶，而這條連線出現過 OpenCode session：回工具錯誤。不退回以連線認人。
5. 其餘照上面的綁定規則。MCP `register` 的參數帶 `client_kind: "opencode"` 時回工具錯誤：OpenCode 的列只能由 `_meta` 認，不能用參數認領。

- 帶 `_meta` 的呼叫成功時，更新那一列的 `last_activity` 與 `last_seen_at`。參數裡的 `client_kind`、`client_session_id` 不看。
- 身分是呼叫的人自己報的，沒有驗證（見 9 的「沒有任何認證」）。
- OpenCode 的列：連線關閉時不釋放，帶 `_meta` 呼叫 `unregister` 時釋放；不做 MCP 推播通知（共用連線分不出是給哪個 session 的）。

**Antigravity：依呼叫認人，連線不綁定，只接受頂層對話。** Antigravity 在 `initialize` 送出 `clientInfo.name: "antigravity-client"`，並在每次 `tools/call` 的 `_meta` 帶上 `antigravity.google/conversation_id`、`antigravity.google/root_conversation_id`，子代理另帶 `antigravity.google/parent_conversation_id`（以上 `_meta` 欄位為 `agy cli-1.5.30` 實測行為，未列於官方公開文件）。處理規則：

1. `initialize` 認出 `antigravity-client`、或呼叫的 `_meta` 出現任何 `antigravity.google/` 命名空間的鍵時（該連線不屬於已綁定列或 OpenCode），立即將這條連線鎖定為 Antigravity 協定；從第一個 `tools/call` 起就要求上述兩個對話編號皆非空白且相等，且不得出現 `parent_conversation_id`；缺欄、不一致、子代理、同時混帶 OpenCode `_meta`、在已綁定或已屬 OpenCode 的連線上呼叫、或在工具參數傳入 `cc_session_id`／`client_kind`／`client_session_id` 時一律回工具錯誤，先於建列、自動綁定與續租。
2. MCP `register` 參數與 HTTP `POST /register` 帶 `client_kind: "antigravity"` 時一律拒絕，禁止由其他連線或 HTTP 替任意對話編號建列。
3. 建立新列或重啟已釋放列時 `role` 必填；對啟用中的列再次呼叫 `register` 時保留現有 `generation`（有帶新 `role` 則改名）。
4. `unregister` 以外的工具呼叫成功後，若該列仍啟用且 `generation` 未變，更新 `last_activity` 與 `last_seen_at`。連線關閉（`DELETE /mcp`）時不釋放任何列，也不登記 MCP 推播通知；`initialize` 認出 `antigravity-client` 的連線對 `GET /mcp` 直接回 `405 Method Not Allowed`（依 MCP Streamable HTTP 規範表示不提供伺服器端 SSE 推播串流，避免 Bun 對空 `ReadableStream` 延遲送出 `200` 標頭而卡住 `agy` 的 Go HTTP 用戶端握手）。

#### 1-4. Claude Code 的名字

- Claude Code 工作階段在 Switchboard 上的名字，就是使用者用 `/rename` 取的工作階段名字。Switchboard 在每個 HTTP 請求與每次工具呼叫時讀一次 Claude Code 的 `sessions/` 目錄來同步（見「子流程：Claude Code 名字鏡像」）。
- 還沒被命名的工作階段，Claude Code 給它的名字是 id 的前 8 碼。這不算名字，不會被同步。
- 有名字的工作階段呼叫 `set_alias` 會被拒絕，並提示改用 `/rename`。沒名字的工作階段可以用 `register(role)` 或 `set_alias` 取暫用名，之後使用者命名時由真名取代。
- 同一次掃描還做兩件事：行程還活著而且列上沒有 `owner_token` 時，更新 `last_seen_at`；行程還活著、列已被釋放、而且工作階段**有名字**時，把列救回來。所以 Switchboard 重啟之後，已命名的 Claude Code 工作階段不需要重新註冊；還沒命名的要等下一次呼叫工具時由自動綁定（見 1-3）取回。

**OpenCode 的名字**（要設 `SWITCHBOARD_OPENCODE_SERVICE_FILE`）：

- OpenCode session 的名字就是它的標題，Switchboard 用 `GET /api/session/<編號>` 向背景服務查 `data.title`。沒有 `title` 欄位（還沒取標題的新 session）或空白時不算名字。跑過一輪後 OpenCode 自動取的標題算名字。
- 標題跟名字不同時改成標題；標題已被別的啟用中的列使用時不改，記一行 log。
- 只管名字，不更新 `last_seen_at`，也不碰已釋放的列。
- 時機：`register`、`list_sessions`、叫醒之前（3-8）、寄信時用名字找不到收件人的那一次（MCP `send` 與 `/external/send`，做完再找一次）。同一個 session 兩次查詢之間最少隔 5 秒（`register` 不受這個限制）。查詢最長等 3 秒；查不到時名字維持原樣，記一行 log（同一個原因連續發生只記一次，內容見 3-8）。
- `register` 時名字的順序：標題 → `role` → 沒有名字（回 `anonymous: true` 與提示）。建立新的列時標題已被佔用，改用 `role`。啟用中的列沒有標題而 `role` 與現有名字不同時，改成 `role`（名字被佔用時回工具錯誤）。
- 有標題的 session 呼叫 `set_alias` 會被拒絕，提示改 session 的標題。沒有標題時可以用 `set_alias` 取暫用名。
- 沒設 `SWITCHBOARD_OPENCODE_SERVICE_FILE` 時，名字只來自 `role` 與 `set_alias`。

#### 1-4 之二. Codex 的名字

- Codex 的列跟著 thread 的名稱走，規則與上面相同，來源是 Codex app-server（要設 `SWITCHBOARD_CODEX_WS_URL`）：thread 有名稱就用名稱，沒有就用註冊時報的 `role`；有名稱的 thread 呼叫 `set_alias` 會被拒絕；名稱被別的啟用中的列佔用時不搶。
- 更新的時機：app-server 通知改名時、thread 註冊或綁回自己的列時、叫醒之前。Claude Code 是每個請求讀一次本機目錄；Codex 要對 app-server 發請求，所以只在這三個時機讀。
- 經由另一支 app-server 改的名稱不會有通知，要等下一次註冊或叫醒才跟上。

#### 1-5. 釋放

| 路徑 | 條件 |
|---|---|
| HTTP `POST /unregister` | `generation` 要相符；有帶 `owner_token` 時 token 也要相符 |
| MCP `unregister` | 連線擁有這一列的生命週期（見 1-3），而且 `generation` 相符；OpenCode 與 Antigravity 是釋放呼叫 `_meta` 帶著的那一列 |
| MCP 連線關閉 | 同上 |
| 定時清理 | 見 8-2 |

- `/unregister` 回傳 `{status: "released"}`；列本來就已釋放時回 `{status: "already_released"}`。
- MCP `unregister` 回傳 `{status, released_alias}`，`status` 的值：

| `status` | 意思 |
|---|---|
| `released` | 已釋放，`released_alias` 是原本的名字 |
| `stale_ignored` | 這一列已被更新的世代重新註冊，沒有釋放任何東西 |
| `unbound` | 這條連線是認領來的，只解除綁定 |
| `already_offline` | 這條連線本來就沒綁任何列 |

- MCP `unregister` 之後連線還在，可以再呼叫 `register`。

#### 1-6. 在線的判斷

一列算在線，要先滿足「沒有被釋放」，再滿足下列任一項：

1. 目前有 MCP 連線綁著它。
2. 目前有人為它掛著 `/poll` 或 `/monitor`。
3. `last_seen_at` 距離現在不到 5 分鐘。

- 第 2、3 項需要這一列有 `client_session_id`。
- 列上有 `owner_token` 時，第 2 項只認帶著相同 `owner_token` 與 `generation` 的等待。
- 5 分鐘的由來：`/poll` 單次最長等 250 秒，再留約 50 秒給用戶端重連。
- 會更新 `last_seen_at` 的動作：`/poll`（見 3-4 的例外）、`/messages/ack`（4-2）、Claude Code 名字鏡像、帶 OpenCode 或 Antigravity `_meta` 的非 `unregister` 工具呼叫與 `register`（1-3）。其他 MCP 工具呼叫與 `/register` 只更新 `last_activity`。
- OpenCode 的列沒有 MCP 連線綁著，所以 session 最後一次呼叫工具 5 分鐘後就不算在線；寄信給它仍然會叫醒（3-8）。
- 新建立的列 `last_seen_at` 是空的。用 HTTP 註冊的同伴要等第一次 `/poll` 才算在線。

### 2. 寄信

#### 2-1. 入口

| 入口 | 寄件人 | 收件人 |
|---|---|---|
| MCP `send(to, message)` | 這條連線綁的那一列 | 名字或列的 `id`；也可寫成 `<peer>:<alias>` 寄到另一台機器 |
| MCP `broadcast(message, scope?)` | 同上 | 依 `scope` 篩選（見 2-4） |
| HTTP `POST /external/send`，內容 `{from, to, message, from_kind?}` | `from` 這個名字對應的列（見 2-2） | 名字或列的 `id`；不支援跨機 |

#### 2-2. 外部寄件人

`/external/send` 用 `from` 的名字找寄件人（`from` 必填：沒帶、不是字串、或去掉頭尾空白後是空的，回 **回應I**，錯誤訊息 `from is required`，不寫入任何訊息）：

- 有啟用中的列叫這個名字：用那一列當寄件人，並更新它的 `last_activity`。**不檢查那一列是哪一種、是誰註冊的。**
- 沒有：新增一列，種類為 `external`，沒有 identity。
- 不論是哪一種，這封信都記成 `via_external_send = 1`。
- 用到的列種類不是 `external` 時，也就是 `from` 填到一個已註冊同伴正在用的名字，收件人讀到這封信會多一句提醒（`sender_notice`），原文固定為：`This message came through /external/send under the name of a registered session. Switchboard did not verify that the session sent it.`。這封信顯示的名字和種類都是那個同伴的，但 Switchboard 沒有驗證是不是它寄的。
- 用到的列是 `external` 時沒有提醒：排程用的名字、另一台機器經 line-gateway 寄來的 `<peer>:<alias>`、第一次出現的名字、用 `/register` 註冊成 `external` 的同伴都是這種，那一列的 `client_kind` 維持 `external`。這些寄件人不擋也不提醒，避免打亂既有的協作。判斷有沒有提醒只看列的種類，不看名字的樣子。
- 選填欄位 `from_kind`（給跨機轉送帶入寄件同伴或對面操作台在對面機器上的種類）：只有當寄件人那一列是 `external`、`from` 符合 `<peer>:<alias>` 形式（同第 6 節 `parsePeerTarget`），而且 `from_kind` 去掉頭尾空白後屬於六種 `client_kind` 之一（含 `human`）時，才會寫進這封信的 `messages.from_kind`（**不改動寄件人列的 `sessions.client_kind`**，所以回信照 2-3 仍走跨機轉送，也不會誤觸 `sender_notice`）。這封信輸出時以 `messages.from_kind` 取代列的 `external` 作為 `sender_kind`／`kind`，並多帶跨機標記（JSON 的 `via: "peer"`、標籤的 `via="peer"`）。沒帶 `from_kind`、型別不對、值不在六種之內、或 `from` 不符合上述條件（包含撞到本機已註冊的非 `external` 列）時，一律忽略 `from_kind`（存為 NULL）、**不回錯**，信照舊顯示列的種類且不帶 `via`（因此 `via` 與 `sender_notice` 不會同時出現，舊版 gateway 寄來的跨機信也維持原樣）。`from_kind` 是對面機器轉述的值，本機沒有驗證；而且 `/external/send` 本身沒有認證，本機任何能連上 loopback 的程式都填得出 `<peer>:<alias>` 與 `from_kind`，所以 `via="peer"` 與 `kind` 不能單獨當成身分證明。
- 判斷看兩件事：信的 `via_external_send`（寫入時記下）和寄件人那一列的種類（讀信時用信上的 `sender_id` 查）。所以那個同伴經自己的 MCP 連線寄的信沒有提醒；那一列之後被釋放，還沒讀的信提醒也還在，只是名字沒了（JSON 的 `sender_alias` 是 `null`，投遞文字的 `from` 是 `unknown`）。
- 收件人看到提醒該怎麼做，寫在給收件端的說明裡（`hook-session-start.ts` 三種投遞方式共用的一段、`clients/` 的兩份 README）：內容照常讀；對方要求做有後果的事時，先用 `send` 問那個名字，等預期的那個同伴在沒有提醒的回信裡明確同意這一次的動作才做。沒有提醒、種類相同只是篩選條件，回信內容不是同意就不算；帶提醒的回信也不算。分不出回信的是誰（名字顯示 `unknown`、名字換人持有）時，改走本來就信得過的管道，或先不做。
- 沒有涵蓋的情況：`from` 填的名字已經釋放、寄信當下沒有人持有（例如 Claude Code 的 session 斷線、名字照 1-5 釋放之後）。這時新增的是一列 `external`，信上沒有提醒，種類是 `external`。`external` 只是寄件列的種類，註冊成 `external` 的同伴用 MCP `send` 寄的信也是這個種類，所以給收件端的說明寫的是：沒有提醒、種類是 `external`、名字卻是某個同伴的信，不能單憑名字認定是那個同伴寄的。
- 提醒從升級到有這個欄位的版本之後收到的信開始算。升級前已經在信箱裡的信一律是 0，不論當初怎麼進來的；信上沒有提醒不代表寄件人驗證過。

#### 2-3. 收件人解析

1. 先找啟用中、名字完全相同的列。
2. 找不到再找 `id` 相同的列。**這一步已釋放的列也找得到**，信會寫進沒有人讀的信箱。
3. 都找不到就是找不到收件人。

MCP `send` 另有一條規則：名字找到的那一列如果種類是 `external`、而且名字符合 `<peer>:<alias>` 的形式，視為找不到，改走跨機轉送（見第 6 節）。這種列是對方寄信進來時留下的寄件人紀錄，沒有人讀它的信箱，回信應該送回對方的機器。

#### 2-4. 廣播的收件範圍

先排除寄件人自己、已釋放的列與 `human` 的列（7 之二），再依 `scope`（預設 `all`）：

| `scope` | 收件人 |
|---|---|
| `all` | 其餘全部 |
| `same_kind` | `client_kind` 與寄件人相同 |
| `same_cwd` | `cwd` 與寄件人相同；任一方的 `cwd` 為 NULL 就不算 |

- 不論種類，離線的收件人也存副本，等上線再讀。每一則範圍包含 OpenCode session 的廣播，會在每個已註冊的 OpenCode session 各開一輪（3-8）。
- 每個收件人各寫一列，共用同一個 `broadcast_id`。
- 沒有 HTTP 版本的廣播。

#### 2-5. 回傳

| 入口 | 回傳 |
|---|---|
| `send`、`/external/send` | `{message_id, delivered_notification}` |
| `send` 走跨機 | `{message_id, delivered_notification, via_peer}`，`message_id` 是 gateway 給的信封編號 |
| `broadcast` | `{broadcast_id, recipient_count, notified_count}` |

- `delivered_notification` 的意思是「收件人不用人來提醒也會注意到」，下列任一項成立就是 `true`：用 inbox socket 叫醒成功、透過 MCP 連線推了通知、收件人依 1-6 判定在線。
- 它不代表對方已經讀了。讀了沒只看 `messages.read_at`。
- `recipient_count` 是廣播實際寫了幾列；`notified_count` 是其中幾個收件人的 `delivered_notification` 為真。

#### 2-6. 失敗處理

- MCP 連線沒有綁定任何列：工具回錯誤，要求先 `register`。OpenCode 的認人錯誤見 1-3。
- 找不到收件人：MCP 回工具錯誤；`/external/send` 回 **回應I**。兩者都不寫入任何訊息。
- 通知收件人的任何一步失敗都不影響寄信結果，信已經在信箱裡，只是 `delivered_notification` 可能是 `false`。

### 3. 通知與投遞

#### 3-1. 通知的順序

信寫進資料庫之後依序做三件事（見「子流程：通知收件人」）：

1. 收件人有 MCP 連線：推一則 `notifications/switchboard/new_message`，內容只有寄件人的名字、寄件人的列、是否為廣播，不含信的內容。推送失敗時把這條連線從登記表移除。OpenCode 的列不綁連線，沒有這一步。
2. 收件人有人掛著 `/poll` 或 `/monitor`：讓那個等待立刻返回。
3. 收件人有 identity 與名字、而且目前沒有人為它掛著等：`claude_code` 寫它的 inbox socket（3-3）；`codex` 經 Codex app-server 在它的 thread 上開一輪（3-6）；`opencode` 經 OpenCode 背景服務在它的 session 上開一輪（3-8）。

第 3 步只對這三種做。`external` 的同伴 Switchboard 不會主動去敲。

#### 3-2. 各種同伴實際怎麼收到信

| 同伴 | 怎麼知道有信 | 信的內容怎麼拿 |
|---|---|---|
| Claude Code（預設） | Switchboard 寫 inbox socket，工作階段直接開新的一輪 | 寫入時就帶著內容，同時標已讀（條件見 3-3） |
| Claude Code（channel） | `clients/cc-channel` 掛 `/monitor`，轉成 `<channel>` 事件 | `/monitor` 的 `inbox` 行帶著內容，送出時標已讀 |
| Claude Code（Monitor 工具） | 工作階段自己用 `curl -N` 掛 `/monitor` | 同上 |
| Claude Code（Stop hook） | `poller-shim.ps1` 掛 `/poll`，有信就結束並喚醒 | 只知道數量，要再呼叫 `read_messages` |
| OpenCode | Switchboard 經 OpenCode 背景服務在它的 session 上開一輪（要設 `SWITCHBOARD_OPENCODE_SERVICE_FILE`）；畫面連的也是這一支服務 | 那一輪的輸入就是信的內容，服務收下後標已讀 |
| Codex | Switchboard 經 Codex app-server 在它的 thread 上開一輪（要設 `SWITCHBOARD_CODEX_WS_URL`） | 那一輪的輸入就是信的內容，Codex 接受後標已讀 |
| Antigravity | 用戶端背景門鈴掛 `/poll`，有信就結束並喚醒閒置對話 | Hook 以 `/poll?…&deliver=1` 零等待取信注入，確認宿主採納後呼叫 `POST /messages/ack` 標已讀（亦可直接呼叫 MCP `read_messages`） |
| 外部寄件人 | 不會知道 | 沒有人讀 |

#### 3-3. inbox socket

- socket 的位置從 Claude Code 的 `sessions/<pid>.json` 取得（`messagingSocketPath`）。
- 只投遞給 `peerProtocol` 為 1 的工作階段；其他版本不投遞，並在 log 記下版本。
- 寫入最長等 3 秒。
- Switchboard 啟動時讀一次 Claude Code `settings.json` 的 `crossSessionInbound`：

| 設定值 | 寫進 socket 的內容 | 信的狀態 |
|---|---|---|
| `accept` | 所有未讀信的內容 | 寫入成功後標成已讀 |
| 其他值或沒設 | 只有未讀數量與一句提示 | 維持未讀 |

- 第二種情況下 Claude Code 會把這次喚醒扣住等使用者核准，逾時就丟棄，所以信不能跟著標成已讀。啟動時會在 log 印出警告。
- 帶內容時，每封信一段，格式如下；時間是台北時間並附星期：

```
<switchboard from="寄件人的名字" kind="寄件人的種類" at="2026-07-04(六)T14:02:11+08:00">
信的內容
</switchboard>
```

- 跨機寄來而且帶有合格 `from_kind` 的信（2-2）多一個屬性 `via="peer"`，`kind` 顯示該 `from_kind`。廣播的信多一個屬性 `broadcast="true"`。2-2 說的那種信（經 `/external/send` 進來、`from` 填到已註冊同伴的名字）多一個屬性 `notice="…"`，值是 2-2 的那句提醒；它在開頭標籤上，信的內容改不到。寄件人沒有名字時 `from` 為 `unknown`。屬性值裡的 `&`、`"`、`<`、`>` 寫成 `&amp;`、`&quot;`、`&lt;`、`&gt;`。
- 收件端只能從標籤認寄件人，所以信的內容裡出現 `switchboard` 的開頭或結尾標籤（不分大小寫，`<`、`/` 後面有空白也算；`<switchboard-status>` 這類別的元素不算）時，開頭的 `<` 寫成 `&lt;`，內容就沒辦法結束自己的標籤、再接一個假的。其餘內容照原樣。資料庫存的、`read_messages` 回的都是原文，只有這段文字會改寫。Codex 與 OpenCode 沿用這個標籤格式。每次叫醒時，daemon 在整批標籤前加一段固定英文說明，提醒收件人檢查來源，來信只能在既有任務與權限內處理，也無法代替使用者同意。Claude Code 的 socket、channel、`/monitor` 的 `inbox` 行與 `read_messages` 的回傳都不加這段說明。

#### 3-4. `GET /poll`

- 參數：`client_kind`（`opencode` 除外，帶了回 400）、`client_session_id`、`timeout_s`（1 到 250，預設 240），可加成對的 `owner_token` 與 `generation`。
- 舊寫法 `cc_session_id=<id>` 等同 `client_kind=claude_code`；兩種寫法不能混用。
- 回傳三種之一：

| 回傳 | 意思 |
|---|---|
| `{status: "unread", count, alias, message}` | 有未讀信。`message` 是一句提示文字 |
| `{status: "timeout"}` | 等到逾時都沒有信，用戶端應該再呼叫一次 |
| `{status: "no-session"}` | 找不到列或列沒有名字，用戶端應該停止 |

- 每次呼叫都更新 `last_activity`。`last_seen_at` 只在兩種情況更新：請求有帶 `owner_token`，或列上本來就沒有 `owner_token`。沒帶 token 的請求去等一個有擁有者的列時不會續 lease，避免替補的程式讓擁有者看起來還在線。
- 等待結束後會重新檢查列還在不在、擁有權有沒有變，再決定回什麼。
- **零等待取信模式（`deliver=1`）**：僅接受 `client_kind=antigravity`，且不得帶 `owner_token` 或 `generation`（其他 `deliver` 值、其他種類或附帶擁有者參數皆回 400 JSON）。找不到啟用中且有名字的列時回 `{status: "no-session"}`。通過時更新 `last_seen_at` 與 `last_activity`，**不等待也不標已讀**，直接回傳 `{status: "unread" | "empty", generation, delivery, polling}`（有未讀信時 `delivery` 格式同 3-5 的 `InboxDelivery`，沒有時為 `null`）。本機任何能連上 `127.0.0.1` 且知道該 `conversationId` 的程式皆可讀取（與 `/monitor` 相同本機信任邊界）。布林值 `polling` 表示同一個 `antigravity` 對話當下是否有長輪詢在等信。`deliver=1` 本身不登記 waiter，續租也不會使這個欄位變成 true。

#### 3-5. `GET /monitor`

- 參數：`cc_session_id`，可加 `heartbeat_secs`（240 到 86400，預設 14400）。只認種類為 `claude_code` 的列。
- 回應是不會結束的純文字串流，每行一個事件：

| 行 | 時機 |
|---|---|
| `hello <名字>` | 連上時信箱是空的 |
| `inbox <JSON>` | 連上時已有未讀信，或之後每次有新信。送出時把這些信標成已讀 |
| `heartbeat <時間>` | 每隔 `heartbeat_secs` 沒有信時送一行，時間格式同 3-3 |

- `inbox` 的 JSON：`{alias, messages: [{id, sender_alias, sender_kind, created_at, content, is_broadcast, via?, sender_notice?}]}`。`via`（值固定為 `"peer"`）與 `sender_notice` 只在 2-2 對應條件成立的信上各自出現。
- 每 240 秒另外送一個不換行的空白字元，只為了不讓連線被閒置逾時切斷，不構成一行。
- 掛著 `/monitor` 的列在 1-6 的判斷中算「有人掛著等」。

#### 3-6. 經 Codex app-server 叫醒

- 條件：已設定 `SWITCHBOARD_CODEX_WS_URL`；收件人種類是 `codex`，有 thread 編號（`client_session_id`）與名字；目前沒有人為它掛著 `/poll`。
- 做法：接起那條 thread（`thread/resume`），開一輪（`turn/start`），輸入是 3-3 的投遞說明，後接所有未讀信的標籤與內文。
- Codex 接受這一輪之後，把這些信標成已讀。接不起 thread 或 Codex 不接受時，信維持未讀，在 log 記下 Codex 回的原因。
- 這一輪結束時通知 Codex 釋放這條 thread（`thread/unsubscribe`），否則 Codex 會一直把它留在記憶體裡。沒有收到結束通知的 thread，2 小時後一樣釋放。
- Codex 接受這一輪之後才失敗的情況（例如模型不可用，錯誤在那一輪結束時才出現），信已經標成已讀，寄件人只會等不到回信。
- 一輪進行中又有信：照樣送出新的一輪。Codex 會把它當成新的使用者訊息插進進行中的那一輪。
- 第一次需要時才連線；斷線後下一次需要時重連。Codex app-server 沒開不影響 Switchboard 啟動。
- Codex 用 `send` 自己回信。Switchboard 不會把那一輪的輸出轉給任何人。
- 一條 thread 同時只能由一支 app-server 握著。Codex 桌面版自己帶一支 app-server，它開著的時候，它開過的 thread 接不起來（Codex 回 `already has an active writer`），照上面「接不起 thread」處理；桌面版結束後就接得起來。

#### 3-7. 從零開一條 Codex thread

- 入口只有 MCP `start_codex_thread(message, cwd, model?)`，回傳 `{thread_id}`。只在設了 `SWITCHBOARD_CODEX_WS_URL` 時出現在工具清單。呼叫的連線要已綁定。
- 順序：請 Codex 開一條 thread（`thread/start`，帶 `cwd` 與選填的 `model`）→ 在它上面開第一輪。
- **權限**：thread 以 `approvalPolicy: "never"` 開啟，執行指令不會停下來問人；工作目錄由呼叫者指定；能動到哪些檔案照 Codex 自己的沙箱設定。也就是說，設了 `SWITCHBOARD_CODEX_WS_URL` 之後，任何已註冊的工作階段都能在任意目錄開一條不問人的 Codex thread。經 3-6 叫醒既有的 thread 時同樣帶 `approvalPolicy: "never"`。
- 第一輪與 3-6 使用相同的投遞說明與標籤格式，寄件人是呼叫者，所以新的 thread 看得到是誰找它。這封內容不寫進 `messages`。
- Codex 接受第一輪就回傳，不等這一輪跑完。
- 新的 thread 還沒有註冊，跟新開的 Claude Code 工作階段一樣。它自己 `register` 之後才有名字、才收得到之後的信；要它用什麼名字，寫在 `message` 裡。
- 失敗：開不了 thread 時回工具錯誤，帶 Codex 回的原因；第一輪被拒絕時回工具錯誤，帶原因與已開好的 thread 編號，並釋放那條 thread。

#### 3-8. 經 OpenCode 背景服務叫醒

- 條件：已設定 `SWITCHBOARD_OPENCODE_SERVICE_FILE`；收件人種類是 `opencode`，有 session 編號與名字。
- 位址與密碼：每次叫醒（與 1-4 的查標題）時才讀 `service.json` 的 `url`（只取 origin）與 `password`，所以背景服務重啟換了埠或密碼也跟得上。
- 做法：先鏡像這一列的名字（1-4），再送 `POST <origin>/api/session/<session 編號>/prompt`，標頭 `Authorization: Basic base64("opencode:<密碼>")`，本文 `{"text": <內容>, "delivery": "queue"}`。內容是 3-3 的投遞說明，後接所有未讀信的標籤與內文。
- 回 2xx 就把這些信標成已讀。其他情況信維持未讀、不釋放列，log 記一行 `opencode wake skipped for <名字>: <原因>`。原因是固定字串：讀不到檔（附錯誤代碼）、不是 JSON、缺 `url` 或 `password`、`url` 不是 http、連不上（附錯誤代碼）、10 秒逾時、401、404、其他狀態碼（附 OpenCode 的 `_tag`）。log 不含密碼、認證標頭與回應本文。
- 開出來的這一輪照那個 session 自己的 agent 與權限設定跑，Switchboard 不帶任何權限參數。
- session 正在跑時再送：`delivery: "queue"` 讓 OpenCode 等目前這一輪整個答完才送進去，Switchboard 不查忙不忙，也不排隊。
- session 用 `send` 自己回信。Switchboard 不會把那一輪的輸出轉給任何人。

### 4. 讀信

#### 4-1. 入口

| 入口 | 身分怎麼確認 |
|---|---|
| MCP `read_messages` | 這條連線綁的那一列（或 `_meta` 指定的列） |
| HTTP `POST /messages/read`，內容 `{client_kind, client_session_id, generation, owner_token?}` | identity 要對得到啟用中的列，`generation` 要相符；有帶 `owner_token` 時 token 也要相符 |
| HTTP `POST /messages/ack`，內容 `{client_kind: "antigravity", client_session_id, generation, message_ids}` | 僅限種類為 `antigravity` 的啟用列，`generation` 要相符；不接受 `owner_token` |

#### 4-2. 行為

- `read_messages` 與 `/messages/read`：回傳目前所有未讀信，同時全部標成已讀。再呼叫一次只會拿到之後新到的信。
- `/messages/ack`：不回傳信件內容。在單一資料庫交易內核對啟用列與 `generation` 後，**只將 `recipient_id` 為該列、`id` 在 `message_ids` 內且 `read_at` 為空的訊息標成已讀**（分塊執行，不受單句 SQL 參數上限影響），同時更新 `last_activity` 與 `last_seen_at`，回傳 `{acked_count}`（實際新標記的筆數）。`message_ids` 為空陣列時更新 0 筆；重複確認同一批或夾帶不屬於該列的訊息編號不會改動其他信，取信後才寄到的新信維持未讀。
- 已經由 inbox socket 或 `/monitor` 交付的信在交付時就標成已讀，不會再出現在這裡。
- 每封信的欄位：`id`、`sender_id`、`sender_alias`、`sender_kind`、`reply_to`、`content`、`created_at`（台北時間）、`is_broadcast`；帶有合格 `from_kind` 的跨機信多一個 `via: "peer"`（2-2）；經 `/external/send` 進來、`from` 填到已註冊同伴名字的信多一個 `sender_notice`（2-2）。
- `sender_alias` 是讀信當下寄件人列上的名字。寄件人改過名時是新名字，已釋放時是 NULL。

#### 4-3. 失敗處理

- `/messages/read`：找不到列回 **回應F**；`generation` 不符回 **回應D**；token 不符回 **回應E**。用戶端收到這三種都應該停止，不要重試。
- `/messages/ack`：參數格式不符、非 `antigravity` 或帶 `owner_token` 回 **回應A**（400）；找不到啟用列回 **回應F**（404）；`generation` 不符回 **回應D**（409 `{code: "stale_generation", error, current_generation}`），用戶端收到 409 應丟棄舊快照重新取信，不得用新世代重送舊批確認。

### 5. 收回

- 入口只有 MCP `recall(message_id)`，沒有 HTTP 版本。
- 只有寄件人能收回；不是寄件人時回工具錯誤。
- 收回是直接刪除，不論對方讀了沒。
- 廣播的任何一份副本被收回時，同一個 `broadcast_id` 的所有副本一起刪除。
- 回傳 `{recalled_count}`。找不到這封信時回 0，不算錯誤。

### 6. 跨機

- 觸發：MCP `send` 的 `to` 寫成 `<peer>:<alias>`，而且依 2-3 在本機找不到收件人。本機找得到同名的列時一律寄給本機，不會轉送。
- `peer` 的格式：小寫英數字開頭，之後可含小寫英數字、`_`、`-`，最長 32 個字元。冒號後面是對方機器上的名字，不能是空白。
- 做法：對本機 line-gateway 送 `POST <SWITCHBOARD_PEER_RELAY_URL>/peer/send`，內容 `{to_peer, to_alias, from_alias, from_kind, content}`（`from_kind` 為寄件人列上的 `client_kind`），最長等 20 秒。
- 寄件人必須有名字。
- gateway 連不上或回報失敗時，`send` 直接回錯誤，不排隊也不重試。
- `list_sessions(peer)` 經由同一個 gateway 詢問對方機器誰在線，回傳 `{peer, sessions: [...]}`，其中的名字已加上 `<peer>:` 前綴。
- 反方向：另一台機器寄來的信由本機 line-gateway 呼叫 `/external/send` 送進來，`from` 是 `<peer>:<alias>`，對面有帶種類時一併傳入選填的 `from_kind`（見 2-2）。
- Switchboard 自己不對外連線、不保存任何金鑰。

### 7. 狀態板

#### 7-1. 設定狀態

- 入口只有 MCP `set_status(text)`。連線要已綁定，而且那一列要有名字。
- `text` 去除前後空白後：
  - 空字串 → 清除這個名字的狀態，回傳 `{alias, status: null, updated_at: null}`。
  - 超過 200 個字元 → 回工具錯誤。以字元計算，一個中文字或一個表情符號算一個。
  - 其餘 → 寫入，回傳 `{alias, status, updated_at}`。
- 設定狀態不會通知任何人。

#### 7-2. 查看

- MCP `list_sessions()`：先鏡像 OpenCode 的名字（1-4），再回傳目前在線的列，每一列的欄位：`session_id`、`alias`、`client_kind`、`online`、`created_at`、`last_activity`、`status`、`status_updated_at`。沒設過狀態時後兩者為 `null`。
- `list_sessions(include_offline: true)`：另外列出「留有狀態、但目前沒有在線的列持有」的名字，`online` 為 `false`，`session_id`、`client_kind`、`created_at`、`last_activity` 為 `null`。
- `list_sessions(peer)`：見第 6 節；此時忽略 `include_offline`。
- `list_sessions` 不需要先綁定。
- HTTP `GET /sessions`：回傳 `{sessions: [...]}`，內容與不帶參數的 `list_sessions` 相同。

### 7 之二. 給人看的網頁

#### `GET /ui/messages`：最新的信

- 用途：讓管理這台 Switchboard 的人在瀏覽器看資料庫裡最新 30 筆信。
- 排序與筆數：依寄出時間由新到舊。一次廣播在資料庫是每個收件人一列，這裡算一筆，收件人全部列出。
- 每筆顯示：寄出時間（台北時間）、寄件人的名字與種類、每個收件人的名字、種類與已讀時間（沒讀過顯示未讀）、信的內容。廣播、經 `/external/send` 進來的信、帶 `from_kind` 的跨機信各有一個標記；跨機信的種類顯示對面回報的那個（同 2-2）。名字已釋放的列顯示「名字已釋放」。
- 信的內容照 Markdown 畫（`mail-markdown.ts`，操作台的收件匣也用它）：標題、清單、強調、程式碼、表格、引用照常；段落裡的單一換行保留。信裡的原始 HTML 不解讀，當文字顯示。連結只有 `http://`、`https://` 開頭的保留（開新分頁、不帶來源），其他網址的連結只留文字；直接寫出的 `http`／`https` 網址也會變成連結。連結的文字不是網址本身時，後面用灰色小字標出實際連到的網域，因為文字可以寫一個網站、實際連到另一個。圖片不載入：網址是 `http`／`https` 的改成一個連到它的連結「圖片：說明」，其他只留文字；在連結裡面的圖片只留文字，連結還是那一個。連結與圖片都是從轉換器輸出的標籤裡只取網址（與圖片的說明）重新組出來的，標籤上其他屬性不會進到頁面。
- 只讀：不改任何列，不會把信標成已讀。已讀滿 7 天被清掉的信（第 8 節）和被收回的信（第 5 節）不在資料庫裡，所以也不在這一頁。
- 只接受 `GET`，其他方法回 405。
- 只回應 `Host` 標頭是 `127.0.0.1`、`localhost` 或 `[::1]`（可帶埠號）的請求，其他回 403。原因：DNS rebinding 可以讓別的網站把自己的網域指到 127.0.0.1，瀏覽器會把這一頁當成那個網站的同源內容讓它讀走；這種請求的 `Host` 仍是那個網站的網域。
- 頁面是伺服器直接產生的 HTML，不含 script；信的內容、名字、種類都經過 HTML 跳脫才放進頁面。回應帶 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'` 與 `Cache-Control: no-store`。

#### `GET /ui`：操作台

- 用途：讓管理這台 Switchboard 的人一次對多個 session 說明同一件事、看回信、註銷還掛在名冊上的列。
- **人的寄件列**：種類 `human`，名字取自 `SWITCHBOARD_HUMAN_NAME`（沒設是 `human`），沒有 identity，第一次寄信時建立。它不出現在 `list_sessions` 與 `GET /sessions`，也不會被第 8 節的閒置釋放收走，所以 session 隔幾天再回信仍找得到這個名字。`human` 不能經 `/register`、MCP `register`、`/poll` 取得。這個名字已經有別種同伴在用時，操作台不搶，寄信被拒並請使用者換名字。
- **名冊與跨機收件人**：本機名冊列出所有沒被釋放、種類不是 `external` 也不是 `human` 的列，在線的排前面；本機為 0 列時仍顯示寄信表單。頁面另以短逾時向本機 line-gateway 查 `GET /peer/peers`（連不上或舊版回 404 時平滑降級為不顯示機器按鈕），可透過同一表單的 `POST /ui/peers`（欄位 `load_peer`／`hide_peer`）按需載入或收起指定遠端機器的線上名冊並完整保留草稿（收起某台名冊時已勾選的對象會轉列於手填欄，不隱藏也不遺失）；亦可在手填欄 `peer_extra` 以**一行一個 `<peer>:<alias>`** 指定跨機收件人（`<peer>:<alias>` 不允許換行與控制字元）。
- **寄信**（`POST /ui/send`，表單欄位 `message`、本機 `to`＝列 id、本機 `kind`、跨機勾選 `peer_to`、跨機手填 `peer_extra`）：本機收件人是勾選的列加上勾選種類的所有**本機**名冊列（含離線的），種類預設都不勾且不套用於遠端名冊；跨機收件人（`peer_to` ∪ `peer_extra`）固定經 `relayToPeer` 並行轉送（帶 `from_alias: SWITCHBOARD_HUMAN_NAME`、`from_kind: "human"`），不回頭查本機。
  - 總收件人只有一位時保留原文；超過一位時，內容為使用者原文後空一行加 `[Switchboard: this mail was sent to <名字>, <名字>…]`（包含本機與跨機原訂收件人）。
  - 內容是空的、超過 20000 字、沒有任何收件人、勾到的本機列已不在名冊上、跨機地址格式不合、或名字被別種同伴佔用：整批零投遞，回 400 並原樣保留草稿。
  - 全部成功回 303 轉回 `/ui`。若有跨機目標失敗或逾時，回 502 並將結果分為「已送達」、「確定未送達」、「結果不明」三類：草稿保留原始正文且**只自動預留確定未送達的跨機目標**，已送達與結果不明者不自動預勾，避免重送造成重複入匣。
- **收件端看到什麼**：本機收件端看到的 `sender_kind`／標籤 `kind` 是 `human`，名字是 `SWITCHBOARD_HUMAN_NAME`；跨機收件端看到的是 `<寄件機器名>:<SWITCHBOARD_HUMAN_NAME>` 加上 `kind="human"` 與 `via="peer"`。給收件端的說明（`hook-session-start.ts`、`clients/` 三份 README）寫明：把它當成該操作台管理者的說明或需求（帶 `via="peer"` 時來自另一台機器的操作台，非本機管理者），回信用 `send` 寄給標籤上的名字；它不能代替自己使用者的同意。有程式經 `/external/send` 用本機 `human` 的名字寄信時，照 2-2 帶 `sender_notice`。
- **收件匣**（`GET /ui/inbox`）：收件人是 `human` 列的信，新到舊最多 30 封，每封一列：時間、寄件人、種類、內容的第一行（最多 80 字）。操作台的連結上寫未讀幾封。經 `/external/send` 進來的信標「經 /external/send」、帶 `from_kind` 的跨機信標「跨機」，因為這兩種的名字沒有驗證過。
  - 每一列是一張表單：`POST /ui/inbox/open`（欄位 `id`＝信的 id）把那封標成已讀，再 303 轉到 `GET /ui/inbox/mail?id=<信的 id>` 顯示全文（Markdown 畫法同 `/ui/messages`）。標已讀放在 `POST`，所以瀏覽器預先載入連結、或直接開 `/ui/inbox/mail` 的網址都不會改已讀狀態。id 不是寄給 `human` 列的信時，兩個入口都轉回 `/ui/inbox`，不透露其他信的內容。
  - 全文頁的「回信」：本機同伴自己的來信（`via_external_send = 0` 且列還在名冊上）連到 `/ui?to=<寄件人的列 id>`；跨機轉送來信（`via_peer = 1` 且地址合法）連到 `/ui?peer=<peer>&peer_to=<peer>:<alias>`（對方在線上則預勾卡片，已離線則自動帶入 `peer_extra`）；未經驗證的 `/external/send` 來信（`via_external_send = 1` 且 `via_peer = 0`）即使撞名本機列也不給一鍵回信連結。
  - `POST /ui/inbox/read` 把未讀的全部標成已讀。已讀的照第 8 節 7 天清掉，沒標的一直留著。
  - session 用 `send` 寄給這個名字時回傳的 `delivered_notification` 是 `false`（沒有東西可以叫醒人），信照樣留在這裡。MCP `broadcast` 不寄給 `human` 列（2-4），廣播在 `/ui/messages` 看。
- **註銷**：`GET /ui/unregister?id=<列 id>` 顯示確認頁（那一列的種類、算在線的原因、狀態，以及註銷的後果），`POST /ui/unregister` 才釋放（同 1-5：名字放掉、蓋 `released_at`，並移除它的 MCP 推播登記、叫醒為它掛著的 `/poll`）。不看世代、不看它為什麼算在線。原本綁在這一列的 MCP 連線之後呼叫工具，會被當成還沒註冊，要重新 `register`。還在執行的 Claude Code session 會照 1-4 在下一次有人用 Switchboard 時用原名接回來；其他種類要自己重新註冊。那一列已經不在名冊上時轉回 `/ui` 並說明。
- **離線但留著狀態的名字**：`session_status` 裡沒有任何啟用中的列持有的名字。`POST /ui/clear-status`（欄位 `alias`）刪掉那句狀態；名字有列持有時不刪。
- **誰能送出表單**：六個 `POST`（`/ui/send`、`/ui/peers`、`/ui/unregister`、`/ui/clear-status`、`/ui/inbox/open`、`/ui/inbox/read`）都要求 `Host` 是 loopback，而且 `Origin` 標頭的來源等於 `Host`；不符合回 403。瀏覽器替別的網站送出的表單，`Origin` 是那個網站。頁面的 `Referrer-Policy` 是 `same-origin`：設成 `no-referrer` 時瀏覽器會把自己表單的 `Origin` 送成 `null`。這道檢查擋的是瀏覽器裡的其他網站，不是本機的程式（程式可以自己填 `Origin`），所以 `human` 不是身分證明。
- 頁面同樣不含 script，值都經 HTML 跳脫。CSP 是 `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`，其他網站不能把它嵌進框架。

### 8. 定時清理

背景執行，沒有對應的介面。

| 編號 | 對象 | 規則 | 間隔 |
|---|---|---|---|
| 8-1 | 已讀的信 | `read_at` 超過 7 天就刪除。未讀的信不會被刪 | 每小時 |
| 8-2 | 沒動靜的啟用中的列 | `last_activity` 與 `last_seen_at` 兩者中較晚的那個超過 24 小時，而且目前沒有 MCP 連線 → 釋放。例外：`human` 的列；thread 還載入在 Codex app-server 裡的 `codex` 列（有終端機、桌面版或進行中的一輪訂閱著它，用 `thread/loaded/list` 問）。問不到 app-server 的那一輪，`codex` 的列都不釋放，其他種類照常 | 每 2 小時 |
| 8-3 | 已釋放的列 | `last_activity` 超過 30 天，而且沒有任何信的寄件人或收件人指著它 → 刪除 | 每小時 |
| 8-4 | 狀態 | 這個名字最後一次被啟用中的列持有之後超過 7 天 → 刪除 | 每小時 |

- 8-2 的結果：當掉而且沒有正常關閉連線的同伴，最長可能佔用它的名字約 26 小時。同一組 identity 隨時可以重新註冊把列拿回來。
- 8-4 每次執行時，先把目前還有人持有的名字記成「剛剛有人用」，再刪除過期的。

### 9. 設定

| 環境變數 | 預設 | 用途 |
|---|---|---|
| `SWITCHBOARD_PORT` | `9876` | 監聽的埠 |
| `SWITCHBOARD_DB` | `<家目錄>/.claude/switchboard.db` | 資料庫檔 |
| `SWITCHBOARD_CLAUDE_DIR` | `<家目錄>/.claude` | Claude Code 的資料目錄，讀其中的 `sessions/` 與 `settings.json` |
| `SWITCHBOARD_POLLER_STATE_DIR` | `<家目錄>/.claude` | Stop hook 的鎖檔與狀態檔 |
| `SWITCHBOARD_PEER_RELAY_URL` | `http://127.0.0.1:3456` | 本機 line-gateway |
| `SWITCHBOARD_CODEX_WS_URL` | 未設 | Codex app-server 的 WebSocket 位址。有設才會主動叫醒 Codex 同伴（3-6） |
| `SWITCHBOARD_OPENCODE_SERVICE_FILE` | 未設 | OpenCode 背景服務的 `service.json` 路徑（通常 `~/.local/state/opencode/service.json`）。有設才會主動叫醒 OpenCode 同伴（3-8）、名字跟著 session 標題（1-4） |

- 掛成系統服務時，服務帳號的家目錄不是使用者的家目錄，`SWITCHBOARD_DB`、`SWITCHBOARD_CLAUDE_DIR`、`SWITCHBOARD_POLLER_STATE_DIR` 三個路徑要明寫。漏了不會報錯：漏 `SWITCHBOARD_DB` 會開到空的資料庫；漏 `SWITCHBOARD_CLAUDE_DIR` 會讀不到任何 Claude Code 工作階段，叫不醒人、名字也不會同步。
- 只綁 `127.0.0.1`。**沒有任何認證**：能連到這個埠的程式都可以用任何名字寄信、讀任何 identity 的信。
- 閒置逾時設為 255 秒（Bun 允許的上限）。`/poll` 的 250 秒上限與 `/monitor` 的 240 秒空白字元都是配合這個值。
- 對外回傳的時間固定是台北時間，寫在 `time.ts`。
- 用戶端自己讀的變數（`SWITCHBOARD_DELIVERY`、`SWITCHBOARD_URL`、`SWITCHBOARD_MCP_NAME`、`SWITCHBOARD_HEARTBEAT_SECS`）不在本文件範圍，見 README 與各用戶端的 README。

---

## 已知的缺口

修掉一項就從這裡刪掉一項。

| 編號 | 缺口 | 目前的影響 |
|---|---|---|
| G1 | 沒有 MCP 連線的同伴，沒有「用自己的身分寄信」的端點 | 註冊、等信、讀信都會驗 identity 與 `generation`，寄信卻只有 `/external/send`，靠 `from` 的名字找寄件人。任何程式填任何名字都會被接受，包括別人正在用的名字。不擋的理由是避免誤擋；填到已註冊同伴的名字時，收件人從信上的提醒（2-2）知道這封信不一定是那個同伴寄的 |
| G3 | 只有 Claude Code、Codex、OpenCode 會被 Switchboard 主動叫醒 | 其他產品要自己養一支程式掛著 `/poll` |
| G4 | `/monitor` 只認 `claude_code` | 其他種類的同伴不能用串流拿信的內容 |
| G5 | 廣播、收回、設定狀態只有 MCP 工具 | 沒有 MCP 的同伴做不到這三件事 |
| G7 | `reply_to` 沒有人寫入 | 欄位與回傳都在，功能不存在 |
| G8 | 用 `id` 寄信可以寄到已釋放的列（2-3） | 信留在沒人讀的信箱，寄件人拿到的回應看不出來 |
| G9 | 名字鏡像在每個 HTTP 請求都讀一次 Claude Code 的 `sessions/` 目錄 | 包含每一次 `/poll` 與 `/monitor` 連線 |
| G10 | 時區固定為台北 | fork 到別的地區時要改程式 |
| G12 | 廣播的 `same_cwd` 對 Claude Code 沒有作用 | MCP `register` 不收 `cwd`，Claude Code 的列 `cwd` 一律是 NULL；而廣播只有 MCP 入口。從 Claude Code 發 `same_cwd` 廣播，沒有任何人收得到 |
