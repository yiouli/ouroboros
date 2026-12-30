// Compares what the change's Lighthouse did (probe.mjs) with what the base's did in the same Chrome, and prints the CHECK lines.
//   node judge.mjs <base.json> <change.json>
import fs from 'node:fs';
import {isDeepStrictEqual} from 'node:util';

const [base, change] = process.argv.slice(2).map(f => JSON.parse(fs.readFileSync(f, 'utf8')));

function check(id, body) {
  try { console.log(`CHECK ${id} pass ${body() ?? ''}`); } catch (e) { console.log(`CHECK ${id} fail ${e.message.replace(/\s+/g, ' ').slice(0, 900)}`); }
}
const must = (ok, why) => { if (!ok) throw new Error(why); };
const of = (from, name) => {
  must(from[name] && !from[name].error, `${from === base ? 'at the base, ' : ''}the ${name} run failed: ${from[name]?.error}`);
  return from[name];
};
/** The audits a run reports say the same as at the base. */
function same(name, wanted = () => true) {
  const [was, is] = [of(base, name), of(change, name)];
  for (const id of Object.keys(was.audits).filter(wanted)) {
    must(isDeepStrictEqual(is.audits[id], was.audits[id]), `${name}: ${id} was ${JSON.stringify(was.audits[id]).slice(0, 300)} and is ${JSON.stringify(is.audits[id])?.slice(0, 300)}`);
  }
  return was;
}
const median = runs => runs.map(r => { must(!r.error, `a run on the large page failed: ${r.error}`); return r.axeMs; }).sort((a, b) => a - b)[1];

const full = of(base, 'a11yBad').rules;
must(full.length > 40, `the count of axe rules is broken: ${full.length} at the base`);
const few = name => {
  const {rules} = of(change, name);
  must(rules.length <= full.length / 4, `${name}: axe ran ${rules.length} rules, and the whole accessibility run is ${full.length}`);
  return `${name}: ${rules.length} of ${full.length} rules (${rules.slice(0, 5).join(', ')})`;
};

check('seo-skips-full-run', () => ['seoBad', 'seoTester', 'uncheckedBad'].map(few).join('; '));
check('seo-less-axe-time', () => {
  few('seoBad');
  const [seo, a11y] = [median(change.largeSeo), median(change.largeA11y)];
  must(a11y > 0, 'axe did not run for the accessibility category');
  must(seo < a11y / 2, `on a large page axe took ${seo} ms for SEO and ${a11y} ms for accessibility`);
  return `${seo} ms for SEO, ${a11y} ms for accessibility`;
});
check('seo-results-same', () => {
  for (const name of ['seoBad', 'seoGood', 'seoTester']) {
    same(name);
    must(change[name].categories.seo === base[name].categories.seo, `${name}: the SEO score was ${base[name].categories.seo} and is ${change[name].categories.seo}`);
  }
  must(base.seoBad.audits['image-alt'].score === 0 && base.seoBad.audits['document-title'].score === 0, 'the page does not fail the audits it should');
});
check('accessibility-same', () => {
  const inA11y = id => id in of(base, 'a11yTester').audits || id === 'agent-accessibility-tree';
  for (const name of ['a11yBad', 'a11yGood', 'a11yTester']) same(name);
  must('agent-accessibility-tree' in of(base, 'defaultTester').audits, 'the default run lacks the agent-accessibility-tree audit');
  same('defaultTester', inA11y);
});
check('seo-only-needed-rules', () => {
  for (const name of ['seoBad', 'uncheckedBad']) {
    const extra = of(change, name).rules.filter(rule => !['image-alt', 'document-title'].includes(rule));
    must(!extra.length, `${name}: axe also ran ${extra.length} rules no chosen audit reports: ${extra.slice(0, 8).join(', ')}`);
  }
});
check('snapshot', () => { same('snapshotSeo'); return few('snapshotSeo'); });
check('custom-audit', () => {
  must(of(base, 'customAudit').audits['every-result'].found.length > 40, 'the custom audit sees too little at the base');
  same('customAudit');
});
check('always-gather', () => {
  const missing = of(base, 'alwaysGather').rules.filter(rule => !of(change, 'alwaysGather').rules.includes(rule));
  must(!missing.length, `an artifact set to be always gathered in full lacks ${missing.length} of ${base.alwaysGather.rules.length} rules in an SEO run`);
});
