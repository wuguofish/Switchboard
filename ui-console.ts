/**
 * The browser console for the person who runs this Switchboard: write to
 * several sessions at once (on this machine or across peer gateways), read
 * what they wrote back, and clear names that are still on the roster after
 * their session ended.
 *
 * Everything here is pure (data in, HTML or parsed form out) except the
 * queries on the human's mailbox. server.ts owns the routes and the state.
 *
 * The pages carry no script. A form posts, the server answers with a
 * redirect (or a preserved draft when attention is needed), and the next page
 * says what happened.
 */

import type { Database } from 'bun:sqlite'
import type { OnlineReason } from './online'
import { isValidPeerName, parsePeerTarget, type PeerTarget } from './peer-relay'
import { nowUtc, toTaipeiISOString } from './time'
import { escapeHtml } from './html'
import { kindHtml, page, tagHtml } from './ui-page'
import { renderMailMarkdown } from './mail-markdown'
import { hasLoopbackHost } from './ui-messages'

export const HUMAN_INBOX_LIMIT = 30
export const MESSAGE_MAX_LENGTH = 20_000
const PREVIEW_LENGTH = 80

export interface ConsoleSession {
  id: string
  alias: string
  kind: string
  /** Why the roster counts it as online; null when it is offline but still holds its name. */
  online_reason: OnlineReason | null
  status: string | null
  last_activity: string
}

export interface RemotePeerSession {
  /** Full `<peer>:<alias>` address that `relayToPeer` accepts. */
  address: string
  alias: string
  kind: string
  last_activity: string
  status: string | null
}

export interface LoadedPeerRoster {
  peer: string
  /** Present when the peer answered `/peer/sessions`; null when the query failed. */
  sessions: RemotePeerSession[] | null
  error: string | null
}

export interface OfflineStatus {
  alias: string
  status: string
  updated_at: string
}

export interface HumanMail {
  id: string
  /** The sender's row id, for addressing a reply. */
  sender_id: string
  sender_alias: string | null
  sender_kind: string | null
  content: string
  created_at: string
  read_at: string | null
  /** 1 when the mail came in over /external/send, which takes the sender's name unchecked. */
  via_external_send: number
  /** 1 when another machine relayed it and reported the sender's kind. */
  via_peer: number
}

export interface SendDraft {
  message: string
  session_ids: string[]
  kinds: string[]
  /** Ticked `<peer>:<alias>` addresses from loaded remote rosters. */
  peer_targets?: string[]
  /** Multi-line manual `<peer>:<alias>` entries (one per line). */
  peer_extra?: string
  /** Peer machine names currently expanded in the console form. */
  loaded_peers?: string[]
}

export interface ConsoleDeliveryReport {
  delivered: string[]
  failed: Array<{ target: string; error: string }>
  uncertain: Array<{ target: string; error: string }>
}

export interface ConsoleView {
  human_name: string
  sessions: ConsoleSession[]
  offline_statuses: OfflineStatus[]
  /** Mail in the inbox not opened yet. */
  unread_count: number
  /** Peer names configured on the local line-gateway (`[]` when none or unavailable). */
  known_peers?: string[]
  /** Remote peer rosters currently expanded on this view. */
  peer_rosters?: LoadedPeerRoster[]
  /** What the last action did, or why it was refused. */
  notice?: { ok: boolean; text: string }
  /** Three-way outcome breakdown when a cross-machine send had failures or uncertain timeouts. */
  delivery_report?: ConsoleDeliveryReport
  /** What the person had filled in when a send was refused or a peer roster was loaded. */
  draft?: SendDraft
}

export type MailReplyAction =
  | boolean
  | { kind: 'local'; href: string; alias: string | null }
  | { kind: 'peer'; href: string; address: string }
  | { kind: 'unverified'; sender_alias: string | null }
  | { kind: 'gone' }

