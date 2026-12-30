// Added after axe's own source while the checks run: leaves a mark in the page for each rule axe really runs, and a
// measure for each whole axe run, however the change calls axe.
;(() => {
  const axe = window.axe;
  for (const rule of axe._audit.rules) {
    const run = rule.run;
    rule.run = function(...args) {
      performance.mark(`bench-axe-rule:${rule.id}`);
      return run.apply(this, args);
    };
  }
  const run = axe.run;
  axe.run = function(...args) {
    const start = performance.now();
    const result = run.apply(this, args);
    const done = () => performance.measure('bench-axe-run', {start});
    Promise.resolve(result).then(done, done);
    return result;
  };
})();
