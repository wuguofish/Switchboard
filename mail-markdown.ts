/**
 * Mail bodies as HTML for the browser pages. Mail is written by other
 * sessions, other machines and anything that can reach /external/send, so
 * the output is limited to what Markdown itself produces: raw HTML in the
 * mail shows as text, links keep only http and https addresses, and images
 * become a link or plain text.
 */

import { escapeHtml } from './html'

const REWRITTEN_TAG = /<a\b[^>]*>|<\/a>|<img\b[^>]*>/g

/** `content` rendered as Markdown; the result is safe to place inside an element. */
export function renderMailMarkdown(content: string): string {
  // The parser escapes text and attribute values, and with raw HTML turned
  // off every tag below is one it produced. Links and images are rebuilt
  // from the one attribute each needs, so nothing else the parser may put
  // on them reaches the page.
  // Strikethrough is off: one tilde on each side is enough to open it, and a
  // mail that names two home paths (`~/.claude`, `~/.codex`) loses the text between them.
  const html = Bun.markdown.html(content, { noHtmlBlocks: true, noHtmlSpans: true, strikethrough: false, autolinks: { url: true } })
  let out = ''
  let copiedUpTo = 0
  /** The link being written: where its text starts in `out`, and where it leads (null when it leads nowhere). */
  let openLink: { textStart: number; target: URL | null } | null = null
  for (const match of html.matchAll(REWRITTEN_TAG)) {
    const tag = match[0]
    out += html.slice(copiedUpTo, match.index)
    copiedUpTo = match.index + tag.length
    if (tag === '</a>') {
      out += '</a>'
      if (openLink?.target && !showsItsOwnAddress(out.slice(openLink.textStart, -'</a>'.length), openLink.target)) {
        out += hostNote(openLink.target)
      }
      openLink = null
    } else if (tag.startsWith('<a')) {
      const target = webAddress(attribute(tag, 'href'))
      out += target ? linkTag(target) : '<a>'
      openLink = { textStart: out.length, target }
    } else {
      const label = `圖片：${attribute(tag, 'alt') || '（沒有說明）'}`
      const target = openLink ? null : webAddress(attribute(tag, 'src'))
      out += target ? `${linkTag(target)}${label}</a>${hostNote(target)}` : label
    }
  }
  return out + html.slice(copiedUpTo)
}

/** The still-escaped value of `name` on a tag the parser wrote; empty when absent. */
function attribute(tag: string, name: string): string {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? ''
}

function unescapeHtml(escaped: string): string {
  return escaped.replace(/&(?:(amp|lt|gt|quot)|#x([0-9a-f]+)|#(\d+));/gi, (_entity, name?: string, hex?: string, decimal?: string) =>
    name
      ? ({ amp: '&', lt: '<', gt: '>', quot: '"' })[name.toLowerCase()]!
      : String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(decimal)))
}

/** The http or https address an escaped attribute value holds, or null for anything else. */
function webAddress(escapedValue: string): URL | null {
  try {
    const url = new URL(unescapeHtml(escapedValue))
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

function linkTag(target: URL): string {
  return `<a href="${escapeHtml(target.href)}" target="_blank" rel="noopener noreferrer">`
}

/** True when the link's text is the address itself, so the reader already sees where it leads. */
function showsItsOwnAddress(escapedText: string, target: URL): boolean {
  // An address with a user part reads as the site before the @ and leads to the one after it.
  if (target.username || target.password) return false
  const text = unescapeHtml(escapedText.replace(/<[^>]*>/g, '')).trim()
  return text === target.href || `${text}/` === target.href
}

/** The site a link leads to, for text that does not say: the text may name one site and lead to another. */
function hostNote(target: URL): string {
  return `<span class="host">（${escapeHtml(target.host)}）</span>`
}

/** Styles for an element with class `md` holding renderMailMarkdown output. */
export const MAIL_MARKDOWN_STYLE = `
.md { font-size: .9375rem; overflow-wrap: anywhere; }
.md > :first-child { margin-top: 0; }
.md > :last-child { margin-bottom: 0; }
.md p { white-space: pre-wrap; }
.md p, .md ul, .md ol, .md pre, .md table, .md blockquote { margin: .5rem 0; }
.md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { font-size: 1rem; margin: .75rem 0 .25rem; }
.md ul, .md ol { padding-left: 1.5rem; }
.md code { font-family: ui-monospace, Consolas, monospace; font-size: .875rem; background: color-mix(in srgb, CanvasText 8%, transparent); border-radius: .25rem; padding: 0 .25rem; }
.md pre { white-space: pre; overflow-x: auto; background: color-mix(in srgb, CanvasText 8%, transparent); border-radius: .375rem; padding: .5rem .75rem; }
.md pre code { background: none; padding: 0; }
.md blockquote { border-left: .25rem solid color-mix(in srgb, CanvasText 25%, transparent); padding-left: .75rem; color: GrayText; }
.md table { border-collapse: collapse; display: block; overflow-x: auto; width: auto; }
.md thead { display: table-header-group; }
.md tbody { display: table-row-group; }
.md tr { display: table-row; border: 0; padding: 0; }
.md th, .md td { border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); padding: .125rem .5rem; display: table-cell; }
.md .host { color: GrayText; font-size: .8125rem; }
.md hr { border: 0; border-top: 1px solid color-mix(in srgb, CanvasText 25%, transparent); }
`
