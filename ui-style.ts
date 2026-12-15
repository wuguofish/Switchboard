export const style = `
:root {
  color-scheme: light dark;
  --paper: #fffefa; --desk: #f2f1ea; --ink: #172f32; --muted: #52696b;
  --line: #d2dcd5; --accent: #00665e; --wash: #e0f2eb; --signal: #b43720;
  --stamp: #dc5539; --bar: #123c3b; --shadow: 0 4px 12px #152d2908;
  --lamp-on: #2e9457; --lamp-wait: #cf8f12; --lamp-off: #a9b3ae; --peer: #3f55b5;
  --mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #192b30; --desk: #101e22; --ink: #f0f3e8; --muted: #adc3c3;
    --line: #385054; --accent: #74e1c4; --wash: #1c433f; --signal: #ff9b80;
    --stamp: #ff896f; --bar: #0b171a;
    --lamp-on: #4cc27f; --lamp-wait: #e8b041; --lamp-off: #5f7175; --peer: #9db0f5;
  }
}
* { box-sizing: border-box; min-width: 0; }
body {
  margin: 0; color: var(--ink); background: var(--desk);
  font: 1rem/1.6 "Segoe UI Variable Text", "Segoe UI", system-ui, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif; overflow-wrap: anywhere;
}
.wrap { width: min(75rem, 92%); margin: auto; }
main.wrap { padding: 2.25rem 0 5rem; }
main.inbox, main.messages { max-width: 60rem; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
a { color: var(--accent); text-underline-offset: .25em; }
:focus-visible { outline: .18rem solid var(--signal); outline-offset: .15rem; }
.mast { background: var(--bar); color: #fffdf1; }
.mast .wrap, nav, .heading, .send, .from, article header, .mail-head, .kinds {
  display: flex; align-items: center; flex-wrap: wrap; gap: .55rem;
}
.mast .wrap, .heading, .send { justify-content: space-between; }
.mast a { color: inherit; text-decoration: none; }
.logo { display: flex; align-items: center; gap: .7rem; font: bold 1.65rem Georgia, serif; letter-spacing: -.045em; padding: 1rem 0; }
.logo i { width: 1.25em; height: .86em; border: .09em solid; border-radius: .12em; position: relative; transform: rotate(-9deg); box-shadow: .13em .13em var(--stamp); }
.logo i::before { content: ""; position: absolute; left: 25%; top: -.21em; width: .48em; height: .48em; border: solid; border-width: 0 .09em .09em 0; transform: rotate(45deg); }
nav a { padding: 1.4rem 1rem 1.15rem; border-bottom: .25rem solid transparent; font-weight: 600; }
nav a:hover, nav [aria-current] { background: #ffffff12; border-color: var(--stamp); }
nav a:focus-visible { outline-color: white; outline-offset: -.25rem; }
h1, h2, legend { line-height: 1.3; margin: 0; letter-spacing: .03em; }
h1 { font-size: 1.85rem; }
h2 { font-size: 1.4rem; }
.heading { margin-bottom: 1rem; }
.heading p { margin: 0; }
.heading a, .hint, .count, .state, .when, time, .gone, .read, .person a { font-size: .875rem; }
.hint, time, .when, .gone, .read, .person a { color: var(--muted); }
.count, .ok { color: var(--accent); }
button, textarea, input { font: inherit; color: inherit; }
button, label, input { cursor: pointer; }
button { background: var(--accent); color: var(--paper); font-weight: 700; padding: .65rem 1.25rem; border: none; border-radius: .5rem; }
button:hover { filter: brightness(1.12); }
button.danger { background: var(--signal); }
input { width: 1.12rem; height: 1.12rem; margin: 0; accent-color: var(--accent); flex: none; }
.sheet, article, dl, .notice { border: 1px solid var(--line); background: var(--paper); box-shadow: var(--shadow); border-radius: .85rem; }
.desk { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 2rem; align-items: start; }
.write { position: sticky; top: 1rem; }
.person { display: grid; grid-template-columns: 1fr auto; align-items: start; }
.person:first-child, .letters form:first-child button { border-radius: .8rem .8rem 0 0; }
.person:last-child, .letters form:last-child button { border-bottom-left-radius: .8rem; border-bottom-right-radius: .8rem; }
.person + .person, .letters form + form { border-top: 1px solid var(--line); }
.person label { padding: .85rem 0 .85rem 1.25rem; display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: .7rem; }
.person label input { margin-top: .25rem; }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: .375rem .5rem; }
.person strong { font-size: .96875rem; font-weight: 700; }
.mail-head, article header { font-size: 1rem; font-weight: 700; }
.person:has(:checked), .kinds label:has(:checked) { background: var(--wash); box-shadow: inset .24rem 0 var(--accent); }
.person a { padding: .8rem 1rem; font-size: .8125rem; text-decoration: none; }
.person a:hover, .bad { color: var(--signal); }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .75rem; margin-top: .1875rem; font-size: .8125rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.status { display: block; margin-top: .375rem; font-size: .875rem; line-height: 1.5; color: color-mix(in srgb, var(--ink) 72%, var(--muted)); }
.state { display: inline-flex; align-items: center; font-size: inherit; font-weight: 500; color: var(--lamp-on); }
.when { font-size: inherit; }
.state.waiting { color: color-mix(in srgb, var(--lamp-wait) 80%, var(--ink)); }
.state.offline { font-weight: 400; color: var(--muted); }
.lamp { flex: none; width: .5rem; height: .5rem; border-radius: 50%; margin-right: .45rem; background: var(--lamp-off); }
.lamp.connection { background: var(--lamp-on); box-shadow: 0 0 0 .2rem color-mix(in srgb, var(--lamp-on) 22%, transparent); }
.lamp.waiting { background: var(--lamp-wait); box-shadow: 0 0 0 .2rem color-mix(in srgb, var(--lamp-wait) 22%, transparent); }
.lamp.recent { background: var(--lamp-on); }
.person.off strong { color: var(--muted); }
.person.note { padding: .85rem 1rem .85rem 1.25rem; gap: 1rem; }
.person.note button { padding: .4rem .85rem; font-weight: 600; background: transparent; color: var(--ink); border: 1px solid var(--line); }
.kind, .unread, .tag { display: inline-flex; align-items: center; padding: .0625rem .4375rem; font-size: .75rem; font-weight: 600; line-height: 1.4; border-radius: .3125rem; vertical-align: middle; white-space: nowrap; border: 1px solid color-mix(in srgb, var(--k) 38%, transparent); color: color-mix(in srgb, var(--k) 80%, var(--ink)); background: color-mix(in srgb, var(--k) 11%, transparent); }
.kind { --k: var(--muted); font-family: var(--mono); font-weight: 500; }
.kind[data-kind="claude_code"] { --k: #c2542a; }
.kind[data-kind="codex"] { --k: var(--peer); }
.kind[data-kind="antigravity"] { --k: var(--lamp-on); }
.kind[data-kind="opencode"] { --k: #8a56c2; }
.kind[data-kind="human"] { --k: var(--lamp-wait); }
.tag { --k: var(--accent); }
.tag.peer { --k: var(--peer); }
.tag.warn, .unread { --k: var(--signal); }
.letter { padding: 0 1.5rem 1.3rem; }
.letter::before { content: ""; display: block; height: .43rem; border-radius: .7rem .7rem 0 0; margin: 0 -1.45rem; background: repeating-linear-gradient(-55deg,var(--stamp) 0 1rem,transparent 1rem 2rem,var(--accent) 2rem 3rem,transparent 3rem 4rem); }
.from { padding: 1.1rem 0; border-bottom: 1px dashed var(--line); }
textarea { display: block; background: repeating-linear-gradient(transparent 0 calc(2rem - 1px),var(--line) calc(2rem - 1px) 2rem); width: 100%; height: 14rem; resize: vertical; margin: 1rem 0 1.5rem; line-height: 2rem; padding: 0; border: none; }
textarea::placeholder { color: var(--muted); }
.send button { margin-left: auto; }
fieldset { padding: 0; border: 0; margin: 1.75rem 0 0; }
legend { padding: 0; margin-bottom: .8rem; font-weight: bold; }
.kinds label { display: flex; align-items: center; gap: .45rem; padding: .55rem .7rem; background: var(--paper); border-radius: .45rem; border: 1px solid var(--line); font-size: .875rem; }
.history { margin-top: 3rem; }
.history + .hint { margin: .4rem 0 1rem; }
dl, .notice, .letters > p { padding: 1rem; }
dt { font-weight: bold; }
dd { margin: 0 0 1rem; }
.mail-row { border-radius: 0; display: block; text-align: left; width: 100%; color: var(--ink); background: transparent; padding: 1.25rem 1.5rem; font-weight: 400; }
.unread-row { background: var(--wash); box-shadow: inset .25rem 0 var(--stamp); }
.mail-row:hover, .person:hover { background: color-mix(in srgb, var(--accent) 6%, var(--paper)); filter: none; }
time { order: 1; margin-left: auto; font-weight: 400; font-variant-numeric: tabular-nums; }
.mail-preview { display: block; margin-top: .25rem; font-size: .875rem; color: color-mix(in srgb, var(--ink) 72%, var(--muted)); }
.mail-row { padding: .9rem 1.25rem; }
article { margin-top: 1.25rem; padding: 1.5rem; }
.to { list-style: none; padding: 0; margin: .5rem 0 0; display: flex; flex-wrap: wrap; align-items: center; gap: .25rem 1rem; font-size: .8125rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.to li { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .4rem; }
.to li::before { content: "→ "; color: var(--accent); }
.md { margin-top: 1rem; padding-top: 1rem; border-top: 1px dashed var(--line); line-height: 1.75; }
.md :is(h1,h2) { font-size: 1.2rem; }
.md blockquote, .md .host { color: var(--muted); }
.md blockquote { border-color: var(--accent); }
.md code { color: var(--accent); }
@media (orientation: portrait), (max-width: 58rem) {
  .desk { grid-template-columns: 1fr; }
  .write { position: static; }
}
@media (max-width: 44rem) {
  .mast .wrap { display: block; }
  nav { gap: 0; }
  nav a { padding: .6rem .45rem; font-size: .88rem; }
  main.wrap { padding-top: 1.35rem; }
  .person label { padding-left: .7rem; gap: .5rem; }
  .person a { padding: .65rem; }
  article, .mail-row { padding: 1rem; }
  time { width: 100%; }
  .send .hint { flex: 1; }
}
`