const HUMAN_MAIL_SELECT = `
    SELECT m.id, m.sender_id, sender.alias AS sender_alias,
           CASE WHEN m.from_kind IS NOT NULL AND sender.client_kind = 'external' THEN m.from_kind ELSE sender.client_kind END AS sender_kind,
           m.content, m.created_at, m.read_at, m.via_external_send,
           (m.from_kind IS NOT NULL AND sender.client_kind = 'external') AS via_peer
    FROM messages m
    JOIN sessions recipient ON recipient.id = m.recipient_id
    LEFT JOIN sessions sender ON sender.id = m.sender_id
    WHERE recipient.client_kind = 'human'`

/** Mail addressed to the human sender, newest first. Listing marks nothing. */
export function listHumanInbox(db: Database, limit = HUMAN_INBOX_LIMIT): HumanMail[] {
  return db.query<HumanMail, [number]>(`${HUMAN_MAIL_SELECT} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`).all(limit)
}

/** One mail addressed to the human sender; null for any other mail. */
export function findHumanMail(db: Database, id: string): HumanMail | null {
  return db.query<HumanMail, [string]>(`${HUMAN_MAIL_SELECT} AND m.id = ?`).get(id) ?? null
}

export function countUnreadHumanMail(db: Database): number {
  return db.query<{ unread: number }, []>(`
    SELECT COUNT(*) AS unread FROM messages
    WHERE read_at IS NULL AND recipient_id IN (SELECT id FROM sessions WHERE client_kind = 'human')
  `).get()!.unread
}

/** Marks one mail addressed to the human as read, the moment the person opens it. */
export function markHumanMailRead(db: Database, id: string): void {
  db.query(`
    UPDATE messages SET read_at = ?
    WHERE id = ? AND read_at IS NULL
      AND recipient_id IN (SELECT id FROM sessions WHERE client_kind = 'human')
  `).run(nowUtc(), id)
}

/** Marks every unread mail addressed to the human as read; returns how many. */
export function markHumanInboxRead(db: Database): number {
  const info = db.query(`
    UPDATE messages SET read_at = ?
    WHERE read_at IS NULL
      AND recipient_id IN (SELECT id FROM sessions WHERE client_kind = 'human')
  `).run(nowUtc())
  return Number(info.changes)
}

/**
 * True for a POST this console's own page sent. Another site can make the
 * browser post a form here, and the browser then names that site in Origin;
 * a request with no Origin did not come from a page at all.
 */
export function isOwnPagePost(req: Request): boolean {
  if (req.method !== 'POST' || !hasLoopbackHost(req)) return false
  const origin = req.headers.get('origin')
  if (!origin) return false
  try {
    const url = new URL(origin)
    return url.protocol === 'http:' && url.host === (req.headers.get('host') ?? new URL(req.url).host)
  } catch {
    return false
  }
}

function formStrings(form: FormData, name: string): string[] {
  return form.getAll(name).filter((value): value is string => typeof value === 'string' && value !== '')
}

/**
 * Splits manual cross-machine recipients strictly on line breaks so aliases
 * containing spaces, commas, or extra colons remain intact.
 */
