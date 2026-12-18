// A grade's checklist score: delivered and different-but-valid count 1, partly half, missing 0. The score counts only
// what the issue asked for (in_issue); the reference's own extras are scored apart, or null when there are none.
const PTS = { delivered: 1, "different-but-valid": 1, partly: 0.5, missing: 0 };
const mean = (items) => (items.length ? items.reduce((a, it) => a + PTS[it.agent], 0) / items.length : null);

export function scoreOf(g) {
  const asked = g.items.filter((it) => it.in_issue !== false), extra = g.items.filter((it) => it.in_issue === false);
  return { score: mean(asked) ?? 0, asked: asked.length, extraScore: mean(extra), extra: extra.length };
}
