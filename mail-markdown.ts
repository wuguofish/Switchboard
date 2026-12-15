/**
 * Mail bodies as HTML for the browser pages. Mail is written by other
 * sessions, other machines and anything that can reach /external/send, so
 * the output is limited to what Markdown itself produces: raw HTML in the
 * mail shows as text, links keep only http and https addresses, and images
 * become a link or plain text.
 */

const WEB_ADDRESS = /^https?:\/\//i

/** `content` rendered as Markdown; the result is safe to place inside an element. */
export function renderMailMarkdown(content: string): string {
  // The parser escapes text and attribute values, and with raw HTML turned
  // off every tag below is one it produced, so the tags can be rewritten by pattern.
  return Bun.markdown
    .html(content, { noHtmlBlocks: true, noHtmlSpans: true })
    .replace(/<img\b[^>]*>/g, (tag) => {
      const src = /\ssrc="([^"]*)"/.exec(tag)?.[1] ?? ''
      const label = `圖片：${/\salt="([^"]*)"/.exec(tag)?.[1] || '（沒有說明）'}`
      return WEB_ADDRESS.test(src) ? `${linkTag(src)}${label}</a>` : label
    })
    .replace(/<a href="([^"]*)"(?: title="[^"]*")?>/g, (_tag, href: string) =>
      WEB_ADDRESS.test(href) ? linkTag(href) : '<a>')
}

/** `href` is already attribute-escaped by the parser. */
function linkTag(href: string): string {
  return `<a href="${href}" target="_blank" rel="noopener noreferrer">`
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
.md hr { border: 0; border-top: 1px solid color-mix(in srgb, CanvasText 25%, transparent); }
`