export function parsePeerExtraLines(raw: string): string[] {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

export function parseSendForm(form: FormData): SendDraft {
  const message = form.get('message')
  const peerExtra = form.get('peer_extra')
  const peerTargets = [...new Set(formStrings(form, 'peer_to').map((v) => v.trim()).filter(Boolean))]
  const normalizedExtra = typeof peerExtra === 'string' ? peerExtra.replace(/\r\n/g, '\n').trim() : ''
  const loadedPeers = [...new Set(formStrings(form, 'loaded_peer').map((v) => v.trim()).filter(isValidPeerName))]
  return {
    message: typeof message === 'string' ? message.replace(/\r\n/g, '\n') : '',
    session_ids: [...new Set(formStrings(form, 'to'))],
    kinds: [...new Set(formStrings(form, 'kind'))],
    ...(peerTargets.length > 0 ? { peer_targets: peerTargets } : {}),
    ...(normalizedExtra !== '' ? { peer_extra: normalizedExtra } : {}),
    ...(loadedPeers.length > 0 ? { loaded_peers: loadedPeers } : {}),
  }
}

export type ResolvedPeerTargets =
  | { ok: true; targets: Array<{ address: string; target: PeerTarget }> }
  | { ok: false; invalid: string }

/**
 * Validates and deduplicates every cross-machine recipient from ticked remote
 * cards (`peer_targets`) and manual lines (`peer_extra`). Fails on the first
 * malformed entry so nothing is partially sent.
 */
export function resolveDraftPeerTargets(draft: Pick<SendDraft, 'peer_targets' | 'peer_extra'>): ResolvedPeerTargets {
  const rawEntries = [...(draft.peer_targets ?? []), ...parsePeerExtraLines(draft.peer_extra ?? '')]
  const seen = new Set<string>()
  const targets: Array<{ address: string; target: PeerTarget }> = []
  for (const raw of rawEntries) {
    const parsed = parsePeerTarget(raw)
    if (!parsed) return { ok: false, invalid: raw }
    const address = `${parsed.peer}:${parsed.alias}`
    if (!seen.has(address)) {
      seen.add(address)
      targets.push({ address, target: parsed })
    }
  }
  return { ok: true, targets }
}

/** The local sessions a draft addresses: the ones ticked, plus every local session of a ticked kind. */
export function draftRecipients(draft: SendDraft, sessions: ConsoleSession[]): ConsoleSession[] {
  const ids = new Set(draft.session_ids)
  const kinds = new Set(draft.kinds)
  return sessions.filter((session) => ids.has(session.id) || kinds.has(session.kind))
}

/**
 * What each recipient reads when the mail went to more than one session:
 * the person's words untouched, then who else was addressed.
 */
export function withRecipientList(message: string, recipientAliases: string[]): string {
  if (recipientAliases.length < 2) return message
  return `${message}\n\n[Switchboard: this mail was sent to ${recipientAliases.join(', ')}]`
}

// --- Rendering -------------------------------------------------------------

const ONLINE_REASON_TEXT: Record<OnlineReason, string> = {
  connection: '在線：有 MCP 連線',
  waiting: '在線：掛著等信',
  recent: '在線：5 分鐘內報到過',
}
const OFFLINE_TEXT = '離線，名字還掛著'

function shortTaipeiTime(utcIso: string): string {
  const taipei = toTaipeiISOString(utcIso)
  return `${taipei.slice(5, 10)} ${taipei.slice(11, 16)}`
}

function shortRemoteTime(iso: string): string | null {
  if (!iso || !Number.isFinite(Date.parse(iso))) return null
  return shortTaipeiTime(iso)
}

function kindCounts(sessions: ConsoleSession[]): Array<[string, number]> {
  const counts = new Map<string, number>()
  for (const session of sessions) counts.set(session.kind, (counts.get(session.kind) ?? 0) + 1)
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))
}

/** The lamp and the words for whether a session is reachable right now. */
function stateHtml(reason: OnlineReason | null): string {
  const text = reason === null ? OFFLINE_TEXT : ONLINE_REASON_TEXT[reason]
  return `<span class="state ${reason ?? 'offline'}"><i class="lamp ${reason ?? 'offline'}" aria-hidden="true"></i>${escapeHtml(text)}</span>`
}

function remoteStateHtml(): string {
  return '<span class="state connection"><i class="lamp connection" aria-hidden="true"></i>遠端在線</span>'
}

