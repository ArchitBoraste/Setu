# Setu sync measurements — 2026-12-10T21:12:25.804Z

Every number below was produced by `npm run bench` (bench/run.js) in this run. Raw per-run JSON is in `raw/`, every per-repetition value behind the tables is in `summary.csv`, and the server's own log is `server.log`.

## How to read the tables

- A cell is **median (p95)** over 5 repetition(s); when the two are equal only one number is shown. p95 is the nearest-rank percentile, so with 5 repetitions it is the largest observed value.
- kB = 1,000 bytes. Bytes are HTTP/1.1 bytes counted on the socket: request line, headers and body, both directions.
- **Measured** times are wall-clock on localhost: no network latency, so they show server and client processing only.
- **Modeled** times are computed, not measured: Σ over requests of (RTT + bytes × 8 ÷ bandwidth), using the measured bytes and request counts, for 2G (50 kbps, 700 ms RTT) and 3G (400 kbps, 300 ms RTT). The model assumes a warm connection and ignores TCP/TLS setup, slow start, loss and processing time (see docs/evaluation.md).
- "bodies gzipped (modeled)" re-sizes each JSON body with gzip (zlib level 6) and keeps headers as measured. The server does not compress; this is what a compressing reverse proxy would send.

## Environment

| Item | Value |
| --- | --- |
| CPU | Intel(R) Core(TM) Ultra 7 155H (22 logical cores, 2995 MHz nominal) |
| Memory | 15.5 GiB |
| OS | Windows_NT 10.0.26300 — Windows 11 Home Single Language (x64) |
| Time zone (Node / MySQL) | Asia/Calcutta / SYSTEM (system: India Standard Time) |
| Node.js | v24.16.0 |
| MySQL | 9.3.0 (MySQL Community Server - GPL) |
| MySQL durability | innodb_flush_log_at_trx_commit=1, sync_binlog=1, binary log on, buffer pool 128 MiB, REPEATABLE-READ |
| Express / mysql2 | 4.22.2 / 3.23.3 |
| Vite / vite-plugin-pwa / Dexie | 8.2.1 / 1.3.0 / 4.4.5 |
| Code under test | main@25dee394fbdf0d21077975dde8c42df00ed025b4 plus uncommitted changes to client/src/App.jsx, client/src/auth/authService.js, client/src/records/CaptureScreen.jsx, client/src/sync/syncEngine.js, client/vite.config.js, server/config/env.js, server/db/demoReset.js, server/db/schema.sql, server/index.js, server/package.json, server/routes/admin.js, server/routes/adminForms.js, server/routes/conflicts.js, server/routes/duplicates.js, server/routes/reviews.js, server/routes/sync.js, client/public/badge-96x96.png, client/public/push-sw.js, client/src/push/, client/src/records/SyncStatusBanner.jsx, client/src/sync/backoff.js, client/src/sync/syncHealth.js, client/src/sync/syncStatusRules.js, client/test/pushRules.test.js, client/test/pushSw.test.js, client/test/syncHealth.test.js, client/test/syncStatusRules.test.js, server/db/migrations/016_push_subscriptions.sql, server/push/, server/routes/push.js, server/test/pushService.test.js, server/test/pushSubscription.test.js, server/test/pushTemplates.test.js, server/test/webPushCrypto.test.js (diff sha256 53f3cc282a43abdcbdcd684241fbc8dfef22e37d6a2e4b1229487153c9975a7d) |
| Server | server/index.js, unmodified, NODE_ENV=production, port 5100, database setu_bench, access token TTL 15m |
| Client constants (read from the app's source) | PUSH_BATCH_SIZE=50, PULL_PAGE_SIZE=100, MAX_PUSH_ATTEMPTS=4, BASE_BACKOFF_MS=1000, MAX_BACKOFF_MS=30000, PUSH_PATH=/api/sync/push, PULL_PATH=/api/sync/pull, RESOLUTIONS_PATH=/api/sync/resolutions, REQUEST_TIMEOUT_MS=15000, REFRESH_PATH=/api/auth/refresh |
| Server PULL_COMMIT_LAG_MS / reader wait after last write | 1000 ms / 1300 ms |
| Warm-up | one discarded sync of 500 records (push and pull) before the first experiment |
| Seed / repetitions | "setu-bench-v1" / 5 |
| Started / finished | 2026-12-10T21:12:25.804Z / 2026-12-10T21:19:39.677Z |
| Wall-clock duration of the whole run | 7.2 min |

## Harness self-check

- PASS — server connected to setu_bench (its /api/db-health lists the bench marker table): verified before the first write
- PASS — expired/invalid access token: 401, one refresh (token rotated), request retried and succeeded
- PASS — a record captured on one device arrives on another at the same version
- PASS — socket byte counts equal the rebuilt HTTP messages, both directions: 14 exchanges compared, 0 differed
- Server log: 0 line(s) matching `[error]`, `[sync/push]` or `[unhandledRejection]` (expected 0).

## E3 — Concurrency correctness

**Method.**

D devices (2, 5, 10) are signed in as D different field workers of one area, so every record is visible to and editable by every device. Device 1 captures 30 records and every device syncs them, giving all devices a shared starting point. A seeded generator then runs 1,000 steps; each step picks a device uniformly and an action with weights edit 55, sync 25, create 15, delete 5. Edits and deletes target a uniformly chosen record the device can edit at that moment (visible, live, not locked by a conflict), exactly as the app's edit guard allows; with none available the step creates instead. Between its own syncs a device is offline, so edits to one record diverge from a shared ancestor.

Two schedules. **Serialized**: each sync completes before the next step, so the server sees pushes in log order. **Concurrent**: a sync step starts the device's sync and the log moves on after 0–4 ms (seeded); devices sync simultaneously and keep editing while their own sync is in flight. The third table shows the concurrency actually reached.

After the log every device syncs (push), waits out the commit lag, syncs twice more, and the invariants are checked against the server's tables read directly from MySQL.

**Expected conflicts** come from an independent oracle (bench/lib/oracle.js) that restates the push rule from its specification and imports no server or client code. In serialized runs it predicts each verdict from the log order alone, before looking at the server's answer. In concurrent runs the server's order is not known in advance, so the oracle recovers each record's order from the versions the server reported and re-decides every push in that order; a push that cannot be placed in a consistent per-record history would be counted as a mismatch.

**Lost updates** counts any of: a record version issued twice or skipped; a server copy that is not the write holding the highest version; a push answered `conflict` with no matching record_conflicts row (same record, device, base version, deletion flag and payload); a push answered anything other than accepted or conflict. **Version regressions**: a device's syncedVersion decreasing, or a pull delivering an older version than one already delivered. **Duplicate deliveries**: one device receiving the same (record, version) twice. **Final-state mismatches**: after draining, any server record a device lacks or holds at another version or content (for a row still locked by its conflict, the server copy shown beside it is compared), or a device row the server does not have.

**E3a — conflicts detected vs expected**

| devices | schedule | pushed records | accepted | conflicts detected | conflicts expected (oracle) | verdict mismatches (total over reps) |
| --- | --- | --- | --- | --- | --- | --- |
| 2 | serialized | 740 (755) | 675 (696) | 57 (65) | 57 (65) | 0 |
| 2 | concurrent | 756 (786) | 681 (705) | 80 (90) | 80 (90) | 0 |
| 5 | serialized | 729 (771) | 527 (574) | 204 (208) | 204 (208) | 0 |
| 5 | concurrent | 742 (748) | 516 (537) | 225 (240) | 225 (240) | 0 |
| 10 | serialized | 741 (752) | 406 (436) | 328 (355) | 328 (355) | 0 |
| 10 | concurrent | 740 (763) | 440 (448) | 303 (315) | 303 (315) | 0 |

**E3b — invariants (totals over all repetitions; every column but the last must be 0)**

| devices | schedule | lost updates | version regressions | duplicate deliveries | final-state mismatches | unsent rows left | rows still locked by an open conflict (per run) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | serialized | 0 | 0 | 0 | 0 | 0 | 57 (65) |
| 2 | concurrent | 0 | 0 | 0 | 0 | 0 | 80 (90) |
| 5 | serialized | 0 | 0 | 0 | 0 | 0 | 204 (208) |
| 5 | concurrent | 0 | 0 | 0 | 0 | 0 | 225 (240) |
| 10 | serialized | 0 | 0 | 0 | 0 | 0 | 328 (355) |
| 10 | concurrent | 0 | 0 | 0 | 0 | 0 | 303 (315) |

**E3c — concurrency reached**

| devices | schedule | syncs run | syncs started while another device was syncing | max simultaneous syncs | edits made while the device's own push was in flight |
| --- | --- | --- | --- | --- | --- |
| 2 | serialized | 265 (280) | 0 | 1 | 0 |
| 2 | concurrent | 146 (152) | 68 (71) | 2 | 11 (17) |
| 5 | serialized | 262 (280) | 0 | 1 | 0 |
| 5 | concurrent | 205 (218) | 123 (131) | 5 | 7 (11) |
| 10 | serialized | 286 (298) | 0 | 1 | 0 |
| 10 | concurrent | 262 (267) | 156 (162) | 6 (7) | 2 (4) |

**Checks.**

- PASS — serialized runs where detected conflicts = oracle's expected conflicts: expected 15, observed 15
- PASS — oracle verdict mismatches (all runs): expected 0, observed 0
- PASS — lost updates (all runs): expected 0, observed 0
- PASS — version regressions (all runs): expected 0, observed 0
- PASS — duplicate deliveries (all runs): expected 0, observed 0
- PASS — final-state mismatches (all runs): expected 0, observed 0
- PASS — unsent rows left after draining (all runs): expected 0, observed 0
- PASS — record_conflicts rows vs distinct conflict ids answered (difference, all runs): expected 0, observed 0

