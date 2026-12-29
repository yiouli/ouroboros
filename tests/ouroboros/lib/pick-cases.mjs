// The cases a command takes from a bench's cases.json: the ones named, or else every case of one set. A case with no
// `set` is in the bench's first set, which a command takes when it names neither a case nor a set.
export function pickCases(cases, { ids = [], set = "" } = {}) {
  const unknown = ids.filter((id) => !cases.some((c) => c.id === id));
  const picked = ids.length ? ids.map((id) => cases.find((c) => c.id === id)) : cases.filter((c) => (c.set ?? "") === set);
  if (!unknown.length && picked.length) return picked;
  console.error(unknown.length ? `no case ${unknown.join(", ")}` : `no case in the set ${set}`);
  process.exit(64);
}