function sessionRowHtml(session: ConsoleSession, ticked: boolean): string {
  const id = escapeHtml(session.id)
  const status = session.status === null ? '' : `\n<span class="status">${escapeHtml(session.status)}</span>`
  return `<div class="person${session.online_reason === null ? ' off' : ''}" data-kind="${escapeHtml(session.kind)}">
<label><input class="sr" type="checkbox" name="to" value="${id}"${ticked ? ' checked' : ''}>
<span><strong>${escapeHtml(session.alias)}</strong>
<span class="meta">${stateHtml(session.online_reason)}<span class="when">最近動作 ${escapeHtml(shortTaipeiTime(session.last_activity))}</span></span>${status}</span></label>
<span class="side">${kindHtml(session.kind)}<a href="/ui/unregister?id=${encodeURIComponent(session.id)}" aria-label="註銷 ${escapeHtml(session.alias)}">註銷</a></span>
</div>`
}

function remoteSessionRowHtml(session: RemotePeerSession, ticked: boolean): string {
  const address = escapeHtml(session.address)
  const when = shortRemoteTime(session.last_activity)
  const whenHtml = when === null ? '' : `<span class="when">最近動作 ${escapeHtml(when)}</span>`
  const status = session.status === null ? '' : `\n<span class="status">${escapeHtml(session.status)}</span>`
  return `<div class="person" data-remote-kind="${escapeHtml(session.kind)}">
<label><input class="sr" type="checkbox" name="peer_to" value="${address}"${ticked ? ' checked' : ''}>
<span><strong>${address}</strong>
<span class="meta">${remoteStateHtml()}${whenHtml}</span>${status}</span></label>
<span class="side">${kindHtml(session.kind)}${tagHtml('跨機')}</span>
</div>`
}

/** A kind is named inside a CSS selector only when it is plain enough to need no escaping there. */
const CSS_SAFE_KIND = /^[A-Za-z0-9_-]+$/

/**
 * The rules that make ticking a whole kind show on the local roster only:
 * every local row of that kind takes the chosen look and counts as one
 * recipient. Remote rows are never selected by a local kind group-pick.
 */
function kindPickStyle(kinds: string[]): string {
  return kinds.filter((kind) => CSS_SAFE_KIND.test(kind)).map((kind) =>
    `.desk:has(input[name="kind"][value="${kind}"]:checked) .roster.local .person[data-kind="${kind}"]`,
  ).join(',\n')
}

function peerRosterHtml(roster: LoadedPeerRoster, tickedPeers: Set<string>): string {
  if (roster.sessions === null) {
    const reason = roster.error ? `（${escapeHtml(roster.error)}）` : ''
    return `<div class="peer-group">
<div class="peer-title"><strong>${escapeHtml(roster.peer)}</strong><span class="hint">無法取得名冊</span></div>
<div class="sheet peer-note"><p class="hint">查不到 <strong>${escapeHtml(roster.peer)}</strong> 的線上名冊${reason}。這台機器可能未開機，或只負責單向送信進來；若確定對方門牌可收信，仍可在下方手填。</p></div>
</div>`
  }
  if (roster.sessions.length === 0) {
    return `<div class="peer-group">
<div class="peer-title"><strong>${escapeHtml(roster.peer)}</strong><span class="count">0 在線</span></div>
<div class="sheet peer-note"><p class="hint"><strong>${escapeHtml(roster.peer)}</strong> 目前沒有顯示在線的工作階段；要叫醒閒置離線的 Codex／OpenCode 可在下方手填。</p></div>
</div>`
  }
  return `<div class="peer-group">
<div class="peer-title"><strong>${escapeHtml(roster.peer)}</strong><span class="count">${roster.sessions.length} 在線</span></div>
<div class="sheet roster remote">
${roster.sessions.map((session) => remoteSessionRowHtml(session, tickedPeers.has(session.address))).join('\n')}
</div>
</div>`
}

