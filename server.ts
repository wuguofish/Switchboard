/**
 * server.ts — Switchboard MCP Server bootstrap
 *
 * Uses Bun.serve() + WebStandardStreamableHTTPServerTransport (Bun/Deno/CF Workers variant).
 * Each distinct MCP session gets its own Server + Transport pair, created on the
 * first (initialize) POST request. Subsequent requests for the same Mcp-Session-Id
 * are routed to the existing transport via the sessionMap.
 *
 * Per-session switchboard state (switchboardSessionId) is captured in a closure
 * so tool handlers always know which switchboard session they belong to.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js'
import type { Database } from 'bun:sqlite'
import { openDatabase, createSession, createClientSession, findSessionById, findSessionByAlias, findSessionByCcSessionId, findAnySessionByCcSessionId, findSessionByClientSessionId, findAnySessionByClientSessionId, registerClientSession, unregisterClientSession, updateLastActivity, updateLastSeen, updateOwnerSeen, releaseSession, releaseSessionIfGeneration, insertMessage, insertBroadcast, fetchUnreadForRecipient, markMessagesRead, ackMessagesForSession, listAllSessions, recallMessage, countUnreadBySessionId, OwnershipConflictError, setSessionStatus, clearSessionStatus, listSessionStatuses } from './db'
import { ConnectionRegistry, type PushCallback } from './connections'
import { setAliasWithCollisionCheck, resolveTarget, UnknownTargetError } from './aliases'
import {
  DEFAULT_PEER_RELAY_URL, DEFAULT_UI_PEER_SESSIONS_TIMEOUT_MS, PeerRelayError,
  isValidPeerName, listKnownPeers, listPeerSessions, parsePeerTarget, relayToPeer,
} from './peer-relay'
import { toTaipeiISOString, toTaipeiHeartbeatString } from './time'
import { codexRowsHeldOpen, startRetentionLoop } from './retention'
import { UnreadWaiterRegistry } from './waiters'
import { crossSessionInboundSetting, inboxWakeText, wakeInboxSocket } from './inbox-socket'
import { inboxDeliveryLine, inboxDeliveryText, inboxDeliveryTextWithPreamble, UNVERIFIED_SENDER_NOTICE, type InboxDelivery } from './inbox-delivery'
import { isRecordProbablyRunning, isRecordVerifiedRunning, readSessionRecords, type SessionRecord } from './session-names'
import { normalizeAddress, peerPidForConnection, type Endpoint } from './peer-pid'
import { connectCodexAppServer, type CodexAppServer } from './codex-app-server'
import { connectOpencodeService, opencodeTitleAsName, type OpencodeServer } from './opencode-server'
import { defaultSessionsDir } from './inbox-socket'
import type { BroadcastScope, ClientKind, MessageRow, SessionRow } from './types'
import { isSessionOnline, onlineReason } from './online'
import { handleRecentMailPage, hasLoopbackHost } from './ui-messages'
import {
  MESSAGE_MAX_LENGTH, consoleRedirect, countUnreadHumanMail, draftRecipients, findHumanMail, isOwnPagePost,
  listHumanInbox, markHumanInboxRead, markHumanMailRead, noticeFor, parseSendForm, renderConsolePage,
  renderInboxPage, renderMailPage, renderUnregisterPage, resolveDraftPeerTargets, seeOther, uiPageResponse,
  withRecipientList,
  type ConsoleDeliveryReport, type ConsoleSession, type ConsoleView, type HumanMail,
  type LoadedPeerRoster, type MailReplyAction, type SendDraft,
} from './ui-console'

export interface ServerHandle {
  stop(): Promise<void>
}

interface SessionEntry {
  transport: WebStandardStreamableHTTPServerTransport
  mcpServer: Server
  isAntigravity?: boolean
  /** Client-side port of the latest request on this MCP session. */
  /** Where the latest request on this MCP session came from. */
  client?: Endpoint
  /** Claude Code session id of the peer process, resolved once per port; null when unknown. */
  /** The Claude Code session found behind `peerLookupClient`; null when none was. */
  peerCcSessionId?: string | null
  peerLookupClient?: Endpoint
  peerLookupAt?: number
}

const CLIENT_KINDS: readonly ClientKind[] = ['claude_code', 'codex', 'opencode', 'antigravity', 'external', 'human']
/** The kinds a client can hold a row as. `human` rows belong to the browser console alone. */
const SESSION_KINDS: readonly ClientKind[] = CLIENT_KINDS.filter((kind) => kind !== 'human')
/** The name the person at the browser console sends under when SWITCHBOARD_HUMAN_NAME is unset. */
const DEFAULT_HUMAN_NAME = 'human'
const BROADCAST_SCOPES: readonly BroadcastScope[] = ['all', 'same_kind', 'same_cwd']
/** Counted in code points, so one CJK character or emoji is one character. */
const STATUS_MAX_CHARS = 200
/** Least time between two title lookups for one OpenCode session. */
const OPENCODE_MIRROR_INTERVAL_MS = 5_000
/** The only address the daemon listens on. */
const LOOPBACK_ADDRESS = '127.0.0.1'
/** How long a peer lookup that found no session is trusted before it is tried again. */
const PEER_LOOKUP_MISS_TTL_MS = 5_000

/** Where OpenCode 2.x names the calling session in every tools/call. */
const OPENCODE_SESSION_META_KEY = 'ai.opencode/sessionID'

const OPENCODE_IDENTITY_MISSING =
  'this connection has carried OpenCode sessions, so every call must name its session in ' +
  `_meta["${OPENCODE_SESSION_META_KEY}"]; this one did not`
const OPENCODE_IDENTITY_ON_BOUND_CONNECTION =
  'this connection is registered as a session of its own and cannot act for an OpenCode session'
const OPENCODE_NOT_REGISTERED = 'this OpenCode session is not registered; call register first'
const OPENCODE_KIND_IN_ARGUMENTS =
  'client_kind "opencode" is not accepted here: OpenCode names its session in _meta itself; call register() without client_kind'

/** How Antigravity identifies its MCP client and per-call conversation in tools/call _meta. */
const ANTIGRAVITY_CLIENT_NAME = 'antigravity-client'
const ANTIGRAVITY_META_PREFIX = 'antigravity.google/'
const ANTIGRAVITY_CONVERSATION_META_KEY = 'antigravity.google/conversation_id'
const ANTIGRAVITY_ROOT_META_KEY = 'antigravity.google/root_conversation_id'
const ANTIGRAVITY_PARENT_META_KEY = 'antigravity.google/parent_conversation_id'

const ANTIGRAVITY_IDENTITY_MISSING =
  `Antigravity tool calls must name a non-empty _meta["${ANTIGRAVITY_CONVERSATION_META_KEY}"]`
const ANTIGRAVITY_ROOT_MISSING =
  `Antigravity tool calls must name a non-empty _meta["${ANTIGRAVITY_ROOT_META_KEY}"]`
const ANTIGRAVITY_SUBAGENT_REFUSED =
  'only top-level Antigravity conversations may use Switchboard; subagent calls are refused'
const ANTIGRAVITY_IDENTITY_ON_BOUND_CONNECTION =
  'this connection is registered as a session of its own and cannot act for an Antigravity session'
const ANTIGRAVITY_ARGS_IDENTITY_REFUSED =
  'Antigravity names its conversation in _meta; do not pass cc_session_id, client_kind, or client_session_id in tool arguments'
const ANTIGRAVITY_NOT_REGISTERED =
  'this Antigravity session is not registered; call register(role="<name>") first'
const ANTIGRAVITY_KIND_IN_ARGUMENTS =
  'client_kind "antigravity" is not accepted here: Antigravity names its conversation in _meta itself; call register(role) without client_kind'
const MIXED_META_IDENTITY =
  'tool call _meta cannot carry both OpenCode and Antigravity session fields'

/** The kinds an MCP register call may name in arguments; OpenCode and Antigravity name their sessions in _meta instead. */
const MCP_REGISTER_KINDS: readonly ClientKind[] = SESSION_KINDS.filter(
  (kind) => kind !== 'opencode' && kind !== 'antigravity',
)
/** The kinds HTTP /register serves: OpenCode and Antigravity sessions register over MCP via _meta only. */
const HTTP_REGISTER_KINDS: readonly ClientKind[] = MCP_REGISTER_KINDS
/** The kinds HTTP /poll serves: Antigravity's background watcher and hook poll here, while OpenCode is woken by its service. */
const POLL_KINDS: readonly ClientKind[] = SESSION_KINDS.filter((kind) => kind !== 'opencode')

type ToolResult = { content: Array<{ type: 'text'; text: string }> }

function textResult(body: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(body) }] }
}

/** The OpenCode session a tool call's _meta names, or null when it names none. */
function opencodeSessionIdInMeta(meta: unknown): string | null {
  const sessionId = (meta as Record<string, unknown> | undefined)?.[OPENCODE_SESSION_META_KEY]
  return typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null
}

/** Extract clientInfo.name from an MCP initialize payload (single request or JSON-RPC batch). */
function initClientName(body: unknown): string | null {
  const initReq = Array.isArray(body) ? body.find(isInitializeRequest) : (isInitializeRequest(body) ? body : null)
  const name = (initReq as { params?: { clientInfo?: { name?: unknown } } } | null)?.params?.clientInfo?.name
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null
}

/** Validate a top-level Antigravity tool call's _meta and arguments, returning its conversation_id. */
function validateAntigravityTopLevelCall(
  metaObj: Record<string, unknown> | null,
  args: Record<string, unknown>,
): string {
  const rawConvId = metaObj?.[ANTIGRAVITY_CONVERSATION_META_KEY]
  if (typeof rawConvId !== 'string' || rawConvId.trim() === '') {
    throw new Error(ANTIGRAVITY_IDENTITY_MISSING)
  }
  const rawRootId = metaObj?.[ANTIGRAVITY_ROOT_META_KEY]
  if (typeof rawRootId !== 'string' || rawRootId.trim() === '') {
    throw new Error(ANTIGRAVITY_ROOT_MISSING)
  }
  const convId = rawConvId.trim()
  const rootId = rawRootId.trim()
  const rawParentId = metaObj?.[ANTIGRAVITY_PARENT_META_KEY]
  if (rawParentId !== undefined || convId !== rootId) {
    throw new Error(ANTIGRAVITY_SUBAGENT_REFUSED)
  }
  if (
    args.cc_session_id !== undefined ||
    args.client_kind !== undefined ||
    args.client_session_id !== undefined
  ) {
    throw new Error(ANTIGRAVITY_ARGS_IDENTITY_REFUSED)
  }
  return convId
}

class RequestValidationError extends Error {}

function requireBroadcastScope(value: unknown): BroadcastScope {
  if (value === undefined) return 'all'
  if (
    typeof value !== 'string' ||
    !BROADCAST_SCOPES.includes(value as BroadcastScope)
  ) {
    throw new Error(`scope must be one of: ${BROADCAST_SCOPES.join(', ')}`)
  }
  return value as BroadcastScope
}

function matchesBroadcastScope(
  sender: SessionRow,
  recipient: SessionRow,
  scope: BroadcastScope,
): boolean {
  if (scope === 'all') return true
  if (scope === 'same_kind') {
    return recipient.client_kind === sender.client_kind
  }
  return (
    sender.cwd !== null &&
    recipient.cwd !== null &&
    recipient.cwd === sender.cwd
  )
}

function requireJsonObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RequestValidationError('request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

function requireHttpRegisterKind(body: Record<string, unknown>): ClientKind {
  return requireClientKind(body, HTTP_REGISTER_KINDS)
}

function requireNonEmptyString(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = body[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RequestValidationError(
      `${field} is required and must be a non-empty string`,
    )
  }
  return value.trim()
}

function requireClientKind(
  body: Record<string, unknown>,
  accepted: readonly ClientKind[] = SESSION_KINDS,
): ClientKind {
  const value = body.client_kind
  if (typeof value !== 'string' || !accepted.includes(value as ClientKind)) {
    throw new RequestValidationError(
      `client_kind must be one of: ${accepted.join(', ')}`,
    )
  }
  return value as ClientKind
}

function requireGeneration(body: Record<string, unknown>): number {
  const value = body.generation
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new RequestValidationError(
      'generation is required and must be a positive integer',
    )
  }
  return value as number
}

function optionalNonEmptyString(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RequestValidationError(
      `${field} must be a non-empty string when provided`,
    )
  }
  return value.trim()
}

function optionalBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const value = body[field]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new RequestValidationError(`${field} must be a boolean when provided`)
  }
  return value
}

function requireStringArray(
  body: Record<string, unknown>,
  field: string,
): string[] {
  const value = body[field]
  if (!Array.isArray(value)) {
    throw new RequestValidationError(`${field} is required and must be an array of non-empty strings`)
  }
  return value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new RequestValidationError(`${field} must contain only non-empty strings`)
    }
    return item.trim()
  })
}

function ownershipMismatchResponse(
  session: SessionRow,
  generation: number,
  ownerToken: string,
): Response | null {
  if (session.generation !== generation) {
    return Response.json({
      code: 'stale_generation',
      error: `generation mismatch: current generation is ${session.generation}`,
      current_generation: session.generation,
    }, { status: 409 })
  }
  if (session.owner_token !== ownerToken) {
    return Response.json({
      code: 'owner_mismatch',
      error: 'owner token mismatch',
      current_generation: session.generation,
    }, { status: 409 })
  }
  return null
}

