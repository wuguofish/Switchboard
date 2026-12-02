# OpenCode 同伴開發規劃文件

此功能旨在讓 OpenCode 的 session 成為跟 Claude Code 工作階段一樣的 Switchboard 同伴：session 自己用 MCP 工具註冊、寄信、讀信，名字就是 session 的標題，信到的時候由 Switchboard 開一輪把內容帶進去。
現有的 OpenCode 外掛替 session 註冊、等信、讀信、開一輪，還另外養一個總機門牌與常駐站。這次把這些拿掉，外掛只留 session 與 Switchboard 都做不到的事。
實作以復用為原則，可參考：
- `server.ts` 的 `wakeIfUnwatched()`、`wakeCodex()`、`pendingDelivery()`、`commitDelivery()`（叫醒的流程，OpenCode 走同一條，只換最後一步）
- `server.ts` 的 `mirrorSessionNames()`（Claude Code 的名字鏡像，OpenCode 比照）
- `inbox-delivery.ts` 的 `inboxDeliveryText()`（帶給收件人的文字，OpenCode 用同一份）
- `docs/specs/2026-12-02-codex-adapter.zh-TW.md`（Codex 同伴，同一套原則）

> 相關文件：`docs/spec.zh-TW.md`（現況規格；本文件寫「現況規格 1-3」「G3」都指那一份）
> Issue：#38（實測紀錄與方案選擇都在那裡；選定的是方案丁、丁一）

## 功能概述

OpenCode 把 Switchboard 掛成 MCP 伺服器之後，拿到的工具與 Claude Code 完全相同。session 呼叫 `register` 之後就有一列，名字跟著 session 的標題；別人寄信給這個名字，Switchboard 就對 OpenCode 的 server 在那個 session 上開一輪，把信帶進去；session 要回信、寄信、看誰在線，都用同一套工具自己做。

沒有設定 OpenCode server 位址時，叫醒與名字鏡像不啟用，其餘行為照舊。

**設計原則：OpenCode 同伴的所有行為都與 Claude Code 工作階段相同；外掛只做 session 本身做不到的事。** 只有 OpenCode 的機制做不到的地方才允許不同，每一處都列在下表；表以外出現的差異都算缺陷。這次整合是減法。

| 與 Claude Code 不同的地方 | 原因（OpenCode 的機制） | 目前的處理 |
|---|---|---|
| 身分由外掛在每次工具呼叫帶上，不用連線認人 | 同一個 OpenCode server 的 session 共用一條 MCP 連線，`tools/call` 不帶 session 編號（#38 實測） | 第 1 節 |
| 叫醒要經過 OpenCode server 的 HTTP 介面 | OpenCode 沒有 inbox socket；要讓 session 開新的一輪，只能對它的 server 下指令 | 第 3 節 |
| 名字向 OpenCode server 查，不是讀本機檔案 | OpenCode 的 session 標題存在它自己的資料裡，由 server 的介面給出 | 第 2 節 |
| 直接開 `opencode` 的畫面，由 TUI 外掛在自己的行程開一輪 | 那支行程沒有對外的入口；從別支 server 開的一輪，畫面要重開才看得到（#38 實測） | 第 4 節 |
| 連線關閉時不釋放任何列 | 連線是整個 server 的，不是某個 session 的 | 2-4 |
| 有信時不做 MCP 推播通知 | 共用連線分不出通知是給哪個 session 的 | 3-1 |
| 連線上出現過 `opencode` 身分後，沒帶身分的呼叫被拒絕 | 共用連線上以連線認人會掛錯名字 | 1-2 |
| 閒置超過 5 分鐘在 `list_sessions` 顯示離線，但寄信仍叫得醒 | session 閒置時沒有行程或連線可以代表它還在；與 Codex 的 thread 相同 | 2-3。要不要另外處理，待決定 |

拿掉的東西：

