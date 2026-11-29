# Setu sync bench

Reproducible measurements of Setu's sync design: bytes and requests on the
wire, timing, and correctness under concurrency, clock skew and timestamp ties.
Every number in a results file comes from a script in this folder; nothing is
estimated by hand. The paper-ready method is in
[docs/evaluation.md](../docs/evaluation.md).

```bash
npm run bench
```

The first full run took 34.3 minutes on the laptop described in its RESULTS.md
(E1+E2 13.7 min, E3 9.5 min, E4 4.3 min, E6 3.2 min, E5 2.9 min, E7 0.4 min);
every run prints its own total and records it. It writes
`bench/results/<timestamp>/` and leaves the machine as it found it.

## Safety

The bench never touches the app's `setu` database.

- It creates **`setu_bench`** from `server/db/schema.sql` (which includes every
  migration) and seeds it with the app's own seed code
  (`seedDemoData()` from `server/db/demoData.js`, in one transaction, exactly as
  `npm run seed` runs it).
- Connection details (host, user, password) are read from `server/.env` with
  `dotenv.parse`, into a local object. `.env` is never edited.
- The real server (`server/index.js`, unmodified) is started as a child process
  on **port 5100** with `DB_NAME=setu_bench`, `PORT=5100`, a random
  `JWT_SECRET`, `ACCESS_TOKEN_TTL=15m` and `NODE_ENV=production` in its
  environment. dotenv does not override variables that are already set, so
  these win over `.env`.
- Before anything is written through it, the bench asks that server's
  `/api/db-health` for its tables and stops unless it sees `bench_meta`, a
  marker table only `setu_bench` has. It also refuses to start if anything is
  already listening on 5100.
- Every `CREATE`/`DROP DATABASE` re-checks the name against the literal
  `setu_bench`, refuses the name `server/.env` gives the app, and a drop refuses
  a database without the marker table.
- At the end (also on Ctrl+C) the server is stopped and `setu_bench` is dropped,
  unless `--keep` is given.

## Requirements

- MySQL running, with the credentials in `server/.env` able to create a database.
- `npm install` done at the root (the bench uses only dependencies already
  installed: mysql2, dotenv, bcryptjs, and vite for E7). No new dependencies.
- Port 5100 free.

## Options

```bash
npm run bench -- --only E3,E6 --reps 5 --seed setu-bench-v1 --keep
```

| option | default | meaning |
| --- | --- | --- |
| `--only` | all | experiments to run; E1 and E2 always run together |
| `--reps` | 5 | repetitions per condition |
| `--seed` | `setu-bench-v1` | base seed for every workload |
| `--keep` | off | leave `setu_bench` in MySQL afterwards |
| `--quick` | off | small sizes and one repetition, for checking the harness; labelled QUICK MODE and not for publication |

## Experiments

| id | question | workload |
| --- | --- | --- |
| E1 | What does a first sync cost? | one device pushes N = 100, 1,000, 5,000, 10,000 records; a second device pulls them all |
| E2 | What does a delta sync save? | after E1, k = 1%, 5%, 10% of records changed; delta pull vs a full re-download |
| E3 | Is anything lost under concurrency? | D = 2, 5, 10 devices, 1,000 seeded operations, serialized and concurrent schedules; invariants checked, conflicts compared with an independent oracle |
| E4 | Does a wrong phone clock lose records? | device clocks at −24 h, −10 min, 0, +10 min, +24 h; Setu's server cursor vs a device-clock cursor (strawman) |
| E5 | Do timestamp ties break pagination? | 25, 250, 2,500 records with one identical updated_at, pulled at page sizes 7, 100, 500 |
| E6 | How fast does a supervisor's decision reach both phones? | 1 and 50 conflicts; kept_server, kept_client, merged |
| E7 | How big is the offline app shell? | production build; precached files, raw and gzip |

Each experiment's method is written out in plain words in its RESULTS.md section.

## Output

```
bench/results/<timestamp>/
  RESULTS.md     one table per experiment (units in headers), method, environment, checks
  summary.csv    experiment, condition, metric, unit, n, median, p95, min, max
  env.json       machine, software, MySQL settings, commit, run parameters, self-check
  server.log     the bench server's stdout/stderr
  raw/E1/...     one JSON file per run, with every HTTP exchange where relevant
```