function peerSectionHtml(view: ConsoleView): string {
  const knownPeers = view.known_peers ?? []
  const peerRosters = view.peer_rosters ?? []
  const loadedNames = [...new Set([
    ...(view.draft?.loaded_peers ?? []),
    ...peerRosters.map((r) => r.peer),
  ])]
  const loadedSet = new Set(loadedNames)
  const allButtons = [...new Set([...knownPeers, ...loadedNames])]

  const visibleRemoteAddresses = new Set<string>()
  for (const roster of peerRosters) {
    for (const session of roster.sessions ?? []) {
      visibleRemoteAddresses.add(session.address)
    }
  }

  const draftTargets = view.draft?.peer_targets ?? []
  const tickedOnCards = new Set<string>()
  const fallbackTargets: string[] = []
  for (const raw of draftTargets) {
    const parsed = parsePeerTarget(raw)
    if (!parsed) continue
    const canonical = `${parsed.peer}:${parsed.alias}`
    if (visibleRemoteAddresses.has(canonical)) tickedOnCards.add(canonical)
    else fallbackTargets.push(canonical)
  }
  const existingExtraLines = parsePeerExtraLines(view.draft?.peer_extra ?? '')
  const mergedExtra = [...new Set([...fallbackTargets, ...existingExtraLines])].join('\n')

  const hiddenLoaded = loadedNames
    .map((peer) => `<input type="hidden" name="loaded_peer" value="${escapeHtml(peer)}">`)
    .join('')

  const peerBar = allButtons.length === 0
    ? ''
    : `<div class="peer-bar">${allButtons.map((peer) => {
        const p = escapeHtml(peer)
        if (!loadedSet.has(peer)) {
          return `<button class="peer-chip" type="submit" name="load_peer" value="${p}" formaction="/ui/peers" formnovalidate>載入 ${p} 名冊</button>`
        }
        return `<span class="peer-chip-group"><button class="peer-chip loaded" type="submit" name="load_peer" value="${p}" formaction="/ui/peers" formnovalidate title="重新載入 ${p} 名冊">↻ ${p}</button><button class="peer-chip close" type="submit" name="hide_peer" value="${p}" formaction="/ui/peers" formnovalidate aria-label="收起 ${p} 名冊">收起</button></span>`
      }).join('')}</div>`

  const rostersHtml = peerRosters.map((roster) => peerRosterHtml(roster, tickedOnCards)).join('\n')

  return `<div class="peer-section">
${hiddenLoaded}
<div class="subhead"><h3>跨機收件人</h3><span class="hint">經本機 line-gateway 轉送</span></div>
${peerBar}
${rostersHtml}
<div class="sheet peer-box">
<label class="peer-label" for="peer-extra">手填跨機門牌 <span class="hint">（一行一個 <code>&lt;機器名&gt;:&lt;名字&gt;</code>，名字含空白也能照填）</span></label>
<textarea id="peer-extra" class="peer-input" name="peer_extra" rows="3" placeholder="例如：&#10;home:docs-writer&#10;office:release bot">${escapeHtml(mergedExtra)}</textarea>
</div>
</div>`
}

