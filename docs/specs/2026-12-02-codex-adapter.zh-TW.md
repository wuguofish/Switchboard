# Codex 同伴開發規劃文件

此功能旨在讓 Codex 的 thread 成為跟 Claude Code 工作階段一樣的 Switchboard 同伴：用同一套 MCP 工具註冊、寄信、讀信，信到的時候一樣會被叫醒。差別只在 Switchboard 內部：收件人是 Codex 時，叫醒的動作要多經過 Codex app-server 轉送。
原本在另一個 repo 的 `codex-bridge` 搬進 Switchboard，只留下「跟 Codex app-server 對話」這一段，用在兩個地方：叫醒 Codex 同伴，以及從零開一條新的 Codex thread。
實作以復用為原則，可參考：
- `server.ts` 的 `wakeIfUnwatched()`、`pendingDelivery()`、`commitDelivery()`（叫醒 Claude Code 的流程，Codex 走同一條，只換最後一步）
- `inbox-delivery.ts` 的 `inboxDeliveryText()`（帶給收件人的文字，Codex 用同一份）
- `server.ts` 的 `register` 工具（已有 `client_kind`、`client_session_id` 兩個參數）
- `codex-bridge` 的 `server.py`（`CodexClient`：開 thread、接 thread、開一輪、等結束、釋放 thread）

> 相關文件：`docs/spec.zh-TW.md`（現況規格；本文件寫「現況規格 3-1」「G13」都指那一份）
> 開發計畫：`docs/plans/2026-12-02-codex-adapter.md`
> Issue：#34

## 功能概述

Codex 把 Switchboard 掛成 MCP 伺服器之後，拿到的工具與 Claude Code 完全相同。Codex 的 thread 用 `register` 取一個名字，之後別人寄信給這個名字，Switchboard 就在那條 thread 上開一輪把信帶進去；Codex 要回信、寄信給別人、看誰在線，都用同一套工具自己做。

Claude Code 要從零開一條新的 Codex thread 時，呼叫新增的 `start_codex_thread` 工具。這是唯一一個 Codex 專屬的工具。

沒有設定 Codex app-server 位址時，Codex 專屬的部分不啟用，其餘行為與現況相同。

**設計原則：Codex 同伴的所有行為都與 Claude Code 工作階段相同。** 只有 Codex 本身的機制做不到的地方才允許不同，而且每一處都列在下表；表以外出現的差異都算缺陷。這次整合是減法：能拿掉的 Codex 特例就拿掉，不替 Codex 新增規則。

| 與 Claude Code 不同的地方 | 原因（Codex 的機制） | 目前的處理 |
|---|---|---|
| 叫醒要經過 app-server | Codex 沒有 inbox socket；要讓一條 thread 開始新的一輪，只能對 app-server 下指令 | 第 3 節 |
| 每一輪結束要釋放 thread | Codex 載入一條 thread 就會啟動一整組輔助行程，不釋放就一直佔著記憶體 | 3-3 |
| 註冊時要自己帶 thread 編號 | Claude Code 的身分可以從連線反查行程得到；Codex 的連線來自 app-server，反查不到是哪一條 thread | 2-1。有沒有辦法免掉，待討論 |
| 名字向 app-server 查，不是讀本機檔案 | Codex 的 thread 名稱由 app-server 給出，沒有像 Claude Code `sessions/` 那樣的檔案 | 2-3 |
| Codex 桌面版開著時，它開過的 thread 叫不醒 | 一條 thread 同時只能由一支 app-server 握著寫入權；桌面版自己帶一支 app-server，不是 Switchboard 連的那一支 | 信維持未讀（3-2 的失敗處理）。不處理（維護者 2026-12-02 決定）。使用者要自己開 thread 時用 `codex --remote`（第 6 節），那樣開的沒有這個限制 |
| 連線關閉時不釋放那一列 | Claude Code 的連線關閉後靠「行程還在」把列救回來；Codex 的 thread 閒置 60 秒就被卸載，沒有行程可以看 | 2-2。自己呼叫 `unregister` 仍然會釋放，與 Claude Code 相同 |
| 從零開一條 thread 要靠 Switchboard | Claude Code 的工作階段由使用者或它自己的指令開；Codex 的 thread 要對 app-server 下指令才開得出來 | 第 4 節 |