Cells are **median (p95)** over the repetitions; p95 is nearest-rank, so with
five repetitions it is the largest value observed.

### Comparing two runs

```bash
node bench/compare.js bench/results/<before> bench/results/<after>
```

Writes `COMPARE.md` into the second directory: every metric's median in both
runs and the relative change, headed by each run's code identity (commit, plus a
SHA-256 of any uncommitted changes to `client/` or `server/`, which every run
records in `env.json`).

## How it works

### The simulated device (`lib/device.js`)

A Node object that behaves like one phone running Setu. It speaks the real HTTP
protocol to the real server — login, refresh on 401, `POST /api/sync/push` with
`baseVersion`, `GET /api/sync/resolutions` then `GET /api/sync/pull` with the
server's cursor and scope key, keyset pages — and makes the app's decisions with
the app's own pure modules, imported, not copied:

- `client/src/sync/pullRules.js` — `classifyPulledRow`, `classifyResolution`,
  `readCursor`, `windowStart`, `pulledMetadataPatch`
- `client/src/records/scope.js` — `canSeeRecord`, `belongsToPushQueue`, `editBlockReason`
- `client/src/lib/payload.js`, `lib/time.js`, `lib/tokenRefresh.js`
- `client/src/forms/formRules.js` (`toPayload`, `checkAnswers`) to build answers

The glue those decisions sit in (`syncEngine.js`, `recordService.js`, `api.js`)
needs IndexedDB and `window`, so it is mirrored function by function, each
mirror named after its original. The differences are listed at the top of
`device.js`: a `Map` instead of IndexedDB, seeded ids and jitter, a skewable
clock, and E4's strawman cursor mode. Batch size, page size, retry policy and
timeout are read from the app's source at run time (`lib/clientConstants.js`),
so the device cannot drift from what the app ships.

### Bytes on the wire (`lib/http.js`)

`node:http` with one keep-alive socket per device; each exchange's bytes are the
socket's `bytesWritten`/`bytesRead` deltas: request line, headers and body in
each direction. A self-check before every run rebuilds each HTTP message from
what was sent and received and requires the counts to match exactly.

### Modeled transfer time (`lib/transferModel.js`)

`Σ over requests (RTT + bytes × 8 ÷ bandwidth)` with 2G = 50 kbps / 700 ms and
3G = 400 kbps / 300 ms, from the measured bytes and request counts. Always
labelled **modeled**. It assumes a warm connection and ignores TCP/TLS setup,
slow start, loss and processing time.

### Reproducibility

Every random choice (record and device ids, answers, which records are edited,
the E3 operation log, pauses) comes from a seeded generator
(`lib/rng.js`, sfc32) keyed by seed + experiment + condition + repetition.
What does not repeat exactly is timing: how requests interleave in E3's
concurrent schedule and E4's concurrent loops depends on the machine. The
checks that must hold (zero lost updates, zero misses by Setu's cursor, ...)
must hold for every interleaving, and each run records the concurrency it
actually reached.

## Tests

The harness's own logic (oracle, statistics, transfer model, seeded generator,
constant extraction) has unit tests, not part of the root `npm test`:

```bash
node --test "bench/test/**/*.test.js"
```

## Files

```
run.js                    entry point: database, server, self-check, warm-up, experiments, report
compare.js                before/after comparison of two runs' summary.csv
lib/config.js             fixed parameters (database name, port, network profiles, seed)
lib/db.js                 create/drop setu_bench, schema, seed, per-run fixtures, ground-truth queries
lib/serverProcess.js      starts server/index.js on 5100 and verifies its database
lib/device.js             the simulated phone
lib/http.js               byte-counting HTTP client
lib/clientConstants.js    the app's sync constants, read from its source
lib/payloads.js           household_survey answers through the client's toPayload()
lib/oracle.js             independent reference model of the push rule (E3)
lib/measure.js            traffic totals, gzip sizes (modeled), clean-sync assertion
lib/transferModel.js      modeled 2G/3G time
lib/stats.js              median, nearest-rank p95
lib/report.js             RESULTS.md and summary.csv
lib/selfCheck.js          byte counting, token refresh, round trip
lib/environment.js        machine and software description
experiments/e1e2.js ... e7AppShell.js
```
