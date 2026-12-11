// render.mjs: the engine's review-page renderer, ported from pixie-swe's
// engines/review-kit/lib/render.mjs (a page template, so it stays JavaScript). One self-contained
// HTML file presenting cases as a CAROUSEL: one card at a time with prev/next navigation,
// autosave on every navigation, inline media, localStorage drafts, per-axis
// agree/disagree + corrected-value + note controls, tag filters that scope the
// deck, a per-card "flag what the agent missed" input, an optional page-level
// "add a missing case" form, and two submit paths (POST /feedback to a local
// server, or download JSON).
//
// Input is a page document (schema review-kit/page@1):
//   { schema, title, storageKey?, header?: { blurb?, summary?: [{label, value}] },
//     addCase?: { enabled, prompt? },
//     cases: [{ id, title, group?, pills?: [{label, tone}], media?: [{kind, path?|dataUri?}],
//               sections?: [{heading, body, tone?}], detail?: [{heading, body, code?}],
//               // a section body renders by type: string -> paragraph,
//               // string[] -> list, {label,value}[] -> key/value table, and a
//               // section may carry `code` instead for a preformatted block,
//               tags?: {key: value}, axes?: [{key, label, agentValue, vocabulary,
//               plain?: {value: label}, note?: bool,
//               settled?: {value, ts, reason} }],
//               blocks?: [{ heading, blurb?, sections?, axes? }] }] }
//
// `settled` marks an axis whose question the reviewer already answered in an
// earlier review: the producer carries the prior verdict forward with the date
// and a plain reason, the page renders the axis pre-agreed, and a card whose
// EVERY axis is settled leaves the default deck for a "Settled earlier"
// filter, still fully editable there. Any manual interaction replaces the
// carried answer. `settled.value` must equal the axis's agentValue: if the
// agent under review now says something different, the old answer does not
// apply and the page refuses to render.
//
// A case's `blocks` group content WITH the controls that judge it: each block
// renders its own heading, its sections, and its own axes right below them, so
// a reviewer reads one concern and labels it before moving to the next. Use
// blocks when one card is judged on several independent concerns (a walk step
// is judged on its expectation, the walker's conduct, and the gap verdict);
// use flat `sections` + `axes` when the whole card is one concern.
//
// Feedback the page submits (schema review-kit/feedback@2):
//   { schema, entries: [{ caseId, axes: {key: {agentValue, stance, corrected, note, carried?}}, ts }],
//     added: [{ title, note, ts, afterCaseId? }],
//     scenarios: [{ caseId, stance: 'keep'|'should-not-be-here', note, ts }],
//     report: [{ text, ts }] }
// `afterCaseId` marks a flag raised on a specific card (something the agent
// missed at that point) as opposed to a page-level missing case.
// On disagree, `corrected` is one of the axis's OTHER vocabulary values or the
// literal 'other' (the note carries the specifics): the agent's own value is
// never offered as a correction, and consumers must expect 'other'.
// `scenarios` flags a case that shouldn't be in the deck at all (the inverse of
// `added`, which flags a case that's missing). `report` is free-text feedback on
// the report as a whole, not tied to any one case or axis. Neither carries an
// axis correction, so a consumer that only reads `entries` can ignore both
// safely.
// An axis label with `carried: true` was seeded from a settled axis, not
// clicked by the reviewer this time; any manual edit clears the flag.
import fs from 'node:fs';

export const PAGE_SCHEMA = 'review-kit/page@1';
export const FEEDBACK_SCHEMA = 'review-kit/feedback@2';
const TONES = ['ok', 'bad', 'warn', 'info', 'muted'];

export const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// JSON for the inline <script>: `<` escaped so a value cannot close the script,
// and U+2028/2029 so older parsers do not read them as line ends.
const scriptJson = (v) => JSON.stringify(v)
  .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
// A tag key becomes part of an attribute name, which escaping cannot make safe.
const TAG_KEY = /^[A-Za-z0-9_-]+$/;

/**
 * Drops saved labels whose subject has since changed. A page is rebuilt every
 * time the agent regenerates the content behind it, and the feedback store is
 * keyed by case + axis, so a label written against round 1's value would
 * silently reappear next to round 2's value and read as if the reviewer had
 * already looked at it. An axis is kept only when the value it was written
 * against is still the value on the page; an axis that has left the page goes
 * with it, and a case left with nothing is dropped whole.
 *
 * `current` is {caseId: {axisKey: agentValue}} for the page being rendered. A
 * saved axis with no recorded `agentValue` predates this check and is kept.
 */
export function pruneStaleEntries(entries, current) {
  var kept = [];
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    var live = current[e.caseId];
    if (!live) continue;
    var axes = {};
    var any = false;
    for (var key in e.axes || {}) {
      if (!Object.prototype.hasOwnProperty.call(live, key)) continue;
      var saved = e.axes[key];
      if (saved.agentValue != null && saved.agentValue !== live[key]) continue;
      axes[key] = saved;
      any = true;
    }
    if (any) kept.push({ caseId: e.caseId, axes: axes, ts: e.ts });
  }
  return kept;
}