本文件不含下列項目：
- 「沒有 MCP 連線的同伴用自己的身分寄信」與 `/external/send` 的寄件人規則（現況規格 G1、G2），另開 issue
- `codex-bridge` 原 repo 的處置
- Codex 以外產品的主動叫醒
- 現況規格其餘的缺口（G4、G5、G7 到 G10、G12）

## 相關資料結構及欄位

不新增資料表，也不新增欄位。

| 資料結構 | 用途 | 主要欄位 |
|---|---|---|
| `sessions` 表 | Codex 同伴的列（查詢／寫入對象） | `client_kind`(固定 `codex`)、`client_session_id`(Codex 的 thread 編號)、`alias`(名字)、`cwd` |
| `messages` 表 | 信 | 同現況 |
| Codex app-server 連線（記憶體） | Switchboard 到 Codex 的一條 WebSocket | 連線狀態、進行中的請求、哪些 thread 正在跑一輪 |

- 寫入鍵值：**`(codex, thread 編號)`**。
- 須注意：現況規格寫「thread 編號不進資料庫」，本功能改掉這一條。Codex 同伴的 `client_session_id` 就是 thread 編號，對應 Claude Code 的 session id。
- 須注意：Codex 在自己的 thread 裡可以從環境變數 `CODEX_THREAD_ID` 讀到 thread 編號（Codex CLI 0.162.1 實測）。

## 流程圖

```mermaid
---
title: Codex 同伴：主流程圖（叫醒收件人，現況規格「通知收件人」的第 3 步）
---
flowchart
  wake(信已寫入，前兩步通知已做完) --> kind{收件人的種類}
  kind -- claude_code --> socket[[寫入 inbox socket（現況，不變）]]
  kind -- codex --> enabled{已設定 Codex app-server 位址，而且收件人有 thread 編號與名字？}
  kind -- external --> none(不叫醒（現況，不變）)
  enabled -- N --> none
  enabled -- Y --> watched{目前有人為它掛著 poll？}
  watched -- Y --> none
  watched -- N --> forward[[經 app-server 轉送]]
  socket --> done(回傳是否叫醒成功)
  forward --> done
```

### 子流程：經 app-server 轉送
```mermaid
---
title: Codex 同伴：子流程：經 app-server 轉送
---
flowchart
  forward(經 app-server 轉送) --> text[取所有未讀信，組成與 inbox socket 相同的文字]
  text --> resume{接得起這條 thread？}
  resume -- N --> fail(記一行 log，信維持未讀，回傳未叫醒)
  resume -- Y --> turn{Codex 接受了新的一輪？}
  turn -- N --> fail
  turn -- Y --> mark[把這些信標成已讀，回傳已叫醒]
  mark --> wait[在背景等這一輪結束]
  wait --> release(釋放 thread)
```

### 子流程：從零開一條 Codex thread
```mermaid
---
title: Codex 同伴：子流程：從零開一條 Codex thread（start_codex_thread）
---
flowchart
  start(呼叫 start_codex_thread) --> bound{這條連線已綁定某一列？}
  bound -- N --> err_unbound(回錯誤，要求先註冊)
  bound -- Y --> open{Codex 開 thread 成功？}
  open -- N --> err_codex(回錯誤，帶 Codex 回的原因)
  open -- Y --> first{Codex 接受了第一輪？}
  first -- N --> err_turn(回錯誤，帶 Codex 回的原因與 thread_id)
  first -- Y --> done(回傳 thread_id)
```

