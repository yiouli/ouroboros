// Session limits by PR-count band: a 40-PR build needs far more time and more answered questions than
// a one-PR fix. A limit given on the command line overrides the band's.
export const BAND_LIMITS = {
  "1": { timeoutMin: 240, maxReplies: 20 },
  "2-4": { timeoutMin: 240, maxReplies: 20 },
  "5-10": { timeoutMin: 360, maxReplies: 30 },
  "11-25": { timeoutMin: 720, maxReplies: 40 },
  "26-50": { timeoutMin: 1440, maxReplies: 60 },
};

/** The case's limits: the command line's when given (non-null), else its band's. */
export const limitsFor = (c, opt) => {
  const b = BAND_LIMITS[c.band] ?? BAND_LIMITS["1"];
  return { timeoutMin: opt["timeout-min"] ?? b.timeoutMin, maxReplies: opt["max-replies"] ?? b.maxReplies };
};