export function validatePage(doc) {
  const errs = [];
  if (doc.schema !== PAGE_SCHEMA) errs.push(`schema must be ${PAGE_SCHEMA}`);
  if (!Array.isArray(doc.cases) || !doc.cases.length) errs.push('cases must be a non-empty array');
  const seen = new Set();
  for (const c of doc.cases || []) {
    if (!c.id) errs.push('every case needs an id');
    if (seen.has(c.id)) errs.push(`duplicate case id ${c.id}`);
    seen.add(c.id);
    const axisKeys = new Set();
    const allAxes = [...(c.axes || []), ...(c.blocks || []).flatMap((b) => b.axes || [])];
    for (const a of allAxes) {
      if (!a.key) errs.push(`case ${c.id}: every axis needs a key`);
      if (!Array.isArray(a.vocabulary) || !a.vocabulary.length) errs.push(`case ${c.id} axis ${a.key}: vocabulary required`);
      // Axis keys address feedback entries, so a duplicate silently overwrites
      // one concern's label with another's.
      if (a.key && axisKeys.has(a.key)) errs.push(`case ${c.id}: duplicate axis key ${a.key}`);
      axisKeys.add(a.key);
      if (a.settled) {
        if (a.settled.value !== a.agentValue) errs.push(`case ${c.id} axis ${a.key}: settled.value ${a.settled.value} must equal agentValue ${a.agentValue} — a changed verdict cannot inherit the old answer`);
        if (!a.settled.ts) errs.push(`case ${c.id} axis ${a.key}: settled needs the ts of the prior answer`);
        if (!a.settled.reason || !String(a.settled.reason).trim()) errs.push(`case ${c.id} axis ${a.key}: settled needs a reason the reviewer can read`);
      }
    }
    for (const b of c.blocks || []) {
      if (!b.heading) errs.push(`case ${c.id}: every block needs a heading`);
    }
    for (const s of [...(c.sections || []), ...(c.blocks || []).flatMap((b) => b.sections || [])]) {
      if (!s.heading) errs.push(`case ${c.id}: every section needs a heading`);
      const hasCode = typeof s.code === 'string';
      const bodyOk = typeof s.body === 'string' || Array.isArray(s.body);
      // A body that is neither a string nor an array renders as "[object
      // Object]", which is the silent way a page stops reviewing anything.
      if (!hasCode && !bodyOk) errs.push(`case ${c.id} section ${s.heading}: body must be a string or an array, or the section must carry code`);
    }
    for (const p of c.pills || []) {
      if (p.tone && !TONES.includes(p.tone)) errs.push(`case ${c.id}: unknown pill tone ${p.tone}`);
    }
    for (const k of Object.keys(c.tags || {})) {
      if (!TAG_KEY.test(k)) errs.push(`case ${c.id}: tag key ${JSON.stringify(k)} must be letters, digits, - or _`);
    }
  }
  if (errs.length) throw new Error(`invalid page document:\n  - ${errs.join('\n  - ')}`);
  return true;
}

// A declared path is a claim that the capture happened. If the file is not
// there, that is a broken walk/recording run, not an empty deck: surfacing it
// as a silent placeholder would hide the failure instead of failing the build.
function mediaTag(m, caseId) {
  let src = m.dataUri || null;
  if (!src && m.path) {
    if (!fs.existsSync(m.path)) {
      throw new Error(`case ${caseId}: missing media file ${m.path}`);
    }
    const mime = m.kind === 'image' ? 'image/png' : 'video/webm';
    src = `data:${mime};base64,${fs.readFileSync(m.path).toString('base64')}`;
  }
  if (!src) return '<p class="nomedia">No recording exists for this case yet.</p>';
  return m.kind === 'image'
    ? `<img src="${esc(src)}" alt="">`
    : `<video controls preload="metadata" src="${esc(src)}"></video>`;
}

function axisBlock(caseId, a) {
  const plain = (v) => (a.plain && a.plain[v]) || v;
  // Disagreeing means picking something ELSE: the agent's own value is not a
  // correction, so it is excluded. No fixed vocabulary is comprehensive, so
  // every correction list ends with "other" and the note carries the specifics.
  const corrections = a.vocabulary.filter((v) => v !== a.agentValue);
  const settledAttrs = a.settled ? ` data-settled="1" data-settled-ts="${esc(a.settled.ts)}"` : '';
  const settledNote = a.settled
    ? `<p class="settlednote">Settled from your review on ${esc(String(a.settled.ts).slice(0, 10))}: ${esc(a.settled.reason)}</p>`
    : '';
  return `
    <div class="axis" data-case="${esc(caseId)}" data-axis="${esc(a.key)}" data-agent="${esc(a.agentValue ?? '')}"${settledAttrs}>
      <p class="axislabel"><b>${esc(a.label || a.key)}:</b> <span class="agentvalue">${esc(plain(a.agentValue))}</span></p>
      ${settledNote}
      <div class="agreeing">
        <button class="agree">Agree</button>
        <button class="disagree">Disagree</button>
        <select class="corrected" hidden>
          ${corrections.map((v) => `<option value="${esc(v)}">${esc(plain(v))}</option>`).join('')}
          <option value="other">other (say what in the note)</option>
        </select>
        <span class="state"></span>
      </div>
      ${a.note === false ? '' : `<textarea class="note" placeholder="Optional note for the agent"></textarea>`}
    </div>`;
}

// A section body is rendered by what it IS, not flattened into one line. A
// string stays a paragraph; an array of strings becomes a list; an array of
// {label, value} becomes a key/value table; `code` becomes a preformatted
// block. Joining structured content into one delimited string is exactly what
// makes a settings blob or a page list unreviewable.
function sectionBody(s) {
  if (typeof s.code === 'string') {
    return `<div class="codewrap"><pre><code>${esc(s.code)}</code></pre></div>`;
  }
  const body = s.body;
  if (Array.isArray(body)) {
    if (!body.length) return '<p class="nomedia">(none)</p>';
    const isPairs = body.every((v) => v && typeof v === 'object' && !Array.isArray(v));
    if (isPairs) {
      return `<table class="kv">${body
        .map((row) => `<tr><th>${esc(row.label)}</th><td>${esc(row.value)}</td></tr>`)
        .join('')}</table>`;
    }
    return `<ul class="lines">${body.map((v) => `<li>${esc(v)}</li>`).join('')}</ul>`;
  }
  return esc(body);
}

const sectionList = (sections) => (sections || [])
  .map((s) => `<dt class="${esc(s.tone || '')}">${esc(s.heading)}</dt><dd class="${esc(s.tone || '')}">${sectionBody(s)}</dd>`).join('\n');

