import { describe, expect, test } from 'bun:test'
import { renderMailMarkdown } from '../mail-markdown'

/** Every tag the renderer may emit; anything else left in the output is a leak. */
const ALLOWED_TAG = /<\/?(?:p|h[1-6]|ul|ol|li|strong|em|del|code|pre|blockquote|hr|br|table|thead|tbody|tr|th|td)(?: (?:class="language-[\w-]+"|class="task-list-item"|align="(?:left|right|center)"))?\s*\/?>|<a(?: href="https?:\/\/[^"<>]*" target="_blank" rel="noopener noreferrer")?>|<\/a>|<input type="checkbox" class="task-list-item-checkbox" disabled(?: checked)?>/g

function leftoverMarkup(html: string): string[] {
  return html.replace(ALLOWED_TAG, '').match(/<[^>]*>?/g) ?? []
}

describe('renderMailMarkdown', () => {
  test('draws headings, lists, emphasis, code and tables', () => {
    const html = renderMailMarkdown('# 進度\n\n- **完成** `bun test`\n- [x] 推送\n\n```ts\nconst a = 1 < 2\n```\n\n| 項目 | 結果 |\n|---|---|\n| tsc | 0 |')
    expect(html).toContain('<h1>進度</h1>')
    expect(html).toContain('<strong>完成</strong> <code>bun test</code>')
    expect(html).toContain('<pre><code class="language-ts">const a = 1 &lt; 2\n</code></pre>')
    expect(html).toContain('<th>項目</th>')
    expect(leftoverMarkup(html)).toEqual([])
  })

  test('keeps the line breaks of plain mail inside a paragraph', () => {
    expect(renderMailMarkdown('第一行\n第二行')).toContain('<p>第一行\n第二行</p>')
  })

  test('raw HTML in mail shows as text', () => {
    const html = renderMailMarkdown([
      '<script>alert(1)</script>',
      '<form action="/ui/unregister" method="post"><button name="id" value="x">go</button></form>',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<style>body{display:none}</style>',
      '<base href="https://evil.example/">',
      'inline <img src=x onerror=alert(1)> <iframe src="https://evil.example"></iframe> <svg onload=alert(1)>',
      '<!-- comment --> <a href="javascript:alert(1)">x</a>',
    ].join('\n\n'))
    expect(leftoverMarkup(html)).toEqual([])
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('&lt;form')
  })

  test('links keep only http and https addresses', () => {
    const html = renderMailMarkdown('[a](https://example.com/x?y=1&z=2) [b](javascript:alert(1)) [c](JaVaScRiPt:alert(1)) [d](data:text/html,x) [e](/ui/unregister?id=1) [f](vbscript:x) <https://auto.example>')
    expect(html).toContain('<a href="https://example.com/x?y=1&amp;z=2" target="_blank" rel="noopener noreferrer">a</a>')
    expect(html).toContain('<a>b</a> <a>c</a> <a>d</a> <a>e</a> <a>f</a>')
    expect(html).not.toContain('javascript:alert')
    expect(html.toLowerCase()).not.toContain('href="javascript')
    expect(leftoverMarkup(html)).toEqual([])
  })

  test('a link cannot break out of its attribute', () => {
    const html = renderMailMarkdown('[x](<https://a.example/" onmouseover="alert(1)>) [y](https://b.example "t\\"><b>")')
    expect(leftoverMarkup(html)).toEqual([])
    expect(html).not.toContain('" onmouseover="')
  })

  test('an image becomes a link to it, or text when its address is not a web address', () => {
    const html = renderMailMarkdown('![圖表](https://example.com/a.png) ![x"<b>](data:image/png;base64,AAAA) ![](https://example.com/b.png)')
    expect(html).toContain('<a href="https://example.com/a.png" target="_blank" rel="noopener noreferrer">圖片：圖表</a>')
    expect(html).toContain('圖片：x&quot;&lt;b&gt;')
    expect(html).toContain('圖片：（沒有說明）</a>')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('data:image')
    expect(leftoverMarkup(html)).toEqual([])
  })

  test('markup written as text inside code stays text', () => {
    const html = renderMailMarkdown('`<a href="javascript:x">` and\n\n```html\n<a href="javascript:alert(1)">x</a>\n<img src=x>\n```')
    expect(leftoverMarkup(html)).toEqual([])
    expect(html).toContain('&lt;a href=&quot;javascript:alert(1)&quot;&gt;')
  })
})
