# Evaluation

This section is written to be lifted into a paper. Every number it refers to is
produced by `npm run bench` (see [bench/README.md](../bench/README.md)); the
results of a run are in `bench/results/<timestamp>/RESULTS.md`, and each
placeholder below names the table to paste in. Nothing in this section is a
measured value.

## Research questions

- **RQ1 — Cost.** How many requests, bytes and how much time does a first sync
  and a delta sync cost, and what would that mean on a 2G or 3G link?
- **RQ2 — Correctness under concurrency.** When several devices edit the same
  records offline and sync in arbitrary interleavings, is any submitted change
  lost, is any version reused or skipped, and does every device end with the
  server's state? Are exactly the true conflicts detected?
- **RQ3 — Clock independence.** Does a device whose clock is wrong by minutes or
  a day lose records, and how does that compare with a cursor taken from the
  device clock?
- **RQ4 — Pagination under ties.** Are records sharing one `updated_at`
  delivered exactly once across page boundaries?
- **RQ5 — Human resolution.** How quickly is a conflict visible to a supervisor,
  and how quickly does a decision reach both devices?
- **RQ6 — Offline shell.** How much must a device download once to open the app
  with no network?

## Experimental setup

**System under test.** The unmodified Setu server (`server/index.js`, Express on
Node.js) and MySQL, at the commit recorded in each run's environment table. The
server runs as a separate process on port 5100 against a dedicated database,
`setu_bench`, created for the run from the project's schema (all migrations
included) and seeded with the project's own seed code. Each experiment
repetition creates a fresh organisation with one area (village), the published
household-survey form and the accounts it needs, so no repetition sees another's
records, conflicts or cursors. One discarded sync of 500 records precedes the
first experiment to warm the JIT, the connection pool and MySQL's buffer pool.

**Hardware and software.** _[Environment table — copy "Environment" from
RESULTS.md: CPU, memory, OS, Node.js, MySQL version and durability settings,
library versions, commit.]_

**Clients.** Devices are simulated in Node.js (`bench/lib/device.js`). A
simulated device speaks the real HTTP protocol — sign-in, access-token refresh,
`POST /api/sync/push` carrying each record's base version,
`GET /api/sync/resolutions` and `GET /api/sync/pull` carrying the server-issued
cursor and scope key, keyset pagination — and takes every sync decision with the
application's own client modules, imported unchanged: the pull decision table,
the resolution classifier, cursor handling, visibility and push-queue rules,
payload comparison, and the form's payload builder. The surrounding
orchestration (push batching, page walking, cursor commit after the last page,
retry with jittered backoff, single-flight sync) cannot run outside a browser
because it uses IndexedDB, so it is reproduced function by function over an
in-memory store; batch size, page size, retry limits and timeouts are read from
the application's source at run time. Record and device identifiers, answers
and all workload choices come from a seeded pseudo-random generator.

**Workload data.** Records are household-survey answers built through the
client's own `toPayload()` and validated with `checkAnswers()`, as the capture
screen does: a household name, member count (1–12), children under five (0–3),
visit date, water source (five options) and optional free-text notes; the
generator's distribution is documented in `bench/lib/payloads.js` and the mean
payload size of each run is reported with E1.

**Network.** All traffic is on localhost. We therefore report two kinds of
number and label them: **measured** values (requests, bytes, wall-clock time on
localhost) and **modeled** transfer time on constrained links, computed from the
measured bytes and request counts as
`T = Σ_requests (RTT + 8 · bytes / bandwidth)` for 2G (50 kbps, 700 ms RTT) and
3G (400 kbps, 300 ms RTT). Requests are summed because the client never has two
in flight.

**Byte accounting.** Bytes are counted on the client's socket: request line,
headers and body in both directions (HTTP/1.1, no TLS). Before every run a
self-check reconstructs each HTTP message from what was sent and received and
requires the socket counts to match exactly. The server sends JSON uncompressed;
we additionally report a modeled size with every JSON body gzip-compressed
(zlib level 6) and headers unchanged, i.e. what a compressing reverse proxy
would send.

**Repetitions and statistics.** Every condition is repeated five times with
seeds derived from one base seed. We report the median and the 95th percentile
(nearest-rank; with five repetitions this is the maximum observed value).
Correctness counts (lost updates, misses, duplicates) are reported as totals over
all repetitions.

## Workloads and metrics

**E1 — Initial sync (RQ1).** Device A captures N ∈ {100, 1,000, 5,000, 10,000}
records offline and runs one sync (form refresh, push in batches, then the pull
every sync ends with). After the server's commit lag (1 s) has passed, device B —
a second worker of the same area that has never synced — runs one sync and
receives all N. Metrics: A's push-phase time, requests and bytes; the rows of
A's own records returned to A by the pull at the end of its sync ("echo", which
the own-write exclusion described below should reduce to zero); B's sync time,
requests and bytes; modeled 2G/3G time. Each run verifies that B holds every
record at the server's version.

_[Table E1a — measured on localhost]_