// One concern: its content, then the controls that judge it, in one bordered
// group. Grouping beats a wall of content followed by a wall of controls.
function blockGroup(caseId, b) {
  const sections = sectionList(b.sections);
  return `
    <section class="block">
      <h4 class="blockhead">${esc(b.heading)}</h4>
      ${b.blurb ? `<p class="blockblurb">${esc(b.blurb)}</p>` : ''}
      ${sections ? `<dl>${sections}</dl>` : ''}
      ${(b.axes || []).length ? `<div class="review">${b.axes.map((a) => axisBlock(caseId, a)).join('\n')}</div>` : ''}
    </section>`;
}

// A case counts as settled when it has axes and every one carries a settled
// prior answer: it leaves the default deck but stays reachable and editable
// under the Settled filter.
export function isSettledCase(c) {
  const allAxes = [...(c.axes || []), ...(c.blocks || []).flatMap((b) => b.axes || [])];
  return allAxes.length > 0 && allAxes.every((a) => a.settled);
}

function caseCard(c) {
  const settled = isSettledCase(c);
  const pills = [
    ...(settled ? ['<span class="pill t-muted">settled earlier</span>'] : []),
    ...(c.pills || []).map((p) => `<span class="pill t-${esc(p.tone || 'muted')}">${esc(p.label)}</span>`),
  ].join(' ');
  const media = (c.media || []).map((m) => mediaTag(m, c.id)).join('\n');
  const sections = sectionList(c.sections);
  const blocks = (c.blocks || []).map((b) => blockGroup(c.id, b)).join('\n');
  const detail = (c.detail || [])
    .map((d) => d.code
      ? `<details class="spec"><summary>${esc(d.heading)}</summary><div class="codewrap"><pre><code>${esc(d.body)}</code></pre></div></details>`
      : `<p><b>${esc(d.heading)}:</b> ${esc(d.body)}</p>`).join('\n');
  const tagAttrs = Object.entries(c.tags || {})
    .map(([k, v]) => `data-tag-${esc(k)}="${esc(v)}"`).join(' ');
  return `
  <article class="case" data-id="${esc(c.id)}" data-group="${esc(c.group ?? '')}"${settled ? ' data-settled="1"' : ''} ${tagAttrs}>
    <header>${pills}</header>
    ${c.group ? `<p class="subtitle">${esc(c.group)}</p>` : ''}
    <h3>${esc(c.title || c.id)}</h3>
    ${media}
    ${sections ? `<dl>${sections}</dl>` : ''}
    ${(c.axes || []).length ? `<div class="review">${c.axes.map((a) => axisBlock(c.id, a)).join('\n')}</div>` : ''}
    ${blocks}
    ${detail ? `<details class="engineer"><summary>Detail (${esc(c.id)})</summary>${detail}</details>` : ''}
  </article>`;
}

function filterBar(doc) {
  const counts = {};
  for (const c of doc.cases) {
    for (const [k, v] of Object.entries(c.tags || {})) {
      counts[k] = counts[k] || {};
      counts[k][v] = (counts[k][v] || 0) + 1;
    }
  }
  const settledCount = doc.cases.filter(isSettledCase).length;
  const openCount = doc.cases.length - settledCount;
  // With settlements present, the default deck is the open cards; the settled
  // ones sit behind their own chip so they are one click away, never re-asked.
  const buttons = settledCount
    ? [
      `<button class="filter on" data-kind="settled-state" data-filter="OPEN">To review (${openCount})</button>`,
      `<button class="filter" data-kind="settled-state" data-filter="SETTLED">Settled earlier (${settledCount})</button>`,
      `<button class="filter" data-kind="all" data-filter="ALL">All (${doc.cases.length})</button>`,
    ]
    : [`<button class="filter on" data-kind="all" data-filter="ALL">All (${doc.cases.length})</button>`];
  for (const [k, values] of Object.entries(counts)) {
    for (const [v, n] of Object.entries(values).sort((a, b) => b[1] - a[1])) {
      buttons.push(`<button class="filter" data-kind="${esc(k)}" data-filter="${esc(v)}">${esc(v)} (${n})</button>`);
    }
  }
  buttons.push('<button class="filter" data-kind="unreviewed" data-filter="UNREVIEWED">Unreviewed</button>');
  return `<details class="toolbar-wrap" id="filters">
    <summary>Filters <span class="filter-summary" id="filter-summary">All (${doc.cases.length})</span></summary>
    <div class="toolbar">${buttons.join(' ')}</div>
  </details>`;
}