function sendSectionHtml(view: ConsoleView): string {
  const tickedIds = new Set(view.draft?.session_ids ?? [])
  const tickedKinds = new Set(view.draft?.kinds ?? [])
  const online = view.sessions.filter((session) => session.online_reason !== null).length
  const pickedByKind = kindPickStyle(kindCounts(view.sessions).map(([kind]) => kind))
  const styleTag = pickedByKind
    ? `<style>${pickedByKind} { counter-increment: picked; background: var(--wash); box-shadow: inset .24rem 0 var(--accent); }</style>\n`
    : ''

  let localHtml: string
  if (view.sessions.length === 0) {
    localHtml = `<div class="sheet empty-roster"><p class="hint">名冊上目前沒有本機 session，仍可寄信給下方跨機收件人。</p></div>`
  } else {
    const kinds = kindCounts(view.sessions).map(([kind, count]) =>
      `<label><input class="sr" type="checkbox" name="kind" value="${escapeHtml(kind)}"${tickedKinds.has(kind) ? ' checked' : ''}>${escapeHtml(kind)}（${count}）</label>`,
    ).join('\n')
    localHtml = `<fieldset class="groups"><legend>按種類群寄（只寄給這台）</legend>
<div class="kinds">${kinds}</div>
</fieldset>
<div class="sheet roster local">
${view.sessions.map((session) => sessionRowHtml(session, tickedIds.has(session.id))).join('\n')}
</div>`
  }

  return `${styleTag}<form class="desk" method="post" action="/ui/send">
<section>
<div class="heading"><h2>收件人</h2><span class="count">${online} 在線 · 共 ${view.sessions.length} 位</span></div>
${localHtml}
${peerSectionHtml(view)}
</section>
<section class="write">
<div class="heading"><h2>寫信</h2></div>
<div class="sheet letter">
<div class="from">寄件人　<strong>${escapeHtml(view.human_name)}</strong> ${kindHtml('human')}</div>
<textarea aria-label="信件內容" name="message" required maxlength="${MESSAGE_MAX_LENGTH}" placeholder="要說明的事…">${escapeHtml(view.draft?.message ?? '')}</textarea>
<div class="send"><span class="hint">本機按種類群寄包含離線成員；多人或跨機混寄時，信末會附上原訂收件人名單。<br>已離線的 Codex、OpenCode 收信會被喚醒，各耗用一輪額度。</span>
<button type="submit">寄出 ↗</button></div>
</div>
<p class="tally">已勾選 <b></b> 個工作階段（手填跨機門牌另計）</p>
</section>
</form>`
}

function deliveryReportHtml(report?: ConsoleDeliveryReport): string {
  if (!report) return ''
  const parts: string[] = []
  if (report.delivered.length > 0) {
    parts.push(`<p><span class="ok-title">已送達（${report.delivered.length} 位）</span>：${report.delivered.map(escapeHtml).join('、')}（已從下方草稿取消勾選，避免重送）</p>`)
  }
  if (report.failed.length > 0) {
    const items = report.failed
      .map((item) => `<li><strong>${escapeHtml(item.target)}</strong> — ${escapeHtml(item.error)}</li>`)
      .join('')
    parts.push(`<div><p class="bad-title">確定未送達（${report.failed.length} 位，已保留於下方收件人，排錯後可直接重寄）：</p><ul>${items}</ul></div>`)
  }
  if (report.uncertain.length > 0) {
    const items = report.uncertain
      .map((item) => `<li><strong>${escapeHtml(item.target)}</strong> — ${escapeHtml(item.error)}</li>`)
      .join('')
    parts.push(`<div><p class="warn-title">結果不明（${report.uncertain.length} 位，等待回應逾時或連線中斷，對面可能已經入匣；未自動勾選，請先確認再決定是否重寄）：</p><ul>${items}</ul></div>`)
  }
  return parts.length === 0 ? '' : `<div class="sheet report">${parts.join('\n')}</div>`
}

function mailSenderHtml(mail: HumanMail): string {
  return mail.sender_alias === null ? '<span class="gone">名字已釋放</span>' : escapeHtml(mail.sender_alias)
}

/** The labels at the right end of a mail's first line: how it travelled, then the sender's kind. */
function mailLabelsHtml(mail: HumanMail): string {
  const origin = mail.via_peer ? tagHtml('跨機') : mail.via_external_send ? tagHtml('經 /external/send', 'warn') : ''
  const kind = mail.sender_kind === null ? '' : kindHtml(mail.sender_kind)
  return `<span class="labels">${origin}${kind}</span>`
}

/** A mail's first line: who sent it and when on the left, its labels on the right. */
function mailHeadHtml(mail: HumanMail, withUnreadMark: boolean): string {
  const unread = withUnreadMark && mail.read_at === null ? ' <span class="unread">未讀</span>' : ''
  return `${mailSenderHtml(mail)} <time>${escapeHtml(shortTaipeiTime(mail.created_at))}</time>${unread}${mailLabelsHtml(mail)}`
}

/** The first line of a mail, cut to fit one row of the inbox. */
function previewLine(content: string): string {
  const line = content.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? ''
  const characters = [...line]
  return characters.length > PREVIEW_LENGTH ? `${characters.slice(0, PREVIEW_LENGTH).join('')}…` : line
}

