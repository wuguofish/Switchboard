export const style = `
:root {
  color-scheme: light dark;
  --paper: #fffefa; --desk: #f2f1ea; --ink: #172f32; --muted: #52696b;
  --line: #d2dcd5; --accent: #00665e; --wash: #e0f2eb; --signal: #b43720;
  --stamp: #dc5539; --shadow: 0 4px 12px #152d2908;
  --lamp-on: #17a98c; --lamp-wait: #cf8f12; --lamp-off: #a9b3ae;
  --mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #192b30; --desk: #101e22; --ink: #f0f3e8; --muted: #adc3c3;
    --line: #385054; --accent: #74e1c4; --wash: #1c433f; --signal: #ff9b80;
    --stamp: #ff896f;
    --lamp-on: #3fdcaa; --lamp-wait: #e8b041; --lamp-off: #5f7175;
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
.mast { background: var(--paper); border-bottom: 1px solid var(--line); }
.mast .wrap, nav, .heading, .send, .from, article header, .mail-head, .kinds {
  display: flex; align-items: center; flex-wrap: wrap; gap: .55rem;
}
.heading, .send { justify-content: space-between; }
.mast .wrap { gap: .25rem 1.5rem; }
.mast a { text-decoration: none; }
.logo { display: flex; align-items: center; gap: .5rem; padding: .75rem 0; color: var(--ink); font-weight: 700; letter-spacing: .02em; }
.logo i { width: .625rem; height: .625rem; border-radius: 50%; background: var(--lamp-on); box-shadow: 0 0 0 .1875rem color-mix(in srgb, var(--lamp-on) 22%, transparent); }
nav { gap: .25rem; }
nav a { padding: .75rem .625rem; color: var(--muted); font-size: .9375rem; border-bottom: .125rem solid transparent; }
nav a:hover { color: var(--ink); }
nav [aria-current] { color: var(--ink); font-weight: 600; border-bottom-color: var(--stamp); }
nav a { display: flex; align-items: center; gap: .375rem; }
.badge { min-width: 1.25rem; padding: 0 .375rem; border-radius: 1rem; background: var(--signal); color: var(--paper); font-size: .6875rem; font-weight: 700; line-height: 1.25rem; text-align: center; font-variant-numeric: tabular-nums; }
h1, h2, legend { line-height: 1.3; margin: 0; letter-spacing: .03em; }
h1 { font-size: 1.85rem; margin-bottom: .75rem; }
.heading h1 { margin-bottom: 0; }
.heading .hint { margin: 0; }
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
.choice { display: flex; flex-wrap: wrap; align-items: center; gap: .75rem; }
a.quiet, a.solid { padding: .65rem 1.25rem; border: 1px solid color-mix(in srgb, var(--accent) 50%, transparent); border-radius: .5rem; background: var(--paper); color: var(--accent); font-size: 1rem; font-weight: 700; text-decoration: none; }
a.quiet:hover { background: var(--wash); }
a.solid { background: var(--accent); border-color: var(--accent); color: var(--paper); }
a.solid:hover { filter: brightness(1.12); }
.heading + article { margin-top: 0; }
input { width: 1.12rem; height: 1.12rem; margin: 0; accent-color: var(--accent); flex: none; }
.sheet, article, dl, .notice { border: 1px solid var(--line); background: var(--paper); box-shadow: var(--shadow); border-radius: .85rem; }
.desk { counter-reset: picked; display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: 2rem; align-items: start; }
.write { position: sticky; top: 1rem; }
.person { display: grid; grid-template-columns: 1fr auto; align-items: start; }
.person:has(:focus-visible) { outline: .18rem solid var(--signal); outline-offset: -.18rem; }
.person:first-child { border-radius: .8rem .8rem 0 0; }
.person:last-child { border-bottom-left-radius: .8rem; border-bottom-right-radius: .8rem; }
.person + .person { border-top: 1px solid var(--line); }
.person label { padding: .85rem 0 .85rem 1.25rem; display: block; }
.side { align-self: stretch; display: flex; flex-direction: column; justify-content: space-between; align-items: flex-end; gap: .25rem; padding: .85rem 1rem .85rem .75rem; }
.person strong { font-size: .96875rem; font-weight: 700; }
.mail-head, article header { font-size: 1rem; font-weight: 700; }
.person:has(:checked), .kinds label:has(:checked) { background: var(--wash); box-shadow: inset .24rem 0 var(--accent); }
.person:has(:checked) { counter-increment: picked; }
.tally { margin: .75rem 0 0; font-size: .875rem; color: var(--muted); text-align: right; }
.tally b { color: var(--accent); font-variant-numeric: tabular-nums; }
.tally b::before { content: counter(picked); }
.person a { font-size: .8125rem; text-decoration: none; }
.person a:hover, .bad { color: var(--signal); }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .75rem; margin-top: .1875rem; font-size: .8125rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.status { display: block; margin-top: .375rem; font-size: .875rem; line-height: 1.5; color: color-mix(in srgb, var(--ink) 72%, var(--muted)); }
.state { display: inline-flex; align-items: center; font-size: inherit; font-weight: 500; color: var(--accent); }
.when { font-size: inherit; }
.state.waiting { color: color-mix(in srgb, var(--lamp-wait) 80%, var(--ink)); }
.state.offline { font-weight: 400; color: var(--muted); }
.lamp { flex: none; width: .5rem; height: .5rem; border-radius: 50%; margin-right: .45rem; background: var(--lamp-off); }
.lamp.connection { background: var(--lamp-on); box-shadow: 0 0 0 .2rem color-mix(in srgb, var(--lamp-on) 22%, transparent); }
.lamp.waiting { background: var(--lamp-wait); box-shadow: 0 0 0 .2rem color-mix(in srgb, var(--lamp-wait) 22%, transparent); }
.lamp.recent { background: var(--lamp-on); }
.person.off strong { color: var(--muted); }
.person.note { padding: .85rem 1rem .85rem 1.25rem; gap: 1rem; align-items: center; }
.person.note button { padding: .4rem .85rem; font-weight: 600; background: transparent; color: var(--signal); border: 1px solid color-mix(in srgb, var(--signal) 45%, transparent); }
.person.note button:hover { background: color-mix(in srgb, var(--signal) 10%, transparent); filter: none; }
.kind, .unread, .tag { display: inline-flex; align-items: center; padding: 0 .5rem; font-size: .6875rem; font-weight: 500; line-height: 1.5; letter-spacing: .01em; border-radius: 1rem; vertical-align: middle; white-space: nowrap; }
.kind { --k: var(--muted); color: color-mix(in srgb, var(--k) 78%, var(--ink)); background: color-mix(in srgb, var(--k) 15%, transparent); }
.kind[data-kind="claude_code"] { --k: #c2542a; }
.kind[data-kind="codex"] { --k: #17877c; }
.kind[data-kind="antigravity"] { --k: #4c62d6; }
.kind[data-kind="opencode"] { --k: #7a7f1e; }
.kind[data-kind="human"] { --k: #b0761a; }
.tag { color: var(--muted); border: 1px solid var(--line); }
.tag.warn { color: var(--signal); border-color: color-mix(in srgb, var(--signal) 45%, transparent); }
.unread { padding: .08rem .45rem; border-radius: .3rem; color: var(--signal); background: color-mix(in srgb, var(--signal) 10%, transparent); font-size: .8rem; font-weight: 600; letter-spacing: 0; }
.letter { padding: 0 1.5rem 1.3rem; }
.letter::before { content: ""; display: block; height: .43rem; border-radius: .7rem .7rem 0 0; margin: 0 -1.45rem; background: repeating-linear-gradient(-55deg,var(--stamp) 0 1rem,transparent 1rem 2rem,var(--accent) 2rem 3rem,transparent 3rem 4rem); }
.from { padding: 1.1rem 0; border-bottom: 1px dashed var(--line); }
textarea { display: block; background: repeating-linear-gradient(transparent 0 calc(2rem - 1px),var(--line) calc(2rem - 1px) 2rem); width: 100%; height: 14rem; resize: vertical; margin: 1rem 0 1.5rem; line-height: 2rem; padding: 0; border: none; }
textarea::placeholder { color: var(--muted); }
.send { flex-wrap: nowrap; align-items: flex-end; }
.send .hint { flex: 1; }
.send button { margin-left: auto; flex: none; }
:root { --groups-row: 1.75rem; }
fieldset { padding: 0; border: 0; margin: 0 0 .75rem; min-height: var(--groups-row); display: flex; flex-wrap: wrap; align-items: center; gap: .375rem .75rem; }
.write .heading { margin-bottom: calc(1rem + var(--groups-row) + .75rem); }
.desk:not(:has(.groups)) .write .heading { margin-bottom: 1rem; }
legend { float: left; padding: 0; font-size: .8125rem; font-weight: 600; color: var(--muted); letter-spacing: 0; }
.kinds { gap: .375rem; }
.kinds label { padding: .125rem .75rem; background: var(--paper); border-radius: 1rem; border: 1px solid var(--line); font-size: .8125rem; }
.kinds label:has(:checked) { border-color: var(--accent); color: var(--accent); font-weight: 600; box-shadow: none; }
.kinds label:has(:focus-visible) { outline: .18rem solid var(--signal); outline-offset: .1rem; }
.empty-roster, .peer-note, .peer-box { padding: .9rem 1.25rem; }
.empty-roster .hint, .peer-note .hint { margin: 0; }
.peer-section { margin-top: 1.75rem; display: grid; gap: .75rem; }
.subhead { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .35rem .75rem; }
.subhead h3 { margin: 0; font-size: 1.125rem; line-height: 1.3; letter-spacing: .02em; }
.peer-bar { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; }
.peer-chip-group { display: inline-flex; align-items: center; }
button.peer-chip { padding: .2rem .75rem; font-size: .8125rem; font-weight: 500; border-radius: 1rem; background: var(--paper); color: var(--ink); border: 1px solid var(--line); }
button.peer-chip:hover { border-color: var(--accent); color: var(--accent); background: var(--wash); filter: none; }
button.peer-chip.loaded { border-radius: 1rem 0 0 1rem; border-color: var(--accent); background: var(--wash); color: var(--accent); font-weight: 600; }
button.peer-chip.close { border-radius: 0 1rem 1rem 0; border-left: 0; border-color: var(--accent); color: var(--muted); padding-inline: .6rem; }
button.peer-chip.close:hover { color: var(--signal); background: color-mix(in srgb, var(--signal) 10%, var(--paper)); filter: none; }
.peer-group { display: grid; gap: .4rem; }
.peer-title { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .5rem; font-size: .875rem; padding: 0 .15rem; }
.peer-label { display: block; font-size: .875rem; font-weight: 600; }
.peer-label code { font-family: var(--mono); color: var(--accent); font-weight: 500; }
textarea.peer-input { height: auto; min-height: 4.75rem; margin: .5rem 0 0; padding: .55rem .75rem; line-height: 1.5; background: var(--desk); border: 1px solid var(--line); border-radius: .5rem; font-family: var(--mono); font-size: .875rem; }
.report { margin: 0 0 1.25rem; padding: 1rem 1.25rem; display: grid; gap: .65rem; }
.report p, .report ul { margin: 0; }
.report ul { padding-left: 1.25rem; font-size: .875rem; }
.report .ok-title { color: var(--accent); font-weight: 700; }
.report .bad-title { color: var(--signal); font-weight: 700; }
.report .warn-title { color: color-mix(in srgb, var(--lamp-wait) 85%, var(--ink)); font-weight: 700; }
.history { margin-top: 3rem; }
.history + .hint { margin: .4rem 0 1rem; }
dl, .notice { padding: 1rem; }
dt { font-weight: bold; }
dd { margin: 0 0 1rem; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; margin-bottom: 1rem; }
.toolbar .hint { margin: 0; }
.toolbar button { padding: .4rem .85rem; font-weight: 600; background: var(--paper); color: var(--accent); border: 1px solid color-mix(in srgb, var(--accent) 50%, transparent); }
.toolbar button:hover { background: var(--wash); filter: none; }
.inbox-list { display: grid; gap: .625rem; }
.mail-row { display: block; text-align: left; width: 100%; padding: .9rem 1.25rem; font-weight: 400; color: var(--ink); background: color-mix(in srgb, var(--paper) 55%, var(--desk)); border: 1px solid var(--line); border-radius: .75rem; }
.mail-row .mail-head { font-weight: 500; }
.unread-row { background: var(--paper); box-shadow: inset .25rem 0 var(--stamp), var(--shadow); }
.unread-row .mail-head { font-weight: 700; }
.mail-row:hover { border-color: var(--muted); filter: none; }
.person:hover { background: color-mix(in srgb, var(--accent) 6%, var(--paper)); }
time { order: 1; margin-left: auto; font-weight: 400; font-variant-numeric: tabular-nums; }
.mail-head time { order: 0; margin-left: 0; }
.labels { margin-left: auto; display: flex; align-items: center; gap: .375rem; }
.mail-preview { display: block; margin-top: .25rem; font-size: .875rem; color: color-mix(in srgb, var(--ink) 72%, var(--muted)); }
article { margin-top: 1.25rem; padding: 1.5rem; }
.to { list-style: none; padding: 0; margin: .5rem 0 0; display: flex; flex-wrap: wrap; gap: .25rem .875rem; font-size: .8125rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.to li { display: flex; align-items: center; gap: .5rem; }
.to-fold .to { display: grid; grid-template-columns: repeat(auto-fill, minmax(21rem, 1fr)); gap: .3rem 2.5rem; margin-top: 0; }
.to-fold .to li { justify-content: space-between; }
.to-fold .to li > span:first-child { flex-wrap: nowrap; white-space: nowrap; }
.to li > span:first-child { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .4rem; }
.to::before { content: "寄給"; }
.to-fold .to::before { content: none; }
.to li + li { padding-left: .875rem; border-left: 1px solid var(--line); }
.to-fold .to li + li { padding-left: 0; border-left: 0; }
.to .read, .to .unread { flex: none; }
.to .read b { color: var(--accent); }
.to-fold { margin-top: .5rem; font-size: .8125rem; color: var(--muted); }
.to-fold summary { cursor: pointer; width: fit-content; }
.to-fold summary strong { color: var(--signal); font-weight: 600; }
.to-fold[open] summary { margin-bottom: .25rem; }
.md { margin-top: 1rem; padding-top: 1rem; border-top: 1px dashed var(--line); line-height: 1.75; }
.md :is(h1,h2) { font-size: 1.2rem; }
.md blockquote, .md .host { color: var(--muted); }
.md blockquote { border-color: var(--accent); }
.md code { color: var(--accent); }
@media (orientation: portrait), (max-width: 58rem) {
  .desk { grid-template-columns: 1fr; }
  .write { position: static; }
  .write .heading { margin-bottom: 1rem; }
}
@media (max-width: 44rem) {
  main.wrap { padding-top: 1.35rem; }
  .person label { padding-left: .7rem; gap: .5rem; }
  article, .mail-row { padding: 1rem; }
  time { width: 100%; }
  .mail-head time { width: auto; }
}
`