_[Table E1b — modeled transfer time]_

**E2 — Delta sync (RQ1).** Continuing each E1 run, A edits k ∈ {1, 5, 10} percent
of the records (one or two answers each) and syncs; B then syncs and receives
only the changes. The baseline is a fresh device of the same worker, with no
cursor, syncing the same state in full. Metric: bytes of the delta sync relative
to the full re-download (reduction = 1 − delta / full), plus requests and time.
A no-change sync (k = 0) is reported as the fixed cost of a sync.

_[Table E2a — delta vs full re-download]_

_[Table E2b — modeled transfer time]_

**E3 — Concurrency correctness (RQ2).** D ∈ {2, 5, 10} devices, each a different
field worker of one area, so every record is visible to and editable by all.
After a shared starting set of 30 records, a seeded generator runs 1,000
operations — edit 55%, sync 25%, create 15%, delete 5% by weight, on a uniformly
chosen device and, for edits and deletes, a uniformly chosen record that device
may edit at that moment. Devices are offline between their own syncs. Two
schedules: *serialized* (each sync completes before the next operation, so the
server sees pushes in log order) and *concurrent* (syncs are started without
waiting; devices sync simultaneously and continue editing while their own sync
is in flight). After the log every device drains and pulls past the commit lag.

Invariants, checked against the server's tables read directly from MySQL:
(i) **no lost update** — each record version is issued exactly once with no gap,
the server's copy is the write holding the highest version, and every push
answered *conflict* exists in `record_conflicts` with the same record, device,
base version, deletion flag and payload; (ii) **monotonic versions** — no
device's synced version decreases and no pull delivers an older version than one
already delivered; (iii) **no duplicates** — no device receives the same
(record, version) twice; (iv) **convergence** — every device holds every server
record at the server's version and content (for a record still locked by its
own open conflict, the server copy held beside it is compared).