export async function startServer(opts: {
  port: number
  dbPath: string
  ownerLeaseTtlMs?: number
  /**
   * Whether a socket wake carries the messages themselves (and marks them
   * read) or only a count. Content is safe only when the receiving Claude
   * Code accepts cross-session input outright; a held wake expires unread,
   * and mail marked read on the way out would be lost with it.
   */
  deliverContentOverSocket?: boolean
  /** Where Claude Code keeps its per-session registry (name, socket). */
  sessionsDir?: string
  /**
   * Origin of the local line-gateway that carries `<peer>:<alias>` sends
   * to another machine (see peer-relay.ts). Defaults to
   * SWITCHBOARD_PEER_RELAY_URL or the gateway's loopback port.
   */
  peerRelayUrl?: string
  fetchImpl?: typeof fetch
  /**
   * WebSocket address of the Codex app-server. With it, mail for a codex peer
   * is forwarded as a turn on its thread; without it codex rows are only
   * reachable through their own MCP connection or /poll.
   */
  codexWsUrl?: string
  codexClient?: CodexAppServer
  /**
   * Path of the OpenCode background service's service.json. With it, mail
   * for an opencode peer is queued as a turn on its session and opencode rows
   * take their session titles as names.
   */
  opencodeServiceFile?: string
  /** Least time between two title lookups for one OpenCode session. Tests shorten it. */
  opencodeMirrorIntervalMs?: number
  /** The name mail from the browser console is sent under. Defaults to SWITCHBOARD_HUMAN_NAME, then "human". */
  humanName?: string
}): Promise<ServerHandle> {
  const db: Database = openDatabase(opts.dbPath)
  const deliverContentOverSocket =
    opts.deliverContentOverSocket ?? (crossSessionInboundSetting() === 'accept')
  const sessionsDir = opts.sessionsDir ?? defaultSessionsDir()
  const peerRelayUrl = opts.peerRelayUrl ?? process.env.SWITCHBOARD_PEER_RELAY_URL ?? DEFAULT_PEER_RELAY_URL
  const humanName = (opts.humanName ?? process.env.SWITCHBOARD_HUMAN_NAME ?? '').trim() || DEFAULT_HUMAN_NAME
  const codex: CodexAppServer | null = opts.codexClient ?? (opts.codexWsUrl
    ? connectCodexAppServer(opts.codexWsUrl, {
        onThreadName: (threadId, name) => {
          const row = findSessionByClientSessionId(db, 'codex', threadId)
          if (row) followProductName(row.id, name, 'Codex thread name')
        },
      })
    : null)
  const opencode: OpencodeServer | null = opts.opencodeServiceFile ? connectOpencodeService(opts.opencodeServiceFile) : null
  const opencodeMirrorIntervalMs = opts.opencodeMirrorIntervalMs ?? OPENCODE_MIRROR_INTERVAL_MS

  /**
   * The sessions-directory record of each Claude Code session that is still
   * running. A record whose process is gone says nothing about the session
   * any more, so it is left out: its row keeps the name it has, and is neither
   * revived nor renewed. A session resumed after a crash or a reboot can have
   * such an old record next to its current one.
   */
  function runningSessionRecords(): Map<string, SessionRecord> {
    const byId = new Map<string, SessionRecord>()
    for (const record of readSessionRecords(sessionsDir)) {
      if (isRecordProbablyRunning(record)) byId.set(record.sessionId, record)
    }
    return byId
  }

  /**
   * Claude Code rows follow the sessions directory. Runs whenever anyone uses
   * Switchboard (every HTTP request and every MCP tool call), which is the
   * only time it matters:
   *   - the alias becomes the session name, so the next send after a /rename
   *     resolves the new name;
   *   - a row released by a daemon restart comes back under its session name
   *     while the process is still running, so nobody re-registers;
   *   - a running session's lease is renewed, because the socket path can
   *     reach it whether or not it holds an MCP connection.
   * A name already used by another active row is left alone and logged
   * rather than stolen.
   */
  function mirrorSessionNames(): void {
    const records = runningSessionRecords()
    for (const row of listAllSessions(db)) {
      if (row.client_kind !== 'claude_code' || !row.client_session_id) continue
      const record = records.get(row.client_session_id)
      if (!record) continue
      if (row.owner_token === null) updateLastSeen(db, row.id)
      if (!record.name || record.name === row.alias) continue
      const why = row.released_at !== null ? 'revived after release' : 'follows session name'
      try {
        setAliasWithCollisionCheck(db, row.id, record.name)
        process.stderr.write(`switchboard: alias ${row.alias ?? '(anonymous)'} -> ${record.name} (${why})\n`)
      } catch (err) {
        process.stderr.write(`switchboard: alias for ${row.alias ?? row.id} stays: ${err instanceof Error ? err.message : err}\n`)
      }
    }
  }

  /** OpenCode session id → when its title was last asked for. */
  const opencodeTitleCheckedAt = new Map<string, number>()

  /** The last title lookup failure logged; the same failure in a row is logged once. */
  let lastTitleFailure: string | null = null

  /** The name the session's title gives right now; null without a reachable server or a real title. */
  async function opencodeSessionName(sessionId: string): Promise<string | null> {
    if (!opencode) return null
    opencodeTitleCheckedAt.set(sessionId, Date.now())
    try {
      const name = opencodeTitleAsName(await opencode.sessionTitle(sessionId))
      lastTitleFailure = null
      return name
    } catch (err) {
      const failure = err instanceof Error ? err.message : String(err)
      if (failure !== lastTitleFailure) {
        process.stderr.write(`switchboard: opencode title lookup for ${sessionId} failed: ${failure}\n`)
      }
      lastTitleFailure = failure
      return null
    }
  }

  /**
   * Rename a row to the name its product gives the session (an OpenCode
   * session title, a Codex thread name). A name another active row holds is
   * left alone and logged rather than stolen.
   */
  function followProductName(rowId: string, name: string, source: string): void {
    const row = findSessionById(db, rowId)
    if (!row || row.released_at !== null || row.alias === name) return
    try {
      setAliasWithCollisionCheck(db, row.id, name)
      process.stderr.write(`switchboard: alias ${row.alias ?? '(anonymous)'} -> ${name} (follows ${source})\n`)
    } catch (err) {
      process.stderr.write(`switchboard: alias for ${row.alias ?? row.id} stays: ${err instanceof Error ? err.message : err}\n`)
    }
  }

  function followOpencodeTitle(rowId: string, name: string): void {
    followProductName(rowId, name, 'OpenCode session title')
  }

  /**
   * A Codex row follows its thread's name, as a Claude Code row follows its
   * session name. The app-server announces renames made through itself
   * (onThreadName above); a rename made by another app-server reaches us only
   * when we ask, so the name is also read when the thread registers and when
   * it is woken. A thread without a name keeps the role it registered with.
   */
  async function followCodexThreadName(row: SessionRow): Promise<SessionRow> {
    if (!codex || !row.client_session_id) return row
    const name = await codex.threadName(row.client_session_id)
    if (name === null) return row
    followProductName(row.id, name, 'Codex thread name')
    return findSessionById(db, row.id) ?? row
  }

  /**
   * OpenCode rows follow their session titles, as Claude Code rows follow
   * session names. Names only: a session the server knows is not necessarily
   * open, so nothing is renewed or released here. Each session is asked at
   * most once per interval, and an unreachable server leaves names alone.
   */
  async function mirrorOpencodeNames(rows: SessionRow[]): Promise<void> {
    if (!opencode) return
    const now = Date.now()
    const due = rows.filter((row) =>
      row.client_kind === 'opencode' &&
      row.client_session_id !== null &&
      row.released_at === null &&
      now - (opencodeTitleCheckedAt.get(row.client_session_id) ?? -Infinity) >= opencodeMirrorIntervalMs,
    )
    await Promise.all(due.map(async (row) => {
      const name = await opencodeSessionName(row.client_session_id!)
      if (name !== null) followOpencodeTitle(row.id, name)
    }))
  }

  function activeOpencodeRows(): SessionRow[] {
    return listAllSessions(db).filter((row) => row.client_kind === 'opencode' && row.released_at === null)
  }

  /**
   * resolveTarget, asking OpenCode once for fresh titles when the name is
   * unknown. A `<peer>:<alias>` target lives on another machine, so no title
   * here could match it and OpenCode is not asked.
   */
  async function resolveRecipient(to: string): Promise<string> {
    try {
      return resolveTarget(db, to)
    } catch (err) {
      if (!(err instanceof UnknownTargetError) || !opencode || parsePeerTarget(to)) throw err
      await mirrorOpencodeNames(activeOpencodeRows())
      return resolveTarget(db, to)
    }
  }

  const registry = new ConnectionRegistry()
  const retention = startRetentionLoop(db, registry, codex
    ? {
        heldOpenElsewhere: async () => {
          const rows = listAllSessions(db).filter((row) => row.released_at === null && row.client_kind === 'codex')
          return rows.length === 0 ? [] : codexRowsHeldOpen(rows, await codex.loadedThreadIds())
        },
      }
    : {})
  const waiters = new UnreadWaiterRegistry()

  const getOrCreateExternalSender = (alias: string): string => {
    const existing = findSessionByAlias(db, alias)
    if (existing) {
      updateLastActivity(db, existing.id)
      return existing.id
    }
    return createClientSession(db, { alias, client_kind: 'external', client_session_id: null })
  }

  async function parseJsonBody(req: Request): Promise<Record<string, unknown>> {
    let parsed: unknown
    try {
      parsed = await req.json()
    } catch {
      throw new RequestValidationError('invalid JSON body')
    }
    return requireJsonObject(parsed)
  }

  /** Online sessions only: offline rows pile up into the hundreds and flood the caller. */
  function onlineSessionsPublic() {
    const statuses = new Map(listSessionStatuses(db).map(row => [row.alias, row]))
    return listAllSessions(db)
      .filter(s => isSessionOnline(s, registry, waiters))
      .map(s => {
        const status = s.alias === null ? undefined : statuses.get(s.alias)
        return {
          session_id: s.id,
          alias: s.alias,
          client_kind: s.client_kind,
          online: true,
          created_at: toTaipeiISOString(s.created_at),
          last_activity: toTaipeiISOString(s.last_activity),
          status: status?.status ?? null,
          status_updated_at: status ? toTaipeiISOString(status.updated_at) : null,
        }
      })
  }

  /** Aliases that kept a status but have no online session behind them right now. */
  function offlineStatusesPublic(onlineAliases: Set<string>) {
    return listSessionStatuses(db)
      .filter(row => !onlineAliases.has(row.alias))
      .map(row => ({
        session_id: null,
        alias: row.alias,
        client_kind: null,
        online: false,
        created_at: null,
        last_activity: null,
        status: row.status,
        status_updated_at: toTaipeiISOString(row.updated_at),
      }))
  }

  function parseOptionalFromKind(raw: unknown): ClientKind | null {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    return CLIENT_KINDS.includes(trimmed as ClientKind) ? (trimmed as ClientKind) : null
  }

  function effectiveSenderKind(message: MessageRow, sender: SessionRow | null): string {
    if (message.from_kind && sender?.client_kind === 'external') {
      return message.from_kind
    }
    return sender?.client_kind ?? 'unknown'
  }

  function messageVia(message: MessageRow, sender: SessionRow | null): { via?: 'peer' } {
    return message.from_kind && sender?.client_kind === 'external'
      ? { via: 'peer' }
      : {}
  }

  function readUnreadMessages(sessionId: string) {
    const unread = fetchUnreadForRecipient(db, sessionId)
    markMessagesRead(db, unread.map(message => message.id))
    return unread.map(message => {
      const sender = findSessionById(db, message.sender_id)
      return {
        id: message.id,
        sender_id: message.sender_id,
        sender_alias: sender?.alias ?? null,
        sender_kind: effectiveSenderKind(message, sender),
        reply_to: message.reply_to,
        content: message.content,
        created_at: toTaipeiISOString(message.created_at),
        is_broadcast: message.broadcast_id !== null,
        ...messageVia(message, sender),
        ...senderNotice(message, sender),
      }
    })
  }

  /**
   * The notice a message carries to its reader, as the field to spread into
   * it; empty when it carries none. Mail posted to /external/send carries it
   * when the name it gave was a registered session's, so it shows under that
   * session's name and kind. A name of its own gets an `external` row, and
   * that kind already says where the mail came from.
   */
  function senderNotice(message: MessageRow, sender: SessionRow | null): { sender_notice?: string } {
    const underRegisteredName = message.via_external_send === 1 && sender !== null && sender.client_kind !== 'external'
    return underRegisteredName ? { sender_notice: UNVERIFIED_SENDER_NOTICE } : {}
  }

  /**
   * Unread mail in the shape a wake carries. Rows stay unread until
   * commitDelivery, so a wake that never reaches the session leaves the
   * mail for read_messages.
   */
  function pendingDelivery(recipient: SessionRow): InboxDelivery | null {
    if (!recipient.alias) return null
    const unread = fetchUnreadForRecipient(db, recipient.id)
    if (unread.length === 0) return null
    return {
      alias: recipient.alias,
      messages: unread.map((message) => {
        const sender = findSessionById(db, message.sender_id)
        return {
          id: message.id,
          sender_alias: sender?.alias ?? null,
          sender_kind: effectiveSenderKind(message, sender),
          created_at: toTaipeiHeartbeatString(message.created_at),
          content: message.content,
          is_broadcast: message.broadcast_id !== null,
          ...messageVia(message, sender),
          ...senderNotice(message, sender),
        }
      }),
    }
  }

  function commitDelivery(delivery: InboxDelivery): void {
    markMessagesRead(db, delivery.messages.map((message) => message.id))
  }

  /**
   * Socket wake for Claude Code sessions that keep no /monitor or /poll
   * connection open (background sessions in particular): nothing else would
   * wake them, so post to the session's inbox socket. The post carries the
   * messages themselves when the receiving side accepts cross-session input;
   * otherwise only a count, and the mail stays unread for read_messages.
   * A session with a live stream gets the mail on that stream instead and is
   * skipped here.
   */
  async function wakeIfUnwatched(recipient: SessionRow | null): Promise<boolean> {
    if (recipient?.client_kind === 'codex') return wakeCodex(recipient)
    if (recipient?.client_kind === 'opencode') return wakeOpencode(recipient)
    if (!recipient || recipient.client_kind !== 'claude_code') return false
    if (!recipient.client_session_id || !recipient.alias) return false
    if (waiters.isPolling('claude_code', recipient.client_session_id)) return false
    const delivery = deliverContentOverSocket ? pendingDelivery(recipient) : null
    const text = delivery
      ? inboxDeliveryText(delivery)
      : inboxWakeText(countUnreadBySessionId(db, recipient.id), recipient.alias)
    const result = await wakeInboxSocket(recipient.client_session_id, text)
    if (result.delivered && delivery) commitDelivery(delivery)
    if (!result.delivered) {
      process.stderr.write(`switchboard: socket wake skipped for ${recipient.alias}: ${result.reason}\n`)
    }
    return result.delivered
  }

  /**
   * Tells each recipient that new mail from `sender` is waiting, by whichever
   * path reaches it (long-poll waiter, MCP push, wake). Returns how many were
   * reached or are online to find it.
   */
  async function notifyRecipients(sender: SessionRow, recipientIds: string[], isBroadcast: boolean): Promise<number> {
    waiters.notifyMany(recipientIds)
    let notified = 0
    for (const id of recipientIds) {
      const pushed = registry.pushNotification(id, {
        sender_alias: sender.alias,
        sender_id: sender.id,
        is_broadcast: isBroadcast,
      })
      const recipient = findSessionById(db, id)
      const woke = await wakeIfUnwatched(recipient)
      if (woke || pushed || (recipient ? isSessionOnline(recipient, registry, waiters) : false)) notified++
    }
    return notified
  }

  /**
   * The codex counterpart of the socket wake: a Codex thread has no inbox
   * socket, so its mail goes in as a turn started through the app-server.
   * Mark mail read once Codex accepts it. Skip this wake when something
   * is already polling for the row.
   */
  async function wakeCodex(recipient: SessionRow): Promise<boolean> {
    if (!codex || !recipient.client_session_id || !recipient.alias) return false
    if (waiters.isPolling('codex', recipient.client_session_id)) return false
    const current = await followCodexThreadName(recipient)
    if (current.released_at !== null) return false
    const delivery = pendingDelivery(current)
    if (!delivery) return false
    try {
      await codex.startTurn(recipient.client_session_id, inboxDeliveryTextWithPreamble(delivery))
    } catch (err) {
      process.stderr.write(`switchboard: codex wake skipped for ${recipient.alias}: ${err instanceof Error ? err.message : err}\n`)
      return false
    }
    commitDelivery(delivery)
    return true
  }

  /**
   * The opencode counterpart of the socket wake: mail goes in as a turn
   * queued on the session through the OpenCode background service, behind
   * any turn it is running. Mark mail read once OpenCode accepts it.
   * Nothing can be polling for an opencode row: /poll does not serve the kind.
   */
  async function wakeOpencode(recipient: SessionRow): Promise<boolean> {
    if (!opencode || !recipient.client_session_id) return false
    await mirrorOpencodeNames([recipient])
    const current = findSessionById(db, recipient.id)
    if (!current || current.released_at !== null) return false
    const delivery = pendingDelivery(current)
    if (!delivery) return false
    try {
      await opencode.queueTurn(recipient.client_session_id, inboxDeliveryTextWithPreamble(delivery))
    } catch (err) {
      process.stderr.write(`switchboard: opencode wake skipped for ${delivery.alias}: ${err instanceof Error ? err.message : err}\n`)
      return false
    }
    commitDelivery(delivery)
    return true
  }

  async function handleRegister(req: Request): Promise<Response> {
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await parseJsonBody(req)
      const alias = requireNonEmptyString(body, 'alias')
      const client_kind = requireHttpRegisterKind(body)
      const client_session_id = requireNonEmptyString(body, 'client_session_id')
      const cwd = requireNonEmptyString(body, 'cwd')
      const owner_token = optionalNonEmptyString(body, 'owner_token')
      const respect_owner = optionalBoolean(body, 'respect_owner')
      const session = registerClientSession(db, {
        alias,
        client_kind,
        client_session_id,
        cwd,
        owner_token,
        respect_owner,
      }, { ownerLeaseTtlMs: opts.ownerLeaseTtlMs })
      return Response.json({
        session_id: session.id,
        alias: session.alias,
        generation: session.generation,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RequestValidationError) {
        return Response.json({ error: message }, { status: 400 })
      }
      if (error instanceof OwnershipConflictError) {
        return Response.json({
          code: 'owner_conflict',
          error: error.message,
          current_generation: error.currentGeneration,
        }, { status: 409 })
      }
      if (message.startsWith('alias already taken:')) {
        return Response.json({ error: message }, { status: 409 })
      }
      return Response.json({ error: 'internal server error' }, { status: 500 })
    }
  }

  async function handleUnregister(req: Request): Promise<Response> {
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await parseJsonBody(req)
      const client_kind = requireClientKind(body)
      const client_session_id = requireNonEmptyString(body, 'client_session_id')
      const generation = requireGeneration(body)
      const owner_token = optionalNonEmptyString(body, 'owner_token')
      const result = unregisterClientSession(db, {
        client_kind,
        client_session_id,
        generation,
        owner_token,
      })

      if (result === 'not_found') {
        return Response.json({ error: 'session not found' }, { status: 404 })
      }
      if (result === 'generation_mismatch') {
        const current = findAnySessionByClientSessionId(
          db,
          client_kind,
          client_session_id,
        )
        const error = `generation mismatch: current generation is ${current?.generation ?? 'unknown'}`
        if (owner_token === undefined) {
          return Response.json({ error }, { status: 409 })
        }
        return Response.json({
          code: 'stale_generation',
          error,
          current_generation: current?.generation ?? null,
        }, { status: 409 })
      }
      if (result === 'owner_mismatch') {
        const current = findAnySessionByClientSessionId(
          db,
          client_kind,
          client_session_id,
        )
        return Response.json({
          code: 'owner_mismatch',
          error: 'owner token mismatch',
          current_generation: current?.generation ?? null,
        }, { status: 409 })
      }
      return Response.json({ status: result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RequestValidationError) {
        return Response.json({ error: message }, { status: 400 })
      }
      return Response.json({ error: 'internal server error' }, { status: 500 })
    }
  }

  async function handleMessageRead(req: Request): Promise<Response> {
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await parseJsonBody(req)
      const client_kind = requireClientKind(body)
      const client_session_id = requireNonEmptyString(body, 'client_session_id')
      const generation = requireGeneration(body)
      const owner_token = optionalNonEmptyString(body, 'owner_token')
      const session = findSessionByClientSessionId(
        db,
        client_kind,
        client_session_id,
      )

      if (!session) {
        return Response.json({ error: 'session not found' }, { status: 404 })
      }
      if (session.generation !== generation) {
        const error = `generation mismatch: current generation is ${session.generation}`
        if (owner_token === undefined) {
          return Response.json({ error }, { status: 409 })
        }
        return Response.json(
          {
            code: 'stale_generation',
            error,
            current_generation: session.generation,
          },
          { status: 409 },
        )
      }
      if (owner_token !== undefined) {
        const mismatch = ownershipMismatchResponse(session, generation, owner_token)
        if (mismatch) return mismatch
      }
      return Response.json({ messages: readUnreadMessages(session.id) })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RequestValidationError) {
        return Response.json({ error: message }, { status: 400 })
      }
      return Response.json({ error: 'internal server error' }, { status: 500 })
    }
  }

  /**
   * POST /messages/ack
   *
   * Explicit generation-guarded acknowledgement for two-phase delivery on
   * active Antigravity rows (which are always registered via MCP and ownerless).
   * Marks only the listed unread message IDs addressed to this session as read
   * inside one SQLite transaction.
   */
  async function handleMessageAck(req: Request): Promise<Response> {
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await parseJsonBody(req)
      if (body.client_kind !== 'antigravity') {
        throw new RequestValidationError('client_kind must be "antigravity"')
      }
      const client_session_id = requireNonEmptyString(body, 'client_session_id')
      const generation = requireGeneration(body)
      if (body.owner_token !== undefined) {
        throw new RequestValidationError('owner_token is not supported on /messages/ack')
      }
      const message_ids = requireStringArray(body, 'message_ids')

      const result = ackMessagesForSession(db, {
        client_kind: 'antigravity',
        client_session_id,
        generation,
        message_ids,
      })

      if (result.status === 'not_found') {
        return Response.json({ error: 'session not found' }, { status: 404 })
      }
      if (result.status === 'generation_mismatch') {
        return Response.json({
          code: 'stale_generation',
          error: `generation mismatch: current generation is ${result.currentGeneration}`,
          current_generation: result.currentGeneration,
        }, { status: 409 })
      }
      return Response.json({ acked_count: result.ackedCount })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RequestValidationError) {
        return Response.json({ error: message }, { status: 400 })
      }
      return Response.json({ error: 'internal server error' }, { status: 500 })
    }
  }

  async function handleExternalSend(req: Request): Promise<Response> {
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    let parsed: unknown
    try {
      parsed = await req.json()
    } catch {
      return Response.json({ error: 'invalid JSON body' }, { status: 400 })
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return Response.json({ error: 'request body must be a JSON object' }, { status: 400 })
    }
    const body = parsed as Record<string, unknown>

    const to = typeof body.to === 'string' ? body.to.trim() : ''
    const message = typeof body.message === 'string' ? body.message : ''
    const from = typeof body.from === 'string' ? body.from.trim() : ''

    if (!from) return Response.json({ error: 'from is required' }, { status: 400 })
    if (!to) return Response.json({ error: 'to is required' }, { status: 400 })
    if (!message) return Response.json({ error: 'message is required' }, { status: 400 })

    let senderId: string
    let sender: SessionRow | null
    let targetId: string
    let message_id: string
    try {
      senderId = getOrCreateExternalSender(from)
      sender = findSessionById(db, senderId)
      const parsedFromKind = parseOptionalFromKind(body.from_kind)
      const from_kind =
        parsedFromKind && sender?.client_kind === 'external' && parsePeerTarget(from) !== null
          ? parsedFromKind
          : null
      targetId = await resolveRecipient(to)
      message_id = insertMessage(db, {
        sender_id: senderId,
        recipient_id: targetId,
        broadcast_id: null,
        content: message,
        via_external_send: true,
        from_kind,
      })
    } catch (e) {
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
    }

    let delivered_notification = false
    try {
      const pushed = registry.pushNotification(targetId, {
        sender_alias: sender?.alias ?? null,
        sender_id: senderId,
        is_broadcast: false,
      })
      waiters.notify(targetId)
      const recipient = findSessionById(db, targetId)
      const woke = await wakeIfUnwatched(recipient)
      delivered_notification =
        woke || pushed || (recipient ? isSessionOnline(recipient, registry, waiters) : false)
    } catch (err) {
      process.stderr.write(
        `switchboard: /external/send post-insert notify failed for ${to}: ${err instanceof Error ? err.message : String(err)}\n`,
      )
    }
    return Response.json({ message_id, delivered_notification })
  }

  // --- Browser console (/ui) ---

  /** The row console mail is sent under, created on first use. */
  function humanSender(): SessionRow {
    const existing = findSessionByAlias(db, humanName)
    if (existing && existing.client_kind !== 'human') {
      throw new RequestValidationError(
        `名字「${humanName}」現在是一個 ${existing.client_kind} session 在用，操作台沒辦法用這個名字寄信。請它改名，或把 SWITCHBOARD_HUMAN_NAME 設成別的名字。`,
      )
    }
    const id = existing?.id ?? createClientSession(db, { alias: humanName, client_kind: 'human', client_session_id: null })
    updateLastActivity(db, id)
    return findSessionById(db, id)!
  }

  /** Every row that still holds its place on the roster, online first. External senders and the human are not sessions. */
  function consoleSessions(): ConsoleSession[] {
    const statuses = new Map(listSessionStatuses(db).map((row) => [row.alias, row.status]))
    return listAllSessions(db)
      .filter((row) => row.released_at === null && row.client_kind !== 'external' && row.client_kind !== 'human')
      .map((row) => ({
        id: row.id,
        alias: row.alias ?? row.id.slice(0, 8),
        kind: row.client_kind,
        online_reason: onlineReason(row, registry, waiters),
        status: row.alias === null ? null : statuses.get(row.alias) ?? null,
        last_activity: row.last_activity,
      }))
      .sort((a, b) =>
        Number(a.online_reason === null) - Number(b.online_reason === null) || a.alias.localeCompare(b.alias))
  }

  const MAX_LOADED_PEERS = 8
  const PEER_ROSTER_CONCURRENCY = 4
  const PEER_SEND_CONCURRENCY = 8

  async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<R>,
  ): Promise<R[]> {
    const results = new Array<R>(items.length)
    let cursor = 0
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++
        results[index] = await worker(items[index]!)
      }
    })
    await Promise.all(runners)
    return results
  }

  async function loadConsolePeers(requestedPeers: readonly string[]): Promise<{
    known_peers: string[]
    peer_rosters: LoadedPeerRoster[]
  }> {
    const known = await listKnownPeers(peerRelayUrl, opts.fetchImpl)
    const uniquePeers = [...new Set(requestedPeers.filter(isValidPeerName))].slice(0, MAX_LOADED_PEERS)
    if (uniquePeers.length === 0) {
      return { known_peers: known.peers, peer_rosters: [] }
    }
    const peer_rosters = await mapWithConcurrency(uniquePeers, PEER_ROSTER_CONCURRENCY, async (peer): Promise<LoadedPeerRoster> => {
      if (known.available && !known.peers.includes(peer)) {
        const list = known.peers.length > 0 ? `已知機器：${known.peers.join(', ')}` : '尚未設定跨機 peers.json'
        return { peer, sessions: null, error: `unknown peer: ${peer}（${list}）` }
      }
      try {
        const remote = await listPeerSessions(peerRelayUrl, peer, opts.fetchImpl, DEFAULT_UI_PEER_SESSIONS_TIMEOUT_MS)
        return {
          peer,
          sessions: remote.sessions.map((session) => ({
            address: session.alias,
            alias: session.alias.slice(peer.length + 1),
            kind: session.client_kind,
            last_activity: session.last_activity,
            status: session.status,
          })),
          error: null,
        }
      } catch (err) {
        return { peer, sessions: null, error: err instanceof Error ? err.message : String(err) }
      }
    })
    return { known_peers: known.peers, peer_rosters }
  }

  async function consoleView(extra: Pick<ConsoleView, 'notice' | 'draft' | 'delivery_report'> = {}): Promise<ConsoleView> {
    const held = new Set(listAllSessions(db).filter((row) => row.released_at === null).map((row) => row.alias))
    const { known_peers, peer_rosters } = await loadConsolePeers(extra.draft?.loaded_peers ?? [])
    return {
      human_name: humanName,
      sessions: consoleSessions(),
      offline_statuses: listSessionStatuses(db)
        .filter((row) => !held.has(row.alias))
        .map((row) => ({ alias: row.alias, status: row.status, updated_at: row.updated_at })),
      unread_count: countUnreadHumanMail(db),
      known_peers,
      peer_rosters,
      ...extra,
    }
  }

  async function refusedSend(draft: SendDraft, text: string): Promise<Response> {
    return uiPageResponse(renderConsolePage(await consoleView({ notice: { ok: false, text }, draft })), 400)
  }

  async function handleConsolePeers(form: FormData): Promise<Response> {
    const draft = parseSendForm(form)
    const loadPeerRaw = form.get('load_peer')
    const hidePeerRaw = form.get('hide_peer')
    const loaded = new Set(draft.loaded_peers ?? [])

    if (typeof loadPeerRaw === 'string' && isValidPeerName(loadPeerRaw.trim())) {
      loaded.add(loadPeerRaw.trim())
    }
    if (typeof hidePeerRaw === 'string' && hidePeerRaw.trim() !== '') {
      loaded.delete(hidePeerRaw.trim())
    }

    const validTargets: string[] = []
    const invalidTargets: string[] = []
    for (const raw of draft.peer_targets ?? []) {
      const parsed = parsePeerTarget(raw)
      if (parsed) validTargets.push(`${parsed.peer}:${parsed.alias}`)
      else invalidTargets.push(raw)
    }

    const nextDraft: SendDraft = {
      ...draft,
      ...(validTargets.length > 0 ? { peer_targets: validTargets } : { peer_targets: undefined }),
      loaded_peers: [...loaded].slice(0, MAX_LOADED_PEERS),
    }
    const notice = invalidTargets.length > 0
      ? { ok: false, text: `跨機收件人格式不對，已略過：${invalidTargets.join('、')}` }
      : undefined
    return uiPageResponse(renderConsolePage(await consoleView({ notice, draft: nextDraft })))
  }

  async function handleConsoleSend(form: FormData): Promise<Response> {
    const draft = parseSendForm(form)
    const sessions = consoleSessions()
    const known = new Set(sessions.map((session) => session.id))
    const gone = draft.session_ids.filter((id) => !known.has(id)).length
    if (gone > 0) return refusedSend(draft, `勾選的 session 有 ${gone} 個已經不在名冊上，信沒有寄。請看一下名冊再寄。`)

    const resolvedPeers = resolveDraftPeerTargets(draft)
    if (!resolvedPeers.ok) {
      return refusedSend(draft, `跨機收件人「${resolvedPeers.invalid}」格式不對，請寫成 <機器名>:<名字>（一行一個），信沒有寄。`)
    }

    const localRecipients = draftRecipients(draft, sessions)
    const remoteTargets = resolvedPeers.targets
    const messageBody = draft.message.trim()
    if (messageBody === '') return refusedSend(draft, '信的內容是空的，沒有寄。')
    if (messageBody.length > MESSAGE_MAX_LENGTH) return refusedSend(draft, `信超過 ${MESSAGE_MAX_LENGTH} 個字，沒有寄。`)
    if (localRecipients.length + remoteTargets.length === 0) {
      return refusedSend(draft, '沒有勾收件人，也沒有填跨機收件人，信沒有寄。')
    }

    let sender: SessionRow
    try {
      sender = humanSender()
    } catch (error) {
      if (error instanceof RequestValidationError) return refusedSend(draft, error.message)
      throw error
    }

    const allRecipientNames = [
      ...localRecipients.map((session) => session.alias),
      ...remoteTargets.map((item) => item.address),
    ]
    const toMany = allRecipientNames.length > 1
    const outboundContent = withRecipientList(messageBody, allRecipientNames)

    if (localRecipients.length > 0) {
      const recipientIds = localRecipients.map((session) => session.id)
      if (localRecipients.length > 1) {
        insertBroadcast(db, {
          sender_id: sender.id,
          recipient_ids: recipientIds,
          content: outboundContent,
        })
      } else {
        insertMessage(db, {
          sender_id: sender.id,
          recipient_id: recipientIds[0]!,
          broadcast_id: null,
          content: outboundContent,
        })
      }
      await notifyRecipients(sender, recipientIds, toMany)
    }

    type RemoteSendOutcome =
      | { status: 'delivered'; target: string }
      | { status: 'failed'; target: string; error: string }
      | { status: 'uncertain'; target: string; error: string }

    const remoteOutcomes = remoteTargets.length === 0
      ? []
      : await mapWithConcurrency(remoteTargets, PEER_SEND_CONCURRENCY, async (item): Promise<RemoteSendOutcome> => {
          try {
            await relayToPeer(peerRelayUrl, {
              target: item.target,
              from_alias: sender.alias!,
              from_kind: 'human',
              content: outboundContent,
            }, opts.fetchImpl)
            return { status: 'delivered', target: item.address }
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err)
            const uncertain = err instanceof PeerRelayError ? err.uncertain : true
            return { status: uncertain ? 'uncertain' : 'failed', target: item.address, error }
          }
        })

    const delivered = [
      ...localRecipients.map((session) => session.alias),
      ...remoteOutcomes.filter((o) => o.status === 'delivered').map((o) => o.target),
    ]
    const failed = remoteOutcomes.filter((o): o is Extract<RemoteSendOutcome, { status: 'failed' }> => o.status === 'failed')
    const uncertain = remoteOutcomes.filter((o): o is Extract<RemoteSendOutcome, { status: 'uncertain' }> => o.status === 'uncertain')

    process.stderr.write(
      `switchboard: console mail from ${humanName} (delivered=${delivered.length}, failed=${failed.length}, uncertain=${uncertain.length})\n`,
    )

    if (failed.length === 0 && uncertain.length === 0) {
      return consoleRedirect('sent', delivered.length)
    }

    const failedSet = new Set(failed.map((item) => item.target))
    const retryCardTargets = (draft.peer_targets ?? [])
      .map((raw) => parsePeerTarget(raw))
      .filter((parsed): parsed is NonNullable<typeof parsed> => parsed !== null)
      .map((parsed) => `${parsed.peer}:${parsed.alias}`)
      .filter((address) => failedSet.has(address))
    const coveredByCards = new Set(retryCardTargets)
    const retryExtraLines = failed
      .map((item) => item.target)
      .filter((address) => !coveredByCards.has(address))

    const retryDraft: SendDraft = {
      message: draft.message,
      session_ids: [],
      kinds: [],
      ...(retryCardTargets.length > 0 ? { peer_targets: retryCardTargets } : {}),
      ...(retryExtraLines.length > 0 ? { peer_extra: retryExtraLines.join('\n') } : {}),
      ...(draft.loaded_peers && draft.loaded_peers.length > 0 ? { loaded_peers: draft.loaded_peers } : {}),
    }

    const delivery_report: ConsoleDeliveryReport = { delivered, failed, uncertain }
    const summaryText = failed.length > 0 && uncertain.length > 0
      ? `有 ${failed.length} 位跨機收件人未送達、${uncertain.length} 位結果不明，請查看下方明細。`
      : failed.length > 0
        ? `有 ${failed.length} 位跨機收件人確定未送達；未送達名單已保留，排錯後可直接重寄。`
        : `有 ${uncertain.length} 位跨機收件人等待回應逾時或連線中斷，對面可能已經入匣；為免重複收信未自動預勾，請先確認。`

    return uiPageResponse(
      renderConsolePage(await consoleView({
        notice: { ok: false, text: summaryText },
        delivery_report,
        draft: retryDraft,
      })),
      502,
    )
  }

  /** Releases a roster row on the person's say-so, whatever keeps it online. */
  function handleConsoleUnregister(form: FormData): Response {
    const session = consoleSessions().find((candidate) => candidate.id === form.get('id'))
    if (!session) return consoleRedirect('already-gone')
    registry.unregister(session.id)
    releaseSession(db, session.id)
    // Lets a /poll held open for this row answer now instead of at its timeout.
    waiters.notify(session.id)
    process.stderr.write(`switchboard: ${session.alias} (${session.kind}) unregistered from the console\n`)
    return consoleRedirect('unregistered')
  }

  /** Removes the status an alias left behind; an alias a session holds keeps its status. */
  function handleConsoleClearStatus(form: FormData): Response {
    const alias = form.get('alias')
    if (typeof alias !== 'string' || alias === '') return consoleRedirect('status-cleared')
    if (findSessionByAlias(db, alias)) return consoleRedirect('status-held')
    clearSessionStatus(db, alias)
    return consoleRedirect('status-cleared')
  }

  function mailReplyActionFor(mail: HumanMail): MailReplyAction {
    if (mail.via_peer === 1) {
      const target = mail.sender_alias ? parsePeerTarget(mail.sender_alias) : null
      if (!target) return { kind: 'gone' }
      const address = `${target.peer}:${target.alias}`
      return {
        kind: 'peer',
        href: `/ui?peer=${encodeURIComponent(target.peer)}&peer_to=${encodeURIComponent(address)}`,
        address,
      }
    }
    if (mail.via_external_send === 1) {
      return { kind: 'unverified', sender_alias: mail.sender_alias }
    }
    if (consoleSessions().some((session) => session.id === mail.sender_id)) {
      return {
        kind: 'local',
        href: `/ui?to=${encodeURIComponent(mail.sender_id)}`,
        alias: mail.sender_alias,
      }
    }
    return { kind: 'gone' }
  }

  async function handleConsole(req: Request, url: URL): Promise<Response> {
    if (!hasLoopbackHost(req)) return new Response('Forbidden', { status: 403 })
    if (req.method === 'GET') {
      if (url.pathname === '/ui') {
        // `to`, `peer`, and `peer_to` arrive from a mail's reply link.
        const replyTo = url.searchParams.get('to')
        const loadedPeers = [...new Set(url.searchParams.getAll('peer').map((p) => p.trim()).filter(isValidPeerName))]
        const peerTargets = [...new Set(
          url.searchParams.getAll('peer_to')
            .map((raw) => parsePeerTarget(raw))
            .filter((parsed): parsed is NonNullable<typeof parsed> => parsed !== null)
            .map((parsed) => `${parsed.peer}:${parsed.alias}`),
        )]
        const hasInitialSelection = Boolean(replyTo) || loadedPeers.length > 0 || peerTargets.length > 0
        const draft: SendDraft | undefined = hasInitialSelection
          ? {
              message: '',
              session_ids: replyTo ? [replyTo] : [],
              kinds: [],
              ...(peerTargets.length > 0 ? { peer_targets: peerTargets } : {}),
              ...(loadedPeers.length > 0 ? { loaded_peers: loadedPeers } : {}),
            }
          : undefined
        return uiPageResponse(renderConsolePage(await consoleView({ notice: noticeFor(url), draft })))
      }
      if (url.pathname === '/ui/inbox') return uiPageResponse(renderInboxPage(listHumanInbox(db), noticeFor(url)))
      if (url.pathname === '/ui/inbox/mail') {
        const mail = findHumanMail(db, url.searchParams.get('id') ?? '')
        if (!mail) return seeOther('/ui/inbox')
        return uiPageResponse(renderMailPage(mail, mailReplyActionFor(mail)))
      }
      if (url.pathname === '/ui/unregister') {
        const session = consoleSessions().find((candidate) => candidate.id === url.searchParams.get('id'))
        return session ? uiPageResponse(renderUnregisterPage(session)) : consoleRedirect('already-gone')
      }
      return new Response('Not Found', { status: 404 })
    }
    if (!isOwnPagePost(req)) return new Response('Forbidden', { status: 403 })
    let form: FormData
    try {
      form = await req.formData()
    } catch {
      return new Response('Bad Request', { status: 400 })
    }
    if (url.pathname === '/ui/peers') return handleConsolePeers(form)
    if (url.pathname === '/ui/send') return handleConsoleSend(form)
    if (url.pathname === '/ui/unregister') return handleConsoleUnregister(form)
    if (url.pathname === '/ui/clear-status') return handleConsoleClearStatus(form)
    if (url.pathname === '/ui/inbox/open') {
      const id = form.get('id')
      if (typeof id !== 'string' || !findHumanMail(db, id)) return seeOther('/ui/inbox')
      markHumanMailRead(db, id)
      return seeOther(`/ui/inbox/mail?id=${encodeURIComponent(id)}`)
    }
    if (url.pathname === '/ui/inbox/read') {
      return seeOther(`/ui/inbox?${new URLSearchParams({ note: 'inbox-read', n: String(markHumanInboxRead(db)) })}`)
    }
    return new Response('Not Found', { status: 404 })
  }

  // Map: MCP session ID (from Mcp-Session-Id header) → session entry
  const sessionMap = new Map<string, SessionEntry>()

  // Map: MCP session ID → switchboard session ID. Populated in register(),
  // cleared in transport.onclose. Lets the HTTP fetch handler refresh
  // last_activity on any incoming request (including SSE reconnects),
  // which keeps genuinely-connected-but-idle sessions out of the
  // retention loop's stale-cleanup sweep.
  const mcpSessionToSwitchboard = new Map<string, string>()

  /**
   * The Claude Code session behind a loopback connection, found through the
   * peer process: the connection's owner pid is looked up and matched against
   * the records in Claude Code's sessions directory. The answer lets the
   * connection act as that session, so only a record proven by its start time
   * to belong to the running process is a candidate: a record left behind by
   * an earlier process with the same pid never names the caller. Without such
   * proof the connection stays unbound and has to register by id.
   */
  function peerCcSessionIdForClient(client: Endpoint): string | null {
    const serverPort = bunServer.port
    if (serverPort === undefined) return null
    const records = readSessionRecords(sessionsDir).filter((record) => isRecordVerifiedRunning(record))
    const server = { address: bunServer.hostname ?? LOOPBACK_ADDRESS, port: serverPort }
    const pid = peerPidForConnection({ client, server }, records.map((record) => record.pid))
    const owners = records.filter((record) => record.pid === pid)
    return owners.length === 1 ? owners[0].sessionId : null
  }

  /**
   * A found session is remembered for as long as the requests keep coming
   * from the same client endpoint. "Not found" is only remembered briefly: the
   * lookup can miss for a moment (the sessions record is not written yet, the
   * socket table is mid-update), and it should recover without a reconnect.
   */
  function peerCcSessionIdFor(entry: SessionEntry): string | null {
    const client = entry.client
    if (client === undefined) return null
    const sameClient = entry.peerLookupClient?.port === client.port && entry.peerLookupClient.address === client.address
    const missExpired = entry.peerCcSessionId === null && Date.now() - (entry.peerLookupAt ?? 0) >= PEER_LOOKUP_MISS_TTL_MS
    if (entry.peerCcSessionId === undefined || !sameClient || missExpired) {
      entry.peerCcSessionId = peerCcSessionIdForClient(client)
      entry.peerLookupClient = client
      entry.peerLookupAt = Date.now()
    }
    return entry.peerCcSessionId
  }

  /**
   * Creates a new Server + Transport pair for a fresh MCP session.
   * The per-switchboard session ID is captured in a closure.
   */
  function createMcpSession(initialClientName: string | null = null): WebStandardStreamableHTTPServerTransport {
    // Current switchboard session ID for this MCP session (set by register tool)
    let currentSwitchboardId: string | null = null
    let currentGeneration: number | null = null
    let currentPushCallback: PushCallback | null = null
    // Whether this connection releases its row when it closes, and when it
    // calls unregister. See bindConnection.
    let currentReleaseOnClose = true
    let currentReleaseOnUnregister = true
    // Set once a call on this connection names an OpenCode session.
    let carriesOpencodeSessions = false
    // Set from initialize clientInfo ("antigravity-client") or once a call names an Antigravity conversation.
    let carriesAntigravitySessions = initialClientName === ANTIGRAVITY_CLIENT_NAME

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (mcpSessionId) => {
        // Store this entry in the map now that we know the session ID
        sessionMap.set(mcpSessionId, {
          transport,
          mcpServer,
          isAntigravity: carriesAntigravitySessions,
        })
      },
    })

    // Wire cleanup when the transport closes
    transport.onclose = () => {
      const mcpSessionId = transport.sessionId
      if (mcpSessionId) {
        sessionMap.delete(mcpSessionId)
        mcpSessionToSwitchboard.delete(mcpSessionId)
      }
      if (currentSwitchboardId) {
        if (currentPushCallback) {
          registry.unregister(currentSwitchboardId, currentPushCallback)
        }
        if (currentReleaseOnClose && currentGeneration !== null) {
          releaseSessionIfGeneration(db, currentSwitchboardId, currentGeneration)
        }
      }
    }

    const mcpServer = new Server(
      { name: 'switchboard', version: '0.1.0' },
      { capabilities: { tools: {} } }
    )

    /**
     * Tie this MCP connection to a switchboard row: notifications, liveness,
     * and who releases the row.
     *   - A Claude Code session owns its row: closing the connection or calling
     *     unregister releases it (the name mirror revives it while the process
     *     lives).
     *   - A Codex thread owns its row too, but its connection closes whenever
     *     the app-server unloads the idle thread, and nothing can revive the
     *     row then. So closing keeps the row and only unregister releases it.
     *   - A claimed row belongs to whoever registered it over HTTP: this
     *     connection never releases it.
     */
    function bindConnection(sessionId: string, generation: number, releases: { onClose: boolean; onUnregister: boolean }): void {
      currentSwitchboardId = sessionId
      currentGeneration = generation
      currentReleaseOnClose = releases.onClose
      currentReleaseOnUnregister = releases.onUnregister
      if (transport.sessionId) {
        mcpSessionToSwitchboard.set(transport.sessionId, sessionId)
      }
      const pushCallback: PushCallback = (payload) => {
        mcpServer
          .notification({
            method: 'notifications/switchboard/new_message',
            params: payload as Record<string, unknown>,
          })
          .catch(() => {
            // Notification rejected — transport is likely dead but onclose
            // may not have fired (TCP reset / SSE break without DELETE).
            // Drop the leaked registry entry so list_sessions stops
            // reporting this session as online; retention will release
            // the DB row on its next tick.
            registry.unregister(sessionId, pushCallback)
          })
      }
      currentPushCallback = pushCallback
      registry.register(sessionId, pushCallback)
    }

    function peerCcSessionId(): string | null {
      const entry = transport.sessionId ? sessionMap.get(transport.sessionId) : undefined
      return entry ? peerCcSessionIdFor(entry) : null
    }

    /**
     * A Claude Code session that registered once stays reachable for as long
     * as it runs: every later connection from that process (after a daemon
     * restart, or a session that never called register on this connection)
     * is bound to its row by peer pid. Sessions that never registered are
     * left alone, so Switchboard stays opt-in.
     */
    function autoBind(): boolean {
      if (currentSwitchboardId) return true
      const ccSessionId = peerCcSessionId()
      if (!ccSessionId || !findAnySessionByCcSessionId(db, ccSessionId)) return false
      const row = registerClientSession(db, {
        alias: null,
        client_kind: 'claude_code',
        client_session_id: ccSessionId,
      })
      bindConnection(row.id, row.generation, { onClose: true, onUnregister: true })
      mirrorSessionNames()
      const client = transport.sessionId ? sessionMap.get(transport.sessionId)?.client : undefined
      process.stderr.write(`switchboard: connection bound to ${findSessionById(db, row.id)?.alias ?? row.id} by peer process (client ${client ? `${client.address}:${client.port}` : 'unknown'})\n`)
      return true
    }

    // --- List tools ---
    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'register',
          description:
            'Create a switchboard session for this MCP connection. ' +
            'Optionally supply a role name as your alias. ' +
            'Supply cc_session_id (Claude Code session id, from SessionStart hook ' +
            'additionalContext) to bind this switchboard session to a specific ' +
            'Claude Code session — subsequent register calls with the same ' +
            'cc_session_id update the existing row instead of creating a new one.',
          inputSchema: {
            type: 'object' as const,
            properties: {
              role: {
                type: 'string',
                description: 'Optional alias / role name for this session.',
              },
              cc_session_id: {
                type: 'string',
                description: 'Optional Claude Code session id (from hook additionalContext). When provided, register becomes idempotent: same cc_session_id returns / updates the same switchboard session row.',
              },
              client_kind: {
                type: 'string',
                enum: MCP_REGISTER_KINDS,
                description: 'Optional peer client kind, supplied with client_session_id. "codex": a Codex thread registers itself (role required the first time) or rebinds to its row. Other kinds: claim a row that was registered over HTTP. OpenCode and Antigravity sessions pass neither: the host tells Switchboard which session is calling in _meta.',
              },
              client_session_id: {
                type: 'string',
                description: 'Optional peer client session id, supplied with client_kind. For codex this is the thread id (CODEX_THREAD_ID).',
              },
            },
            required: [],
          },
        },
        {
          name: 'set_alias',
          description:
            'Rename the current switchboard session. Requires a prior register() call.',
          inputSchema: {
            type: 'object' as const,
            properties: {
              alias: {
                type: 'string',
                description: 'New alias for this session.',
              },
            },
            required: ['alias'],
          },
        },
        {
          name: 'send',
          description:
            '1-to-1 message. `to` can be alias or session UUID; `<peer>:<alias>` ' +
            '(e.g. home:docs-writer) reaches a session on another machine through ' +
            'the local line-gateway when no local session has that name.',
          inputSchema: {
            type: 'object' as const,
            properties: {
              to: { type: 'string' },
              message: { type: 'string' },
            },
            required: ['to', 'message'],
          },
        },
        {
          name: 'broadcast',
          description: 'Broadcast to active sessions selected by scope (except self).',
          inputSchema: {
            type: 'object' as const,
            properties: {
              message: { type: 'string' },
              scope: {
                type: 'string',
                enum: BROADCAST_SCOPES,
                default: 'all',
                description:
                  'all: every active session; same_kind: sender client_kind; ' +
                  'same_cwd: equal non-NULL cwd.',
              },
            },
            required: ['message'],
          },
        },
        {
          name: 'read_messages',
          description:
            'Fetch and mark-as-read the messages that no wake has delivered yet. ' +
            'Mail a wake carried into this session is already marked read and is not returned here.',
          inputSchema: { type: 'object' as const, properties: {} },
        },
        {
          name: 'list_sessions',
          description:
            'List the sessions that are currently online, each with the status line it set '
            + '(`status`, `status_updated_at`; null when none). '
            + 'With `include_offline`, also lists aliases that are offline but kept a status, as `online: false`. '
            + 'With `peer`, asks that machine (through the local line-gateway) for its online '
            + 'sessions; each alias comes back as `<peer>:<alias>`, ready for `send`.',
          inputSchema: {
            type: 'object' as const,
            properties: {
              peer: { type: 'string', description: 'Peer machine name from the gateway\'s peers.json, e.g. home.' },
              include_offline: {
                type: 'boolean',
                default: false,
                description: 'Also list offline aliases that still have a status. Ignored with `peer`.',
              },
            },
          },
        },
        {
          name: 'set_status',
          description:
            'Set the one-line status list_sessions shows for this session, for example what you are working on. '
            + 'Nobody is notified; others read it when they list sessions. '
            + 'An empty string clears it. At most 200 characters. '
            + 'The status belongs to your current alias and is kept for 7 days after the alias goes offline.',
          inputSchema: {
            type: 'object' as const,
            properties: {
              text: { type: 'string', description: 'The status line; empty to clear.' },
            },
            required: ['text'],
          },
        },
        {
          name: 'recall',
          description: 'Recall a message you sent. For broadcast, recalls all copies.',
          inputSchema: {
            type: 'object' as const,
            properties: { message_id: { type: 'string' } },
            required: ['message_id'],
          },
        },
        {
          name: 'unregister',
          description:
            'Actively release this session from the switchboard. ' +
            'Clears the alias and marks the session as offline so other sessions ' +
            'can immediately reclaim the role name. The MCP transport stays alive — ' +
            'you can call register() again later to rejoin.',
          inputSchema: { type: 'object' as const, properties: {} },
        },
        ...(codex ? [{
          name: 'start_codex_thread',
          description:
            'Open a new Codex thread and start its first turn with your message. ' +
            'Returns as soon as Codex has accepted the turn, not when it finishes. ' +
            'The new thread is not registered: tell it in the message what name to ' +
            'register under, and it answers with send once it has. To reach a ' +
            'Codex thread that is already registered, use send.',
          inputSchema: {
            type: 'object' as const,
            properties: {
              message: { type: 'string', description: 'What the first turn carries.' },
              cwd: { type: 'string', description: 'Absolute path of the working directory for the thread.' },
              model: { type: 'string', description: 'Optional model; Codex uses its own default otherwise.' },
            },
            required: ['message', 'cwd'],
          },
        }] : []),
      ],
    }))

    // --- Call tool ---
    /**
     * Who a tool call acts for. A connection from Claude Code or Codex acts
     * for the row it is bound to. OpenCode and Antigravity share one connection
     * among top-level sessions and name the calling session in each call's
     * _meta, so the connection itself is never bound. Antigravity connections
     * are recognized at initialize time so even the very first call must carry
     * valid top-level _meta.
     */
    mcpServer.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name } = req.params
      const args = (req.params.arguments as Record<string, unknown> | undefined) ?? {}
      mirrorSessionNames()

      const metaObj = (
        typeof req.params._meta === 'object' &&
        req.params._meta !== null &&
        !Array.isArray(req.params._meta)
      ) ? (req.params._meta as Record<string, unknown>) : null
      const hasOpencodeMetaKey = metaObj !== null && metaObj[OPENCODE_SESSION_META_KEY] !== undefined
      const hasAntigravityMetaKey = metaObj !== null && Object.keys(metaObj).some(
        (key) => key.startsWith(ANTIGRAVITY_META_PREFIX) && metaObj[key] !== undefined,
      )

      if (hasOpencodeMetaKey && hasAntigravityMetaKey) {
        throw new Error(MIXED_META_IDENTITY)
      }
      if (carriesAntigravitySessions && hasOpencodeMetaKey) {
        throw new Error('an Antigravity connection cannot act for an OpenCode session')
      }
      if (carriesOpencodeSessions && hasAntigravityMetaKey) {
        throw new Error('an OpenCode connection cannot act for an Antigravity session')
      }

      if (carriesAntigravitySessions || hasAntigravityMetaKey) {
        if (!carriesAntigravitySessions) {
          const ccId = peerCcSessionId()
          if (currentSwitchboardId || (ccId !== null && findAnySessionByCcSessionId(db, ccId) !== null)) {
            throw new Error(ANTIGRAVITY_IDENTITY_ON_BOUND_CONNECTION)
          }
          // Lock the protocol onto this transport before validating _meta, so a
          // connection with an unrecognized initialize clientInfo that fails its
          // first Antigravity call (e.g. a subagent) cannot fall back to unbound
          // register() on a later call without _meta.
          carriesAntigravitySessions = true
        }
        if (currentSwitchboardId) throw new Error(ANTIGRAVITY_IDENTITY_ON_BOUND_CONNECTION)
        const conversationId = validateAntigravityTopLevelCall(metaObj, args)
        return callToolForMetaSession({
          kind: 'antigravity',
          sessionId: conversationId,
          name,
          args,
          notRegisteredError: ANTIGRAVITY_NOT_REGISTERED,
          onRegister: () => registerAntigravity(conversationId, args),
        })
      }

      const opencodeSessionId = opencodeSessionIdInMeta(req.params._meta)
      if (opencodeSessionId === null) {
        if (carriesOpencodeSessions) throw new Error(OPENCODE_IDENTITY_MISSING)
        if (name !== 'register') autoBind()
        // A row released under this connection (unregistered from the console) no longer speaks for anyone.
        const boundRow = currentSwitchboardId ? findSessionById(db, currentSwitchboardId) : null
        return callTool(name, args, boundRow && boundRow.released_at === null ? boundRow.id : null)
      }
      autoBind()
      if (currentSwitchboardId) throw new Error(OPENCODE_IDENTITY_ON_BOUND_CONNECTION)
      carriesOpencodeSessions = true
      return callToolForMetaSession({
        kind: 'opencode',
        sessionId: opencodeSessionId,
        name,
        args,
        notRegisteredError: OPENCODE_NOT_REGISTERED,
        onRegister: () => registerOpencode(opencodeSessionId, args),
        onUnregisterCleanup: (id) => opencodeTitleCheckedAt.delete(id),
      })
    })

    /**
     * Execute a tool call for a per-call _meta-identified peer (OpenCode or
     * Antigravity). Successful calls renew the active ownerless row's lease,
     * excluding unregister, released rows, and superseded generations.
     */
    async function callToolForMetaSession(metaOpts: {
      kind: 'opencode' | 'antigravity'
      sessionId: string
      name: string
      args: Record<string, unknown>
      notRegisteredError: string
      onRegister: () => Promise<ToolResult>
      onUnregisterCleanup?: (clientSessionId: string) => void
    }): Promise<ToolResult> {
      if (metaOpts.name === 'register') return metaOpts.onRegister()
      const row = findSessionByClientSessionId(db, metaOpts.kind, metaOpts.sessionId)
      // Looking at who is around and leaving need no row, as for an unregistered Claude Code session.
      if (!row && (metaOpts.name === 'list_sessions' || metaOpts.name === 'unregister')) {
        return callTool(metaOpts.name, metaOpts.args, null)
      }
      if (!row) throw new Error(metaOpts.notRegisteredError)
      if (metaOpts.name === 'unregister') {
        const released = releaseSessionIfGeneration(db, row.id, row.generation)
        if (row.client_session_id) metaOpts.onUnregisterCleanup?.(row.client_session_id)
        return textResult({
          status: released ? 'released' : 'stale_ignored',
          released_alias: released ? row.alias : null,
        })
      }
      const result = await callTool(metaOpts.name, metaOpts.args, row.id)
      const current = findSessionById(db, row.id)
      if (
        current &&
        current.released_at === null &&
        current.generation === row.generation &&
        current.owner_token === null
      ) {
        updateLastActivity(db, row.id)
        updateLastSeen(db, row.id)
      }
      return result
    }

    /**
     * An Antigravity top-level conversation registers itself via _meta.
     * An active row keeps its generation unchanged on re-register (updating its
     * alias if a new role is given); a missing or released row is created or
     * revived with a fresh generation.
     */
    async function registerAntigravity(conversationId: string, args: Record<string, unknown>): Promise<ToolResult> {
      const rawRole = args.role
      if (rawRole !== undefined && (typeof rawRole !== 'string' || rawRole.trim() === '')) {
        throw new Error('role must be a non-empty string when provided')
      }
      const role = typeof rawRole === 'string' ? rawRole.trim() : null
      const existing = findSessionByClientSessionId(db, 'antigravity', conversationId)
      let rowId: string
      if (existing) {
        const targetAlias = role ?? existing.alias
        if (targetAlias === null) {
          throw new Error('role is required to register an antigravity session')
        }
        rowId = existing.id
        if (role !== null && role !== existing.alias) {
          setAliasWithCollisionCheck(db, rowId, role)
        }
      } else {
        if (role === null) {
          throw new Error('role is required to register an antigravity session')
        }
        rowId = registerClientSession(db, {
          alias: role,
          client_kind: 'antigravity',
          client_session_id: conversationId,
        }).id
      }
      updateLastActivity(db, rowId)
      updateLastSeen(db, rowId)

      const alias = findSessionById(db, rowId)?.alias ?? null
      return textResult({ session_id: rowId, alias, anonymous: alias === null })
    }

    /**
     * An OpenCode session registers itself. Its name is the session title
     * when it has one, otherwise `role`, otherwise none. An active row comes
     * back as it is, generation untouched; a missing or released one is
     * created or revived.
     */
    async function registerOpencode(sessionId: string, args: Record<string, unknown>): Promise<ToolResult> {
      const role = (args.role as string | undefined) ?? null
      const titleName = await opencodeSessionName(sessionId)
      const existing = findSessionByClientSessionId(db, 'opencode', sessionId)
      let rowId: string
      if (existing) {
        rowId = existing.id
        if (titleName !== null) followOpencodeTitle(rowId, titleName)
        else if (role !== null && role !== existing.alias) setAliasWithCollisionCheck(db, rowId, role)
      } else {
        const titleHolder = titleName === null ? null : findSessionByAlias(db, titleName)
        if (titleHolder) {
          process.stderr.write(`switchboard: OpenCode session ${sessionId} is not named ${titleName}: alias already taken\n`)
        }
        const alias = titleName !== null && !titleHolder ? titleName : role
        rowId = registerClientSession(db, { alias, client_kind: 'opencode', client_session_id: sessionId }).id
      }
      updateLastActivity(db, rowId)
      updateLastSeen(db, rowId)

      const alias = findSessionById(db, rowId)?.alias ?? null
      const responseBody: Record<string, unknown> = { session_id: rowId, alias, anonymous: alias === null }
      if (alias === null) {
        responseBody.hint =
          'You are anonymous. Your alias follows your OpenCode session title once the session has one; ' +
          'until then call set_alias(role) for a placeholder.'
      }
      return textResult(responseBody)
    }

    /**
     * The tools themselves. `callerId` is the row the call acts for (null
     * when the connection is not registered). register and unregister here
     * bind and unbind this connection; OpenCode and Antigravity sessions have their own.
     */
    async function callTool(name: string, args: Record<string, unknown>, callerId: string | null): Promise<ToolResult> {
      if (name === 'register') {
        const argsObj = (args as Record<string, unknown>) ?? {}
        const role = (argsObj.role as string | undefined) ?? null
        const clientKindArg = argsObj.client_kind
        const clientSessionIdArg = argsObj.client_session_id
        // A Claude Code caller need not say who it is: the peer process tells us.
        const cc_session_id = (argsObj.cc_session_id as string | undefined)
          ?? (clientKindArg === undefined && clientSessionIdArg === undefined ? peerCcSessionId() : null)

        let sessionId: string
        let generation: number
        let releases = { onClose: true, onUnregister: true }

        if (clientKindArg !== undefined || clientSessionIdArg !== undefined) {
          if (cc_session_id) {
            throw new Error('use either cc_session_id or client_kind + client_session_id')
          }
          if (clientKindArg === 'opencode') throw new Error(OPENCODE_KIND_IN_ARGUMENTS)
          if (clientKindArg === 'antigravity') throw new Error(ANTIGRAVITY_KIND_IN_ARGUMENTS)
          if (typeof clientKindArg !== 'string' || !MCP_REGISTER_KINDS.includes(clientKindArg as ClientKind)) {
            throw new Error(`client_kind must be one of: ${MCP_REGISTER_KINDS.join(', ')}`)
          }
          if (typeof clientSessionIdArg !== 'string' || clientSessionIdArg.trim() === '') {
            throw new Error('client_session_id is required and must be a non-empty string')
          }
          const isCodex = clientKindArg === 'codex'
          let claimed = findSessionByClientSessionId(
            db,
            clientKindArg as ClientKind,
            clientSessionIdArg.trim(),
          )
          // A Codex thread's own name wins over role, as a Claude Code session name does.
          const threadName = isCodex && codex ? await codex.threadName(clientSessionIdArg.trim()) : null
          if (!claimed && isCodex) {
            // A Codex thread registers itself here; nothing registers it over HTTP first.
            const nameIsFree = threadName !== null && findSessionByAlias(db, threadName) === null
            const alias = nameIsFree ? threadName : role
            if (alias === null) throw new Error('role is required to register a codex thread that has neither a row nor a name of its own yet')
            claimed = registerClientSession(db, {
              alias,
              client_kind: 'codex',
              client_session_id: clientSessionIdArg.trim(),
            })
          } else if (claimed && threadName !== null) {
            followProductName(claimed.id, threadName, 'Codex thread name')
            claimed = findSessionById(db, claimed.id)
          }
          if (!claimed) {
            throw new Error('session not found for client identity')
          }
          if (role !== null && role !== claimed.alias && threadName === null) {
            throw new Error(`alias mismatch for claimed session: ${claimed.alias ?? '(anonymous)'}`)
          }
          sessionId = claimed.id
          generation = claimed.generation
          releases = { onClose: false, onUnregister: isCodex }
          updateLastActivity(db, sessionId)
        } else if (cc_session_id) {
          // Durable Claude Code identities share the same generation-aware
          // upsert semantics as HTTP peers. The MCP response shape remains
          // unchanged for backward compatibility.
          const registered = registerClientSession(db, {
            alias: role,
            client_kind: 'claude_code',
            client_session_id: cc_session_id,
          })
          sessionId = registered.id
          generation = registered.generation
        } else {
          // Phase 1 fallback path: no cc_session_id means every call is a fresh session
          if (role !== null) {
            const conflict = findSessionByAlias(db, role)
            if (conflict) {
              throw new Error(`alias already taken: ${role}`)
            }
          }
          sessionId = createSession(db, { alias: role, cc_session_id: null })
          generation = findSessionById(db, sessionId)!.generation
        }

        mirrorSessionNames()  // a just-created row gets its name before the response
        bindConnection(sessionId, generation, releases)

        const finalAlias = findSessionById(db, sessionId)?.alias ?? null
        const anonymous = finalAlias === null
        const responseBody: Record<string, unknown> = {
          session_id: sessionId,
          alias: finalAlias,
          anonymous,
        }
        if (anonymous) {
          responseBody.hint =
            'You are anonymous. Your alias follows your Claude Code session name once the user sets one (/rename); ' +
            'until then call set_alias(role) for a placeholder.'
        }

        return {
          content: [{ type: 'text', text: JSON.stringify(responseBody) }],
        }
      }

      if (name === 'set_alias') {
        if (!callerId) {
          throw new Error('session not registered; call register first (Claude Code: cc_session_id=<your session id>; Codex: client_kind="codex", client_session_id=<CODEX_THREAD_ID>)')
        }
        const alias = (args as Record<string, unknown>)?.alias as string
        if (!alias) {
          throw new Error('alias is required')
        }

        // Look up current alias before changing
        const session = findSessionById(db, callerId)
        const oldAlias = session?.alias ?? null
        if (session?.client_kind === 'claude_code' && session.client_session_id) {
          const sessionName = runningSessionRecords().get(session.client_session_id)?.name ?? null
          if (sessionName) {
            throw new Error(
              `alias follows the Claude Code session name "${sessionName}"; ` +
              'rename the session (/rename) instead of calling set_alias',
            )
          }
        }
        if (session?.client_kind === 'codex' && session.client_session_id && codex) {
          const threadName = await codex.threadName(session.client_session_id)
          if (threadName !== null) {
            throw new Error(
              `alias follows the Codex thread name "${threadName}"; ` +
              'rename the thread instead of calling set_alias',
            )
          }
        }
        if (session?.client_kind === 'opencode' && session.client_session_id) {
          const titleName = await opencodeSessionName(session.client_session_id)
          if (titleName !== null) {
            throw new Error(
              `alias follows the OpenCode session title "${titleName}"; ` +
              'rename the session instead of calling set_alias',
            )
          }
        }

        // Will throw AliasCollisionError if taken by another session
        setAliasWithCollisionCheck(db, callerId, alias)

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ old_alias: oldAlias, new_alias: alias }),
            },
          ],
        }
      }

      if (name === 'send') {
        if (!callerId) throw new Error('session not registered; call register first (Claude Code: cc_session_id=<your session id>; Codex: client_kind="codex", client_session_id=<CODEX_THREAD_ID>)')
        const to = (args as Record<string, unknown>)?.to as string
        const message = (args as Record<string, unknown>)?.message as string
        const sender = findSessionById(db, callerId)
        let targetId: string
        try {
          targetId = await resolveRecipient(to)
          // A remote sender shows up here as an external row named
          // `<peer>:<alias>` once its mail has been delivered; nobody reads
          // that mailbox, so a reply to that name goes back across instead.
          if (findSessionById(db, targetId)?.client_kind === 'external' && parsePeerTarget(to)) {
            throw new UnknownTargetError(to)
          }
        } catch (err) {
          const peerTarget = err instanceof UnknownTargetError ? parsePeerTarget(to) : null
          if (!peerTarget) throw err
          if (!sender?.alias) throw new Error('cross-machine send needs an alias; this session is anonymous')
          const relayed = await relayToPeer(peerRelayUrl, {
            target: peerTarget,
            from_alias: sender.alias,
            from_kind: sender.client_kind,
            content: message,
          }, opts.fetchImpl)
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                message_id: relayed.envelope_id,
                delivered_notification: relayed.delivered_notification,
                via_peer: relayed.peer,
              }),
            }],
          }
        }
        const message_id = insertMessage(db, {
          sender_id: callerId,
          recipient_id: targetId,
          broadcast_id: null,
          content: message,
        })
        const pushed = registry.pushNotification(targetId, {
          sender_alias: sender?.alias ?? null,
          sender_id: callerId,
          is_broadcast: false,
        })
        // Wake any long-poll waiter for this recipient so the curl shim
        // returns immediately with SWITCHBOARD INBOX. Safe to call even if
        // no waiter exists.
        waiters.notify(targetId)
        const recipient = findSessionById(db, targetId)
        const woke = await wakeIfUnwatched(recipient)
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              message_id,
              delivered_notification:
                woke || pushed || (recipient ? isSessionOnline(recipient, registry, waiters) : false),
            }),
          }],
        }
      }

      if (name === 'broadcast') {
        if (!callerId) throw new Error('session not registered; call register first (Claude Code: cc_session_id=<your session id>; Codex: client_kind="codex", client_session_id=<CODEX_THREAD_ID>)')
        const argsObj = (args as Record<string, unknown>) ?? {}
        const message = argsObj.message as string
        const scope = requireBroadcastScope(argsObj.scope)
        const sender = findSessionById(db, callerId)
        if (!sender) throw new Error('registered sender session not found')
        const recipients = listAllSessions(db).filter((recipient) => (
          recipient.id !== callerId &&
          recipient.released_at === null &&
          recipient.client_kind !== 'human' &&
          matchesBroadcastScope(sender, recipient, scope)
        ))
        const { broadcast_id, recipient_count, recipient_ids } = insertBroadcast(db, {
          sender_id: callerId,
          recipient_ids: recipients.map((recipient) => recipient.id),
          content: message,
        })
        const notified_count = await notifyRecipients(sender, recipient_ids, true)
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ broadcast_id, recipient_count, notified_count }),
          }],
        }
      }

      if (name === 'read_messages') {
        if (!callerId) throw new Error('session not registered; call register first (Claude Code: cc_session_id=<your session id>; Codex: client_kind="codex", client_session_id=<CODEX_THREAD_ID>)')
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              messages: readUnreadMessages(callerId),
            }),
          }],
        }
      }

      if (name === 'list_sessions') {
        const argsObj = (args as Record<string, unknown>) ?? {}
        const peer = argsObj.peer
        if (typeof peer === 'string' && peer.trim()) {
          const remote = await listPeerSessions(peerRelayUrl, peer.trim(), opts.fetchImpl)
          return { content: [{ type: 'text', text: JSON.stringify(remote) }] }
        }
        await mirrorOpencodeNames(activeOpencodeRows())
        const online = onlineSessionsPublic()
        const sessions = argsObj.include_offline === true
          ? [...online, ...offlineStatusesPublic(new Set(online.flatMap(s => s.alias ?? [])))]
          : online
        return {
          content: [{ type: 'text', text: JSON.stringify(sessions) }],
        }
      }

      if (name === 'set_status') {
        if (!callerId) {
          throw new Error('session not registered; call register first (Claude Code: cc_session_id=<your session id>; Codex: client_kind="codex", client_session_id=<CODEX_THREAD_ID>)')
        }
        const alias = findSessionById(db, callerId)?.alias ?? null
        if (alias === null) {
          throw new Error('set_status needs an alias; this session is anonymous')
        }
        const text = (args as Record<string, unknown>)?.text
        if (typeof text !== 'string') throw new Error('text is required and must be a string')
        const status = text.trim()
        if (status === '') {
          clearSessionStatus(db, alias)
          return { content: [{ type: 'text', text: JSON.stringify({ alias, status: null, updated_at: null }) }] }
        }
        const length = [...status].length
        if (length > STATUS_MAX_CHARS) {
          throw new Error(`status is ${length} characters; the limit is ${STATUS_MAX_CHARS}`)
        }
        const row = setSessionStatus(db, alias, status)
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ alias, status: row.status, updated_at: toTaipeiISOString(row.updated_at) }),
          }],
        }
      }

      if (name === 'recall') {
        if (!callerId) throw new Error('session not registered')
        const message_id = (args as Record<string, unknown>)?.message_id as string
        const recalled_count = recallMessage(db, { message_id, caller_id: callerId })
        return {
          content: [{ type: 'text', text: JSON.stringify({ recalled_count }) }],
        }
      }

      if (name === 'start_codex_thread' && codex) {
        if (!callerId) throw new Error('session not registered; call register first (Claude Code: cc_session_id=<your session id>; Codex: client_kind="codex", client_session_id=<CODEX_THREAD_ID>)')
        const argsObj = (args as Record<string, unknown>) ?? {}
        const message = argsObj.message
        const cwd = argsObj.cwd
        const model = argsObj.model
        if (typeof message !== 'string' || message.trim() === '') throw new Error('message is required and must be a non-empty string')
        if (typeof cwd !== 'string' || cwd.trim() === '') throw new Error('cwd is required and must be a non-empty string')
        if (model !== undefined && (typeof model !== 'string' || model.trim() === '')) throw new Error('model must be a non-empty string when provided')
        const caller = findSessionById(db, callerId)
        const threadId = await codex.startThread({ cwd: cwd.trim(), model: model?.trim() })
        // The first turn reads like any mail from the caller, so the thread
        // sees who asked and whom to answer.
        const text = inboxDeliveryTextWithPreamble({
          alias: '',
          messages: [{
            id: '',
            sender_alias: caller?.alias ?? null,
            sender_kind: caller?.client_kind ?? 'unknown',
            created_at: toTaipeiHeartbeatString(new Date().toISOString()),
            content: message,
            is_broadcast: false,
          }],
        })
        try {
          await codex.startTurn(threadId, text)
        } catch (err) {
          codex.releaseThread(threadId)
          throw new Error(`Codex opened thread ${threadId} but refused its first turn: ${err instanceof Error ? err.message : err}`)
        }
        return { content: [{ type: 'text', text: JSON.stringify({ thread_id: threadId }) }] }
      }

      if (name === 'unregister') {
        if (!currentSwitchboardId) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ status: 'already_offline' }) }],
          }
        }
        // Generation guard: if a newer transport re-registered this identity,
        // a stale transport's explicit unregister must not release the new
        // generation's row — mirror the transport.onclose cleanup semantics.
        if (currentPushCallback) {
          registry.unregister(currentSwitchboardId, currentPushCallback)
        }
        const priorAlias = findSessionById(db, currentSwitchboardId)?.alias ?? null
        const released =
          currentReleaseOnUnregister &&
          currentGeneration !== null &&
          releaseSessionIfGeneration(db, currentSwitchboardId, currentGeneration)
        const status = currentReleaseOnUnregister
          ? (released ? 'released' : 'stale_ignored')
          : 'unbound'
        currentSwitchboardId = null
        currentGeneration = null
        currentPushCallback = null
        currentReleaseOnClose = true
        currentReleaseOnUnregister = true
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                status,
                released_alias: released ? priorAlias : null,
              }),
            },
          ],
        }
      }

      throw new Error(`unknown tool: ${name}`)
    }

    // Connect server to transport (starts listening for messages)
    mcpServer.connect(transport).catch((err) => {
      process.stderr.write(`switchboard: mcpServer.connect error: ${err}\n`)
    })

    return transport
  }

  /**
   * GET /poll?client_kind=K&client_session_id=X&timeout_s=N
   *
   * Long-poll endpoint for Stop-hook shim scripts. Replaces bun poller.ts —
   * the shim calls this and blocks on the daemon instead of running its own
   * JS runtime. Returns JSON describing the result:
   *   { status: "unread",    count, alias, message }  -> shim exits 2
   *   { status: "timeout"   }                         -> shim loops or exits 0
   *   { status: "no-session" }                        -> shim exits 0
   *
   * Bun.serve idleTimeout caps per-request wait at ~255s, so shim callers
   * should use timeout_s <= 240 and loop themselves; on timeout they can
   * check their own parent-alive signal before re-dialing.
   */
  async function handlePoll(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405 })
    }
    const ccSessionId = url.searchParams.get('cc_session_id')
    const canonicalSessionId = url.searchParams.get('client_session_id')
    const canonicalKind = url.searchParams.get('client_kind')
    if (ccSessionId && (canonicalSessionId || canonicalKind)) {
      return new Response(
        'Use either cc_session_id or client_kind + client_session_id',
        { status: 400 },
      )
    }

    let clientKind: ClientKind
    let clientSessionId: string
    if (ccSessionId) {
      clientKind = 'claude_code'
      clientSessionId = ccSessionId
    } else {
      if (!canonicalSessionId) {
        return new Response('Missing client_session_id', { status: 400 })
      }
      if (!canonicalKind) {
        return new Response('Missing client_kind', { status: 400 })
      }
      if (!POLL_KINDS.includes(canonicalKind as ClientKind)) {
        return new Response(
          `Invalid client_kind; expected one of: ${POLL_KINDS.join(', ')}`,
          { status: 400 },
        )
      }
      clientKind = canonicalKind as ClientKind
      clientSessionId = canonicalSessionId
    }
    const deliverRaw = url.searchParams.get('deliver')
    const ownerTokenRaw = url.searchParams.get('owner_token')
    const generationRaw = url.searchParams.get('generation')

    if (deliverRaw !== null) {
      if (deliverRaw !== '1') {
        return Response.json({ error: 'deliver must be "1" when provided' }, { status: 400 })
      }
      if (clientKind !== 'antigravity') {
        return Response.json({
          error: 'deliver=1 is only supported for client_kind=antigravity',
        }, { status: 400 })
      }
      if (ownerTokenRaw !== null || generationRaw !== null) {
        return Response.json({
          error: 'deliver=1 does not accept owner_token or generation',
        }, { status: 400 })
      }
      const session = findSessionByClientSessionId(db, 'antigravity', clientSessionId)
      if (!session || !session.alias) {
        return Response.json({ status: 'no-session' })
      }
      updateLastSeen(db, session.id)
      updateLastActivity(db, session.id)
      const delivery = pendingDelivery(session)
      return Response.json({
        status: delivery ? 'unread' : 'empty',
        polling: waiters.isPolling('antigravity', clientSessionId),
        generation: session.generation,
        delivery,
      })
    }

    const timeoutRaw = url.searchParams.get('timeout_s') ?? '240'
    const parsed = parseInt(timeoutRaw, 10)
    const timeoutS = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 240, 1), 250)
    if ((ownerTokenRaw === null) !== (generationRaw === null)) {
      return Response.json({
        error: 'owner_token and generation must be provided together',
      }, { status: 400 })
    }
    let ownerToken: string | undefined
    let generation: number | undefined
    if (ownerTokenRaw !== null && generationRaw !== null) {
      ownerToken = ownerTokenRaw.trim()
      generation = Number(generationRaw)
      if (!ownerToken) {
        return Response.json({
          error: 'owner_token must be a non-empty string when provided',
        }, { status: 400 })
      }
      if (!Number.isSafeInteger(generation) || generation < 1) {
        return Response.json({
          error: 'generation must be a positive integer when provided',
        }, { status: 400 })
      }
    }

    let session = findSessionByClientSessionId(db, clientKind, clientSessionId)
    if (!session || !session.alias) {
      return Response.json({ status: 'no-session' })
    }
    if (ownerToken !== undefined && generation !== undefined) {
      const mismatch = ownershipMismatchResponse(session, generation, ownerToken)
      if (mismatch) return mismatch
    }

    // Every valid poll renews the client's lease, including immediate unread
    // responses that never enter the waiter registry.
    // A legacy fallback poll may watch an owner-controlled identity so it can
    // reclaim after release. It must not renew the foreground owner's online
    // lease or make a stale fallback look deliverable.
    if (ownerToken !== undefined || session.owner_token === null) {
      updateLastSeen(db, session.id)
    }
    updateLastActivity(db, session.id)
    if (ownerToken !== undefined) updateOwnerSeen(db, session.id)

    const initial = countUnreadBySessionId(db, session.id)
    if (initial > 0) {
      return Response.json({
        status: 'unread',
        count: initial,
        alias: session.alias,
        message: `SWITCHBOARD INBOX: ${initial} unread message(s) for role "${session.alias}" — read them with read_messages (MCP) or POST /messages/read`,
      })
    }

    await waiters.wait(
      session.id,
      clientKind,
      clientSessionId,
      timeoutS * 1000,
      req.signal,
      ownerToken !== undefined && generation !== undefined
        ? { ownerToken, generation }
        : undefined,
    )
    // Ownership may have changed while this request was blocked. Re-read the
    // row before exposing mailbox state so an old long-poll cannot wake after
    // a newer owner has taken over the identity.
    session = findSessionByClientSessionId(db, clientKind, clientSessionId)
    if (!session || !session.alias) {
      return Response.json({ status: 'no-session' })
    }
    if (ownerToken !== undefined && generation !== undefined) {
      const mismatch = ownershipMismatchResponse(session, generation, ownerToken)
      if (mismatch) return mismatch
    }
    // Re-check: the waiter may have resolved because of a new message, a
    // timeout, or a client abort. Only the first case yields status=unread.
    const final = countUnreadBySessionId(db, session.id)
    if (final > 0) {
      return Response.json({
        status: 'unread',
        count: final,
        alias: session.alias,
        message: `SWITCHBOARD INBOX: ${final} unread message(s) for role "${session.alias}" — read them with read_messages (MCP) or POST /messages/read`,
      })
    }
    return Response.json({ status: 'timeout' })
  }

  /**
   * GET /monitor?cc_session_id=X[&heartbeat_secs=N]
   *
   * Live chunked text stream for the Claude Code `Monitor` tool. The client
   * runs `curl -sN http://127.0.0.1:.../monitor?cc_session_id=...` as a
   * background monitor; each stdout line fires an assistant wake. Line grammar:
   *   hello <alias>            -> fired once on connect when inbox is empty
   *   inbox <json>             -> the unread messages themselves (InboxDelivery),
   *                               once on connect if any are waiting and every
   *                               time new mail arrives; the rows are marked
   *                               read as the line goes out
   *
   * Idle keep-alive: every 240s we write a single space byte (no newline)
   * so the TCP connection stays warm against Bun's 255s idleTimeout, but
   * Monitor — which is line-buffered — does not emit a notification. Once
   * every HEARTBEAT_LINE_EVERY (4 hr by default, see heartbeat_secs) we
   * *do* emit a real `heartbeat <iso-ts>` line, so subscribed sessions get an
   * occasional time tick to ground them in real time without being woken
   * every 4 min. The line carries the Taipei weekday inline.
   * Earlier versions emitted the line every 240s, which woke every
   * connected session every four minutes for nothing.
   *
   * Unlike /poll (one-shot long-poll that the shim loops), /monitor is
   * persistent — one HTTP connection for the lifetime of the session. The
   * side effect of calling waiters.wait() here is that the shared online
   * predicate sees this Claude Code identity as polling.
   */
  async function handleMonitor(req: Request, url: URL): Promise<Response> {
    if (req.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405 })
    }
    const ccSessionId = url.searchParams.get('cc_session_id')
    if (!ccSessionId) {
      return new Response('Missing cc_session_id\n', { status: 400 })
    }
    const session = findSessionByCcSessionId(db, ccSessionId)
    if (!session || !session.alias) {
      // Returning 404 with a JSON body keeps shape consistent with /poll's
      // "no-session" result, so clients can treat both endpoints the same.
      return Response.json({ status: 'no-session' }, { status: 404 })
    }

    const sessionId = session.id
    const alias = session.alias
    const encoder = new TextEncoder()

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (line: string): boolean => {
          try {
            controller.enqueue(encoder.encode(line + '\n'))
            return true
          } catch { return false }
        }
        // Single byte, no newline — keeps the socket warm without emitting
        // a Monitor-tool line (subscribers stay asleep).
        const writeKeepalive = (): boolean => {
          try {
            controller.enqueue(encoder.encode(' '))
            return true
          } catch { return false }
        }

        // Opening the stream counts as activity; retention should not sweep us.
        updateLastActivity(db, sessionId)

        // Catch up immediately: mail that arrived before the stream opened
        // goes out as the first line.
        const initial = pendingDelivery(session)
        if (initial) {
          if (write(inboxDeliveryLine(initial))) commitDelivery(initial)
        } else {
          write(`hello ${alias}`)
        }

        // Event loop: block on waiter, emit one line on real activity,
        // re-subscribe. On waiter timeout (no new messages within
        // HEARTBEAT_MS) write a silent keep-alive byte so Bun's idleTimeout
        // doesn't cut us and idle subscribers don't wake. Every
        // HEARTBEAT_LINE_EVERY ticks (4 hr by default) emit a visible heartbeat
        // line instead, so subscribed sessions get an occasional ground-truth
        // timestamp without being pinged every 4 min.
        const HEARTBEAT_MS = 240_000
        // Default 4 hours, overridable per subscriber via heartbeat_secs.
        // Every heartbeat wake is a cold start — the prompt cache has expired
        // by then, so the whole context is re-written at cache-write price.
        // That makes the interval a direct cost knob: doubling it halves the
        // idle burn. Sessions that genuinely need a faster clock (scheduled
        // reminders) pass a smaller value; pure standby sessions pass a larger
        // one. Converted to whole 240s ticks, floored at 1 so a tiny value
        // can't round to 0 and wake the session every tick.
        const DEFAULT_HEARTBEAT_SECS = 14_400
        const rawSecs = url.searchParams.get('heartbeat_secs')
        let heartbeatSecs = DEFAULT_HEARTBEAT_SECS
        if (rawSecs !== null) {
          const n = Number(rawSecs)
          if (Number.isFinite(n) && n > 0) {
            heartbeatSecs = Math.min(86_400, Math.max(HEARTBEAT_MS / 1000, n))
          }
        }
        const HEARTBEAT_LINE_EVERY = Math.max(
          1,
          Math.round(heartbeatSecs / (HEARTBEAT_MS / 1000)),
        )
        let silentTicks = 0
        while (!req.signal.aborted) {
          await waiters.wait(
            sessionId,
            'claude_code',
            ccSessionId,
            HEARTBEAT_MS,
            req.signal,
          )
          if (req.signal.aborted) break
          const delivery = pendingDelivery(session)
          let ok: boolean
          if (delivery) {
            ok = write(inboxDeliveryLine(delivery))
            if (ok) commitDelivery(delivery)
            silentTicks = 0
          } else if (++silentTicks >= HEARTBEAT_LINE_EVERY) {
            // Asia/Taipei (+08:00) — matches the rest of the API surface
            // (DB stores UTC, human-facing lines / API responses are
            // converted via toTaipeiISOString — see CLAUDE.md "Time").
            // The weekday is inlined so subscribers read it instead of
            // deriving it from the date themselves, which goes wrong across
            // the UTC/Taipei day boundary.
            ok = write(`heartbeat ${toTaipeiHeartbeatString(new Date().toISOString())}`)
            silentTicks = 0
          } else {
            ok = writeKeepalive()
          }
          if (!ok) break
          updateLastActivity(db, sessionId)
        }
        try { controller.close() } catch {}
      },
      cancel() {
        // client abort — nothing to clean up beyond the waiter (wait()
        // already registered the AbortSignal, so it releases itself).
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
        'x-accel-buffering': 'no',
      },
    })
  }

  // --- Bun HTTP server ---
  const bunServer = Bun.serve({
    hostname: LOOPBACK_ADDRESS,
    port: opts.port,
    // MCP Streamable HTTP uses long-lived SSE streams (GET /mcp) that stay open
    // waiting for server-side notifications. Bun's default 10s idle timeout
    // would kill them and make clients reconnect-loop. 255 = max allowed.
    idleTimeout: 255,

    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url)
      mirrorSessionNames()

      if (url.pathname === '/poll') {
        return handlePoll(req, url)
      }

      if (url.pathname === '/monitor') {
        return handleMonitor(req, url)
      }

      if (url.pathname === '/external/send') {
        return handleExternalSend(req)
      }

      if (url.pathname === '/register') {
        return handleRegister(req)
      }

      if (url.pathname === '/unregister') {
        return handleUnregister(req)
      }

      if (url.pathname === '/messages/read') {
        return handleMessageRead(req)
      }

      if (url.pathname === '/messages/ack') {
        return handleMessageAck(req)
      }

      // Loopback listing for the line-gateway, which answers peer machines
      // asking who is online here.
      if (url.pathname === '/sessions') {
        if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
        return Response.json({ sessions: onlineSessionsPublic() })
      }

      if (url.pathname === '/ui/messages') {
        return handleRecentMailPage(req, db)
      }
      if (url.pathname === '/ui' || url.pathname.startsWith('/ui/')) {
        return handleConsole(req, url)
      }

      if (url.pathname !== '/mcp') {
        return new Response('Not Found', { status: 404 })
      }

      // Only handle POST, GET, DELETE for /mcp
      if (
        req.method !== 'POST' &&
        req.method !== 'GET' &&
        req.method !== 'DELETE'
      ) {
        return new Response('Method Not Allowed', { status: 405 })
      }

      const mcpSessionId = req.headers.get('mcp-session-id')
      const requestFrom = bunServer.requestIP(req)
      const client: Endpoint | undefined = requestFrom
        ? { address: normalizeAddress(requestFrom.address), port: requestFrom.port }
        : undefined

      // Liveness signal: any request on an already-registered MCP session
      // (POST for tool calls, GET for SSE reconnects, DELETE for shutdown)
      // counts as activity. Refresh last_activity so retention's stale-cleanup
      // sweep treats truly-connected-but-idle sessions as alive.
      if (mcpSessionId) {
        const switchboardId = mcpSessionToSwitchboard.get(mcpSessionId)
        if (switchboardId) {
          updateLastActivity(db, switchboardId)
        }
      }

      if (req.method === 'POST') {
        // Need to inspect body to decide if this is an initialize request
        let bodyText: string
        let body: unknown
        try {
          bodyText = await req.text()
          body = JSON.parse(bodyText)
        } catch {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error: Invalid JSON' },
              id: null,
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          )
        }

        // Check if this is an initialize request (no session ID expected)
        const isInit = Array.isArray(body)
          ? body.some(isInitializeRequest)
          : isInitializeRequest(body)

        if (isInit && !mcpSessionId) {
          // New MCP session: create transport + server
          const transport = createMcpSession(initClientName(body))

          // Reconstruct a new Request with the body since we consumed it
          const newReq = new Request(req.url, {
            method: req.method,
            headers: req.headers,
            body: bodyText,
          })

          const response = await transport.handleRequest(newReq, { parsedBody: body })
          const entry = transport.sessionId ? sessionMap.get(transport.sessionId) : undefined
          if (entry) entry.client = client
          return response
        }

        // Existing session: route to existing transport
        if (mcpSessionId) {
          const entry = sessionMap.get(mcpSessionId)
          if (!entry) {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                error: { code: -32001, message: 'Session not found' },
                id: null,
              }),
              {
                status: 404,
                headers: { 'Content-Type': 'application/json' },
              }
            )
          }

          const newReq = new Request(req.url, {
            method: req.method,
            headers: req.headers,
            body: bodyText,
          })
          // Overwritten on every request, also with nothing: an endpoint from an
          // earlier request says nothing about who sent this one.
          entry.client = client
          return entry.transport.handleRequest(newReq, { parsedBody: body })
        }

        // POST with no session ID and not an init request — reject
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Bad Request: Mcp-Session-Id header is required',
            },
            id: null,
          }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }
        )
      }

      // GET and DELETE require an existing session
      if (mcpSessionId) {
        const entry = sessionMap.get(mcpSessionId)
        if (!entry) {
          return new Response('Session Not Found', { status: 404 })
        }
        // Antigravity sessions receive no server-pushed MCP notifications, and
        // Bun withholds HTTP 200 headers on an empty ReadableStream, which hangs
        // Go's net/http client during `GET /mcp` handshake (mcp_manager.go).
        // Returning 405 per the Streamable HTTP MCP spec completes handshake at
        // once and avoids idle 255s SSE reconnect loops.
        if (req.method === 'GET' && entry.isAntigravity) {
          return new Response('Method Not Allowed', { status: 405 })
        }
        return entry.transport.handleRequest(req)
      }

      return new Response('Bad Request: missing Mcp-Session-Id', {
        status: 400,
      })
    },
  })

  return {
    async stop(): Promise<void> {
      // Stop retention loop first (before closing DB)
      retention.stop()
      codex?.stop()

      // Release any /poll long-polls so their handlers return promptly.
      waiters.cancelAll()

      // Close all open transports
      const closePromises: Promise<void>[] = []
      for (const [, entry] of sessionMap) {
        closePromises.push(entry.transport.close())
      }
      await Promise.allSettled(closePromises)
      sessionMap.clear()

      // Stop accepting new connections
      bunServer.stop(true)

      // Close the SQLite DB
      db.close()
    },
  }
}
