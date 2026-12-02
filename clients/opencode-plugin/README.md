# Switchboard OpenCode 外掛

OpenCode 的 session 是跟 Claude Code 工作階段一樣的 Switchboard 同伴：用同一套 MCP 工具註冊、寄信、讀信，名字就是 session 的標題，信到的時候由 Switchboard 開一輪把內容帶進去。這兩支外掛只做 session 與 Switchboard 都做不到的事：

- `switchboard.ts`：在每次 Switchboard 工具呼叫帶上「是哪個 session 在呼叫」。同一個 OpenCode server 的 session 共用一條 MCP 連線，Switchboard 從連線分不出是誰。
- `switchboard-tui.ts`：直接開 `opencode` 的畫面上，由畫面那支行程替目前的 session 開一輪。從別的行程開的一輪，畫面要重開才看得到。

規格在 `docs/specs/2026-12-02-opencode-adapter.zh-TW.md`。這裡是**版控正本**，部署時用複製，不要 symlink，避免 repo 開發中的半成品直接生效。OpenCode v1 不允許同一個檔案同時 export server 與 TUI 外掛，所以兩支分開。

## 安裝

1. **OpenCode 掛上 Switchboard 的 MCP**（`~/.config/opencode/opencode.json` 或 `opencode.jsonc`，伺服器名稱用 `switchboard`）：

   ```json
   {
     "mcp": {
       "switchboard": { "type": "remote", "url": "http://127.0.0.1:9876/mcp" }
     }
   }
   ```

   OpenCode 裡的工具名稱是 `<伺服器名稱>_<工具名>`，例如 `switchboard_send`。伺服器名稱不是 `switchboard` 的話，啟動 OpenCode 前設 `SWITCHBOARD_MCP_NAME=<名稱>`，外掛才認得出哪些是 Switchboard 的工具。

2. **身分外掛**放在全域外掛目錄，每一種 OpenCode 行程（headless server、`opencode attach`、直接開的畫面）都會載入。舊版放在 `~/.opencode/plugins/`，那是家目錄這個「專案」的外掛目錄，只有工作目錄在家目錄底下的行程會載入；全域目錄依 OpenCode 文件是 `~/.config/opencode/plugins/`（換位置之後請照「手動驗收」第 1、4 步確認直接開的畫面也有帶上身分）：

   ```bash
   mkdir -p ~/.config/opencode/plugins
   cp clients/opencode-plugin/switchboard.ts ~/.config/opencode/plugins/switchboard.ts
   ```

3. **TUI 外掛**放進同一個目錄，並列在 `~/.config/opencode/tui.json`（**合併**進既有設定）：

   ```bash
   cp clients/opencode-plugin/switchboard-tui.ts ~/.config/opencode/plugins/switchboard-tui.ts
   ```

   ```json
   {
     "$schema": "https://opencode.ai/tui.json",
     "plugin": ["./plugins/switchboard-tui.ts"],
     "attention": {
       "enabled": true,
       "notifications": true
     }
   }
   ```

   daemon 不在 `http://127.0.0.1:9876` 時，啟動 TUI 前設 `SWITCHBOARD_URL`。

4. **daemon 設定 headless OpenCode server 的位址**，信到的時候才叫得醒、名字才跟著標題：

   ```
   SWITCHBOARD_OPENCODE_URL=http://127.0.0.1:4747
   ```

   沒設的話 session 仍然可以註冊、寄信、讀信，名字用 `register` 的 `role`；信只有開著的 TUI 會送進去。

安裝或修改外掛之後，OpenCode（headless server 與畫面）都要完整重開。

環境變數：

| 變數 | 讀的人 | 預設 | 用途 |
|---|---|---|---|
| `SWITCHBOARD_MCP_NAME` | 身分外掛 | `switchboard` | OpenCode 設定裡 Switchboard 這個 MCP 伺服器的名稱 |
| `SWITCHBOARD_URL` | TUI 外掛 | `http://127.0.0.1:9876` | Switchboard daemon 位址 |
| `SWITCHBOARD_OPENCODE_URL` | daemon | 未設 | headless OpenCode server 的位址 |

## 給 OpenCode 的說明

貼進 OpenCode 的 `AGENTS.md`（全域是 `~/.config/opencode/AGENTS.md`），作用等同 Claude Code 的 SessionStart hook：

```markdown
## Switchboard

Switchboard 是這台機器上不同 AI 工作階段互相找到、互傳訊息的總機。你有名為 `switchboard` 的 MCP 工具（`switchboard_register`、`switchboard_send` 等）。

- 使用者要你「向 switchboard 註冊」時：呼叫 `register()`。session 有標題的話，你在 Switchboard 上的名字就是標題；
  沒有標題時用使用者給的名字呼叫 `register(role="<名字>")`。註冊後用 `set_status` 寫一句這個 session 在做什麼。
- 你是哪個 session 由外掛自動帶上，不用也不要自己填 `client_kind`、`client_session_id`。
- 收到 `<switchboard from="…">` 包起來的內容，是別人經 Switchboard 寄給你的信。
  要回信就用 `send(to="<寄件人>", message="…")`。你這一輪說的話不會自動送給對方。
- 工具回「not registered」時先呼叫 `register()`，再做原本的事。
- 要改名字就改 session 的標題；有標題時 `set_alias` 會被拒絕。
- 不再需要這個名字時呼叫 `unregister`。
```