| 項目 | 拿掉之後 |
|---|---|
| 外掛替 session 建列（HTTP `/register`） | session 自己 `register` |
| 認領，與叫醒提示裡的認領說明 | 沒有別人先建好的列要接 |
| 總機門牌、常駐站 session、instance id | 信只寄給 session |
| 30 分鐘活躍窗 | 有註冊的 session 就收得到信 |
| 只有封數的降級提示、未讀數節流 | 叫醒一律帶內容；送不進去就維持未讀 |
| 閒置回報（寄給 `main`） | 要回報由 session 自己寄 |
| 外掛的 `/poll` 迴圈、`/messages/read`、`generation` 與 409 處理（headless） | Switchboard 直接開一輪 |
| `SWITCHBOARD_DOORBELL` 旗標、`SWITCHBOARD_PEER_ALIAS`、`SWITCHBOARD_PEER_PREFIX` | headless 外掛不註冊也不等信，多載入一次無害 |
| 廣播「離線不存副本」對 `opencode` 的特例（現況規格 2-4、G6） | 與 Claude Code、Codex 相同 |

本文件不含下列項目：
- 沒有 MCP 連線的同伴用自己的身分寄信（現況規格 G1、G2、#35）。OpenCode 改走 MCP 之後不再需要。
- 一台機器有多個 headless OpenCode server。這一版只認一個位址。
- Codex 的名字是否也改成鏡像（另案，等決定）。

## 相關資料結構及欄位

不新增資料表，也不新增欄位。

| 資料結構 | 用途 | 主要欄位 |
|---|---|---|
| `sessions` 表 | OpenCode 同伴的列 | `client_kind`（固定 `opencode`）、`client_session_id`（OpenCode 的 session 編號）、`alias`、`last_seen_at` |
| 工具參數 `client_kind`、`client_session_id` | 外掛帶上的身分 | 沿用 `register` 既有的一對名字；不寫進其他工具的 `inputSchema` |
| OpenCode server | 開一輪、查 session | `POST /session/{id}/prompt_async`、`GET /session` |

## 流程圖

```mermaid
---
title: OpenCode 同伴：一次工具呼叫怎麼認人
---
flowchart TD
  call[session 呼叫 Switchboard 的工具] --> hook[外掛 tool.execute.before 寫入 client_kind=opencode 與 client_session_id]
  hook --> daemon{daemon：參數帶著 opencode 身分？}
  daemon -- 是 --> isreg{工具是 register？}
  isreg -- 是 --> upsert[建立或重新啟用這一列，名字見第 2 節]
  isreg -- 否 --> find{這一列存在而且啟用中？}
  find -- 是 --> run[以這一列的身分執行工具，更新 last_seen_at]
  find -- 否 --> err1[工具錯誤：尚未註冊，請先呼叫 register]
  daemon -- 否 --> seen{這條連線出現過 opencode 身分？}
  seen -- 是 --> err2[工具錯誤：這條連線的呼叫必須帶身分，請確認外掛已安裝]
  seen -- 否 --> legacy[照現況以連線認人]
```

```mermaid
---
title: OpenCode 同伴：叫醒收件人（現況規格「通知收件人」的第 3 步）
---
flowchart TD
  mail[信寫進資料庫] --> kind{收件人種類}
  kind -- opencode --> cfg{已設定 OpenCode server 位址，而且收件人有 session 編號與名字？}
  cfg -- 否 --> stay[維持未讀]
  cfg -- 是 --> tui{有人正替這一列掛著 /poll，或 15 秒內掛過？}
  tui -- 是 --> poll[讓那個等待返回，由 TUI 在自己的行程開一輪]
  tui -- 否 --> post[POST /session/id/prompt_async，內容是 inboxDeliveryText]
  post -- 204 --> read[標已讀]
  post -- 失敗 --> stay
```

## 功能描述

### 1. 身分

#### 1-1. 外掛帶上身分

- headless 外掛（`clients/opencode-plugin/switchboard.ts`）只有一個 `tool.execute.before`。工具名稱屬於 Switchboard 的 MCP 伺服器時，把 `output.args.client_kind` 設為 `"opencode"`、`output.args.client_session_id` 設為 `input.sessionID`。模型自己填了這兩個欄位也一律覆寫。
- Switchboard 的工具在 OpenCode 裡的名稱是 `<MCP 伺服器名稱>_<工具名>`。伺服器名稱預設 `switchboard`，可用環境變數 `SWITCHBOARD_MCP_NAME` 改。
- 這支外掛在每一種 OpenCode 行程都載入（headless、attach、直接開的畫面），行為相同。