---

## 功能描述

### 1. Codex 掛 Switchboard 的 MCP

- 掛法：`codex mcp add switchboard --url http://127.0.0.1:9876/mcp`。
- 掛上之後，Codex 可用的工具與 Claude Code 相同：`register`、`set_alias`、`send`、`broadcast`、`read_messages`、`list_sessions`、`set_status`、`recall`、`unregister`。各工具的規則照現況規格，不為 Codex 另訂。
- `clients/codex/README.md` 說明掛法，並附一段可貼進 Codex `AGENTS.md` 的文字，作用等同 Claude Code 的 SessionStart hook：什麼時候該註冊、怎麼註冊、註冊後用 `set_status` 寫一句這條 thread 在做什麼。

### 2. 註冊

#### 2-1. Codex 替自己註冊

- 呼叫：`register(role=<名字>, client_kind="codex", client_session_id=<thread 編號>)`。
- 這兩個參數 `register` 已經有，現況只能用來認領已存在的列（現況規格 1-3、G13）。本功能補上「列不存在時建立」：

| 這組 identity 的列 | `role` | 處理方式 |
|---|---|---|
| 不存在，或已釋放 | 有給 | 建立（或重新啟用），名字為 `role` |
| 不存在，或已釋放 | 沒給 | 回工具錯誤：建立時 `role` 必填 |
| 啟用中 | 沒給，或等於現有的名字 | 綁定這條連線（現況的認領，不變） |
| 啟用中 | 與現有的名字不同 | 回工具錯誤（現況，不變）；改名用 `set_alias` |

- 建立時復用 `registerClientSession()`，名字被佔用的處理同現況。
- `client_kind` 為 `claude_code` 時維持現況（只能認領）；Claude Code 註冊走 `cc_session_id`。

#### 2-3. 名字鏡像（維護者 2026-12-02 決定）

比照 Claude Code 的名字鏡像（現況規格 1-4），來源換成 Codex app-server。沒有設定 app-server 位址時不鏡像，名字就是註冊時報的 `role`。

- thread 有名稱：那一列的名字就是 thread 的名稱。產品自動產生的名稱也算名字。
- thread 沒有名稱：用註冊時報的 `role`，等同還沒命名的 Claude Code 工作階段。之後 thread 有了名稱，由名稱取代。
- 名稱已被另一個啟用中的列使用時不改，記一行 log。
- 有名稱的 thread 呼叫 `set_alias` 回工具錯誤，提示改 thread 的名稱。
- `register` 帶著 `codex` 身分時，thread 有名稱就不需要 `role`；有帶 `role` 也以名稱為準。
- Switchboard 不會把名字寫回 Codex（不呼叫 `thread/name/set`）。Claude Code 也沒有這個動作。

什麼時候更新：

| 時機 | 做法 |
|---|---|
| app-server 通知改名（`thread/name/updated`） | 立刻更新。這個通知只涵蓋經由 Switchboard 連的那一支 app-server 做的改名 |
| thread 註冊或綁回自己的列 | 讀一次（`thread/read`） |
| 叫醒之前 | 讀一次 |

- 後兩項是保底：經由另一支 app-server 改的名稱（例如 Codex 桌面版）不會有通知，要等下一次註冊或叫醒才跟上。

#### 2-2. 連線關閉之後

實測結果（開發計畫任務 0）：

- 每條 thread 各自一條 MCP 連線，thread 載入時建立。
- 連線跟著 thread 的載入狀態走，不是每一輪就斷。沒有人訂閱這條 thread 之後 60 秒，Codex 把它卸載，同時正常關閉 MCP 連線。
- 所以對 Codex 來說，「MCP 連線關閉」的意思是「thread 閒置了」，不是「thread 沒了」。

規則：