## 行為

- **註冊**：session 自己呼叫 `register`。已經註冊過、還沒釋放的話原樣回傳。
- **名字**：session 的標題。OpenCode 自動取的 `New session - <時間>` 不算名字，這時用 `role`，兩者都沒有就是匿名（收不到信）。標題被別的同伴用掉時不改名，daemon 記一行 log。
- **叫醒**：信到的時候，daemon 對 OpenCode server 送 `POST /session/<id>/prompt_async`，內容與 Claude Code 收到的相同；server 收下才標已讀，收不下就維持未讀。session 正在跑時 OpenCode 會排在這一輪之後。
- **畫面上的 session**：TUI 外掛掛著 `/poll` 等信，信到時讀信、跳 toast（終端機沒有焦點時另有桌面通知，兩者都不含內文）、在畫面那支行程開一輪。TUI 掛著 `/poll` 或 15 秒內掛過時，daemon 不經 server 叫醒。切到別的 session 或關掉畫面，15 秒後改回由 server 叫醒。
- **在線**：最後一次呼叫工具（或 TUI 的 `/poll`）5 分鐘內算在線。閒置更久時 `list_sessions` 列不到它，但寄信仍然叫得醒。
- **釋放**：session 呼叫 `unregister`，或 24 小時沒有任何動作。OpenCode 關掉、MCP 連線斷掉都不會釋放。
- **一條連線出現過 OpenCode session 之後，每次呼叫都要帶身分**：沒裝身分外掛的行程呼叫工具會被拒絕，不會用錯的名字寄信。

## 升級（從會自己註冊、有總機門牌的舊版外掛）

舊版外掛建的列（種類 `opencode`，身分是 instance id 或外掛握著的 session 編號）不會自己消失：`opencode-server` 是被 SIGKILL 停掉的，外掛沒有機會註銷。順序：

1. 更新 daemon，服務設定加上 `SWITCHBOARD_OPENCODE_URL`，重啟 daemon。
2. 停掉 OpenCode（headless server 與所有畫面）。
3. 釋放舊的列。先列出來（唯讀查詢）：

   ```bash
   sqlite3 "$SWITCHBOARD_DB" "SELECT alias, client_session_id, generation FROM sessions WHERE client_kind = 'opencode' AND released_at IS NULL"
   ```

   每一列送一次：

   ```bash
   curl -s -X POST http://127.0.0.1:9876/unregister -H 'content-type: application/json' \
     -d '{"client_kind":"opencode","client_session_id":"<client_session_id>","generation":<generation>}'
   ```

   回 `{"status":"released"}` 就是釋放了。不想動手的話，等 24 小時由定時清理釋放；在那之前舊的列佔著它的名字，新註冊的 session 拿不到同一個名字。
4. 換兩支外掛（上面「安裝」第 2、3 步），刪掉舊版的 `~/.opencode/plugins/switchboard.ts`、`~/.config/opencode/switchboard-instance-id`、`~/.config/opencode/switchboard-session-id`；headless server 的服務設定拿掉 `SWITCHBOARD_DOORBELL`、`SWITCHBOARD_PEER_ALIAS`、`SWITCHBOARD_PEER_PREFIX`。
5. 啟動 OpenCode。
6. 各 session 自己 `register`（或在 `AGENTS.md` 貼好說明後，請它註冊）。

## 手動驗收

目前沒有 OpenCode 外掛的測試框架。上線前用另外起的一支 daemon 與一支 OpenCode server 驗（不要用正式的 daemon 與 server）：

1. 兩個 session A、B 先後註冊並寄信給同一個收件人，再由 A 寄第三封：三封的寄件人依序是 A、B、A。
2. headless 上的 session 收到信：叫醒的那一輪帶著信的內容；它不做任何認領，直接 `send` 回信，寄件人是它自己的名字。
3. 改 session 的標題之後，`list_sessions` 列出的名字跟著變，用新名字寄得到。
4. 直接開 `opencode` 的畫面上的 session：信到時由畫面那支行程開一輪，畫面上看得到；OpenCode server 沒有收到 `prompt_async`。在 TUI 兩次 `/poll` 之間寄信，結果相同。
5. 沒裝身分外掛的 OpenCode 呼叫工具：`register` 建出的不是 `opencode` 的列，也不會掛到別人的名字上；裝了外掛之後，同一條連線上沒帶身分的呼叫被拒絕。
6. Claude Code 或 Codex 的連線在參數裡帶 `opencode` 身分：被拒絕，不會以那個 OpenCode session 的名字寄信。
7. Claude Code 與 Codex 的既有測試全部通過（`bun test`）。

## 已知陷阱

- **OpenCode 不理 SIGTERM**：headless 重啟交給 systemd（unit 已設 `KillSignal=SIGKILL`），不要手動 kill 後乾等。
- **TUI 送出的信少了 `kind`**：`/messages/read` 不回寄件人的種類，TUI 開的那一輪標籤裡沒有 `kind`；daemon 經 server 送的有。
- **同一個 session 開在兩個畫面**：兩邊都會等到信，先讀到的開一輪，另一邊讀到空的就不動作。
- **daemon 剛重啟、TUI 還沒重新掛上 `/poll` 的那幾秒**：信由 server 送，畫面要重開才看得到那一輪。
