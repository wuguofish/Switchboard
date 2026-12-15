/**
 * The browser page that lists the most recent mail in the database, for the
 * person who runs this Switchboard. Read-only: it never marks mail as read.
 *
 * The page is plain HTML rendered here, with every value from the database
 * escaped and no script, so mail content cannot run in the reader's browser.
 */

import type { Database } from 'bun:sqlite'
import { escapeHtml } from './html'
import { kindHtml, page, tagHtml } from './ui-page'
import { renderMailMarkdown } from './mail-markdown'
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

/** `2026-12-15T17:21:50.123+08:00` shown as `12-15 17:21:50`. */
function shortTaipeiTime(utcIso: string): string {
  const taipei = toTaipeiISOString(utcIso)
  return `${taipei.slice(5, 10)} ${taipei.slice(11, 19)}`
}

function nameHtml(alias: string | null, kind: string | null): string {
  const name = alias === null ? '<span class="gone">名字已釋放</span>' : escapeHtml(alias)
  return kind === null ? name : `${name} ${kindHtml(kind)}`
}

function recipientHtml(recipient: MailRecipient): string {
  const state = recipient.read_at === null
    ? '<span class="unread">未讀</span>'
    : `<span class="read" title="已讀"><b aria-label="已讀">✓</b> ${escapeHtml(shortTaipeiTime(recipient.read_at))}</span>`
  return `<li><span>${nameHtml(recipient.alias, recipient.kind)}</span>${state}</li>`
}

/** Above this many recipients the list folds into one summary line that opens on a click. */
const RECIPIENTS_SHOWN_OPEN = 3

function recipientsHtml(recipients: MailRecipient[]): string {
  const list = `<ul class="to">${recipients.map(recipientHtml).join('')}</ul>`
  if (recipients.length <= RECIPIENTS_SHOWN_OPEN) return list
  const unread = recipients.filter((recipient) => recipient.read_at === null).length
  const tally = unread === 0 ? '全部已讀' : `${recipients.length - unread} 位已讀，<span class="unread">${unread} 位未讀</span>`
  return `<details class="to-fold"><summary>寄給 ${recipients.length} 位：${tally}</summary>${list}</details>`
}

function mailHtml(mail: RecentMail): string {
  const tags = [
    mail.is_broadcast ? tagHtml('廣播') : '',
    mail.via_peer ? tagHtml('跨機') : '',
    mail.via_external_send ? tagHtml('經 /external/send', 'warn') : '',
    mail.sender_kind === null ? '' : kindHtml(mail.sender_kind),
  ].join('')
  return `<article>
<header class="mail-head">${nameHtml(mail.sender_alias, null)} <time>${escapeHtml(shortTaipeiTime(mail.created_at))}</time><span class="labels">${tags}</span></header>
${recipientsHtml(mail.recipients)}
<div class="md">${renderMailMarkdown(mail.content)}</div>
</article>`
}

export function renderRecentMailPage(mails: RecentMail[], limit = RECENT_MAIL_LIMIT): string {
  const body = mails.length === 0
    ? '<p>資料庫裡目前沒有信。</p>'
    : mails.map(mailHtml).join('\n')
  return page(`Switchboard 最新 ${limit} 筆信`, `<h1>最新 ${limit} 筆信</h1>
<p class="hint">重新整理查看新信 · 已讀滿 7 天或已收回的信不會顯示。</p>
${body}`, 'messages')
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