const CSS = `
  :root {
    --bg: #f7f6f3; --card: #ffffff; --ink: #23211c; --muted: #6f6a5e; --line: #e2ddd2;
    --accent: #205a4f; --accent-soft: #dcebe6;
    --ok: #1f7a4d; --ok-bg: #e2f2e8; --warn: #8a6100; --warn-bg: #f7ecd2;
    --bad: #a33327; --bad-bg: #f9e3df; --info: #34526e; --info-bg: #e2eaf2;
  }
  @media (prefers-color-scheme: dark) { :root {
    --bg: #1d1c19; --card: #262521; --ink: #ece9e1; --muted: #a39d8f; --line: #3a382f;
    --accent: #7cc1ae; --accent-soft: #23372f;
    --ok: #7ed3a3; --ok-bg: #1e3327; --warn: #e3b95e; --warn-bg: #37301c;
    --bad: #e79287; --bad-bg: #3a221e; --info: #93b6d6; --info-bg: #202f3c;
  }}
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.5 -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 1rem 1rem 7.5rem; }
  .pagehead { padding: 1rem 0 .2rem; }
  .pagehead .summary { display: flex; flex-wrap: wrap; gap: .6rem 1.4rem; margin: .5rem 0 0; }
  .pagehead .summary div { font-size: .9rem; }
  .pagehead .summary b { display: block; font-size: 1.15rem; }
  .toolbar-wrap { position: sticky; top: 0; background: var(--bg); z-index: 5; border-bottom: 1px solid var(--line); padding: .5rem 0; }
  .toolbar-wrap summary { cursor: pointer; list-style: none; font-size: .85rem; font-weight: 600; color: var(--muted); display: flex; align-items: center; gap: .5rem; }
  .toolbar-wrap summary::-webkit-details-marker { display: none; }
  .toolbar-wrap summary::before { content: '\\25b8'; font-size: .7rem; }
  .toolbar-wrap[open] summary::before { content: '\\25be'; }
  .toolbar-wrap summary .filter-summary { color: var(--ink); font-weight: 400; }
  .toolbar { padding: .5rem 0 0; display: flex; flex-wrap: wrap; gap: .35rem; max-height: 40vh; overflow-y: auto; }
  .filter { border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 999px; padding: .25rem .7rem; cursor: pointer; font-size: .8rem; }
  .filter.on { background: var(--accent); color: var(--card); border-color: var(--accent); }
  .case { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.1rem; margin: .9rem 0; display: none; }
  .case.current { display: block; }
  .case.reviewed { border-color: var(--accent); }
  .case header { display: flex; flex-wrap: wrap; gap: .35rem; align-items: center; }
  .pill { font-size: .72rem; font-weight: 700; letter-spacing: .03em; padding: .16rem .55rem; border-radius: 999px; }
  .t-ok { background: var(--ok-bg); color: var(--ok); }
  .t-bad { background: var(--bad-bg); color: var(--bad); }
  .t-warn { background: var(--warn-bg); color: var(--warn); }
  .t-info { background: var(--info-bg); color: var(--info); }
  .t-muted { background: var(--line); color: var(--muted); }
  h3 { margin: .1rem 0 .5rem; font-size: 1.05rem; }
  .subtitle { margin: .5rem 0 0; color: var(--muted); font-size: .8rem; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; }
  .flag-table tr.sect th { padding-top: .9rem; color: var(--ink); font-size: .85rem; text-transform: none; letter-spacing: 0; border-bottom: 2px solid var(--line); }
  video, img { width: 100%; border-radius: 8px; border: 1px solid var(--line); margin: .4rem 0; }
  .nomedia { color: var(--muted); font-style: italic; }
  dl { margin: .5rem 0; }
  dt { font-weight: 700; margin-top: .5rem; }
  dt.good, dd.good { color: var(--ok); }
  dt.short, dd.short { color: var(--bad); }
  dd { margin: 0; }
  dd > .codewrap { margin: .3rem 0; }
  table.kv { width: 100%; border-collapse: collapse; margin: .3rem 0; font-size: .88rem; }
  table.kv th, table.kv td { text-align: left; padding: .28rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  table.kv th { color: var(--muted); font-weight: 600; max-width: 22rem; overflow-wrap: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .82rem; }
  ul.lines { margin: .3rem 0; padding-left: 1.1rem; }
  ul.lines li { margin: .15rem 0; }
  .block { border: 1px solid var(--line); border-radius: 10px; padding: .6rem .8rem .7rem; margin: .8rem 0; background: var(--bg); }
  .blockhead { margin: 0; font-size: .78rem; letter-spacing: .05em; text-transform: uppercase; color: var(--accent); }
  .blockblurb { margin: .2rem 0 0; color: var(--muted); font-size: .82rem; }
  .block dl { margin: .35rem 0 0; }
  .block .review { margin-top: .1rem; }
  .axis { border-top: 1px dashed var(--line); padding: .55rem 0 .2rem; }
  .axislabel { margin: 0 0 .3rem; }
  .agreeing { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; }
  .agreeing button { border: 1px solid var(--line); background: var(--bg); color: var(--ink); border-radius: 8px; padding: .3rem .8rem; cursor: pointer; }
  .agreeing button.picked { background: var(--accent); color: var(--card); border-color: var(--accent); }
  .agreeing .state { color: var(--muted); font-size: .82rem; }
  .settlednote { margin: 0 0 .3rem; color: var(--muted); font-size: .82rem; font-style: italic; }
  select.corrected { padding: .3rem; border-radius: 8px; }
  textarea { width: 100%; min-height: 2.4rem; margin-top: .45rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--ink); padding: .4rem .6rem; font: inherit; }
  details.engineer { margin-top: .6rem; color: var(--muted); }
  .codewrap { overflow-x: auto; background: var(--bg); border-radius: 8px; padding: .5rem; }
  pre { margin: 0; font-size: .78rem; }
  .addcase { background: var(--card); border: 1px dashed var(--accent); border-radius: 12px; padding: 1rem 1.1rem; margin: 1.2rem 0; }
  .empty-deck { color: var(--muted); font-style: italic; padding: 2rem 0; text-align: center; display: none; }
  .navbar { position: fixed; bottom: 3.4rem; left: 0; right: 0; display: flex; gap: .8rem; align-items: center; justify-content: center; padding: .5rem 1rem; z-index: 10; pointer-events: none; }
  .navbar > * { pointer-events: auto; }
  .navbar button { border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 999px; padding: .5rem 1.3rem; cursor: pointer; font-weight: 600; box-shadow: 0 2px 8px rgba(0,0,0,.12); }
  .navbar button:disabled { opacity: .4; cursor: default; }
  .navbar .pos { background: var(--card); border: 1px solid var(--line); border-radius: 999px; padding: .5rem 1rem; font-size: .85rem; color: var(--muted); box-shadow: 0 2px 8px rgba(0,0,0,.12); }
  .submitbar { position: fixed; bottom: 0; left: 0; right: 0; background: var(--card); border-top: 1px solid var(--line); display: flex; gap: .8rem; align-items: center; justify-content: flex-end; padding: .6rem 1rem; z-index: 10; }
  .submitbar .msg { margin-right: auto; color: var(--muted); font-size: .85rem; }
  .submitbar button { border: 0; background: var(--accent); color: var(--card); border-radius: 8px; padding: .5rem 1.1rem; cursor: pointer; font-weight: 600; }
  .submitbar button.secondary { background: var(--bg); color: var(--ink); border: 1px solid var(--line); }
  .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.45); z-index: 20; display: none; }
  .modal-backdrop.open { display: block; }
  .modal { position: fixed; top: 8vh; left: 50%; transform: translateX(-50%); width: min(720px, 92vw); max-height: 80vh; overflow-y: auto; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.2rem; z-index: 21; display: none; }
  .modal.open { display: block; }
  .modal h2 { margin: 0 0 .6rem; font-size: 1.05rem; }
  .modal .close-modal { float: right; border: 1px solid var(--line); background: var(--bg); color: var(--ink); border-radius: 8px; padding: .2rem .7rem; cursor: pointer; }
  .flag-table { width: 100%; border-collapse: collapse; font-size: .88rem; }
  .flag-table th, .flag-table td { text-align: left; padding: .4rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
  .flag-table th { color: var(--muted); font-size: .78rem; letter-spacing: .03em; text-transform: uppercase; }
  .flag-table td.where { color: var(--muted); font-size: .8rem; white-space: nowrap; }
  .flag-table .flag-remove { border: 0; background: none; color: var(--bad); cursor: pointer; font-size: 1rem; padding: 0 .3rem; }
  .flag-table .goto { border: 1px solid var(--line); background: var(--bg); color: var(--ink); border-radius: 8px; padding: .15rem .6rem; cursor: pointer; font-size: .8rem; }
  .flag-table td.done { color: var(--ok); white-space: nowrap; }
  .flag-empty { color: var(--muted); font-style: italic; }
  .modal h4 { margin: 1rem 0 .3rem; font-size: .92rem; }
  .modal .addform input { width: 100%; padding: .4rem .6rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--ink); font: inherit; margin-top: .3rem; }
`;

