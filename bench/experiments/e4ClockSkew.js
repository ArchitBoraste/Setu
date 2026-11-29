import { setTimeout as sleep } from "node:timers/promises";
import { PULL_COMMIT_LAG_MS } from "../../server/sync/pullRules.js";
import { serverRecords } from "../lib/db.js";
import { assertCleanSync, traffic } from "../lib/measure.js";
import { FORM, editedPayload, householdPayload } from "../lib/payloads.js";
import { cell, kb, metric, total } from "../lib/report.js";

// E4 CLOCK SKEW.
//
// A writer device captures and edits records in rounds while two readers in the
// same village sync over and over, at the same time. Both readers' clocks are
// skewed by the same offset. One reader is the app: it stores the server's
// serverTime as its cursor. The other is a strawman that differs in exactly one
// line (SimDevice cursorMode "deviceClock"): it stores its own clock instead,
// read at the start of each sync and moved back by the server's commit lag.
// Everything else — the requests, the scope key, the pages, the decisions — is
// the app's.
//
// The lag adjustment is a deliberate gift to the strawman. Without it, its
// cursor would sit about one PULL_COMMIT_LAG_MS above the edge of the window
// the server actually served, and it would miss rows even with a perfect clock
// — a fault of combining it with this server, not of the clock, which is what
// E4 is about.
//
// After the writer stops and the commit lag has passed, each reader syncs once
// more, and is compared with the server.

const HOUR = 60 * 60 * 1000;
const OFFSETS = [
  { label: "−24 h", ms: -24 * HOUR },
  { label: "−10 min", ms: -10 * 60 * 1000 },
  { label: "0", ms: 0 },
  { label: "+10 min", ms: 10 * 60 * 1000 },
  { label: "+24 h", ms: 24 * HOUR },
];
const PER_ROUND_CREATES = 25;
const PER_ROUND_EDITS = 5;

function missedBy(device, truth) {
  let missed = 0;
  for (const [id, server] of truth) {
    const row = device.records.get(id);
    if (!row || row.syncedVersion !== server.version) missed += 1;
  }
  return missed;
}

function sum(summaries, key) {
  return summaries.reduce((acc, s) => acc + s[key], 0);
}

export async function runE4(ctx) {
  const rounds = ctx.quick ? 6 : 20;
  const runs = [];

  for (const offset of OFFSETS) {
    for (let rep = 1; rep <= ctx.reps; rep += 1) {
      ctx.log(`E4 offset ${offset.label} rep ${rep}/${ctx.reps}`);
      const rng = ctx.rng("E4", `offset=${offset.ms}`, `rep=${rep}`);
      const fx = await ctx.fixture(`E4 ${offset.label} r${rep}`, { workers: 3 });

      const writer = ctx.device({ name: "writer", rng: rng.fork("writer") });
      const setu = ctx.device({ name: "setu", rng: rng.fork("setu"), clockOffsetMs: offset.ms });
      const naive = ctx.device({
        name: "naive",
        rng: rng.fork("naive"),
        clockOffsetMs: offset.ms,
        cursorMode: "deviceClock",
        deviceClockLagMs: PULL_COMMIT_LAG_MS,
      });
      await writer.login(fx.workers[0].phone, fx.workers[0].password);
      await setu.login(fx.workers[1].phone, fx.workers[1].password);
      await naive.login(fx.workers[2].phone, fx.workers[2].password);

      let writerDone = false;
      const writeRng = rng.fork("writes");
      const writing = (async () => {
        try {
          for (let round = 0; round < rounds; round += 1) {
            for (let i = 0; i < PER_ROUND_CREATES; i += 1) {
              writer.createRecord({ formType: FORM.formType, formVersion: FORM.version, payload: householdPayload(writeRng) });
            }
            const existing = writer.editableRecords().sort((a, b) => (a.id < b.id ? -1 : 1));
            for (const row of writeRng.sample(existing, PER_ROUND_EDITS)) {
              writer.updateRecord(row.id, editedPayload(writeRng, row.payload));
            }
            assertCleanSync(await writer.sync(), "E4 writer");
            await sleep(writeRng.int(20, 200));
          }
        } finally {
          writerDone = true;
        }
      })();

      const reading = async (device, readRng) => {
        const summaries = [];
        while (!writerDone) {
          const summary = await device.sync();
          assertCleanSync(summary, `E4 ${device.name}`);
          summaries.push(summary);
          await sleep(readRng.int(50, 250));
        }
        return summaries;
      };

      const [, setuSyncs, naiveSyncs] = await Promise.all([
        writing,
        reading(setu, rng.fork("setu-cadence")),
        reading(naive, rng.fork("naive-cadence")),
      ]);

      await sleep(ctx.lagMs);
      const setuFinal = await setu.sync();
      const naiveFinal = await naive.sync();
      assertCleanSync(setuFinal, "E4 setu final");
      assertCleanSync(naiveFinal, "E4 naive final");
      setuSyncs.push(setuFinal);
      naiveSyncs.push(naiveFinal);

      const truth = await serverRecords(ctx.conn, fx.organizationId);
      const describe = (device, syncs) => {
        const t = traffic(syncs.flatMap((s) => s.exchanges));
        return {
          syncs: syncs.length,
          missed: missedBy(device, truth),
          rowsDelivered: sum(syncs, "pulled"),
          // Rows the server sent that this device already held at that version.
          redundantRows: sum(syncs, "skipped"),
          bytesDown: t.resBytes,
          bytesTotal: t.totalBytes,
          requests: t.requests,
          finalCursor: syncs[syncs.length - 1].window?.stored ?? null,
        };
      };

      const run = {
        offset: offset.label,
        offsetMs: offset.ms,
        rep,
        recordsOnServer: truth.size,
        writes: rounds * (PER_ROUND_CREATES + PER_ROUND_EDITS),
        setu: describe(setu, setuSyncs),
        naive: describe(naive, naiveSyncs),
      };
      runs.push(run);
      ctx.writeRaw("E4", `offset${offset.ms}-rep${rep}`, run);
      writer.close();
      setu.close();
      naive.close();
    }
  }

  return report(runs, rounds);
}

