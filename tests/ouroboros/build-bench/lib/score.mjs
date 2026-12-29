// A grade's verdicts, by fixed rules over the case's items (verify/<id>/items.json) and what each got. An item met counts
// 1, partly met half, unmet 0; an item whose check was at fault (void) counts for nothing.
//   resolves   yes: every asked item is met; no: no core item is met; partly: anything between
//   mergeable  every asked and every expected item is met
const PTS = { met: 1, partly: 0.5, unmet: 0 };
const mean = (items) => (items.length ? items.reduce((a, it) => a + PTS[it.result], 0) / items.length : null);

export function scoreOf(items) {
  const live = items.filter((it) => it.result !== "void");
  const asked = live.filter((it) => it.level === "asked"), expected = live.filter((it) => it.level === "expected");
  const all = (xs) => xs.every((it) => it.result === "met");
  return {
    resolves: all(asked) ? "yes" : live.some((it) => it.core && it.result !== "unmet") ? "partly" : "no",
    mergeable: all(live), asked: mean(asked), expected: mean(expected),
  };
}

export const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