Expected conflicts come from an independent reference model of the push rule
(`bench/lib/oracle.js`), written from the specification and importing no server
or client code. In serialized runs it predicts every verdict from the log order
alone, before reading the server's answer. In concurrent runs the processing
order is not chosen in advance; because each verdict depends only on the state
of its own record, and a record's states are totally ordered by version, the
model recovers each record's order from the versions the server reported and
re-decides every push in that order. A push that cannot be placed in a
consistent per-record history (for example, two writes issued the same version)
counts as a mismatch. We also report the concurrency actually reached (syncs
overlapping another device's sync, maximum simultaneous syncs, edits made while
a device's own push was in flight).

_[Table E3a — conflicts detected vs expected]_

_[Table E3b — invariants]_

_[Table E3c — concurrency reached]_

**E4 — Clock skew (RQ3).** A writer with a correct clock captures 25 and edits 5
records per round for 20 rounds, syncing each round with a 20–200 ms pause, while
two readers sync in loops (50–250 ms pauses). Both readers' clocks are offset by
the same amount, δ ∈ {−24 h, −10 min, 0, +10 min, +24 h}. One reader is Setu,
whose cursor is the server-issued timestamp. The other is a strawman identical
in every respect except its cursor: its own clock, read at the start of each
sync and moved back by the server's commit lag — the most favourable form of a
device-clock cursor, which with a correct clock behaves like the server cursor,
so that what it misses is due to skew alone. After the writer stops and the
commit lag passes, each reader syncs once more. Metrics: records not held at the
server's version (missed), rows delivered that the reader already held
(redundant), bytes received.

_[Table E4 — records missed by each cursor]_

**E5 — Same-millisecond ties (RQ4).** M ∈ {25, 250, 2,500} records are pushed
through the API, then one parameterised update sets all of them to a single
`updated_at`; the harness verifies that exactly one distinct value remains. (This
is the only write made outside the API: the push route timestamps each record
separately, so a large exact tie cannot be produced on demand.) A fresh device
then syncs at page sizes 7 (boundaries fall inside the tied group repeatedly),
100 (the app's page size) and 500 (the server's maximum). Metrics: duplicates
(deliveries minus distinct records) and missed records. For contrast, a
simulated pager that uses the last row's `updated_at` alone as the next lower
bound.

_[Table E5 — pulling rows that share one updated_at]_

**E6 — Supervisor resolution (RQ5).** Two workers hold the same k ∈ {1, 50}
records and both edit all of them offline; A syncs first, then B, whose every
push conflicts. A supervisor lists open conflicts and resolves each as
*kept_server*, *kept_client* or *merged*; both devices then sync every 250 ms
until both hold every record at the server's version. Metrics: push → conflict
filed (B's push request time; the conflict is committed before the response),
push → visible in the supervisor's queue, time to resolve all, resolve → both
devices converged, syncs and bytes to converge, and whether the server's final
copy is the one the decision asked for. Convergence is bounded below by the
server's 1 s commit lag, by design.

_[Table E6 — conflict filing, resolution and convergence]_

**E7 — App shell (RQ6).** A production build with the project's own Vite and
PWA configuration, five times. The precache list is read from the generated
service worker; each listed file is measured raw and gzip-compressed (modeled).
The service worker script and Workbox runtime, fetched at install but not
precached, are reported separately. We also check that repeated builds are
byte-identical.

_[Table E7a — precached app shell]_

_[Table E7b — precached files]_

## A design change the measurements prompted: own-write exclusion

The first full run showed that every write a device pushed came back to that
same device exactly once — in the pull that ends the sync, once the row was
older than the server's 1 s commit lag, or else in the next sync — and was
discarded on arrival, because the device already held that version. In a
village of D workers this echo is roughly 1/D of the record bytes each device
downloads, and in E1 the device that pushed 10,000 records re-downloaded almost
all of them.

The pull now leaves those rows out: the device sends its install id with each
record-pull request, and the server excludes rows whose current version was
written by that install (`records.device_id`). The rule is safe because an
install always holds the versions it wrote: its device id is stored beside its
records and is cleared only together with them. Versions written by a conflict
resolution carry a reserved id and are never excluded, so supervisors' decisions
still reach every device. Older clients that send no id receive exactly what
they did before. E3's invariants (no lost update, convergence, no duplicates)
were re-checked with the change in place.

We report the change as a paired comparison of two runs with the same seed:
one at the commit before the change and one with it, generated by
`node bench/compare.js <before> <after>`.

_[Table — before/after: E1 echo rows and bytes, pushing device's whole-sync bytes,
E6 convergence bytes; copy the relevant rows from COMPARE.md]_

## Threats to validity

**Internal validity.**

- *Simulated device.* Sync decisions are the application's own code, but the
  orchestration around them is a reproduction, and storage is an in-memory map
  rather than IndexedDB. Device-side times therefore exclude IndexedDB
  transaction costs and a phone's slower CPU; on-device processing time is not
  claimed. Bytes and request counts do not depend on this.
- *Request headers.* The simulated device sends only the headers the protocol
  needs (Host, Connection, Content-Type, Content-Length, Authorization). A
  browser adds more per request (User-Agent, Accept-*, client hints), and HTTP/2
  would compress repeated headers. Per-request overhead is therefore a lower
  bound for HTTP/1.1; the request counts reported let a reader add their own.
- *Timing nondeterminism.* Workloads are seeded, but the interleaving of
  concurrent requests (E3 concurrent, E4) depends on the scheduler. Correctness
  checks must hold for every interleaving and are reported as totals; the
  concurrency reached is reported with E3.
- *Fault injection in E5.* The tie is produced by rewriting `updated_at`
  directly, which no production path does; it is a worst case for keyset
  pagination, not a frequency claim.
- *Strawman design in E4.* The device-clock cursor is constructed for the
  comparison. It is given its most favourable form (earliest clock reading, lag
  compensated); other device-clock designs would miss at least as much under a
  fast clock.
- *Oracle independence.* The reference model in E3 is written by the same
  authors as the system. It imports no system code and is derived from the
  written specification, and it has its own unit tests, but a shared
  misreading of the specification would not be caught.
- *Warm caches.* A warm-up precedes the experiments and the database is small,
  so MySQL serves from its buffer pool; cold-cache behaviour is not measured.

**External validity.**

- *Localhost.* No real radio link was used. Modeled 2G/3G times ignore TCP and
  TLS connection setup, slow start, packet loss, retransmission, radio wake-up
  latency, asymmetric bandwidth and server processing time; they are
  first-order estimates from measured bytes and round trips.
- *One machine.* Server, database and clients share one machine and its CPU;
  results come from the hardware listed in the environment table.
- *Scale.* One organisation per repetition with one area of up to 10,000
  records, and at most ten devices. Larger areas change the pull query's plan
  (a filesort over the area/creator disjunction).
- *Payloads.* Answers are synthetic, from one built-in form with six fields;
  forms with photos or many fields would carry larger payloads, which scales
  bytes but not request counts.
- *Compression and protocol.* The server sends uncompressed JSON over HTTP/1.1;
  a deployment with a compressing reverse proxy or HTTP/2 would send fewer
  bytes. The gzip column models only body compression.

**Construct validity.**

- *Bytes* are HTTP-layer bytes (headers and bodies), not link-layer bytes.
- *p95 over five repetitions* is the maximum observed value, not a
  distributional estimate.
- *Convergence* in E6 is "both devices hold every record synced at the server's
  version and content", observed after each completed sync with a 250 ms
  cadence, so it is quantised by the cadence and bounded below by the server's
  commit lag.
- *Expected conflicts* in E3 are conflicts under the system's own rule (a stale
  base whose newer version was written by another device), not semantic
  disagreements between answers.

## Reproducing

```bash
npm install
npm run bench
```

MySQL must be running with the credentials in `server/.env`; port 5100 must be
free. The run creates and drops its own database and prints its total duration.
`--seed`, `--reps` and `--only` are described in
[bench/README.md](../bench/README.md).