function report(runs, rounds) {
  const metrics = [];
  const rows = [];
  let setuMissedTotal = 0;
  for (const offset of OFFSETS) {
    const rs = runs.filter((r) => r.offsetMs === offset.ms);
    const c = `offset=${offset.label}`;
    const v = (fn) => rs.map(fn);
    metrics.push(
      metric(c, "records_on_server", "count", v((r) => r.recordsOnServer)),
      metric(c, "setu_missed", "count", v((r) => r.setu.missed)),
      metric(c, "naive_missed", "count", v((r) => r.naive.missed)),
      metric(c, "setu_rows_delivered", "count", v((r) => r.setu.rowsDelivered)),
      metric(c, "naive_rows_delivered", "count", v((r) => r.naive.rowsDelivered)),
      metric(c, "setu_redundant_rows", "count", v((r) => r.setu.redundantRows)),
      metric(c, "naive_redundant_rows", "count", v((r) => r.naive.redundantRows)),
      metric(c, "setu_bytes_down", "bytes", v((r) => r.setu.bytesDown)),
      metric(c, "naive_bytes_down", "bytes", v((r) => r.naive.bytesDown)),
      metric(c, "setu_syncs", "count", v((r) => r.setu.syncs)),
      metric(c, "naive_syncs", "count", v((r) => r.naive.syncs)),
    );
    rows.push([
      offset.label,
      cell(v((r) => r.recordsOnServer), 0),
      cell(v((r) => r.setu.missed), 0),
      cell(v((r) => r.naive.missed), 0),
      cell(v((r) => r.setu.syncs), 0),
      cell(v((r) => r.naive.syncs), 0),
      cell(v((r) => r.setu.redundantRows), 0),
      cell(v((r) => r.naive.redundantRows), 0),
      cell(v((r) => kb(r.setu.bytesDown)), 1),
      cell(v((r) => kb(r.naive.bytesDown)), 1),
    ]);
    setuMissedTotal += rs.reduce((acc, r) => acc + r.setu.missed, 0);
  }

  return {
    id: "E4",
    title: "Clock skew",
    method: [
      `A writer device (correct clock) runs ${rounds} rounds; each round captures ${PER_ROUND_CREATES} records, edits ${PER_ROUND_EDITS} existing ones, syncs, and pauses 20–200 ms (seeded). At the same time two reader devices in the same area sync in a loop with 50–250 ms pauses. Both readers' clocks are offset by the same amount. After the writer stops, the readers wait out the commit lag and sync once more.`,
      "The **Setu** reader is the app: its cursor is the server's serverTime, returned by the server and stored unparsed. The **naive** reader is a strawman for comparison only, identical except for what it stores as the cursor: its own clock, formatted like a server timestamp, read at the start of each sync and moved back by the server's commit lag (PULL_COMMIT_LAG_MS). Both choices favour it — a later reading, or no lag adjustment, can only put the cursor higher and skip more — so that with a correct clock it behaves like the server cursor and what it misses is due to the skew alone.",
      "**Missed** = records on the server that a reader does not hold at the server's current version after its final sync. With a fast clock the naive reader also keeps missing every record written until real time catches up with its clock; only records from this run are counted. **Redundant rows** = rows delivered that the reader already held at that version (wasted transfer).",
    ],
    tables: [
      {
        title: "E4 — records missed by each cursor",
        columns: [
          "device clock offset",
          "records on server",
          "Setu: missed",
          "naive: missed",
          "Setu: syncs",
          "naive: syncs",
          "Setu: redundant rows",
          "naive: redundant rows",
          "Setu: down (kB)",
          "naive: down (kB)",
        ],
        rows,
        notes: [`Setu misses, total over every offset and repetition: ${total([setuMissedTotal])}.`],
      },
    ],
    metrics,
    checks: [{ name: "records missed by the Setu (server-cursor) reader, all offsets and repetitions", expected: 0, observed: setuMissedTotal }],
  };
}