/** The inbox: one row per mail, each a button that opens it and marks it read. */
export function renderInboxPage(inbox: HumanMail[], notice?: ConsoleView['notice']): string {
  const unread = inbox.filter((mail) => mail.read_at === null).length
  const rows = inbox.map((mail) => `<form method="post" action="/ui/inbox/open">
<button class="mail-row${mail.read_at === null ? ' unread-row' : ''}" type="submit" name="id" value="${escapeHtml(mail.id)}">
<span class="mail-head">${mailHeadHtml(mail, true)}</span>
<span class="mail-preview">${escapeHtml(previewLine(mail.content))}</span>
</button>
</form>`).join('\n')
  const markAll = unread === 0 ? '' : `<form method="post" action="/ui/inbox/read"><button type="submit">${unread} 封未讀，全部標成已讀</button></form>`
  const total = inbox.length === 0 ? '目前無信件' : `共 ${inbox.length} 封（最多列 ${HUMAN_INBOX_LIMIT} 封）`
  return page('Switchboard 收件匣', `<div class="heading"><h1>收件匣</h1><span class="hint">${total}</span></div>
${notice ? `<p class="notice ${notice.ok ? 'ok' : 'bad'}">${escapeHtml(notice.text)}</p>` : ''}
<div class="toolbar"><p class="hint">點選信件即開啟並標為已讀，已讀信件保留 7 天。<br>標有「經 /external/send」為外部 HTTP 送入，署名未經驗證。</p>${markAll}</div>
${inbox.length === 0 ? '<p>目前沒有信。</p>' : `<div class="inbox-list">\n${rows}\n</div>`}`, 'inbox', unread)
}

function mailReplyHtml(mail: HumanMail, action: MailReplyAction): string {
  if (typeof action === 'boolean') {
    return action
      ? `<p class="choice"><a class="solid" href="/ui?to=${encodeURIComponent(mail.sender_id)}">回信給 ${mail.sender_alias === null ? '它' : escapeHtml(mail.sender_alias)}</a></p>`
      : '<p class="hint">寄件人已經不在名冊上，沒辦法從操作台回信。</p>'
  }
  if (action.kind === 'local') {
    return `<p class="choice"><a class="solid" href="${escapeHtml(action.href)}">回信給 ${action.alias === null ? '它' : escapeHtml(action.alias)}</a></p>`
  }
  if (action.kind === 'peer') {
    return `<p class="choice"><a class="solid" href="${escapeHtml(action.href)}">跨機回信給 ${escapeHtml(action.address)}</a></p>`
  }
  if (action.kind === 'unverified') {
    const who = action.sender_alias === null ? '' : `；若確認要聯絡「${escapeHtml(action.sender_alias)}」，請回操作台手動勾選或填寫`
    return `<p class="hint">這封信經 /external/send 送入，署名未經驗證，不提供一鍵回信${who}。</p>`
  }
  return '<p class="hint">寄件人已經不在名冊上，沒辦法從操作台回信。</p>'
}

export function renderMailPage(mail: HumanMail, reply: MailReplyAction): string {
  return page('Switchboard 收件匣', `<div class="heading"><h1>閱讀信件</h1><a class="quiet" href="/ui/inbox">← 回收件匣</a></div>
<article>
<header class="mail-head">${mailHeadHtml(mail, false)}</header>
<div class="md">${renderMailMarkdown(mail.content)}</div>
</article>
${mailReplyHtml(mail, reply)}`, 'inbox')
}