| 動作 | Claude Code（現況） | Codex | OpenCode 等認領來的連線（現況） |
|---|---|---|---|
| MCP 連線關閉 | 釋放那一列 | **不釋放** | 不釋放 |
| 自己呼叫 `unregister` | 釋放那一列 | 釋放那一列（與 Claude Code 相同） | 不釋放，只解除綁定（回 `unbound`） |

- **連線關閉不釋放**是唯一與 Claude Code 不同的地方。原因：Claude Code 的連線關閉後，只要行程還在，名字鏡像會把列救回來；Codex 的 thread 閒置時沒有行程可以看，照同一條規則釋放的話，它每閒置一分鐘就會失去名字。
- **`unregister` 照常釋放。** 現況的認領把「關閉時不釋放」與「`unregister` 不釋放」綁在同一個旗標上，那是因為認領來的列背後另有主人（例如 OpenCode 外掛用 HTTP 註冊並持續握著它）。Codex 的列是它自己建的，沒有別的主人，所以 `unregister` 要真的讓出名字。
- 實作：把現有的 `ownsLifecycle` 旗標拆成兩個，「連線關閉時釋放」與「`unregister` 時釋放」。三種連線的值如上表。釋放時一樣檢查 `generation`。
- 定時清理照現況規格 8-2：24 小時沒有任何動作就釋放，對 Codex 不設例外。放著不用的 thread 會自己讓出名字；要繼續用的，再註冊一次就回來。
- 閒置中的 Codex 同伴照現況規格 1-6 判定為不在線，`list_sessions` 不會列出它；寄信給它的名字仍然找得到，信到的時候照第 3 節叫醒。

### 3. 叫醒 Codex 同伴

#### 3-1. 觸發時機

- 現況規格 3-1 的第 3 步原本只處理 `claude_code`。本功能在同一個位置加上 `codex`：收件人種類是 `codex`、有 thread 編號與名字、目前沒有人為它掛著 `/poll`，而且已設定 Codex app-server 位址。
- 第 1、2 步（推 MCP 通知、讓等待中的 `/poll` 返回）對 Codex 照常執行，不變。
- 「沒有人掛著 `/poll`」這個條件與 Claude Code 相同，同時讓舊的 `codex-bridge` waker 註冊的列維持原本的運作。

#### 3-2. 轉送的內容與已讀

- 復用 `pendingDelivery()` 取未讀信、`inboxDeliveryText()` 組文字，與寫進 Claude Code inbox socket 的內容完全相同。
- 在那條 thread 上開一輪，輸入就是這段文字。
- Codex 接受這一輪之後，復用 `commitDelivery()` 把這些信標成已讀。對應 Claude Code「socket 收下寫入後標成已讀」。
- 接不起 thread 或 Codex 不接受：信維持未讀，回傳未叫醒，寄件人看到的 `delivered_notification` 依現況規格 2-5 判定。不另外寄通知信，與 Claude Code 叫不醒時相同。
- 須注意：Codex 接受這一輪之後才失敗的情況（例如模型不在帳號可用的清單，錯誤在那一輪結束時才出現），信已經標成已讀、`delivered_notification` 為 `true`，寄件人只會等不到回信。這與 Claude Code 收下 inbox socket 的寫入之後才出錯的情況相同。

#### 3-3. 釋放 thread

- 每一輪結束都通知 Codex 釋放這條 thread（`thread/unsubscribe`），做法照 `codex-bridge`。沒有收到結束通知的 thread，2 小時後一樣釋放。
- 原因：Codex 每載入一條 thread 會啟動一整組輔助行程，沒有釋放的 thread 會一直佔著記憶體。

#### 3-4. 一輪進行中又有信

- 與 Claude Code 相同：信一到就轉送，不由 Switchboard 排隊。
- 實測（開發計畫任務 0 步驟 5）：一輪進行中再對同一條 thread 開一輪，Codex 會接受，並把新的輸入當成一則使用者訊息插進進行中的那一輪。不需要補任何規則。

#### 3-5. 回信

