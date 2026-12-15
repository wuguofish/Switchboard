/**
 * The browser console for the person who runs this Switchboard: write to
 * several sessions at once, read what they wrote back, and clear names that
 * are still on the roster after their session ended.
 *
 * Everything here is pure (data in, HTML or parsed form out) except the two
 * queries on the human's mailbox. server.ts owns the routes and the state.
 *
 * The pages carry no script. A form posts, the server answers with a
 * redirect, and the next page says what happened.
 */

import type { Database } from 'bun:sqlite'
import type { OnlineReason } from './online'
import { nowUtc, toTaipeiISOString } from './time'
import { escapeHtml } from './html'
import { MAIL_MARKDOWN_STYLE, renderMailMarkdown } from './mail-markdown'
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
}

export interface ConsoleView {
  human_name: string
  sessions: ConsoleSession[]
  offline_statuses: OfflineStatus[]
  /** Mail in the inbox not opened yet. */
  unread_count: number
  /** What the last action did, or why it was refused. */
  notice?: { ok: boolean; text: string }
  /** What the person had filled in when a send was refused, so nothing is retyped. */
  draft?: SendDraft
}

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

export function parseSendForm(form: FormData): SendDraft {
  const message = form.get('message')
  return {
    message: typeof message === 'string' ? message.replace(/\r\n/g, '\n').trim() : '',
    session_ids: [...new Set(formStrings(form, 'to'))],
    kinds: [...new Set(formStrings(form, 'kind'))],
  }
}

/** The sessions a draft addresses: the ones ticked, plus every session of a ticked kind. */
export function draftRecipients(draft: SendDraft, sessions: ConsoleSession[]): ConsoleSession[] {
  const ids = new Set(draft.session_ids)
  const kinds = new Set(draft.kinds)
  return sessions.filter((session) => ids.has(session.id) || kinds.has(session.kind))
}

