// Runs one checkout's Lighthouse in a real Chrome through its public Node API, and writes what each run said and which axe
// rules really ran (axe-count.js).
//   node probe.mjs <checkout> <out.json>
import fs from 'node:fs';
import http from 'node:http';
import {createRequire} from 'node:module';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const [root, out] = process.argv.slice(2);
const load = file => import(pathToFileURL(path.join(root, file)).href);
const {default: lighthouse, snapshot, Audit} = await load('core/index.js');
const {default: puppeteer} = await import(pathToFileURL(createRequire(path.join(root, 'package.json')).resolve('puppeteer')).href);

const paragraphs = Array.from({length: 2500}, (_, i) =>
  `<div style="background:#fff"><p style="color:#777">Text <a href="/p${i}">link ${i}</a> <span>more</span></p></div>`).join('');
const pages = {
  // Fails both SEO audits that axe decides, and several accessibility audits.
  '/bad': `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>
    <img src="/x.png"><button></button><a href="/y"></a><p style="color:#ccc;background:#fff">Pale text</p></body></html>`,
  '/good': `<!doctype html><html lang="en"><head><title>Good page</title><meta name="description" content="A page">
    <meta name="viewport" content="width=device-width"></head><body><main><h1>Good</h1><img src="/x.png" alt="A thing"></main></body></html>`,
  '/large': `<!doctype html><html lang="en"><head><title>Large page</title><meta name="viewport" content="width=device-width">
    </head><body><main><h1>Large</h1>${paragraphs}</main></body></html>`,
  '/tester': fs.readFileSync(path.join(root, 'cli/test/fixtures/a11y/a11y_tester.html'), 'utf8'),
};
const server = http.createServer((req, res) => {
  const body = pages[req.url];
  res.writeHead(body ? 200 : 404, {'content-type': 'text/html; charset=utf-8'});
  res.end(body ?? '');
});
await new Promise(resolve => server.listen(9622, '127.0.0.1', resolve));
const url = name => `http://127.0.0.1:9622/${name}`;

const browser = await puppeteer.launch({executablePath: process.env.CHROME_PATH, protocolTimeout: 300_000});

/** The parts of an audit that say what it found. */
const said = audit => ({
  score: audit.score, mode: audit.scoreDisplayMode, error: audit.errorMessage,
  found: [audit.details?.items ?? []].flat().map(item => item.node
    ? [item.node.selector, item.node.snippet, item.node.explanation, (item.subItems?.items ?? []).map(s => s.relatedNode?.selector)]
    : item),
});

async function run(name, flags, config, mode = lighthouse) {
  const page = await browser.newPage();
  try {
    if (mode === snapshot) await page.goto(url(name));
    const result = mode === snapshot
      ? await snapshot(page, {flags, config})
      : await lighthouse(url(name), {throttlingMethod: 'provided', ...flags}, config, page);
    const marks = await page.evaluate(() => ({
      at: location.pathname,
      rules: performance.getEntriesByType('mark').filter(m => m.name.startsWith('bench-axe-rule:')).map(m => m.name.slice(15)),
      axeMs: performance.getEntriesByName('bench-axe-run').reduce((sum, m) => sum + m.duration, 0),
    }));
    if (marks.at !== `/${name}`) throw new Error(`the page ended on ${marks.at}, so its marks are lost`);
    const {lhr} = result;
    if (lhr.runtimeError) throw new Error(lhr.runtimeError.message);
    return {
      rules: [...new Set(marks.rules)].sort(), axeMs: Math.round(marks.axeMs),
      gatherMs: Math.round(lhr.timing.entries.filter(e => /getArtifact:Accessibility/.test(e.name)).reduce((s, e) => s + e.duration, 0)),
      categories: Object.fromEntries(Object.entries(lhr.categories).map(([id, c]) => [id, c.score])),
      audits: Object.fromEntries(Object.entries(lhr.audits).map(([id, a]) => [id, said(a)])),
    };
  } catch (e) {
    return {error: String(e.stack ?? e).slice(0, 600)};
  } finally {
    await page.close();
  }
}

const ruleIds = accessibility => ['violations', 'incomplete', 'passes', 'notApplicable']
  .flatMap(kind => (accessibility[kind] ?? []).map(rule => `${kind} ${rule.id}`)).sort();

/** A custom audit that lists every result of the accessibility artifact. */
class EveryResult extends Audit {
  static get meta() {
    return {id: 'every-result', title: 'Every result', failureTitle: 'Every result', description: 'Every result', requiredArtifacts: ['Accessibility']};
  }
  static audit(artifacts) {
    return {score: 1, details: {type: 'debugdata', items: ruleIds(artifacts.Accessibility)}};
  }
}
const withCustomAudit = {
  extends: 'lighthouse:default', audits: [{implementation: EveryResult}],
  categories: {custom: {title: 'Custom', auditRefs: [{id: 'every-result', weight: 1}]}},
};
const alwaysGathered = {extends: 'lighthouse:default', artifacts: [{id: 'Accessibility', gatherer: 'accessibility', alwaysGather: true}]};

const seo = {onlyCategories: ['seo']}, a11y = {onlyCategories: ['accessibility']};
const results = {
  seoBad: await run('bad', seo),
  seoGood: await run('good', seo),
  seoTester: await run('tester', seo),
  uncheckedBad: await run('bad', {onlyCategories: ['performance', 'best-practices', 'seo']}),
  a11yBad: await run('bad', a11y),
  a11yGood: await run('good', a11y),
  a11yTester: await run('tester', a11y),
  defaultTester: await run('tester', {}),
  snapshotSeo: await run('bad', seo, undefined, snapshot),
  customAudit: await run('tester', {onlyCategories: ['seo', 'custom']}, withCustomAudit),
  alwaysGather: await run('tester', seo, alwaysGathered),
  largeSeo: [], largeA11y: [],
};
for (let i = 0; i < 3; i++) {
  results.largeSeo.push(await run('large', seo));
  results.largeA11y.push(await run('large', a11y));
}
fs.writeFileSync(out, JSON.stringify(results));
await browser.close();
server.close();
process.exit(0);