- Codex 用 `send` 自己回信，與 Claude Code 相同。Switchboard 不代寄。

#### 3-6. 拿掉廣播對 Codex 的特例

- 現況規格 2-4：種類為 `codex` 的收件人只有在線才收得到廣播，離線的不存副本。本功能拿掉這一條，Codex 與其他種類一樣，離線也存、上線再讀。
- 原因：這條特例是為了舊的 waker 不要累積沒人讀的廣播而加的。Codex 成為跟 Claude Code 一樣的同伴之後不需要它。

### 4. 從零開一條 Codex thread

#### 4-1. `start_codex_thread`

- 只在已設定 Codex app-server 位址時出現在工具清單。呼叫的連線要已綁定（與 `send` 相同）。

| 參數 | 必填 | 說明 |
|---|---|---|
| `message` | 是 | 第一輪的內容 |
| `cwd` | 是 | thread 的工作目錄，絕對路徑 |
| `model` | 否 | 指定模型；不給時用 Codex 自己的設定 |

- 第一輪的文字用與 3-2 相同的格式包裝，寄件人是呼叫者，所以 Codex 看得到是誰找它、要回給誰。
- 回傳 `{thread_id}`。
- 這個工具只等到 Codex 接受第一輪就回傳，不等這一輪跑完。
- 新開的 thread 跟新開的 Claude Code 工作階段一樣，還沒有註冊。它照 `AGENTS.md` 的說明自己 `register` 之後，才有名字可以回信、才收得到信。要它用什麼名字，寫在 `message` 裡告訴它。

#### 4-2. 失敗處理

- 連不上 app-server 或開 thread 失敗：回工具錯誤，內容帶 Codex 回的原因。
- 第一輪不被接受：回工具錯誤，內容帶 Codex 回的原因與已經開好的 `thread_id`。
- 須注意：「模型不在帳號可用的清單」這類錯誤不會在這裡出現。Codex 會先接受這一輪，錯誤是在那一輪結束時才回報，這時工具已經回傳成功。

### 5. 設定

| 環境變數 | 預設 | 用途 |
|---|---|---|
| `SWITCHBOARD_CODEX_WS_URL` | 未設 | Codex app-server 的 WebSocket 位址，例如 `ws://127.0.0.1:45888`。未設時第 3、4 節不啟用 |

- 第一次需要時才連線；斷線後下一次需要時重連。Codex app-server 沒開不影響 Switchboard 啟動。
- 第 1、2 節不依賴這個設定：沒有設定時 Codex 仍然可以掛 MCP、註冊、寄信、讀信，只是不會被 Switchboard 主動叫醒。

### 6. 實作後的實測（Codex 桌面版與 thread 名稱）

2026-12-02，Switchboard 連的 app-server 是 Codex CLI 0.173.0，桌面版自帶的是 0.171.0 的測試版。兩支是不同的行程，讀同一份 thread 紀錄。

**桌面版開的 thread**

| 情況 | 另一支 app-server 接起來（`thread/resume`） |
|---|---|
| 桌面版開著，停在那條 thread 上 | 被拒絕：`thread <編號> already has an active writer` |
| 桌面版開著，已切到別條 thread，等了約 4 分鐘（每 20 秒試一次，共 12 次） | 每一次都被拒絕，同一個錯誤 |
| 桌面版整個結束之後 | 第一次就成功；開的那一輪正常結束，之後在桌面版看得到這一輪 |

- 握著 thread 的是桌面版那支程式，跟使用者停在哪一條 thread 上無關。
- 被拒絕時 Switchboard 的行為就是 3-2 的失敗處理：信維持未讀、`delivered_notification` 依現況規格 2-5 判定、log 記下 Codex 回的那句話。不會掉信。
- 桌面版開的 thread 仍然可以自己註冊、寄信、讀信。

**用 `codex --remote` 從終端機開的 thread**