/**
 * What each recipient reads when the mail went to more than one session:
 * the person's words untouched, then who else got them.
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

function shortTaipeiTime(utcIso: string): string {
  const taipei = toTaipeiISOString(utcIso)
  return `${taipei.slice(5, 10)} ${taipei.slice(11, 16)}`
}

const PAGE_STYLE = `
:root { color-scheme: light dark; --line: color-mix(in srgb, CanvasText 20%, transparent); }
body { font-family: system-ui, "Noto Sans TC", sans-serif; font-size: 1rem; line-height: 1.6; max-width: 64rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.25rem; margin: 0; }
h2 { font-size: 1.0625rem; margin: 2rem 0 .5rem; }
nav { margin: .25rem 0 1rem; font-size: .875rem; }
.notice { border-radius: .5rem; padding: .5rem .75rem; margin: 0 0 1rem; border: 1px solid var(--line); }
.notice.ok { border-color: #15803d; }
.notice.bad { border-color: #b91c1c; }
.hint { color: GrayText; font-size: .875rem; margin: .25rem 0 .5rem; }
table { border-collapse: collapse; width: 100%; font-size: .9375rem; }
th, td { text-align: left; vertical-align: top; padding: .375rem .5rem; border-bottom: 1px solid var(--line); }
th { font-weight: 600; font-size: .8125rem; color: GrayText; }
td.status { overflow-wrap: anywhere; }
td.state, td.act, button { white-space: nowrap; }
.kind { font-size: .75rem; border: 1px solid var(--line); border-radius: .25rem; padding: 0 .375rem; white-space: nowrap; }
.offline, .gone { color: GrayText; }
.kinds { display: flex; flex-wrap: wrap; gap: .25rem 1.25rem; margin: .75rem 0; }
textarea { box-sizing: border-box; width: 100%; min-height: 9rem; font: inherit; padding: .5rem; }
button { font: inherit; padding: .375rem .875rem; cursor: pointer; }
button.danger { color: #b91c1c; }
label { cursor: pointer; }
article { border: 1px solid var(--line); border-radius: .5rem; padding: .625rem .875rem; margin-bottom: .625rem; }
article header { font-weight: 600; }
form .mail-row { display: block; width: 100%; text-align: left; white-space: normal; background: none; color: inherit; border: 1px solid var(--line); border-radius: .5rem; padding: .5rem .875rem; margin-bottom: .5rem; }
.mail-row.unread-row .mail-head { font-weight: 600; }
.mail-head, .mail-preview { display: block; }
.mail-head time { font-weight: 400; font-variant-numeric: tabular-nums; margin-right: .5rem; }
.mail-preview { color: GrayText; font-size: .875rem; overflow-wrap: anywhere; }
article time { font-weight: 400; font-variant-numeric: tabular-nums; margin-right: .5rem; }
.unread { color: #b45309; font-weight: 400; font-size: .875rem; }
form.inline { display: inline; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; }
dt { color: GrayText; }
dd { margin: 0; overflow-wrap: anywhere; }
@media (max-width: 40rem) {
  table, tbody, tr, td { display: block; }
  thead { display: none; }
  tr { border-bottom: 1px solid var(--line); padding: .375rem 0; }
  td { border: 0; padding: .125rem 0; }
}
`

function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${PAGE_STYLE}${MAIL_MARKDOWN_STYLE}</style>
</head>
<body>
${body}
</body>
</html>`
}

function kindCounts(sessions: ConsoleSession[]): Array<[string, number]> {
  const counts = new Map<string, number>()
  for (const session of sessions) counts.set(session.kind, (counts.get(session.kind) ?? 0) + 1)
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))
}

function sessionRowHtml(session: ConsoleSession, ticked: boolean): string {
  const state = session.online_reason === null
    ? '<span class="offline">離線，名字還掛著</span>'
    : escapeHtml(ONLINE_REASON_TEXT[session.online_reason])
  const id = escapeHtml(session.id)
  return `<tr>
<td><label><input type="checkbox" name="to" value="${id}"${ticked ? ' checked' : ''}> ${escapeHtml(session.alias)}</label> <span class="kind">${escapeHtml(session.kind)}</span></td>
<td class="state">${state}<br><span class="offline">最近動作 ${escapeHtml(shortTaipeiTime(session.last_activity))}</span></td>
<td class="status">${session.status === null ? '' : escapeHtml(session.status)}</td>
<td class="act"><a href="/ui/unregister?id=${encodeURIComponent(session.id)}">註銷</a></td>
</tr>`
}

function sendSectionHtml(view: ConsoleView): string {
  if (view.sessions.length === 0) return '<h2>寄信</h2>\n<p>名冊上目前沒有 session。</p>'
  const tickedIds = new Set(view.draft?.session_ids ?? [])
  const tickedKinds = new Set(view.draft?.kinds ?? [])
  const kinds = kindCounts(view.sessions).map(([kind, count]) =>
    `<label><input type="checkbox" name="kind" value="${escapeHtml(kind)}"${tickedKinds.has(kind) ? ' checked' : ''}> 所有 ${escapeHtml(kind)}（${count}）</label>`,
  ).join('\n')
  return `<h2>寄信</h2>
<p class="hint">寄件人顯示為 ${escapeHtml(view.human_name)}，種類 human。寄給超過一個 session 時，信的最後會附上收件人名單。</p>
<form method="post" action="/ui/send">
<table>
<thead><tr><th>收件人</th><th>狀態</th><th>它說自己在做什麼</th><th></th></tr></thead>
<tbody>
${view.sessions.map((session) => sessionRowHtml(session, tickedIds.has(session.id))).join('\n')}
</tbody>
</table>
<div class="kinds">
${kinds}
</div>
<p class="hint">勾整個種類會連離線的一起寄；Codex、OpenCode 的 thread 收到信會被叫醒，各用掉一輪額度。</p>
<textarea name="message" required maxlength="${MESSAGE_MAX_LENGTH}" placeholder="要說明的事">${escapeHtml(view.draft?.message ?? '')}</textarea>
<p><button type="submit">寄出</button></p>
</form>`
}

function mailSenderHtml(mail: HumanMail): string {
  const sender = mail.sender_alias === null ? '<span class="gone">名字已釋放</span>' : escapeHtml(mail.sender_alias)
  const kind = mail.sender_kind === null ? '' : ` <span class="kind">${escapeHtml(mail.sender_kind)}</span>`
  const origin = mail.via_peer ? ' <span class="kind">跨機</span>' : mail.via_external_send ? ' <span class="kind">經 /external/send</span>' : ''
  return `${sender}${kind}${origin}`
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
<span class="mail-head"><time>${escapeHtml(shortTaipeiTime(mail.created_at))}</time> ${mailSenderHtml(mail)}${mail.read_at === null ? ' <span class="unread">未讀</span>' : ''}</span>
<span class="mail-preview">${escapeHtml(previewLine(mail.content))}</span>
</button>
</form>`).join('\n')
  const markAll = unread === 0 ? '' : `<form method="post" action="/ui/inbox/read"><p><button type="submit">${unread} 封未讀，全部標成已讀</button></p></form>`
  return page('Switchboard 收件匣', `<h1>收件匣</h1>
<nav><a href="/ui">回操作台</a></nav>
${notice ? `<p class="notice ${notice.ok ? 'ok' : 'bad'}">${escapeHtml(notice.text)}</p>` : ''}
<p class="hint">session 用 send 回給你的信，新的在上面，最多列 ${HUMAN_INBOX_LIMIT} 封。點一封會打開它並標成已讀；已讀的 7 天後清掉。標「經 /external/send」的信是程式用 HTTP 送進來的，名字沒有驗證過。</p>
${markAll}
${inbox.length === 0 ? '<p>目前沒有信。</p>' : rows}`)
}

/** One opened mail. `canReply` is false when the sender no longer holds a place on the roster. */
export function renderMailPage(mail: HumanMail, canReply: boolean): string {
  const reply = canReply
    ? `<p><a href="/ui?to=${encodeURIComponent(mail.sender_id)}">回信給 ${mail.sender_alias === null ? '它' : escapeHtml(mail.sender_alias)}</a></p>`
    : '<p class="hint">寄件人已經不在名冊上，沒辦法從操作台回信。</p>'
  return page('Switchboard 收件匣', `<h1>收件匣</h1>
<nav><a href="/ui/inbox">回收件匣</a>　<a href="/ui">回操作台</a></nav>
<article>
<header><time>${escapeHtml(shortTaipeiTime(mail.created_at))}</time> ${mailSenderHtml(mail)}</header>
<div class="md">${renderMailMarkdown(mail.content)}</div>
</article>
${reply}`)
}

