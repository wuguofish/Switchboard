/**
 * The browser page that lists the most recent mail in the database, for the
 * person who runs this Switchboard. Read-only: it never marks mail as read.
 *
 * The page is plain HTML rendered here, with every value from the database
 * escaped and no script, so mail content cannot run in the reader's browser.
 */

import type { Database } from 'bun:sqlite'
import { MAIL_MARKDOWN_STYLE, renderMailMarkdown } from './mail-markdown'
import { toTaipeiISOString } from './time'

export const RECENT_MAIL_LIMIT = 30

export interface MailRecipient {
  alias: string | null
  kind: string | null
  read_at: string | null
}

/** One send or one broadcast; a broadcast lists everyone it went to. */
export interface RecentMail {
  id: string
  is_broadcast: boolean
  sender_alias: string | null
  /** The kind the mail shows: the other machine's report on cross-machine mail, else the sender row's kind. */
  sender_kind: string | null
  /** True when `sender_kind` is what another machine reported for its session. */
  via_peer: boolean
  via_external_send: boolean
  content: string
  created_at: string
  recipients: MailRecipient[]
}

interface RecentMailRow {
  id: string
  broadcast_id: string | null
  content: string
  created_at: string
  read_at: string | null
  via_external_send: number
  from_kind: string | null
  sender_alias: string | null
  sender_kind: string | null
  recipient_alias: string | null
  recipient_kind: string | null
}

/**
 * The newest mail, newest first. A broadcast is stored as one row per
 * recipient and counts here as one item.
 */
export function listRecentMail(db: Database, limit = RECENT_MAIL_LIMIT): RecentMail[] {
  const rows = db.query<RecentMailRow, [number]>(`
    WITH newest AS (
      SELECT COALESCE(broadcast_id, id) AS mail_key, MAX(created_at) AS sent_at
      FROM messages
      GROUP BY mail_key
      ORDER BY sent_at DESC, mail_key DESC
      LIMIT ?
    )
    SELECT m.id, m.broadcast_id, m.content, m.created_at, m.read_at, m.via_external_send, m.from_kind,
           sender.alias AS sender_alias, sender.client_kind AS sender_kind,
           recipient.alias AS recipient_alias, recipient.client_kind AS recipient_kind
    FROM messages m
    JOIN newest ON newest.mail_key = COALESCE(m.broadcast_id, m.id)
    LEFT JOIN sessions sender ON sender.id = m.sender_id
    LEFT JOIN sessions recipient ON recipient.id = m.recipient_id
    ORDER BY newest.sent_at DESC, newest.mail_key DESC, recipient.alias ASC
  `).all(limit)

  const mails = new Map<string, RecentMail>()
  for (const row of rows) {
    const key = row.broadcast_id ?? row.id
    let mail = mails.get(key)
    if (!mail) {
      const via_peer = row.from_kind !== null && row.sender_kind === 'external'
      mail = {
        id: key,
        is_broadcast: row.broadcast_id !== null,
        sender_alias: row.sender_alias,
        sender_kind: via_peer ? row.from_kind : row.sender_kind,
        via_peer,
        via_external_send: row.via_external_send === 1,
        content: row.content,
        created_at: row.created_at,
        recipients: [],
      }
      mails.set(key, mail)
    }
    mail.recipients.push({ alias: row.recipient_alias, kind: row.recipient_kind, read_at: row.read_at })
  }
  return [...mails.values()]
}

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/**
 * True when the browser addressed this machine literally. DNS rebinding
 * points an attacker's hostname at 127.0.0.1 and reads the page as its own
 * origin; such a request still carries that hostname in Host.
 */
export function hasLoopbackHost(req: Request): boolean {
  return LOOPBACK_HOST_RE.test(req.headers.get('host') ?? new URL(req.url).host)
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** `2026-12-15T17:21:50.123+08:00` shown as `12-15 17:21:50`. */
function shortTaipeiTime(utcIso: string): string {
  const taipei = toTaipeiISOString(utcIso)
  return `${taipei.slice(5, 10)} ${taipei.slice(11, 19)}`
}

function nameHtml(alias: string | null, kind: string | null): string {
  const name = alias === null ? '<span class="gone">名字已釋放</span>' : escapeHtml(alias)
  return kind === null ? name : `${name} <span class="kind">${escapeHtml(kind)}</span>`
}

function recipientHtml(recipient: MailRecipient): string {
  const state = recipient.read_at === null
    ? '<span class="unread">未讀</span>'
    : `<span class="read">已讀 ${escapeHtml(shortTaipeiTime(recipient.read_at))}</span>`
  return `<li>${nameHtml(recipient.alias, recipient.kind)} ${state}</li>`
}

function mailHtml(mail: RecentMail): string {
  const tags = [
    mail.is_broadcast ? '<span class="tag">廣播</span>' : '',
    mail.via_peer ? '<span class="tag">跨機</span>' : '',
    mail.via_external_send ? '<span class="tag">經 /external/send</span>' : '',
  ].filter(Boolean).join(' ')
  return `<article>
<header><time>${escapeHtml(shortTaipeiTime(mail.created_at))}</time> ${nameHtml(mail.sender_alias, mail.sender_kind)} ${tags}</header>
<ul class="to">${mail.recipients.map(recipientHtml).join('')}</ul>
<div class="md">${renderMailMarkdown(mail.content)}</div>
</article>`
}

const PAGE_STYLE = `
:root { color-scheme: light dark; }
body { font-family: system-ui, "Noto Sans TC", sans-serif; font-size: 1rem; line-height: 1.6; max-width: 56rem; margin: 0 auto; padding: 1rem; }
h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
.note { color: GrayText; font-size: .875rem; margin: 0 0 1rem; }
article { border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: .5rem; padding: .75rem 1rem; margin-bottom: .75rem; }
header { font-weight: 600; }
time { font-weight: 400; font-variant-numeric: tabular-nums; margin-right: .5rem; }
.kind, .tag { font-size: .75rem; font-weight: 400; border: 1px solid color-mix(in srgb, CanvasText 30%, transparent); border-radius: .25rem; padding: 0 .375rem; }
.gone { font-style: italic; font-weight: 400; color: GrayText; }
ul.to { list-style: none; margin: .25rem 0 .5rem; padding: 0; display: flex; flex-wrap: wrap; gap: .25rem 1rem; font-size: .875rem; }
ul.to li::before { content: "→ "; color: GrayText; }
.unread { color: #b45309; }
.read { color: GrayText; }
`

export function renderRecentMailPage(mails: RecentMail[], limit = RECENT_MAIL_LIMIT): string {
  const body = mails.length === 0
    ? '<p>資料庫裡目前沒有信。</p>'
    : mails.map(mailHtml).join('\n')
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Switchboard 最新 ${limit} 筆信</title>
<style>${PAGE_STYLE}${MAIL_MARKDOWN_STYLE}</style>
</head>
<body>
<h1>最新 ${limit} 筆信</h1>
<p class="note"><a href="/ui">操作台</a></p>
<p class="note">新的在上面，重新整理頁面看最新的。已讀滿 7 天和被收回的信不在資料庫裡。</p>
${body}
</body>
</html>`
}

/** `GET /ui/messages`: the recent-mail page, for a browser on this machine only. */
export function handleRecentMailPage(req: Request, db: Database): Response {
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
  if (!hasLoopbackHost(req)) return new Response('Forbidden', { status: 403 })
  return new Response(renderRecentMailPage(listRecentMail(db)), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  })
}