`codex --remote ws://127.0.0.1:45888` 把終端機的畫面接到 Switchboard 連的同一支 app-server，thread 就跑在那一支裡。

| 情況 | 結果 |
|---|---|
| 畫面開著時，另一條連線接起那條 thread 並開一輪 | 第一次就成功，沒有 `active writer` 的問題；thread 在 app-server 裡的狀態是已載入、閒置 |
| 那一輪的輸入與回覆 | 即時出現在使用者的終端機畫面上，不需要任何操作 |

- 所以使用者想自己開一條 thread、又要它隨時叫得醒，用 `--remote` 開，不要用桌面版。這不需要 Switchboard 做任何事。
- 直接執行 `codex`（不帶 `--remote`）的情況沒有測。那樣開的畫面自己就是一支行程，推測與桌面版相同。

**Codex 管理的 app-server 常駐程式與手機的遠端控制**

- `codex remote-control start` 會另外起一支受管理的 app-server（`app-server --remote-control --listen unix:// --managed-daemon`），入口是 Unix domain socket `~/.codex/app-server-control/app-server-control.sock`，不聽 TCP 埠。手機配對後連的是這一支。
- 用 `ws+unix://<socket 路徑>` 連上去，講的是同一套協定。手機開著某條 thread 時，另一條連到同一個 socket 的連線接得起那條 thread，開的一輪即時出現在手機上。
- 所以要同時用手機、終端機與 Switchboard，就讓三者都連這一支，`SWITCHBOARD_CODEX_WS_URL` 填 `ws+unix://…`。
- Windows 上的限制：Bun（1.4.5）解析 `ws+unix://C:/…` 時會丟掉磁碟代號，只在目前目錄所在的磁碟找。`codex-app-server.ts` 的 `openWebSocket()` 在建立連線的那一刻把目前目錄暫時移到那顆磁碟的根目錄來繞過；這段是同步的，中間沒有其他程式能執行。

**thread 的名稱**

- `thread/list` 與 `thread/read` 回傳的每條 thread 都有 `name`，沒取名的是 `null`。`thread/read` 不需要載入 thread。
- 桌面版開的 thread 有名稱，用 `codex --remote` 從終端機開的也有；直接對 app-server 開的（Switchboard、腳本）沒有。這些名稱是使用者取的還是產品自動產生的摘要，尚未確認。如果是自動產生的，鏡像會把摘要也當成名字，OpenCode 有同樣的情況（#42）。
- `thread/name/set` 可以從外部設定名稱。設定後，這支 app-server 的**所有**連線都收到 `thread/name/updated`（`{threadId, threadName}`），不需要訂閱那條 thread。
- 從桌面版改名：另一支 app-server 用 `thread/read` 讀得到新名稱，但**收不到**通知（掛了 20 分鐘的連線沒有收到任何一則）。

依這些結果訂了 2-3 的名字鏡像。

### 7. 從 `codex-bridge` 搬進來的範圍

| `codex-bridge` 的部分 | 搬進來之後 |
|---|---|
| `CodexClient`（對 app-server 開 thread、接 thread、開一輪、等結束、釋放） | 搬進 `codex-app-server.ts`，行為照原樣 |
| `codex_ask`、`codex_ask_async` | 由 `start_codex_thread` 取代 |
| `codex_continue`、`codex_continue_async` | 不需要：對已註冊的 Codex 同伴用 `send` |
| `codex_poll`、`notify_to`、`notify_from` | 不需要：結果由 Codex 用 `send` 寄回 |
| `wake_cc`、`scripts/wake_cc.py`、`switchboard_client.py` | 不需要：Codex 用 `send` |
| `waker.py` | 不需要：由第 3 節取代 |

- 須注意：`codex_ask` 是「等到 Codex 回完才回傳」，`start_codex_thread` 不等。需要同步等結果的用法，在 `codex-bridge` 原 repo 處置之前仍然可以用它。