function pageScript({ storageKey, local, downloadName, agentValues, feedbackSchema }) {
  return `
(function () {
  var KEY = ${scriptJson(storageKey)};
  var CURRENT = ${scriptJson(agentValues)};
  var pruneStaleEntries = ${pruneStaleEntries.toString()};
  function prune() {
    var kept = pruneStaleEntries(Object.values(store.entries), CURRENT);
    var byId = {};
    kept.forEach(function (e) { byId[e.caseId] = e; });
    store.entries = byId;
  }
  var LOCAL = ${scriptJson(!!local)};
  var store = { entries: {}, added: [], scenarios: {}, report: [] };
  try {
    var s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && s.entries) {
      store = { entries: s.entries, added: s.added || [], scenarios: s.scenarios || {}, report: s.report || [] };
    }
  } catch (e) {}
  prune();
  var allCards = Array.prototype.slice.call(document.querySelectorAll('.case'));
  var hasSettled = !!document.querySelector('.case[data-settled]');
  var deck = allCards
    .filter(function (c) { return !hasSettled || !c.hasAttribute('data-settled'); })
    .map(function (c) { return c.getAttribute('data-id'); });
  var idx = 0;

  // Settled axes arrive pre-answered: the reviewer already said this in an
  // earlier round, so it counts as reviewed here without a click. Seeding only
  // fills holes — anything already in localStorage or on the server wins.
  function seedSettled() {
    document.querySelectorAll('.axis[data-settled]').forEach(function (ax) {
      var caseId = ax.getAttribute('data-case');
      var key = ax.getAttribute('data-axis');
      var entry = store.entries[caseId] || { caseId: caseId, axes: {} };
      if (entry.axes[key]) return;
      var v = ax.getAttribute('data-agent');
      entry.axes[key] = { agentValue: v, stance: 'agree', corrected: v, note: '', carried: true };
      if (!entry.ts) entry.ts = ax.getAttribute('data-settled-ts');
      store.entries[caseId] = entry;
    });
  }

  function save() { try { localStorage.setItem(KEY, JSON.stringify(store)); } catch (e) {} refreshBar(); }
  function count() {
    return Object.keys(store.entries).length + store.added.length
      + Object.keys(store.scenarios).length + store.report.length;
  }
  function payload() {
    return {
      schema: ${scriptJson(feedbackSchema)},
      entries: Object.values(store.entries),
      added: store.added,
      scenarios: Object.values(store.scenarios),
      report: store.report,
    };
  }
  function refreshBar() {
    var n = count();
    document.getElementById('submit-msg').textContent = n + ' item' + (n === 1 ? '' : 's') + ' drafted';
  }
  function cardFor(id) {
    return document.querySelector('.case[data-id="' + CSS.escape(id) + '"]');
  }
  // A card with several concerns (blocks) is only reviewed once EVERY axis has
  // a stance; otherwise labeling one block would hide the rest from the
  // unreviewed filter and the counter.
  function axisProgress(id) {
    var card = cardFor(id);
    var entry = store.entries[id];
    var keys = card
      ? Array.prototype.slice.call(card.querySelectorAll('.axis')).map(function (a) { return a.getAttribute('data-axis'); })
      : [];
    var done = keys.filter(function (k) { return entry && entry.axes[k] && entry.axes[k].stance; }).length;
    return { done: done, total: keys.length };
  }
  function isReviewed(id) {
    var p = axisProgress(id);
    if (!p.total) return !!store.entries[id];
    return p.done === p.total;
  }
  function reviewedCount() {
    return deck.filter(isReviewed).length;
  }
  function show() {
    allCards.forEach(function (c) { c.classList.remove('current'); });
    var emptyMsg = document.getElementById('empty-deck');
    var current = deck.length ? cardFor(deck[idx]) : null;
    if (current) current.classList.add('current');
    emptyMsg.style.display = deck.length ? 'none' : 'block';
    document.getElementById('nav-pos').textContent = deck.length
      ? (idx + 1) + ' of ' + deck.length + ' \\u00b7 ' + reviewedCount() + ' reviewed'
      : 'no cards match this filter';
    document.getElementById('nav-prev').disabled = idx <= 0 || !deck.length;
    document.getElementById('nav-next').disabled = idx >= deck.length - 1 || !deck.length;
    window.scrollTo(0, 0);
  }
  var autosaveTimer = null;
  function autosave() {
    if (!LOCAL || !count()) return;
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(function () {
      fetch('/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) })
        .then(function (r) { return r.json(); })
        .then(function (r) {
          if (r.ok) document.getElementById('submit-msg').textContent = 'Autosaved (' + r.saved + ' items).';
        })
        .catch(function () { /* draft stays in localStorage; explicit Save reports errors */ });
    }, 150);
  }
  function nav(delta) {
    autosave();
    var next = idx + delta;
    if (next < 0 || next >= deck.length) return;
    idx = next;
    show();
  }
  function firstUnreviewed() {
    for (var i = 0; i < deck.length; i++) { if (!isReviewed(deck[i])) return i; }
    return 0;
  }
  function rebuildDeck(kind, f) {
    deck = allCards.filter(function (c) {
      if (f === 'ALL') return true;
      if (kind === 'unreviewed') return !isReviewed(c.getAttribute('data-id'));
      if (kind === 'settled-state') {
        return f === 'SETTLED' ? c.hasAttribute('data-settled') : !c.hasAttribute('data-settled');
      }
      return c.getAttribute('data-tag-' + kind) === f;
    }).map(function (c) { return c.getAttribute('data-id'); });
    idx = 0;
    show();
  }
  function refreshCase(caseId) {
    var entry = store.entries[caseId];
    var card = cardFor(caseId);
    if (card) card.classList.toggle('reviewed', isReviewed(caseId));
    document.querySelectorAll('.axis[data-case="' + CSS.escape(caseId) + '"]').forEach(function (ax) {
      var key = ax.getAttribute('data-axis');
      var fb = entry && entry.axes[key];
      ax.querySelector('button.agree').classList.toggle('picked', !!fb && fb.stance === 'agree');
      ax.querySelector('button.disagree').classList.toggle('picked', !!fb && fb.stance === 'disagree');
      var sel = ax.querySelector('select.corrected');
      sel.hidden = !(fb && fb.stance === 'disagree');
      if (fb && fb.stance === 'disagree' && fb.corrected) sel.value = fb.corrected;
      ax.querySelector('.state').textContent = fb
        ? (fb.carried ? 'Carried from your earlier review' : (fb.stance === 'agree' ? 'You agree' : 'You corrected this'))
        : '';
      var note = ax.querySelector('textarea.note');
      if (note && fb && fb.note != null && note.value !== fb.note) note.value = fb.note;
    });
  }
  function refreshFlags() {
    document.getElementById('open-scenarios').textContent =
      'All scenarios (' + allCards.length + (store.added.length ? ' + ' + store.added.length + ' missing' : '') + ')';
    renderScenarioList();
  }
  function caseTitle(id) {
    var card = cardFor(id);
    var h = card && card.querySelector('h3');
    return h ? h.textContent : id;
  }
  function renderScenarioList() {
    var lastGroup = null;
    var caseRows = allCards.map(function (card) {
      var id = card.getAttribute('data-id');
      var group = card.getAttribute('data-group') || '';
      var status = card.getAttribute('data-tag-status') || '';
      var prog = axisProgress(id);
      var entry = store.entries[id];
      var allCarried = !!entry && Object.keys(entry.axes).length > 0
        && Object.keys(entry.axes).every(function (k) { return entry.axes[k].carried; });
      var reviewed = isReviewed(id)
        ? (allCarried ? '&#10003; settled earlier' : '&#10003; reviewed')
        : (prog.done ? prog.done + '/' + prog.total : '');
      var sect = '';
      if (group !== lastGroup) {
        sect = '<tr class="sect"><th colspan="5">' + (group ? escHtml(group) : 'Other') + '</th></tr>';
        lastGroup = group;
      }
      var stance = store.scenarios[id] && store.scenarios[id].stance;
      var stanceCell = '<td class="scenario-stance">'
        + '<button class="scenario-flag' + (stance === 'keep' ? ' picked' : '') + '" data-scenario-id="' + escHtml(id) + '" data-stance="keep">Keep</button> '
        + '<button class="scenario-flag' + (stance === 'should-not-be-here' ? ' picked' : '') + '" data-scenario-id="' + escHtml(id) + '" data-stance="should-not-be-here">Not a scenario</button>'
        + '</td>';
      return sect + '<tr><td>' + escHtml(caseTitle(id)) + '</td>'
        + '<td class="where">' + escHtml(status) + '</td>'
        + '<td class="done">' + reviewed + '</td>'
        + stanceCell
        + '<td><button class="goto" data-goto="' + escHtml(id) + '">Go to</button></td></tr>';
    }).join('');
    document.getElementById('scenario-list').innerHTML =
      '<table class="flag-table"><tbody>' + caseRows + '</tbody></table>';
    var missBox = document.getElementById('missing-list');
    if (!store.added.length) {
      missBox.innerHTML = '<p class="flag-empty">Nothing added yet. Anything the agent should have walked but did not goes here.</p>';
      return;
    }
    var missRows = store.added.map(function (a, i) {
      return '<tr><td>' + escHtml(a.title) + (a.note ? '<br><span class="where">' + escHtml(a.note) + '</span>' : '') + '</td>'
        + '<td><button class="flag-remove" data-flag-idx="' + i + '" title="Remove">&times;</button></td></tr>';
    }).join('');
    missBox.innerHTML = '<table class="flag-table"><tbody>' + missRows + '</tbody></table>';
  }
  function escHtml(s) {
    var d = document.createElement('div');
    d.textContent = String(s == null ? '' : s);
    return d.innerHTML;
  }
  function updateFilterSummary(text) {
    var el = document.getElementById('filter-summary');
    if (el) el.textContent = text;
  }
  function gotoCase(id) {
    if (deck.indexOf(id) === -1) {
      deck = allCards.map(function (c) { return c.getAttribute('data-id'); });
      document.querySelectorAll('.toolbar .filter').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-filter') === 'ALL');
      });
      updateFilterSummary('All (' + allCards.length + ')');
    }
    idx = Math.max(0, deck.indexOf(id));
    show();
    toggleFlagModal(false);
  }
  function toggleFlagModal(open) {
    document.getElementById('flag-modal').classList.toggle('open', open);
    document.getElementById('flag-backdrop').classList.toggle('open', open);
    if (open) renderScenarioList();
  }
  function setScenarioStance(caseId, stance) {
    var prior = store.scenarios[caseId] || { caseId: caseId, note: '' };
    store.scenarios[caseId] = { caseId: caseId, stance: stance, note: prior.note, ts: new Date().toISOString() };
    save(); renderScenarioList(); autosave();
  }
  function submitReport(text) {
    if (!text.trim()) return;
    store.report.push({ text: text.trim(), ts: new Date().toISOString() });
    save(); autosave();
  }
  function toggleReportModal(open) {
    document.getElementById('report-modal').classList.toggle('open', open);
    document.getElementById('report-backdrop').classList.toggle('open', open);
  }
  function setAxis(caseId, key, patch) {
    var ax = document.querySelector('.axis[data-case="' + CSS.escape(caseId) + '"][data-axis="' + CSS.escape(key) + '"]');
    var entry = store.entries[caseId] || { caseId: caseId, axes: {} };
    var prior = entry.axes[key] || { agentValue: ax ? ax.getAttribute('data-agent') : null, stance: null, corrected: null, note: '' };
    entry.axes[key] = {
      agentValue: prior.agentValue,
      stance: patch.stance != null ? patch.stance : prior.stance,
      corrected: patch.corrected != null ? patch.corrected : (prior.corrected || prior.agentValue),
      note: patch.note != null ? patch.note : prior.note,
    };
    // A manual edit means the reviewer answered THIS round themselves.
    entry.ts = new Date().toISOString();
    store.entries[caseId] = entry;
    save(); refreshCase(caseId);
  }
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    var ax = t.closest && t.closest('.axis');
    if (ax && t.matches('button.agree')) {
      setAxis(ax.getAttribute('data-case'), ax.getAttribute('data-axis'), { stance: 'agree', corrected: ax.getAttribute('data-agent') });
    } else if (ax && t.matches('button.disagree')) {
      // Store what the (about-to-unhide) select actually displays, so the saved
      // correction can never silently be the agent's own value.
      var correctedSel = ax.querySelector('select.corrected');
      setAxis(ax.getAttribute('data-case'), ax.getAttribute('data-axis'), { stance: 'disagree', corrected: correctedSel ? correctedSel.value : null });
    } else if (t.id === 'nav-prev') {
      nav(-1);
    } else if (t.id === 'nav-next') {
      nav(1);
    } else if (t.matches('button.filter')) {
      document.querySelectorAll('.toolbar .filter').forEach(function (b) { b.classList.remove('on'); });
      t.classList.add('on');
      updateFilterSummary(t.textContent);
      rebuildDeck(t.getAttribute('data-kind'), t.getAttribute('data-filter'));
    } else if (t.id === 'open-scenarios') {
      toggleFlagModal(true);
    } else if (t.matches('.close-modal') || t.id === 'flag-backdrop') {
      toggleFlagModal(false);
    } else if (t.matches('button.goto')) {
      gotoCase(t.getAttribute('data-goto'));
    } else if (t.matches('button.scenario-flag')) {
      setScenarioStance(t.getAttribute('data-scenario-id'), t.getAttribute('data-stance'));
    } else if (t.matches('button.flag-remove')) {
      store.added.splice(parseInt(t.getAttribute('data-flag-idx'), 10), 1);
      save(); refreshFlags(); autosave();
    } else if (t.id === 'open-report') {
      toggleReportModal(true);
    } else if (t.id === 'report-backdrop' || t.matches('.close-report')) {
      toggleReportModal(false);
    } else if (t.id === 'report-submit') {
      var reportText = document.getElementById('report-text');
      submitReport(reportText.value);
      reportText.value = '';
      toggleReportModal(false);
    } else if (t.id === 'modal-add') {
      var mTitle = document.getElementById('modal-add-title');
      var mNote = document.getElementById('modal-add-note');
      if (!mTitle.value.trim()) return;
      store.added.push({ title: mTitle.value.trim(), note: mNote.value.trim(), ts: new Date().toISOString() });
      mTitle.value = ''; mNote.value = '';
      save(); refreshFlags(); autosave();
    } else if (t.id === 'add-case') {
      var title2 = document.getElementById('add-title').value.trim();
      var note2 = document.getElementById('add-note').value.trim();
      if (!title2) return;
      store.added.push({ title: title2, note: note2, ts: new Date().toISOString() });
      document.getElementById('add-title').value = '';
      document.getElementById('add-note').value = '';
      document.getElementById('add-state').textContent = store.added.length + ' added';
      save(); refreshFlags(); autosave();
    }
  });
  document.addEventListener('change', function (ev) {
    var t = ev.target;
    var ax = t.closest && t.closest('.axis');
    if (ax && t.matches('select.corrected')) {
      setAxis(ax.getAttribute('data-case'), ax.getAttribute('data-axis'), { corrected: t.value });
    }
  });
  document.addEventListener('input', function (ev) {
    var t = ev.target;
    var ax = t.closest && t.closest('.axis');
    if (ax && t.matches('textarea.note')) {
      setAxis(ax.getAttribute('data-case'), ax.getAttribute('data-axis'), { note: t.value });
    }
  });
  document.addEventListener('keydown', function (ev) {
    var tag = (ev.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (ev.key === 'ArrowLeft') nav(-1);
    if (ev.key === 'ArrowRight') nav(1);
  });
  document.getElementById('download').addEventListener('click', function () {
    var blob = new Blob([JSON.stringify(payload(), null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = ${scriptJson(downloadName)};
    a.click();
  });
  document.getElementById('submit').addEventListener('click', function () {
    var msgEl = document.getElementById('submit-msg');
    if (!count()) { msgEl.textContent = 'Nothing drafted yet.'; return; }
    if (!LOCAL) { msgEl.textContent = 'This page was built without a local server. Use Download JSON.'; return; }
    fetch('/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) })
      .then(function (r) { return r.json(); })
      .then(function (r) { msgEl.textContent = r.ok ? 'Saved (' + r.saved + ' items).' : ('Save failed: ' + r.error); })
      .catch(function () { msgEl.textContent = 'Server unreachable. Use Download JSON.'; });
  });
  function boot() {
    seedSettled();
    save();
    Object.keys(store.entries).forEach(refreshCase);
    refreshFlags();
    refreshBar();
    idx = firstUnreviewed();
    show();
  }
  // Hydrate from the server's latest.json so a rebuilt page (new storage key)
  // still shows everything already saved. Local drafts win over server state.
  if (LOCAL) {
    fetch('/feedback/latest')
      .then(function (r) { return r.json(); })
      .then(function (fb) {
        (fb.entries || []).forEach(function (e) {
          if (!store.entries[e.caseId]) store.entries[e.caseId] = e;
        });
        var seen = {};
        store.added.forEach(function (a) { seen[a.title + '@' + a.ts] = true; });
        (fb.added || []).forEach(function (a) {
          if (!seen[a.title + '@' + a.ts]) store.added.push(a);
        });
        (fb.scenarios || []).forEach(function (sc) {
          if (!store.scenarios[sc.caseId]) store.scenarios[sc.caseId] = sc;
        });
        var seenReports = {};
        store.report.forEach(function (r) { seenReports[r.text + '@' + r.ts] = true; });
        (fb.report || []).forEach(function (r) {
          if (!seenReports[r.text + '@' + r.ts]) store.report.push(r);
        });
        prune();
        save();
      })
      .catch(function () {})
      .then(boot);
  } else {
    boot();
  }
})();`;
}