function offlineSectionHtml(statuses: OfflineStatus[]): string {
  if (statuses.length === 0) return ''
  const rows = statuses.map((status) => `<tr>
<td>${escapeHtml(status.alias)}</td>
<td class="status">${escapeHtml(status.status)}<br><span class="offline">寫於 ${escapeHtml(shortTaipeiTime(status.updated_at))}</span></td>
<td class="act"><form class="inline" method="post" action="/ui/clear-status"><button type="submit" name="alias" value="${escapeHtml(status.alias)}">清掉</button></form></td>
</tr>`).join('\n')
  return `<h2>離線但留著狀態的名字</h2>
<p class="hint">session 已經不在，只剩它最後寫的那句狀態。不清的話，名字沒人用滿 7 天後自己消失。</p>
<table>
<thead><tr><th>名字</th><th>最後的狀態</th><th></th></tr></thead>
<tbody>
${rows}
</tbody>
</table>`
}

export function renderConsolePage(view: ConsoleView): string {
  const notice = view.notice
    ? `<p class="notice ${view.notice.ok ? 'ok' : 'bad'}">${escapeHtml(view.notice.text)}</p>`
    : ''
  return page('Switchboard 操作台', `<h1>Switchboard 操作台</h1>
<nav><a href="/ui/inbox">收件匣${view.unread_count > 0 ? `（${view.unread_count} 封未讀）` : ''}</a>　<a href="/ui/messages">最新 30 筆信</a></nav>
${notice}
${sendSectionHtml(view)}
${offlineSectionHtml(view.offline_statuses)}`)
}

/** The page between clicking 註銷 and the name being released: what will happen, and one button to do it. */
export function renderUnregisterPage(session: ConsoleSession): string {
  const state = session.online_reason === null ? '離線，名字還掛著' : ONLINE_REASON_TEXT[session.online_reason]
  const consequence = session.kind === 'claude_code'
    ? '這個 session 如果其實還開著，下一次有人用 Switchboard 時會自動用原本的名字接回來。'
    : '這個 session 如果其實還開著，要它自己重新註冊才會回到名冊。'
  return page(`註銷 ${session.alias}`, `<h1>註銷 ${escapeHtml(session.alias)}</h1>
<nav><a href="/ui">回操作台</a></nav>
<dl>
<dt>種類</dt><dd>${escapeHtml(session.kind)}</dd>
<dt>狀態</dt><dd>${escapeHtml(state)}</dd>
<dt>最近動作</dt><dd>${escapeHtml(shortTaipeiTime(session.last_activity))}</dd>
<dt>它說自己在做什麼</dt><dd>${session.status === null ? '（沒寫）' : escapeHtml(session.status)}</dd>
</dl>
<p>註銷會放掉這個名字，名冊不再列它，寄給這個名字的信也送不到。還沒讀的信留在資料庫裡。</p>
<p>${consequence}</p>
<form method="post" action="/ui/unregister">
<p><button class="danger" type="submit" name="id" value="${escapeHtml(session.id)}">確定註銷</button></p>
</form>`)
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