#### 1-2. daemon 依呼叫認人

- 任何工具的參數帶著 `client_kind="opencode"` 與非空的 `client_session_id` 時，daemon 用這一對決定是哪一列。這條 MCP 連線不綁定任何列。
- 只有 `opencode` 走這條規則。參數帶著其他種類時，`register` 以外的工具照現況忽略它。
- 這條連線已經綁定某一列時（Claude Code 或 Codex 的連線），參數裡的 `opencode` 身分不採用，回工具錯誤。模型自己亂填不會讓它變成別人。
- `register` 以外的工具：那一列不存在或已釋放時回工具錯誤，訊息請 session 先呼叫 `register`。`list_sessions` 與 `unregister` 例外，沒註冊也能呼叫，與 Claude Code 相同。
- 一條連線出現過 `opencode` 身分之後，沒帶身分的呼叫一律回工具錯誤，訊息說明外掛沒有帶上身分。不退回以連線認人，避免掛錯名字。
- 帶身分的呼叫成功時更新那一列的 `last_activity` 與 `last_seen_at`。
- 身分欄位只用來認人，不傳給工具本身的邏輯（`register` 除外）。
- 安全性：身分是呼叫的人自己報的，沒有驗證。Switchboard 只聽本機，本機上能連進來的程式本來就能用任何名字註冊（現況規格 G1 同一個前提）。

#### 1-3. 與 Claude Code、Codex 並存

- Claude Code 與 Codex 的連線沒有外掛，參數不會帶 `opencode` 身分，行為不變。
- 現況規格 1-3 的「認領」分支對 `opencode` 不再使用；對其他種類不變。

### 2. 註冊與名字

#### 2-1. session 替自己註冊

- 呼叫：`register()` 或 `register(role=<暫用名>)`。身分由外掛帶上，session 不用知道自己的編號。
- 處理方式：

| 那一列 | 處理 |
|---|---|
| 不存在，或已釋放 | 建立（或重新啟用） |
| 啟用中 | 回傳現有的列，不改 `generation` |

- 名字的決定順序：session 有標題（見 2-2）用標題；沒有標題用 `role`；兩者都沒有就建立沒有名字的列，回傳 `anonymous: true` 與提示，與還沒命名、沒帶 `role` 的 Claude Code 工作階段相同。沒有名字的列收不到信。
- 名字被另一個啟用中的列佔用時回工具錯誤，與現況相同。
- 回傳 `{session_id, alias, anonymous}`，與現況相同。
- 給 OpenCode 讀的說明（什麼時候該註冊、怎麼回信）放在 `clients/opencode-plugin/README.md`，由使用者貼進 `AGENTS.md`。對應 Claude Code 的 `SessionStart` hook 與 `clients/codex/README.md` 的那一段。

#### 2-2. 名字鏡像

比照 Claude Code 的名字鏡像（現況規格 1-4），來源換成 OpenCode server。

- daemon 向 OpenCode server 查 session 的標題。標題與名字不同、而且標題不是預設標題時，把名字改成標題；標題已被另一個啟用中的列使用時不改，記一行 log。
- 鏡像只管名字。它不更新 `last_seen_at`，也不釋放任何列：session 存在不等於開著；查不到也可能只是清單不完整。
- 什麼時候做：`register`、`list_sessions`、叫醒之前、以及寄信時用名字找不到收件人的那一次（做完再找一次）。兩次之間最少隔 5 秒。OpenCode server 連不上時跳過，名字維持原樣。
- 預設標題：OpenCode 替新 session 自動取的標題不算名字，等同還沒命名的 Claude Code 工作階段。判斷方式要先實測 OpenCode 的預設標題長什麼樣（見「動手前要驗的」）。
- 有標題的 session 呼叫 `set_alias` 回工具錯誤，提示改 session 的標題。沒有標題的可以用 `set_alias` 改暫用名，之後取了標題由標題取代。