const agentValuesOf = (doc) => Object.fromEntries((doc.cases || []).map((c) => [
  c.id,
  Object.fromEntries([...(c.axes || []), ...(c.blocks || []).flatMap((b) => b.axes || [])]
    .map((a) => [a.key, a.agentValue ?? ''])),
]));

export function renderPage(doc, { local = false } = {}) {
  validatePage(doc);
  const header = doc.header || {};
  const summary = (header.summary || [])
    .map((s) => `<div><b>${esc(s.value)}</b>${esc(s.label)}</div>`).join('\n');
  const addCase = doc.addCase?.enabled
    ? `<div class="addcase">
        <h3>Something missing from this page?</h3>
        <p>${esc(doc.addCase.prompt || 'Name anything this review should have covered and did not.')}</p>
        <input id="add-title" placeholder="What is missing" style="width:100%;padding:.4rem .6rem;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink);font:inherit;">
        <textarea id="add-note" placeholder="Optional context: where you expected it, why it matters"></textarea>
        <div class="agreeing" style="margin-top:.4rem"><button id="add-case" class="agree">Add it</button> <span id="add-state" class="state"></span></div>
      </div>`
    : '';
  return `<!doctype html>
<meta charset="utf-8">
<title>${esc(doc.title || 'Review')}</title>
<style>${CSS}</style>
<main>
  <div class="pagehead">
    <h1>${esc(doc.title || 'Review')}</h1>
    ${header.blurb ? `<p>${esc(header.blurb)}</p>` : ''}
    ${summary ? `<div class="summary">${summary}</div>` : ''}
  </div>
  ${filterBar(doc)}
  <p class="empty-deck" id="empty-deck">No cards match this filter.</p>
  ${doc.cases.map(caseCard).join('\n')}
  ${addCase}
</main>
<div class="navbar">
  <button id="nav-prev">&larr; Prev</button>
  <span class="pos" id="nav-pos"></span>
  <button id="nav-next">Next &rarr;</button>
  <button id="open-scenarios">All scenarios</button>
</div>
<div class="submitbar">
  <span class="msg" id="submit-msg">0 items drafted</span>
  <button id="open-report" class="secondary">Feedback on this report</button>
  <button id="submit">Save feedback</button>
  <button id="download" class="secondary">Download JSON</button>
</div>
<div class="modal-backdrop" id="report-backdrop"></div>
<div class="modal" id="report-modal">
  <button class="close-report">Close</button>
  <h2>Feedback on this report</h2>
  <p style="color:var(--muted);font-size:.85rem;margin:.2rem 0 .5rem;">Notes on the report as a whole, not tied to any one scenario.</p>
  <textarea id="report-text" placeholder="What's wrong or missing about this report?" style="min-height:5rem"></textarea>
  <div class="agreeing" style="margin-top:.4rem"><button id="report-submit" class="agree">Submit</button></div>
</div>
<div class="modal-backdrop" id="flag-backdrop"></div>
<div class="modal" id="flag-modal">
  <button class="close-modal">Close</button>
  <h2>All scenarios</h2>
  <p style="color:var(--muted);font-size:.85rem;margin:.2rem 0 .5rem;">Every card in this review. Go to jumps the carousel straight to it.</p>
  <div id="scenario-list"></div>
  <h4>Missing scenarios you added</h4>
  <p style="color:var(--muted);font-size:.85rem;margin:.2rem 0 .3rem;">Anything the agent should have walked, expected, or looked at but did not.</p>
  <div id="missing-list"></div>
  <div class="addform">
    <input id="modal-add-title" placeholder="What is missing (scenario, screen, expectation)">
    <textarea id="modal-add-note" placeholder="Optional context: where you expected it, why it matters"></textarea>
    <div class="agreeing" style="margin-top:.4rem"><button id="modal-add" class="agree">Add it</button></div>
  </div>
</div>
<script>${pageScript({ storageKey: doc.storageKey || 'review-kit-feedback-v1', local, agentValues: agentValuesOf(doc), downloadName: `${(doc.storageKey || 'review').replace(/[^a-z0-9-]/gi, '-')}-feedback.json`, feedbackSchema: FEEDBACK_SCHEMA })}</script>`;
}
