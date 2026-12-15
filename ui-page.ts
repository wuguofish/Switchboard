import { escapeHtml } from './html'
import { MAIL_MARKDOWN_STYLE } from './mail-markdown'
import { style } from './ui-style'

const sections = {
  console: ['/ui', '操作台'],
  inbox: ['/ui/inbox', '收件匣'],
  messages: ['/ui/messages', '最新的信'],
}

/** The label that names a session's kind; the stylesheet colours the kinds it knows. */
export function kindHtml(kind: string): string {
  return `<span class="kind" data-kind="${escapeHtml(kind)}">${escapeHtml(kind)}</span>`
}

/** A label for how a mail travelled. `warn` marks one whose sender name nobody checked. */
export function tagHtml(text: string, tone: 'plain' | 'warn' = 'plain'): string {
  return `<span class="tag ${tone}">${escapeHtml(text)}</span>`
}

export function page(title: string, body: string, active: keyof typeof sections, unread = 0): string {
  const links = Object.entries(sections).map(([key, [path, label]]) => {
    const count = key === 'inbox' && unread > 0 ? ` <b class="badge" aria-label="${unread} 封未讀">${unread}</b>` : ''
    return `<a href="${path}"${key === active ? ' aria-current="page"' : ''}>${label}${count}</a>`
  })
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${MAIL_MARKDOWN_STYLE}${style}</style>
</head>
<body>
<header class="mast"><div class="wrap">
<a class="logo" href="/ui"><i aria-hidden="true"></i>Switchboard</a>
<nav>${links.join('')}</nav>
</div></header>
<main class="wrap ${active}">${body}</main>
</body>
</html>`
}