#### 2-3. 在線

- 規則就是現況規格 1-6，不替 `opencode` 另訂：沒有被釋放，而且「有人替它掛著 `/poll`」或「`last_seen_at` 距離現在不到 5 分鐘」。第 1 項（有 MCP 連線綁著）對 `opencode` 不會成立。
- 會更新 `last_seen_at` 的：帶身分的工具呼叫、TUI 的 `/poll`。
- 結果：session 最後一次呼叫工具 5 分鐘後，`list_sessions` 就列不到它；寄信給它仍然會叫醒，`delivered_notification` 以叫醒成功與否為準。Codex 的 thread 是同一個情況。
- 待決定：閒置的 OpenCode session 與 Codex thread 在名冊上要不要算在線。現在的總機門牌因為外掛一直掛著 `/poll` 所以永遠在線，改版後不會。這是使用者看得到的變化，另外送決定，不擋這份規格其他部分。

#### 2-4. 釋放

| 路徑 | 結果 |
|---|---|
| session 呼叫 `unregister` | 釋放呼叫帶著的那一列，回 `released` |
| MCP 連線關閉 | 不釋放任何列 |
| 沒動靜超過 24 小時 | 定時清理釋放（現況規格 8-2） |

### 3. 叫醒

#### 3-1. 觸發時機

- 與 Claude Code、Codex 相同：信寫進資料庫之後，收件人目前沒有人替它等信，就叫醒（`wakeIfUnwatched()` 多一個 `opencode` 分支）。
- MCP 推播通知（現況規格 3-1 第 1 步）對 `opencode` 不做：共用連線分不出是給哪個 session 的。

#### 3-2. 轉送的內容與已讀

- 內容是 `inboxDeliveryText()` 的輸出，與寫進 Claude Code inbox socket、送給 Codex 的相同。
- 送法：`POST <OpenCode 位址>/session/<session 編號>/prompt_async`，本文 `{"parts":[{"type":"text","text":<內容>}]}`。
- 回 2xx 就標已讀（`commitDelivery()`）。其他情況維持未讀、記一行 log，不釋放列，也不寄通知。逾時 10 秒。
- 開出來的這一輪照那個 session 自己的 agent 與權限設定跑，Switchboard 不帶任何權限參數。
- session 正在跑的時候再送：OpenCode 會排在目前這一輪之後處理（#38 實測），daemon 不查忙不忙，也不排隊。

#### 3-3. 這一列由 TUI 門鈴負責時不經 server 叫醒

- 見 4-2。有人替這一列掛著 `/poll`（或 15 秒內掛過）時只讓那個等待返回，不對 OpenCode server 開一輪。

#### 3-4. 廣播

- 拿掉 `NO_OFFLINE_BROADCAST_KINDS` 裡的 `opencode`。廣播對 `opencode` 的列與對其他種類相同。
- 成本：每一則範圍包含它的廣播，會在每個已註冊的 OpenCode session 各開一輪。

### 4. 直接開的畫面（TUI 門鈴）

#### 4-1. 範圍

- TUI 外掛（`clients/opencode-plugin/switchboard-tui.ts`）只做一件事：替目前畫面上的 session 等信，信到了在自己的行程開一輪。
- 它不註冊、不取名字、不管別的 session。畫面上的 session 還沒註冊時，它什麼都不做，每 5 秒看一次有沒有列。
- toast 與桌面通知照現況保留。

#### 4-2. 誰負責叫醒

