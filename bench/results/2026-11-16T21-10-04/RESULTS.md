# Setu sync measurements — 2026-11-16T15:40:04.790Z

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
| OS | Windows_NT 10.0.26200 — Windows 11 Home Single Language (x64) |
| Time zone (Node / MySQL) | Asia/Calcutta / SYSTEM (system: India Standard Time) |
| Node.js | v24.16.0 |
| MySQL | 9.3.0 (MySQL Community Server - GPL) |
| MySQL durability | innodb_flush_log_at_trx_commit=1, sync_binlog=1, binary log on, buffer pool 128 MiB, REPEATABLE-READ |
| Express / mysql2 | 4.22.2 / 3.23.3 |
| Vite / vite-plugin-pwa / Dexie | 8.2.1 / 1.3.0 / 4.4.5 |
| Code under test | main@01bb588d063d90a11eaefb5cbb63360638392fd9 (client/ and server/ unmodified) |
| Server | server/index.js, unmodified, NODE_ENV=production, port 5100, database setu_bench, access token TTL 15m |
| Client constants (read from the app's source) | PUSH_BATCH_SIZE=50, PULL_PAGE_SIZE=100, MAX_PUSH_ATTEMPTS=4, BASE_BACKOFF_MS=1000, MAX_BACKOFF_MS=30000, PUSH_PATH=/api/sync/push, PULL_PATH=/api/sync/pull, RESOLUTIONS_PATH=/api/sync/resolutions, REQUEST_TIMEOUT_MS=15000, REFRESH_PATH=/api/auth/refresh |
| Server PULL_COMMIT_LAG_MS / reader wait after last write | 1000 ms / 1300 ms |
| Warm-up | one discarded sync of 500 records (push and pull) before the first experiment |
| Seed / repetitions | "setu-bench-v1" / 5 |
| Started / finished | 2026-11-16T15:40:04.790Z / 2026-11-16T16:14:22.677Z |
| Wall-clock duration of the whole run | 34.3 min |

## Harness self-check

- PASS — server connected to setu_bench (its /api/db-health lists the bench marker table): verified before the first write
- PASS — expired/invalid access token: 401, one refresh (token rotated), request retried and succeeded
- PASS — a record captured on one device arrives on another at the same version
- PASS — socket byte counts equal the rebuilt HTTP messages, both directions: 14 exchanges compared, 0 differed
- Server log: 0 line(s) matching `[error]`, `[sync/push]` or `[unhandledRejection]` (expected 0).

## E1 — Initial sync

**Method.**

Device A (a field worker) captures N household_survey records offline, then runs one sync: GET /api/forms, the push in batches of the app's PUSH_BATCH_SIZE, then the pull every sync ends with. After waiting out the server's commit lag, device B (a second worker in the same area, empty, never synced) runs one sync and receives all N.

Payloads are generated through the client's own toPayload()/checkAnswers() (bench/lib/payloads.js); mean payload JSON size over all runs was 173 (175) bytes (median (p95) of per-run means).

"Push phase" counts only the POST /api/sync/push requests. "Echo" is the pull at the end of A's own sync: once A's pushed records are older than the server's 1 s commit lag they come back to A in that pull and are skipped on arrival; how many do depends on how long the push took. B's columns are its whole sync (forms, resolutions, pull pages).

Every run checks that B ends holding every server record at the server's version and content.

**E1a — measured on localhost**

| N (records) | A push phase time (ms) | A push requests | A push up (kB) | A push down (kB) | A echo rows | A echo traffic (kB) | B sync time (ms) | B requests | B up (kB) | B down (kB) | B total, bodies gzipped (kB, modeled) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 200 (273) | 2 | 37.1 (37.3) | 19.8 | 0 | 2.0 | 11 (12) | 3 | 1.2 | 66.5 (66.8) | 8.8 |
| 1,000 | 2,433 (2,945) | 20 | 369.9 (370.4) | 197.7 | 585 (645) | 382.9 (422.3) | 63 (78) | 12 | 5.8 | 649.4 (649.9) | 69.4 |
| 5,000 | 23,826 (42,769) | 100 | 1,848.7 (1,848.9) | 988.3 | 4,790 (4,882) | 3,126.8 (3,180.8) | 413 (443) | 52 | 26.5 | 3,239.5 (3,239.7) | 338.1 (338.6) |
| 10,000 | 38,872 (39,650) | 200 | 3,693.4 (3,698.1) | 1,976.6 | 9,714 (9,733) | 6,343.0 (6,347.8) | 1,518 (5,643) | 102 | 52.3 | 6,473.2 (6,478.0) | 671.2 (671.6) |

**E1b — modeled transfer time from measured bytes and requests**

| N (records) | A push, 2G (s) | B sync, 2G (s) | A push, 3G (s) | B sync, 3G (s) |
| --- | --- | --- | --- | --- |
| 100 | 10.5 | 12.9 (13.0) | 1.7 | 2.3 |
| 1,000 | 104.8 (104.9) | 113.2 (113.3) | 17.4 | 16.7 |
| 5,000 | 523.9 | 559.0 | 86.7 | 80.9 |
| 10,000 | 1,047.2 (1,048.0) | 1,115.5 (1,116.2) | 173.4 (173.5) | 161.1 (161.2) |

**Checks.**

- PASS — B holds every server record at the server's version (missing + stale + extra, all runs): expected 0, observed 0

## E2 — Delta sync

**Method.**

Continues from each E1 run. Device A edits k% of the N records (one or two answers each, records chosen with the seeded generator) and syncs; after the commit lag, device B syncs. Steps run in the order 0%, 1%, 5%, 10% on the same records, so each delta is measured from B's cursor after the previous step.

The baseline is a fresh phone signed in as the same worker (no cursor, as after a reinstall), which syncs the same server state whole. Both columns are a complete sync: forms, resolutions feed and record pages, request and response bytes including headers.

Reduction = 1 − (delta sync bytes ÷ full re-download bytes). The 0% row is the fixed cost of a sync that finds nothing new; it was not one of the requested conditions and is shown for context.

Every run checks that both B and the fresh phone end holding every server record at the server's version.

**E2a — delta vs full re-download, measured on localhost**

| N (records) | changed (%) | changed records | delta requests | delta bytes (kB) | full requests | full bytes (kB) | bytes saved vs full (%) | delta sync time (ms) | full sync time (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 0 (no change) | 0 | 3 | 3.7 | 3 | 67.7 (68.0) | 94.51 (94.53) | 8 (12) | 9 (12) |
| 100 | 1 | 1 | 3 | 4.3 (4.4) | 3 | 67.6 (68.0) | 93.61 (93.65) | 11 (13) | 9 (22) |
| 100 | 5 | 5 | 3 | 6.9 (7.0) | 3 | 67.6 (68.0) | 89.85 (89.88) | 11 (13) | 12 (13) |
| 100 | 10 | 10 | 3 | 10.1 (10.3) | 3 | 67.6 (68.0) | 85.08 (85.26) | 7 (11) | 11 (38) |
| 1,000 | 0 (no change) | 0 | 3 | 3.7 | 12 | 655.3 (655.7) | 99.43 | 13 (14) | 56 (74) |
| 1,000 | 1 | 10 | 3 | 10.2 (10.3) | 12 | 655.2 (655.7) | 98.45 (98.47) | 10 (16) | 51 (87) |
| 1,000 | 5 | 50 | 3 | 35.7 (36.1) | 12 | 655.0 (655.5) | 94.56 (94.62) | 10 (16) | 43 (79) |
| 1,000 | 10 | 100 | 3 | 67.9 (68.9) | 12 | 655.0 (656.4) | 89.63 (89.65) | 10 (17) | 49 (97) |
| 5,000 | 0 (no change) | 0 | 3 | 3.7 | 52 | 3,266.0 (3,266.1) | 99.89 | 15 (17) | 449 (541) |
| 5,000 | 1 | 50 | 3 | 35.8 (36.1) | 52 | 3,265.8 (3,266.1) | 98.90 (98.91) | 15 (23) | 409 (598) |
| 5,000 | 5 | 250 | 5 | 166.4 (167.0) | 52 | 3,265.8 (3,265.9) | 94.90 (94.91) | 33 (38) | 411 (979) |
| 5,000 | 10 | 500 | 7 | 329.5 (329.7) | 52 | 3,266.1 (3,266.9) | 89.91 (89.92) | 54 (60) | 397 (503) |
| 10,000 | 0 (no change) | 0 | 3 | 3.7 | 102 | 6,525.5 (6,530.3) | 99.94 | 18 (21) | 1,476 (5,605) |
| 10,000 | 1 | 100 | 3 | 67.7 (68.3) | 102 | 6,526.0 (6,530.7) | 98.96 (98.97) | 23 (24) | 3,848 (9,045) |
| 10,000 | 5 | 500 | 7 | 329.4 (330.7) | 102 | 6,526.7 (6,531.1) | 94.95 (94.96) | 51 (60) | 7,526 (13,169) |
| 10,000 | 10 | 1,000 | 12 | 657.7 (658.3) | 102 | 6,527.5 (6,533.0) | 89.92 (89.97) | 97 (139) | 8,939 (13,947) |

**E2b — modeled transfer time**

| N (records) | changed (%) | delta, 2G (s) | full, 2G (s) | delta, 3G (s) | full, 3G (s) |
| --- | --- | --- | --- | --- | --- |
| 100 | 0 (no change) | 2.7 | 12.9 (13.0) | 1.0 | 2.3 |
| 100 | 1 | 2.8 | 12.9 (13.0) | 1.0 | 2.3 |
| 100 | 5 | 3.2 | 12.9 (13.0) | 1.0 | 2.3 |
| 100 | 10 | 3.7 | 12.9 (13.0) | 1.1 | 2.3 |
| 1,000 | 0 (no change) | 2.7 | 113.2 (113.3) | 1.0 | 16.7 |
| 1,000 | 1 | 3.7 | 113.2 (113.3) | 1.1 | 16.7 |
| 1,000 | 5 | 7.8 (7.9) | 113.2 (113.3) | 1.6 | 16.7 |
| 1,000 | 10 | 13.0 (13.1) | 113.2 (113.4) | 2.3 | 16.7 |
| 5,000 | 0 (no change) | 2.7 | 559.0 | 1.0 | 80.9 |
| 5,000 | 1 | 7.8 (7.9) | 558.9 (559.0) | 1.6 | 80.9 |
| 5,000 | 5 | 30.1 (30.2) | 558.9 | 4.8 | 80.9 |
| 5,000 | 10 | 57.6 | 559.0 (559.1) | 8.7 | 80.9 |
| 10,000 | 0 (no change) | 2.7 | 1,115.5 (1,116.2) | 1.0 | 161.1 (161.2) |
| 10,000 | 1 | 12.9 (13.0) | 1,115.6 (1,116.3) | 2.3 | 161.1 (161.2) |
| 10,000 | 5 | 57.6 (57.8) | 1,115.7 (1,116.4) | 8.7 | 161.1 (161.2) |
| 10,000 | 10 | 113.6 (113.7) | 1,115.8 (1,116.7) | 16.8 | 161.2 (161.3) |

**Checks.**

- PASS — after each step, B and the fresh phone match the server (missing + stale + extra, all runs): expected 0, observed 0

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
| 2 | serialized | 745 (751) | 672 (680) | 73 (78) | 73 (78) | 0 |
| 2 | concurrent | 751 (780) | 678 (697) | 74 (90) | 74 (90) | 0 |
| 5 | serialized | 752 (775) | 525 (562) | 224 (244) | 224 (244) | 0 |
| 5 | concurrent | 739 (755) | 517 (544) | 221 (237) | 221 (237) | 0 |
| 10 | serialized | 753 (761) | 453 (474) | 301 (315) | 301 (315) | 0 |
| 10 | concurrent | 736 (765) | 435 (443) | 303 (322) | 303 (322) | 0 |

**E3b — invariants (totals over all repetitions; every column but the last must be 0)**

| devices | schedule | lost updates | version regressions | duplicate deliveries | final-state mismatches | unsent rows left | rows still locked by an open conflict (per run) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2 | serialized | 0 | 0 | 0 | 0 | 0 | 73 (78) |
| 2 | concurrent | 0 | 0 | 0 | 0 | 0 | 74 (90) |
| 5 | serialized | 0 | 0 | 0 | 0 | 0 | 224 (244) |
| 5 | concurrent | 0 | 0 | 0 | 0 | 0 | 221 (237) |
| 10 | serialized | 0 | 0 | 0 | 0 | 0 | 301 (315) |
| 10 | concurrent | 0 | 0 | 0 | 0 | 0 | 303 (322) |

**E3c — concurrency reached**

| devices | schedule | syncs run | syncs started while another device was syncing | max simultaneous syncs | edits made while the device's own push was in flight |
| --- | --- | --- | --- | --- | --- |
| 2 | serialized | 265 (280) | 0 | 1 | 0 |
| 2 | concurrent | 135 (144) | 68 (74) | 2 | 16 (18) |
| 5 | serialized | 262 (280) | 0 | 1 | 0 |
| 5 | concurrent | 205 (209) | 125 (138) | 5 | 7 (8) |
| 10 | serialized | 286 (298) | 0 | 1 | 0 |
| 10 | concurrent | 258 (260) | 165 (168) | 6 (7) | 2 (4) |

**Checks.**

- PASS — serialized runs where detected conflicts = oracle's expected conflicts: expected 15, observed 15
- PASS — oracle verdict mismatches (all runs): expected 0, observed 0
- PASS — lost updates (all runs): expected 0, observed 0
- PASS — version regressions (all runs): expected 0, observed 0
- PASS — duplicate deliveries (all runs): expected 0, observed 0
- PASS — final-state mismatches (all runs): expected 0, observed 0
- PASS — unsent rows left after draining (all runs): expected 0, observed 0
- PASS — record_conflicts rows vs distinct conflict ids answered (difference, all runs): expected 0, observed 0

## E4 — Clock skew

**Method.**

A writer device (correct clock) runs 20 rounds; each round captures 25 records, edits 5 existing ones, syncs, and pauses 20–200 ms (seeded). At the same time two reader devices in the same area sync in a loop with 50–250 ms pauses. Both readers' clocks are offset by the same amount. After the writer stops, the readers wait out the commit lag and sync once more.

The **Setu** reader is the app: its cursor is the server's serverTime, returned by the server and stored unparsed. The **naive** reader is a strawman for comparison only, identical except for what it stores as the cursor: its own clock, formatted like a server timestamp, read at the start of each sync and moved back by the server's commit lag (PULL_COMMIT_LAG_MS). Both choices favour it — a later reading, or no lag adjustment, can only put the cursor higher and skip more — so that with a correct clock it behaves like the server cursor and what it misses is due to the skew alone.

**Missed** = records on the server that a reader does not hold at the server's current version after its final sync. With a fast clock the naive reader also keeps missing every record written until real time catches up with its clock; only records from this run are counted. **Redundant rows** = rows delivered that the reader already held at that version (wasted transfer).

**E4 — records missed by each cursor**

| device clock offset | records on server | Setu: missed | naive: missed | Setu: syncs | naive: syncs | Setu: redundant rows | naive: redundant rows | Setu: down (kB) | naive: down (kB) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| −24 h | 500 | 0 | 0 | 35 (37) | 34 (36) | 0 | 5,345 (5,578) | 429.9 (435.3) | 3,895.3 (4,029.3) |
| −10 min | 500 | 0 | 0 | 33 (35) | 31 (35) | 0 | 4,866 (5,147) | 430.3 (434.6) | 3,568.6 (3,761.9) |
| 0 | 500 | 0 | 0 | 33 (34) | 34 (37) | 0 | 16 (19) | 424.9 (430.4) | 438.3 (448.1) |
| +10 min | 500 | 0 | 500 | 34 (36) | 33 (37) | 0 | 0 | 422.8 (437.2) | 77.6 (87.0) |
| +24 h | 500 | 0 | 500 | 35 | 34 (36) | 0 | 0 | 430.6 (430.9) | 79.9 (84.6) |

_Setu misses, total over every offset and repetition: 0._

**Checks.**

- PASS — records missed by the Setu (server-cursor) reader, all offsets and repetitions: expected 0, observed 0

## E5 — Same-millisecond ties

**Method.**

A writer pushes M records through the API; then one parameterised UPDATE sets every one of them to the same updated_at (the database clock minus 5 s), and the bench verifies that exactly one distinct value remains. This is the only write the bench makes behind the server: it is a controlled fault, because the push route stamps each record separately and a large exact tie cannot be produced on demand through the API.

A fresh device signed in as a second worker of the same area then runs a normal sync, once per page size: 7 (so that page boundaries fall inside the tied group again and again), 100 (the app's PULL_PAGE_SIZE) and 500 (the server's maximum). Duplicates = deliveries − distinct records delivered; missed = records on the server never delivered.

For contrast, a naive pager (simulated, for comparison only) uses the same endpoint but sends the last row's updated_at as the next page's lower bound and omits the id half of the keyset.

Duplicates and missed are totals over all repetitions.

**E5 — pulling a group of rows that share one updated_at**

| tied rows | pager | page size | pages | rows delivered | duplicates (total) | missed (total) |
| --- | --- | --- | --- | --- | --- | --- |
| 25 | Setu keyset (updated_at, id) | 7 | 4 | 25 | 0 | 0 |
| 25 | Setu keyset (updated_at, id) | 100 | 1 | 25 | 0 | 0 |
| 25 | Setu keyset (updated_at, id) | 500 | 1 | 25 | 0 | 0 |
| 25 | naive: updated_at only (simulated) | 100 | 1 | 25 | 0 | 0 |
| 250 | Setu keyset (updated_at, id) | 7 | 36 | 250 | 0 | 0 |
| 250 | Setu keyset (updated_at, id) | 100 | 3 | 250 | 0 | 0 |
| 250 | Setu keyset (updated_at, id) | 500 | 1 | 250 | 0 | 0 |
| 250 | naive: updated_at only (simulated) | 100 | 2 | 100 | 0 | 750 |
| 2,500 | Setu keyset (updated_at, id) | 7 | 358 | 2,500 | 0 | 0 |
| 2,500 | Setu keyset (updated_at, id) | 100 | 25 | 2,500 | 0 | 0 |
| 2,500 | Setu keyset (updated_at, id) | 500 | 5 | 2,500 | 0 | 0 |
| 2,500 | naive: updated_at only (simulated) | 100 | 2 | 100 | 0 | 12,000 |

**Checks.**

- PASS — duplicates delivered by the Setu keyset, all sizes and page sizes: expected 0, observed 0
- PASS — rows missed by the Setu keyset, all sizes and page sizes: expected 0, observed 0

## E6 — Supervisor resolution

**Method.**

Worker A captures k records and worker B pulls them. Both edit every record offline; A syncs first (accepted, version 2), then B (every record conflicts). Straight after B's push the supervisor lists open conflicts (GET /api/conflicts) until all k appear, then resolves each one (POST /api/conflicts/:id/resolve) with the given decision. For `merged` the supervisor sends the server's copy with the worker's household name and notes.

Then both devices sync concurrently, each pausing 250 ms between syncs, until both hold every record synced at the server's version and content. **push → filed** is B's push request time (the conflict row is committed before the response). **push → visible** runs from the start of B's push until the supervisor's queue lists every conflict. **resolve → converged** runs from the last resolve response until the devices match the server; it cannot be shorter than the server's commit lag (PULL_COMMIT_LAG_MS = 1000 ms, read from server/sync/pullRules.js), because a resolution enters a pull window only once it is that old, plus up to one 250 ms pause.

**Wrong outcome** counts records whose server copy after resolution is not the one the decision asked for (version and content). Notices are the rows carrying a resolution notice for the worker afterwards: in the app, B is told when its copy was discarded (kept_server, merged) and A when its accepted version was replaced (kept_client, merged).

**E6 — conflict filing, resolution and convergence (localhost)**

| conflicting records | decision | push → filed (ms) | push → visible to supervisor (ms) | resolve all (ms) | resolve → both devices converged (ms) | syncs to converge (both devices) | convergence traffic (kB) | notices on A | notices on B | wrong outcome (total) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | kept_server | 9.7 (17.7) | 15.1 (24.7) | 11.4 (13.3) | 1,121 (1,132) | 10 | 40.9 (41.2) | 0 | 1 | 0 |
| 1 | kept_client | 9.5 (11.3) | 14.7 (16.4) | 13.6 (14.8) | 1,116 (1,118) | 10 | 41.6 (42.1) | 1 | 1 | 0 |
| 1 | merged | 9.5 (9.8) | 13.9 (15.1) | 11.8 (12.5) | 1,130 (1,137) | 10 | 41.4 (41.9) | 1 | 1 | 0 |
| 50 | kept_server | 263.4 (272.9) | 270.1 (282.0) | 457.8 (516.8) | 1,121 (1,126) | 10 | 227.7 (229.6) | 0 | 50 | 0 |
| 50 | kept_client | 235.8 (260.0) | 246.5 (270.9) | 464.8 (565.7) | 1,124 (1,138) | 10 | 252.6 (253.8) | 50 | 50 | 0 |
| 50 | merged | 243.5 (256.6) | 255.8 (268.7) | 473.5 (550.7) | 1,123 (1,135) | 10 | 252.0 (255.7) | 50 | 50 | 0 |

**Checks.**

- PASS — records whose resolved server copy is not the decision taken (all runs): expected 0, observed 0

## E7 — App shell

**Method.**

A production build (`vite build` with the project's own vite.config.js and vite-plugin-pwa, into a temporary directory) is made once per repetition. The precache list is read from the generated service worker, and every listed file is measured on disk, raw and gzip-compressed (zlib level 6, modeled). This is what a phone downloads once, online, so that the app opens offline afterwards.

The service worker script and the Workbox runtime it loads are fetched at install as well but are not in their own precache list; they are reported separately. Build time is wall-clock and depends on the machine's disk cache.

Builds identical across repetitions (same files, byte for byte): yes.

**E7a — precached app shell**

| precached files | precache raw (kB) | precache gzip (kB, modeled) | + sw.js and Workbox runtime raw (kB) | + sw.js and Workbox runtime gzip (kB, modeled) | build time (ms) |
| --- | --- | --- | --- | --- | --- |
| 9 | 445.1 | 145.8 | 17.0 | 6.2 | 4,235 (7,091) |

**E7b — precached files (first build)**

| file | raw (kB) | gzip (kB, modeled) |
| --- | --- | --- |
| assets/index-[hash].js | 424.26 | 132.48 |
| assets/workbox-window.prod.es5-[hash].js | 5.65 | 2.20 |
| pwa-512x512.png | 5.36 | 4.33 |
| maskable-icon-512x512.png | 3.79 | 2.41 |
| pwa-192x192.png | 1.87 | 1.77 |
| assets/index-[hash].css | 1.79 | 0.81 |
| apple-touch-icon.png | 1.21 | 1.07 |
| index.html | 0.74 | 0.42 |
| manifest.webmanifest | 0.47 | 0.25 |

**Checks.**

- PASS — builds byte-identical across repetitions: expected yes, observed yes

