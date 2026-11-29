// Summary statistics over repetitions.
//
// p95 is the NEAREST-RANK percentile: the smallest value with at least 95% of
// the sample at or below it. No interpolation, so it is always a value that was
// actually observed. With the default five repetitions that is the fifth
// smallest, i.e. the maximum; RESULTS.md says so beside every table.

function sorted(values) {
  const numbers = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  return numbers.sort((a, b) => a - b);
}

export function median(values) {
  const s = sorted(values);
  if (s.length === 0) return null;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function percentileNearestRank(values, p) {
  const s = sorted(values);
  if (s.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * s.length));
  return s[rank - 1];
}

export function summarize(values) {
  const s = sorted(values);
  return {
    n: s.length,
    median: median(s),
    p95: percentileNearestRank(s, 95),
    min: s.length ? s[0] : null,
    max: s.length ? s[s.length - 1] : null,
    sum: s.reduce((a, b) => a + b, 0),
  };
}