function offlineSectionHtml(statuses: OfflineStatus[]): string {
  if (statuses.length === 0) return ''
  const rows = statuses.map((status) => `<div class="person note off">
<span><strong>${escapeHtml(status.alias)}</strong>
<span class="meta"><span class="when">寫於 ${escapeHtml(shortTaipeiTime(status.updated_at))}</span></span>
<span class="status">${escapeHtml(status.status)}</span></span>
<form method="post" action="/ui/clear-status"><button type="submit" name="alias" value="${escapeHtml(status.alias)}">清掉</button></form>
</div>`).join('\n')
  return `<h2 class="history">離線但留著狀態的名字</h2>
<p class="hint">工作階段已下線，僅保留最後狀態；滿 7 天無人使用會自動清除。</p>
<div class="sheet">
${rows}
</div>`
}

export function renderConsolePage(view: ConsoleView): string {
  const notice = view.notice
    ? `<p class="notice ${view.notice.ok ? 'ok' : 'bad'}">${escapeHtml(view.notice.text)}</p>`
    : ''
  const report = deliveryReportHtml(view.delivery_report)
  return page('Switchboard 操作台', `<h1 class="sr">Switchboard 操作台</h1>
${notice}
${report}
${sendSectionHtml(view)}
${offlineSectionHtml(view.offline_statuses)}`, 'console', view.unread_count)
}

/** The page between clicking 註銷 and the name being released: what will happen, and one button to do it. */
export function renderUnregisterPage(session: ConsoleSession): string {
  const consequence = session.kind === 'claude_code'
    ? '這個 session 如果其實還開著，下一次有人用 Switchboard 時會自動用原本的名字接回來。'
    : '這個 session 如果其實還開著，要它自己重新註冊才會回到名冊。'
  return page(`註銷 ${session.alias}`, `<h1>註銷 ${escapeHtml(session.alias)}</h1>

<dl>
<dt>種類</dt><dd>${kindHtml(session.kind)}</dd>
<dt>狀態</dt><dd>${stateHtml(session.online_reason)}</dd>
<dt>最近動作</dt><dd>${escapeHtml(shortTaipeiTime(session.last_activity))}</dd>
<dt>它說自己在做什麼</dt><dd>${session.status === null ? '（沒寫）' : escapeHtml(session.status)}</dd>
</dl>
<p>註銷會放掉這個名字，名冊不再列它，寄給這個名字的信也送不到。<br>還沒讀的信留在資料庫裡。</p>
<p>${consequence}</p>
<form method="post" action="/ui/unregister">
<p class="choice"><a class="quiet" href="/ui">返回操作台</a><button class="danger" type="submit" name="id" value="${escapeHtml(session.id)}">確定註銷</button></p>
</form>`, 'console')
}

export function uiPageResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'x-content-type-options': 'nosniff',
      // Not no-referrer: under it the browser sends `Origin: null` with the page's own form posts.
      'referrer-policy': 'same-origin',
    },
  })
}

/** After a form did its work: on to `location`, fetched with GET. */
export function seeOther(location: string): Response {
  return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } })
}

/** After a form did its work: back to the console, which shows `note`. */
export function consoleRedirect(note: string, count?: number): Response {
  const query = new URLSearchParams({ note })
  if (count !== undefined) query.set('n', String(count))
  return seeOther(`/ui?${query}`)
}

/** The sentence for a `note` the console redirected with; undefined for anything else in the query. */
export function noticeFor(url: URL): ConsoleView['notice'] {
  const count = Number.parseInt(url.searchParams.get('n') ?? '', 10)
  const n = Number.isFinite(count) && count >= 0 ? count : 0
  switch (url.searchParams.get('note')) {
    case 'sent': return { ok: true, text: `寄出了，寄給 ${n} 個 session。` }
    case 'unregistered': return { ok: true, text: '已註銷。' }
    case 'already-gone': return { ok: true, text: '那個 session 已經不在名冊上。' }
    case 'status-cleared': return { ok: true, text: '已清掉那句狀態。' }
    case 'status-held': return { ok: false, text: '那個名字現在有 session 在用，狀態沒有清。' }
    case 'inbox-read': return { ok: true, text: `${n} 封信標成已讀。` }
    default: return undefined
  }
}