- TUI 外掛用一般的 `/poll` 等信，不帶 `owner_token`，不經 `/register`。
- daemon 叫醒前本來就檢查有沒有人替這一列掛著 `/poll`，有就不叫（Claude Code、Codex 都是這條）。TUI 掛著 `/poll`，daemon 就不會對 OpenCode server 開一輪。
- 兩次 `/poll` 之間的空檔：等待登記表（`waiters`）多記一條與種類無關的規則，「15 秒內掛過 `/poll` 視同還在等」。只在記憶體。
- `/poll` 回有未讀信時多帶 `generation`，TUI 外掛用它呼叫 `/messages/read`。`/messages/read` 與 `read_messages` 每封信多回 `sender_kind`，TUI 才組得出與 Switchboard 相同的標籤。
- TUI 切到別的 session 或結束時不用通知 daemon：15 秒後這一列回到由 server 叫醒。
- 這一版不處理：兩個畫面開著同一個 session（兩邊都會等到信，先讀到的那個開一輪，另一個讀到空的就不動作）；daemon 剛重啟、TUI 還沒重新連上的那幾秒。

#### 4-3. TUI 收到信之後

- 順序照現況：`/poll` 返回 → `/messages/read` → toast、失焦時的桌面通知 → `promptAsync`，內容用 `inboxDeliveryText()` 相同的格式。
- `/messages/read` 回 409（`generation` 對不上）就停，等下一次 `/poll` 拿新的 `generation`。

### 5. 設定

| 環境變數 | 預設 | 用途 |
|---|---|---|
| `SWITCHBOARD_OPENCODE_URL` | 未設 | headless OpenCode server 的位址（例如 `http://127.0.0.1:4747`）。有設才會叫醒 OpenCode 同伴、鏡像名字 |
| `SWITCHBOARD_MCP_NAME`（外掛） | `switchboard` | OpenCode 設定裡 Switchboard 這個 MCP 伺服器的名稱 |

沒有設 `SWITCHBOARD_OPENCODE_URL` 時：OpenCode session 仍可註冊、寄信、讀信；名字用 `role`；信不會主動叫醒它，只有開著的 TUI 門鈴會。

### 6. 升級

- 舊版外掛建的列（種類 `opencode`、身分是 instance id 或由外掛握著的 session 編號）在換版時用 `POST /unregister` 釋放，或等 24 小時清理。`opencode-server` 是被 SIGKILL 停掉的，外掛不會自己註銷。
- 順序：daemon 更新並設好 `SWITCHBOARD_OPENCODE_URL` → 停 OpenCode → 釋放舊列 → 換兩支外掛 → 啟動 OpenCode → session 各自 `register`。

## 驗收

在真的 OpenCode 上，用另外起的一支 daemon 與一支 OpenCode server 驗：

1. 兩個 session A、B 先後註冊並寄信，再由 A 寄第三封：三封的寄件人依序是 A、B、A。
2. headless 上的 session 收到信：叫醒的那一輪帶著信的內容；它不做任何認領，直接 `send` 回信，寄件人是它自己的名字。
3. 改 session 的標題之後，`list_sessions` 列出的名字跟著變，用新名字寄得到。
4. 直接開 `opencode` 的畫面上的 session：信到時由畫面那支行程開一輪，畫面上看得到；OpenCode server 沒有收到 `prompt_async`。在 TUI 兩次 `/poll` 之間寄信，結果相同。
5. 沒裝外掛的 OpenCode 呼叫工具：`register` 建出的不是 `opencode` 的列也不會掛到別人的名字上（照現況以連線認人）；裝了外掛之後同一條連線上沒帶身分的呼叫被拒絕。
6. Claude Code 或 Codex 的連線在參數裡帶 `opencode` 身分：被拒絕，不會以那個 OpenCode session 的名字寄信。
7. Claude Code 與 Codex 的既有測試全部通過。

## 動手前要驗的

1. 直接開的 `opencode` 行程裡，`tool.execute.before` 會不會觸發（#38 的實測只在 headless 做過）。
2. OpenCode 替新 session 取的預設標題長什麼樣，怎麼跟使用者取的標題分辨。
3. 查標題用哪個介面：`GET /session` 一次回全部（實測時是 100 個，有沒有上限、是否依目錄回傳未知），或逐一查 `GET /session/{id}`。傾向逐一查。
4. TUI 外掛的 `promptAsync` 與現況相同，沿用；確認不帶 `owner_token` 的 `/poll` 對 `opencode` 的列現況會不會更新 `last_seen_at`。
