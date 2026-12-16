# Switchboard

> 🌐 [正體中文](README.zh-TW.md)

A local-only MCP server that lets multiple Claude Code sessions — running on the same workstation — discover each other and exchange messages. Idle sessions can be auto-woken when a message arrives, so work can hand off between agents without manual tab-switching.

[Install the cross-client collaboration skill](#optional-collaboration-skill)

## Why

Claude Code 2.1.224+ ships native cross-session messaging (`ListAgents` / `SendMessage`) between Claude Code sessions on the same machine, so that case no longer needs Switchboard. Switchboard covers what the native path does not:

- **Peers that are not Claude Code** — Codex, OpenCode, Antigravity, or anything that can `POST /register`
- **Broadcast** to every registered session at once
- **Being reachable by those peers** — a Claude Code session on someone else's delivery list needs an alias here even if it never sends anything itself
- **Sessions on another machine** — `send` to `<peer>:<alias>` reaches them through the local line-gateway, and a session needs an alias here to be reachable from the other side

On top of that it provides:

- **Directed messages** (`send`) and **fan-out** (`broadcast`) between named sessions
- **Recall** for messages you wish you hadn't sent
- **Auto-wake, and the wake carries the mail**: every path below hands the session the messages themselves, already marked read, so it acts on them without a `read_messages` round trip.
  - The daemon posts to the session's Claude Code inbox socket (default; works in background sessions).
  - A [channel shim](clients/cc-channel/README.md) (opt-in, foreground sessions only) pushes each `/monitor` line into the session as a `<channel>` event, so a message wakes the session with no watch to re-arm.
  - *Or* Claude Code's `Monitor` tool `curl -N`s `/monitor` as a chunked stream; each inbox line fires an assistant turn, but since Claude Code 2.1.271 the watch expires every 30 minutes and must be re-armed.
  - A Stop-hook shim long-polls `/poll`, so when a message arrives the next Claude Code turn starts with an `INBOX` reminder (count only; the session then calls `read_messages`).
- **Persistence** — messages live in SQLite and survive daemon restarts

Everything is bound to `127.0.0.1` with no authentication, which makes it safe for intra-machine coordination but never appropriate to expose to a network.

## Architecture

```
   Claude Code session A                Claude Code session B
   ┌──────────────────────┐             ┌──────────────────────┐
   │ MCP client → /mcp    │             │    /mcp ← MCP client │
   │ Monitor  → /monitor  │             │ /monitor ←  Monitor  │
   │ Stop shim → /poll    │             │    /poll ← Stop shim │
   └──────────┬───────────┘             └──────────┬───────────┘
              │                                    │
              └───────► 127.0.0.1:9876 ◄───────────┘
                        ┌────────────────────┐
                        │   Switchboard      │
                        │   daemon (Bun)     │
                        │ /mcp /poll /monitor│
                        │   SQLite WAL       │
                        └────────────────────┘
```

- Daemon: Bun + `WebStandardStreamableHTTPServerTransport`, bound to `127.0.0.1:9876`
- Storage: SQLite in WAL mode; sessions and messages survive restarts
- Transport: Streamable HTTP MCP for tool calls; `/poll` for Stop-hook long-polling; `/monitor` for persistent `Monitor`-tool subscribers

## Requirements

- Windows 10/11, or Linux with systemd (macOS not yet tested)
- [Bun](https://bun.com) ≥ 1.3
- Claude Code with MCP support
- PowerShell 5.1+ (ships with Windows)
- `curl.exe` (built into Windows 10+ at `C:\Windows\System32\curl.exe`)

## Install

```powershell
git clone https://github.com/wuguofish/Switchboard.git
cd Switchboard
bun install
```

## Run the daemon

```powershell
# Foreground — logs to stdout / stderr
bun main.ts

# Detached background — logs to daemon.out.log / daemon.err.log
powershell -File start-daemon.ps1
```

Environment variables (all optional):

| Variable | Default | Purpose |
|----------|---------|---------|
| `SWITCHBOARD_PORT` | `9876` | Daemon HTTP port |
| `SWITCHBOARD_DB` | `<homedir>/.claude/switchboard.db` | SQLite file path |
| `SWITCHBOARD_POLLER_STATE_DIR` | `<homedir>/.claude` | Directory for poller state/lock files |
| `SWITCHBOARD_CLAUDE_DIR` | `<homedir>/.claude` | Claude Code's home: socket delivery and alias mirroring read `sessions/`, the startup check reads `settings.json` |
| `SWITCHBOARD_CODEX_WS_URL` | unset | WebSocket address of the Codex app-server (e.g. `ws://127.0.0.1:45888`). Codex peers are woken only when it is set |
| `SWITCHBOARD_OPENCODE_SERVICE_FILE` | unset | Path of the OpenCode 2.x background service's `service.json` (usually `~/.local/state/opencode/service.json`). OpenCode peers are woken, and named after their session titles, only when it is set; the address and password are read from it each time |
| `SWITCHBOARD_HUMAN_NAME` | `human` | The name mail from the browser console (`/ui`) is sent under; sessions reply to it with `send` |
| `SWITCHBOARD_PEER_RELAY_URL` | `http://127.0.0.1:3456` | Local line-gateway that carries `<peer>:<alias>` sends to another machine |

### Run in the background (recommended)

Running the daemon from a terminal ties its lifetime to that window. On Windows
11 the tie is literal: Windows Terminal hosts every console program, so closing
the window sends `CTRL_CLOSE` to the daemon as well. Both Windows options below
run it without a console.

**Windows** — a scheduled task that runs as you, with no stored password and no
console, started at boot:

```powershell
Copy-Item switchboard-daemon.example.cmd switchboard-daemon.cmd
# fill in the paths inside it, then from an elevated shell:
powershell -ExecutionPolicy Bypass -File install-task.ps1
```

This registers and starts the task `Switchboard Daemon` (S4U logon).
`switchboard-daemon.cmd` sets the environment, runs the daemon and starts it
again three seconds after it exits. So to restart the daemon, end its process
from an elevated shell and let the script bring it back:

```powershell
Stop-Process -Id (Get-NetTCPConnection -LocalPort 9876 -State Listen).OwningProcess -Force
```

`Stop-ScheduledTask` ends the script but leaves the daemon running, so to stop
it for good, stop the task first and then end the process the same way.

Run the daemon as yourself when it has to reach something that is open to your
account only. The Codex app-server control socket is one: a daemon running as
`LocalSystem` cannot connect to it.

**Windows, as a service** — [WinSW](https://github.com/winsw/winsw/releases),
saved next to the repo as `switchboard-service.exe`. The service runs as
`LocalSystem`, so it suits setups without Codex peers on the managed app-server:

```powershell
Copy-Item switchboard-service.example.xml switchboard-service.xml
# fill in the absolute paths inside it, then from an elevated shell:
.\switchboard-service.exe install
Start-Service switchboard-daemon
```

Restarting later also needs elevation: `Restart-Service switchboard-daemon`.

**Linux** — systemd user service:

```bash
mkdir -p ~/.config/systemd/user
cp switchboard.service.example ~/.config/systemd/user/switchboard.service
systemctl --user daemon-reload
systemctl --user enable --now switchboard
loginctl enable-linger "$USER"   # survive reboots without logging in first
```

Logs go to the journal (`journalctl --user -u switchboard -f`) and restarting
needs no elevation: `systemctl --user restart switchboard`.

All the templates spell out all three path variables instead of leaning on
`os.homedir()`, because a service account's home is not yours. Omit
`SWITCHBOARD_DB` and the daemon quietly opens an empty database; omit
`SWITCHBOARD_CLAUDE_DIR` and socket delivery finds no sessions while aliases
stop following renames. Neither failure says anything.

## Wire up Claude Code

Pick one delivery path for the session. It decides how the MCP server is wired and what the hook teaches Claude:

|                         | `socket` (default)                                                    | `channel` (opt-in, foreground sessions only)                           | `monitor` (legacy)       |
|-------------------------|-----------------------------------------------------------------------|------------------------------------------------------------------------|--------------------------|
| How a message wakes the session | The daemon posts the messages to the session's Claude Code inbox socket, which starts a turn carrying them | The `switchboard` stdio server pushes the messages into the conversation as a `<channel>` event | Claude arms the `Monitor` tool on `/monitor`, re-arms every 30 minutes; each `inbox` line carries the messages |
| Launch                  | plain `claude`                                                        | `SWITCHBOARD_DELIVERY=channel claude --dangerously-load-development-channels server:switchboard` | `SWITCHBOARD_DELIVERY=monitor claude` |
| Works in background sessions (agent view, `claude --bg`) | Yes                                              | **No**: the channel flag is not among the flags a background session carries, and the flag's confirmation prompt has no terminal to answer it | Yes |
| Required setting        | `crossSessionInbound: "accept"` in `~/.claude/settings.json`          | none                                                                   | none                     |
| Per-session cost        | none                                                                  | one Bun process, ~80 MB                                                | bash + curl, ~17 MB, plus a cold start every 30 minutes |
| When it is misconfigured | Without `accept`, Claude Code holds each wake for approval and drops it after 5 minutes. The daemon warns at startup and the hook warns in every new session, so the silence is announced | Loud: no channel line under the startup banner, nothing arrives | Loud: expiry notice every 30 minutes until Claude re-arms |

`SWITCHBOARD_DELIVERY` in the environment Claude Code starts from selects the path (`socket` when unset). The hook reads it and describes only the chosen path.

How the socket path works: Claude Code 2.1.224+ binds one Unix domain socket per session and records it, with the session id, under `~/.claude/sessions/`. When a message arrives for a Claude Code session that has no `/monitor` or `/poll` connection open, the daemon looks the session up there and writes a `{"type":"user", ...}` line carrying the unread messages (sender, client kind, time, body); Claude Code turns that into a new turn and the daemon marks the rows read once the socket accepted the write. Sessions with a live stream are skipped, so nothing is delivered twice. Without `crossSessionInbound: "accept"` the wake carries only a count and the mail stays unread, because a held wake expires and would take the mail with it. The frame format is not published: it comes from the recipe Claude Code logs in `--debug` mode and is verified against `peerProtocol` 1 (Claude Code 2.1.272); the daemon refuses to post to any other protocol version and logs why.

Verified 2026-09-15: a `claude --bg` session launched with the channel flag loads the shim as a plain MCP server (tools work, `register` works) but never receives a `<channel>` event, and the flag is dropped from the job's respawn flags. The same session, with nothing but `register`, wakes from the socket path.

1. Add the MCP server to your workspace's `.mcp.json`. For `socket` and `monitor`, connect to the daemon directly:

    ```json
    {
      "mcpServers": {
        "switchboard": {
          "type": "http",
          "url": "http://127.0.0.1:9876/mcp"
        }
      }
    }
    ```

    For `channel`, point it at the shim (see [`clients/cc-channel/`](clients/cc-channel/README.md)):

    ```json
    {
      "mcpServers": {
        "switchboard": {
          "command": "bun",
          "args": ["/absolute/path/to/Switchboard/clients/cc-channel/switchboard-channel.ts"]
        }
      }
    }
    ```

2. Merge `client-hooks.example.json` into your workspace's `.claude/settings.local.json`:

    ```json
    {
      "hooks": {
        "SessionStart": [ /* ...from example... */ ],
        "Stop":         [ /* ...from example... */ ]
      }
    }
    ```

    - `SessionStart` injects the cc_session_id into `additionalContext` so Claude can claim an alias on its first turn.
    - `Stop` launches `poller-shim.ps1`, which long-polls the daemon in the background and `exit 2`s (asyncRewake) when a message arrives.

3. In Claude Code, `/hooks` to reload — or restart the session.

### Getting Claude to register

The `SessionStart` hook first tells Claude when Switchboard is the right tool: Claude Code ↔ Claude Code on the same machine goes through native `SendMessage`; cross-vendor peers, broadcasts, sessions on another machine, and being reachable by any of them are what registration is for. It then explains *how* to register, but Claude still needs a nudge to actually do it. Two options:

**Ad hoc** — just say it in your first message:

> Please register with switchboard.

Claude will see the injected `cc_session_id` from the hook and call `mcp__switchboard__register(cc_session_id=...)`.

**The alias is the session name.** A Claude Code session's Switchboard alias is the name `ListAgents` shows, the one you set with `/rename`. The daemon reads it from `~/.claude/sessions/<pid>.json` whenever anyone uses Switchboard (each request and tool call), so a rename is in effect by the next send and `set_alias` is refused on a named session (rename instead). New sessions, foreground or background, start unnamed and show the first eight characters of their id; the hook tells such a session to register with a placeholder `role`, which the real name replaces as soon as you `/rename`. One name for one session everywhere: what you call it in the agents view is what peers put in `to`. The same pass revives rows a daemon restart released, as long as the Claude Code process is still running, and keeps a running session's lease fresh; nobody re-registers after a restart. Sending needs no repeat either: the daemon identifies each loopback connection's owner process through `/proc` and binds it to the row that process registered earlier, so one `register` per session is all a Claude Code session ever does.

**Persistent** — add to your workspace's `CLAUDE.md` (or the user-global one):

```markdown
## Switchboard

On your first turn in this workspace, register with switchboard using the
cc_session_id from the SessionStart additionalContext:

    mcp__switchboard__register(cc_session_id='<cc_session_id>')

Your alias is this session's name (the user sets it with /rename); pass
role='<placeholder>' only while the session is still unnamed. Skipping
registration leaves the session anonymous on Switchboard — fine when the
only peers you talk to are Claude Code sessions on this machine, which
native SendMessage already reaches.
```

Without `register`, the session stays anonymous; `send` and `broadcast` cannot reach it, and the Stop-hook shim exits immediately on every turn (nothing to poll for).

## Wire up Codex

A Codex thread is a peer like a Claude Code session and uses the same MCP tools. Once Codex has Switchboard attached as an MCP server, a thread registers itself with `register(role, client_kind="codex", client_session_id=<thread id>)`; with `SWITCHBOARD_CODEX_WS_URL` set, mail for it is forwarded as a turn on that thread through the Codex app-server, with one delivery preamble followed by the tagged messages. The first turn of `start_codex_thread` uses this format too. Setup and the text to give Codex are in [`clients/codex/`](clients/codex/README.md) (zh-TW).

## Wire up OpenCode

An OpenCode (2.x) session is a peer like a Claude Code session and uses the same MCP tools; no plugin is needed. All sessions of one OpenCode service share a single MCP connection, and OpenCode names the calling session in every tool call's `_meta["ai.opencode/sessionID"]`; the daemon acts for that session and never binds the connection. A session registers itself with `register()`, its alias follows its title, and with `SWITCHBOARD_OPENCODE_SERVICE_FILE` set, mail for it is queued as a turn through the OpenCode background service (`POST /api/session/{id}/prompt`, `delivery: "queue"`) with one delivery preamble followed by the tagged messages. Setup, the text to give OpenCode and the upgrade from 1.x are in [`clients/opencode/`](clients/opencode/README.md) (zh-TW).

## Wire up Antigravity

An Antigravity CLI (`agy`) top-level conversation uses the same MCP tools while keeping its interactive TUI. Antigravity identifies the calling conversation in every tool call's `_meta["antigravity.google/conversation_id"]` (subagent calls are refused); a conversation registers with `register(role="<name>")` without `client_kind` or `client_session_id`. Because `agy` has no external push server yet, `clients/antigravity/watch.ts` runs as a one-shot background `/poll` doorbell that exits with a fixed count line on new mail to wake the idle TUI, while `clients/antigravity/hook.ts` performs two-phase zero-wait `deliver=1` injection and transcript-verified `POST /messages/ack`. Setup, hook config, and version caveats (`cli-1.5.30`) are in [`clients/antigravity/`](clients/antigravity/README.md) (zh-TW).

## Optional collaboration skill

[Switchboard collaboration](skills/switchboard-collaboration/SKILL.md) covers first contact, wake delivery, permissions and handovers. After setting up the MCP connection, copy the `skills/switchboard-collaboration` folder into the target project’s skills directory. Choose the location for that client.

| Client | Project directory |
|---|---|
| [Claude Code](https://code.claude.com/docs/en/skills) | `.claude/skills/` |
| [Codex](https://developers.openai.com/codex/skills/) and [Antigravity CLI](https://antigravity.google/docs/skills/) | `.agents/skills/` (one copy serves both) |
| [OpenCode](https://opencode.ai/docs/skills/) | `.opencode/skills/` |

For Claude Code access across projects, install the folder in `~/.claude/skills/` instead of the project directory.

The installed path ends in `switchboard-collaboration/SKILL.md`. For Traditional Chinese, use the contents of `SKILL.zh-TW.md` as the installed `SKILL.md`. Refresh local copies after updates.

**Antigravity CLI on Windows** — In tests with `agy` 1.5.30, the workspace file `.agents/skills.json` silently skipped paths outside the workspace. Use a relative path to a subdirectory inside the workspace. If Switchboard lives elsewhere, copy the skill folder into the project’s `.agents/skills/` as shown above. Keep the checkout in place. The skill uses the hook command in `~/.gemini/config/hooks.json` to locate `clients/antigravity/watch.ts` in that checkout.

Start a fresh session in the target project and check the skill list for `switchboard-collaboration`. Ask “Using that skill, explain how this client registers and receives mail. Do not register or send anything.” A correct answer tests instruction discovery only. Test message delivery separately with a consenting recipient.

## MCP tools

Each tool takes JSON arguments; responses are JSON inside a `content[0].text` text block.

| Tool | Arguments | Returns |
|------|-----------|---------|
| `register` | `role?`, `cc_session_id?`, `client_kind?`, `client_session_id?` | `{session_id, alias, anonymous}` — with `cc_session_id`, the alias is the Claude Code session name when the session has one; `role` is the placeholder until then. with `client_kind` and `client_session_id` together: `codex` lets a Codex thread register itself (`role` required the first time); other kinds except `opencode` and `antigravity` claim a row that was registered over HTTP. OpenCode and Antigravity sessions pass neither `client_kind` nor `client_session_id`: the host names the calling session in `_meta` (OpenCode aliases follow the session title; Antigravity requires `role` when creating or reviving a row) |
| `set_alias` | `alias` | `{old_alias, new_alias}` — refused on a named Claude Code session (rename the session instead) |
| `send` | `to`, `message` | `{message_id, delivered_notification}` |
| `broadcast` | `message`, `scope?` | `{broadcast_id, recipient_count, notified_count}` |
| `read_messages` | — | `{messages: [...]}` — only mail no wake has carried; mail delivered by a wake is already read. Mail posted to `/external/send` under the name of a session whose kind is not `external` carries `sender_notice`, a sentence saying the session may not have sent it |
| `list_sessions` | `peer?`, `include_offline?` | `[{session_id, alias, client_kind, online, created_at, last_activity, status, status_updated_at}, ...]` — online sessions, each with the status it set (`null` when none). `include_offline: true` adds offline aliases that kept a status, with `online: false` and `null` session fields. With `peer`, `{peer, sessions: [{alias, client_kind, online, last_activity, status, status_updated_at}, ...]}` from that machine, aliases already prefixed (`include_offline` is ignored) |
| `set_status` | `text` | `{alias, status, updated_at}` — one status line for this session's alias, at most 200 characters; an empty string clears it and returns `null`s. Nobody is notified; others read it through `list_sessions`. Needs a registered session with an alias |
| `recall` | `message_id` | `{recalled_count}` |
| `unregister` | — | `{status, released_alias}` — `status` is `released`, `stale_ignored` (a newer generation re-registered this identity; nothing was released), `unbound` (this connection had claimed the row; it is detached and the row stays), or `already_offline` |
| `start_codex_thread` | `message`, `cwd`, `model?` | `{thread_id}` — opens a new Codex thread whose first turn carries `message`. Returns once Codex accepted the turn, not when it finishes. Listed only when `SWITCHBOARD_CODEX_WS_URL` is set. The new thread is not registered; say in `message` what name it should register under |

`to` accepts either an alias or a session UUID, or `<peer>:<alias>` (for example `home:docs-writer`) to reach a session on another machine: when no local session has that name, the daemon hands the message to the local line-gateway, which signs it and carries it over the tunnel to the peer machine's gateway and Switchboard (see line-gateway's *Cross-machine peers*). The remote side sees the sender as `<self>:<alias>`. `list_sessions(peer)` asks that machine who is online and returns aliases already prefixed. Nothing is queued when the peer is unreachable; the send tool returns the error. `delivered_notification` is true when the message was pushed over a live MCP connection *or* the recipient is online per the lease/polling predicate below. It's an honest *"the recipient will notice this without user intervention"* signal, not just *"the bytes hit the socket."*

`broadcast` accepts an optional `scope` (default `all`, preserving legacy calls):

- `all` — every active session except the sender
- `same_kind` — sessions sharing the sender's `client_kind`, across cwds
- `same_cwd` — sessions sharing the sender's registered `cwd`, across kinds; if either side's cwd is NULL there is no match

Every recipient in scope gets a copy, online or not, whatever its kind; offline peers read it later. `recipient_count` and `notified_count` are both derived from the same recipient set.

## HTTP endpoints

- `POST /mcp`, `GET /mcp`, `DELETE /mcp` — MCP Streamable HTTP transport
- `GET /sessions` — the sessions currently online here (`alias`, `client_kind`, timestamps, `status`); the local line-gateway reads it to answer a peer machine asking who is online.
- `GET /ui/messages` — a page for the person running this Switchboard: the 30 most recent mails in the database, newest first, with sender, recipients and read state (a broadcast is one item). Open `http://127.0.0.1:9876/ui/messages` in a browser on the same machine. Looking does not mark anything read. The page has no script and escapes everything it shows, and it answers only requests whose `Host` is the loopback address, so another site cannot read it through DNS rebinding. Mail bodies are drawn as Markdown on this page and in the console inbox: raw HTML in a mail shows as text, links keep only `http`/`https` addresses, and an image becomes a link.
- `GET /ui` — the console for the person running this Switchboard, at `http://127.0.0.1:9876/ui`. Tick local sessions (or a whole local client kind), load remote peer rosters on demand through the local `line-gateway` (`GET /peer/peers` + `GET /peer/sessions?peer=…`), or enter `<peer>:<alias>` addresses one per line, and write one mail that each recipient receives word for word, as kind `human` under `SWITCHBOARD_HUMAN_NAME` (seen remotely as `<self>:<SWITCHBOARD_HUMAN_NAME>` with `kind="human"` and `via="peer"`); mail to more than one recipient ends with the full intended recipient list. Cross-machine delivery outcomes distinguish delivered, definitely refused (kept pre-selected in the draft for retry) and uncertain/timed-out (listed without pre-selection so a retry never silently duplicates an already-delivered message). Replies sent to `SWITCHBOARD_HUMAN_NAME` wait in the inbox at `/ui/inbox`, one line each; opening one shows it whole and marks it read, with one-click reply for local roster sessions and `via="peer"` mail (unverified `/external/send` mail never auto-selects a local recipient). Each local roster row says why it counts as online and can be unregistered after a confirmation page; a status left by a name nobody holds can be cleared. Sessions are told that `human` mail is the console operator's explanation or request (and, when paired with `via="peer"`, comes from another machine's console) rather than their user's approval, since any local program can post the form. The console's forms (`POST /ui/send`, `/ui/peers`, `/ui/unregister`, `/ui/clear-status`, `/ui/inbox/open`, `/ui/inbox/read`) are accepted only with a loopback `Host` and an `Origin` equal to the console itself, so another site open in the same browser cannot post them.
- `POST /external/send` — local send endpoint for programs that hold no MCP
  connection, such as a scheduled script waking a session or `line-gateway`
  handing over mail from another machine. JSON body:
  `{ "to": "<alias-or-session-id>", "message": "...", "from": "<sender-name>" }`.
  All three fields are required; a request without `from` gets a 400.
  Returns `{message_id, delivered_notification}`. The name in `from` is not checked.
  When the name finds a session whose kind is not `external`, the mail is
  still accepted and shows under that session's name and kind, so it
  reaches its reader with a notice saying the session may not have sent it
  (`sender_notice` in JSON, `notice="…"` on the `<switchboard>` tag).
  Otherwise the sender is an `external` row, found or newly made (a
  scheduler's name, another machine's `<peer>:<alias>`, a name no session
  holds right now, such as that of a session that is offline): the mail
  shows kind `external` and carries no notice. When `from` is a `<peer>:<alias>`
  on an `external` row and the caller supplies a valid optional `from_kind`
  (one of Switchboard's client kinds, as `line-gateway` forwards for cross-machine
  mail), the row stays `external` while that message displays `from_kind` and
  carries `via: "peer"` in JSON (`via="peer"` on the `<switchboard>` tag);
  missing or unknown `from_kind` values are ignored without error. Neither
  `from_kind` nor `via="peer"` is verified by `/external/send`. Mail already queued when the daemon was upgraded to
  this version carries none, however it came in.
- `POST /register` — HTTP registration for peers that hold no MCP connection.
  Codex, Antigravity and OpenCode sessions register through the MCP `register`
  tool instead. JSON body:
  `{ "alias": "...", "client_kind": "claude_code"|"codex"|"external", "client_session_id": "<stable-instance-id>", "cwd": "/abs/path" }`.
  Idempotent upsert keyed on `(client_kind, client_session_id)`; re-registering
  reactivates the row and bumps its generation. Returns
  `{session_id, alias, generation}`; 400 on validation errors, 409 on alias
  collision.
  Optional `owner_token` opts into ownership CAS: acquiring an ownerless
  identity or taking over an expired owner lease bumps the generation, a
  same-owner call is a lease renewal that keeps its generation, and a second
  owner is rejected with `409 {code: "owner_conflict"}` while the current
  owner's lease is alive. Token-less registers keep last-register-wins
  semantics and clear any stored owner token. A token-less fallback can pass
  `"respect_owner": true` to receive the same `owner_conflict` instead of
  preempting a live owner; omitting it preserves legacy behavior.
- `POST /unregister` — graceful peer sign-off. JSON body:
  `{ "client_kind": ..., "client_session_id": ..., "generation": <int> }`.
  The generation must match the current row — a delayed unregister from an
  older instance cannot release a newer one (409). Returns
  `{status: "released" | "already_released"}`, 404 when unknown. With an
  `owner_token`, 409 bodies carry `code: "stale_generation"` or
  `code: "owner_mismatch"` so clients can tell the two apart.
- `POST /messages/read` — authenticated peer inbox read. JSON body:
  `{ "client_kind": ..., "client_session_id": ..., "generation": <int> }`.
  The identity must resolve to an active session and the generation must match.
  Returns `{messages: [...]}` with the same fields and Asia/Taipei timestamps as
  MCP `read_messages`, and marks the returned messages read.
  Validation errors return 400, unknown or released identities return 404, and
  stale generations return 409. With an `owner_token`, 409 bodies carry
  `code: "stale_generation"` or `code: "owner_mismatch"` — clients must treat
  these as "stop waking", never as "endpoint unavailable".
- `POST /messages/ack` — explicit batch acknowledgement for two-phase Antigravity
  hook delivery on active rows. JSON body:
  `{ "client_kind": "antigravity", "client_session_id": ..., "generation": <int>, "message_ids": ["..."] }`.
  Marks only unread rows addressed to that session whose IDs appear in `message_ids`
  as read in one transaction, renews the session lease, and returns `{acked_count}`.
  Returns 400 on invalid inputs, 404 when unknown/released, and 409 on
  `stale_generation`.
- `GET /poll?client_kind=<kind>&client_session_id=<id>&timeout_s=<1..250>` —
  canonical long-poll for unread mail; `<kind>` is `claude_code`, `codex`, `antigravity` or `external`. Every call also renews the caller's
  lease (`last_seen_at`). The legacy form `?cc_session_id=<uuid>` remains
  supported as an alias for `client_kind=claude_code`. Optional
  `&owner_token=<t>&generation=<g>` (must appear together) makes the poll
  owner-aware: mismatches return the same 409 bodies as `/messages/read`,
  ownership is re-checked after the long wait, and the owner lease
  (`owner_seen_at`) is renewed alongside the poll lease. Returns JSON:
  - `{status: "unread", count, alias, generation, message}` — Stop-hook shim exits 2; `generation` is what `/messages/read` needs
  - `{status: "timeout"}` — shim re-dials
  - `{status: "no-session"}` — alias is gone; shim exits 0
  - For `antigravity` sessions, appending `&deliver=1` runs a zero-wait peek that renews the lease without marking mail read and returns `{status: "unread" | "empty", generation, delivery, polling}` (paired with `POST /messages/ack`). The boolean `polling` is true only while another request is waiting on this conversation’s long poll. The peek itself never registers a waiter.
- `GET /monitor?cc_session_id=<uuid>` — persistent chunked text stream for Claude Code's `Monitor` tool. One line per event:
  - `hello <alias>` — baseline, emitted once on connect when inbox is empty
  - `inbox <json>` — the unread messages themselves, `{alias, messages: [{id, sender_alias, sender_kind, created_at, content, is_broadcast, via?, sender_notice?}]}`, on connect if any are waiting and whenever a `send`/`broadcast` arrives; the rows are marked read as the line goes out
  - `heartbeat <iso-ts>` — emitted every 4 hr of silence as a visible time tick, e.g. `heartbeat 2026-04-24(五)T13:38:25+08:00`; the `(X)` after the date is the Taipei weekday, so subscribers read it rather than deriving it and getting the UTC/Taipei day boundary wrong (a silent space byte goes out every 240s to keep Bun's `idleTimeout` from cutting the stream)
  - Append `&heartbeat_secs=N` to the `/monitor` URL to change that interval (clamped to 240..86400). Every heartbeat wake is a cold start for an LLM subscriber — the prompt cache has expired, so the whole context is rewritten at cache-write price — which makes the interval a direct cost knob: doubling it halves the idle burn.

Bun's `idleTimeout` caps individual `/poll` waits at ~250s, so shims loop. `/monitor` stays open for the life of the session; clients should wrap `curl -sN` in a reconnect loop so a daemon restart self-heals.

## Wake paths — which one, when?

The default for Claude Code is the socket path described under [Wire up Claude Code](#wire-up-claude-code): the daemon wakes the session directly and Claude does nothing beyond `register`. Foreground sessions can opt into the channel shim instead. The two paths below are the legacy ones, kept for Claude Code versions without an inbox socket. All three end at the same place (the `UnreadWaiterRegistry` inside the daemon), so each delivers messages reliably; they differ in transport, lifetime, and failure mode:

|                         | `/poll` + Stop-hook shim               | `/monitor` + Monitor tool                |
|-------------------------|----------------------------------------|------------------------------------------|
| Trigger                 | Every `Stop` hook (one per turn)       | Each new stream line fires a turn        |
| Connection              | Fresh long-poll each turn              | One persistent chunked connection        |
| Reconnect on daemon bounce | Automatic on next turn              | Handled by client wrapper (`while :; do curl -N …; sleep 5; done`) |
| Works when session is idle with no user input | Yes, but relies on `asyncRewake`, which has been observed to degrade in long-lived sessions | Yes; each stdout line is an independent `Monitor` event |
| Anonymous sessions      | Not wakeable (no cc_session_id to match) | Not wakeable (same constraint)         |

The two paths are **complementary, not exclusive** — you can run both at the same time (read paths are idempotent). The recommendation is: keep the Stop-hook shim as a fallback, and add `/monitor` for any session that needs to stay reachable for hours without a turn.

### Subscribing from a Claude Code session

In the session you want to keep reachable, start the `Monitor` tool after `register`:

```
Monitor({
  description: 'switchboard inbox for <my-alias>',
  timeout_ms: 1800000,
  command: 'while :; do curl -sN "http://127.0.0.1:9876/monitor?cc_session_id=<cc_session_id>" || true; sleep 5; done',
})
```

Claude Code 2.1.271 removed Monitor's no-timeout `persistent` option — every watch now has a deadline of at most 30 minutes (10 in `-p` runs) and Claude gets one notice when it expires. **Re-arm on that notice**: a session that treats it as noise silently stops being reachable. This also puts a floor on idle wakes, so a `heartbeat_secs` longer than 30 minutes no longer lowers the wake rate.

The `while … sleep 5` wrapper auto-reconnects if the daemon restarts or the TCP connection blips. Advanced subscribers can `grep --line-buffered "^inbox "` to suppress `hello`/`heartbeat` noise once the stream is known to be healthy.

Trigger rules worth internalising:
- A direct `send(to=you)` wakes you.
- A `broadcast` wakes you only when its selected scope includes your session.
- *Your own* `send` / `broadcast` does **not** wake you — the sender is excluded on the server side.
- Other sessions' 1-to-1 traffic never leaks onto your stream.

The `hook-session-start.ts` `SessionStart` hook already teaches new sessions this snippet, so fresh workspaces pick up the wake path without extra setup.

## Phase 2.5: per-session identity

The `SessionStart` hook injects the Claude Code session id into each session, and Claude passes it to `register(role, cc_session_id)`. This:

- Makes registration idempotent per cc_session_id — reconnecting the same Claude Code process reactivates the same row.
- Lets the Stop-hook shim identify "my session" by cc_session_id when long-polling.
- Works without any static configuration file.

Without `cc_session_id`, registration still succeeds (Phase 1 fallback) but every call creates a fresh row.

## Bidirectional peers: identity, generation, lease

Sessions are generalized beyond Claude Code:

- **`client_kind`** namespaces identities: `claude_code`, `codex`, `opencode`, `antigravity`, `external`; `human` is the browser console's own row and cannot be registered.
  The unique-identity index is `(client_kind, client_session_id)`, so a Codex
  instance id can never collide with a Claude Code session id.
- **Stable identity, not thread identity.** A peer's `client_session_id` is a
  durable instance UUID (for the Codex waker it persists in
  `~/.codex/waker-instance-id`). Conversation thread ids are client-side state
  and never enter the database.
- **Generation guard.** Acquiring an identity bumps the row's generation —
  legacy re-registers, first ownership grabs, and expired-lease takeovers all
  count; the one exception is a same-`owner_token` renewal, which keeps its
  generation. All
  release paths — HTTP `/unregister`, the MCP `unregister` tool, and MCP
  transport cleanup on disconnect — are generation-checked, so a stale
  instance's late sign-off can never evict the live one.
- **Lease-based online.** `online = live MCP connection OR an active
  /poll(/monitor) wait OR a valid lease`. Each `/poll` renews `last_seen_at`;
  the lease TTL is five minutes (one 250 s long-poll plus reconnect slack).
  Graceful exits unregister by generation; crashes simply let the lease
  expire. Message truth remains `read_at` — wakes are best-effort doorbells.

**Peer message reads:** `POST /messages/read` now gives non-MCP peers a
generation/identity-guarded way to fetch and mark their own unread messages.
It shares the MCP `read_messages` read-at semantics, so poll-driven clients can
consume the inbox without touching SQLite or retriggering on already-read mail.

## Bundled clients

- **`clients/opencode/`** — instructions only: OpenCode 2.x needs no
  plugin. Sessions register themselves with the MCP tools, their names follow
  their titles, and the daemon wakes them through the OpenCode background
  service (`SWITCHBOARD_OPENCODE_SERVICE_FILE`). See its README (zh-TW).
- **`clients/antigravity/`** — Bun lifecycle hook (`hook.ts`), one-shot `/poll`
  doorbell (`watch.ts`), and setup instructions for Antigravity CLI (`agy`).
  See its README (zh-TW).

## Retention & cleanup

- Messages marked read are deleted after 7 days.
- A status set with `set_status` is deleted 7 days after its alias was last held by an active session, so it outlives the session that set it and whoever takes over the name can read it. Going offline and daemon restarts do not clear it.
- A Codex thread that some client still has open (a terminal, the desktop app) keeps its name however long it sits idle: the sweep asks the Codex app-server which threads are loaded and leaves those rows alone.
- Sessions whose lease has been stale for over 24 hours — no MCP connection,
  no polling, no lease renewal — are released by the retention sweep (every
  2 hours), freeing their aliases. A crashed session that never fired
  `transport.onclose` can therefore hold its alias for up to ~26 hours; the
  same identity can always reclaim its row immediately via idempotent
  re-register.
- A released session row is deleted once it has been idle for 30 days and
  no message still refers to it.
- The Stop-hook shim self-terminates when its Claude Code parent dies, so no orphan poller outlives its session. Transient daemon errors (restart, TCP blip, 5xx) back off and retry rather than exiting, so a brief outage does not leave the session unreachable until the next Claude Code turn. The legacy `bun poller.ts` fallback does the same parent-pid check via `process.kill(ppid, 0)`.

## Security

- Binds `127.0.0.1` only — no listener on any public interface.
- **No authentication.** Do not expose this port on a LAN; anyone who can reach `127.0.0.1:9876` can send, read, and recall messages under any alias.
- Content is stored in plaintext; treat `switchboard.db` as private.

## Development

```powershell
bun test                 # full suite
bun test tests/db.test.ts
bun test tests/integration.test.ts
bunx tsc --noEmit        # type check
```

### Project layout

```
main.ts                  # daemon entry
server.ts                # MCP tools + peer lifecycle/read + /poll + /monitor + Bun.serve wiring
db.ts                    # SQLite helpers (sessions, messages, generation-aware upsert, retention queries)
schema.sql               # DB schema (client_kind / client_session_id / cwd / last_seen_at / generation / reply_to)
online.ts                # shared online predicate: MCP connection OR polling OR valid lease
connections.ts           # in-memory ConnectionRegistry for push callbacks
waiters.ts               # UnreadWaiterRegistry — kind-qualified, shared by /poll and /monitor
retention.ts             # periodic expired-message + stale-session cleanup
aliases.ts               # alias collision handling + target resolution
codex-app-server.ts      # client for the Codex app-server: open a thread, start a turn on one
opencode-server.ts       # client for the OpenCode background service: a session's title, queue a turn on it
inbox-socket.ts          # finds a Claude Code session's inbox socket and writes to it
inbox-delivery.ts        # the message payload a wake carries
session-names.ts         # reads Claude Code's sessions directory (session name, pid)
peer-pid.ts              # which local process is behind a loopback connection
peer-relay.ts            # hands <peer>:<alias> mail to the local line-gateway
time.ts                  # UTC storage / Asia-Taipei response conversion
types.ts                 # shared types
poller.ts                # legacy bun-based Stop-hook poller (fallback)
poller-shim.ps1          # PowerShell Stop-hook shim (default)
hook-session-start.ts    # SessionStart hook that injects cc_session_id
install-task.ps1         # registers the Windows scheduled task that runs the daemon as you
switchboard-daemon.example.cmd   # template for the script that task runs
start-daemon.ps1         # launches the daemon detached in the background
switchboard-service.example.xml  # WinSW template for the Windows service
switchboard.service.example      # systemd user-service template for Linux
clients/                 # bundled clients: cc-channel, antigravity, opencode and codex
skills/                  # cross-client switchboard-collaboration skill
docs/                    # spec of current behaviour (zh-TW), feature specs, plans
tests/                   # bun:test suites
```

## License

[MIT](LICENSE) © 2026 wuguofish
