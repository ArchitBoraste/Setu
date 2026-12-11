// Full-jitter exponential backoff, shared by the sync engine (between one
// request's tries) and the sync banner (between whole syncs).
//
// Full jitter, not a plain doubling. A tower coming back brings every phone in
// a village online in the same second; without jitter they would all retry in
// lockstep and take the server down exactly when it is needed most.
//
// The engine's own constants stay in syncEngine.js, where bench/lib reads them.

export function jitteredBackoff(attempt, { baseMs, maxMs }, random = Math.random) {
  const ceiling = Math.min(baseMs * 2 ** (Math.max(1, attempt) - 1), maxMs);
  return Math.round(ceiling * (0.5 + random() * 0.5));
}
