import path from "node:path";
import { fileURLToPath } from "node:url";

// Everything the harness treats as fixed, in one place so a reader of the paper
// can check each assumption against one file.

export const BENCH_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(BENCH_ROOT, "..");
export const SERVER_DIR = path.join(REPO_ROOT, "server");
export const CLIENT_DIR = path.join(REPO_ROOT, "client");
export const RESULTS_DIR = path.join(BENCH_ROOT, "results");

// The ONLY database this harness ever creates, writes or drops. Every
// destructive statement re-checks against this literal (see lib/db.js), so a
// typo elsewhere cannot point a DROP at the application's database.
export const BENCH_DB = "setu_bench";

// The bench server's port. Not 5000, so a developer's own server keeps running
// against `setu` undisturbed while the bench runs.
export const BENCH_PORT = 5100;

export const DEFAULT_REPS = 5;

// Every random choice in the workload (record ids, device ids, answers, which
// records are edited, the E3 operation log) derives from this string plus the
// experiment, condition and repetition. Same seed, same workload.
export const DEFAULT_SEED = "setu-bench-v1";

// The access token lifetime the bench server runs with. Pinned rather than read
// from the developer's .env so two machines measure the same thing; 15 minutes
// is the value the project documents.
export const BENCH_ACCESS_TOKEN_TTL = "15m";

// MODELED links. Nothing is sent over them: localhost has no latency, so these
// turn measured bytes and round trips into an estimate of transfer time on a
// constrained mobile link. See lib/transferModel.js for the formula and what it
// leaves out.
export const NETWORK_PROFILES = Object.freeze([
  Object.freeze({ id: "2g", label: "2G", bandwidthBps: 50_000, rttMs: 700 }),
  Object.freeze({ id: "3g", label: "3G", bandwidthBps: 400_000, rttMs: 300 }),
]);

// How long a reader waits after the last write before it pulls, on top of the
// server's PULL_COMMIT_LAG_MS. A row only enters a pull window once it is older
// than that lag, so pulling sooner measures the lag, not the sync.
export const LAG_MARGIN_MS = 300;
