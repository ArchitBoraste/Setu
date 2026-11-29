import { setTimeout as sleep } from "node:timers/promises";
import { samePayload } from "../../client/src/lib/payload.js";
import { serverRecords } from "../lib/db.js";
import { assertCleanSync, phase, publicExchange, traffic } from "../lib/measure.js";
import { FORM, editedPayload, householdPayload } from "../lib/payloads.js";
import { cell, kb, metric } from "../lib/report.js";

// E1 INITIAL SYNC and E2 DELTA SYNC.
//
// E1: device A captures N households offline, then syncs (its push, and the
// pull every sync ends with). Device B, a second worker in the same village,
// then syncs from nothing and receives all N.
//
// E2 continues from E1's state: A edits k% of the records and syncs; B syncs
// again and receives only the changes. To compare against "re-download
// everything", a fresh phone signed in as B — no cursor, as after a reinstall —
// syncs the same state from scratch.

const SIZES_FULL = [100, 1000, 5000, 10000];
const SIZES_QUICK = [100, 500];
// 0% is not one of the requested conditions; it is reported beside them as the
// fixed cost of a sync that finds nothing new.
const CHANGE_PERCENTS = [0, 1, 5, 10];

function syncTraffic(summary) {
  return traffic(summary.exchanges);
}

/** How many of the server's records this device holds at the server's version and content. */
function divergence(device, truth) {
  let missing = 0;
  let stale = 0;
  for (const [id, server] of truth) {
    const row = device.records.get(id);
    if (!row) missing += 1;
    else if (row.syncedVersion !== server.version || !samePayload(row.payload, server.payload)) stale += 1;
  }
  return { missing, stale, extra: [...device.records.keys()].filter((id) => !truth.has(id)).length };
}

export async function runE1E2(ctx) {
  const sizes = ctx.quick ? SIZES_QUICK : SIZES_FULL;
  const e1Runs = [];
  const e2Runs = [];

  for (const n of sizes) {
    for (let rep = 1; rep <= ctx.reps; rep += 1) {
      ctx.log(`E1/E2 N=${n} rep ${rep}/${ctx.reps}`);
      const rng = ctx.rng("E1", `N=${n}`, `rep=${rep}`);
      const fx = await ctx.fixture(`E1 N${n} r${rep}`, { workers: 2 });
      const a = ctx.device({ name: "A", rng: rng.fork("device-A") });
      const b = ctx.device({ name: "B", rng: rng.fork("device-B") });
      await a.login(fx.workers[0].phone, fx.workers[0].password);
      await b.login(fx.workers[1].phone, fx.workers[1].password);

      // ---- E1: capture N offline, then A syncs ----
      const payloadRng = rng.fork("payloads");
      let payloadBytes = 0;
      for (let i = 0; i < n; i += 1) {
        const payload = householdPayload(payloadRng);
        payloadBytes += Buffer.byteLength(JSON.stringify(payload));
        a.createRecord({ formType: FORM.formType, formVersion: FORM.version, payload });
      }
      const aSync = await a.sync();
      assertCleanSync(aSync, `E1 N=${n} A`);
      if (aSync.accepted !== n) throw new Error(`E1 N=${n}: ${aSync.accepted} of ${n} accepted`);

      await sleep(ctx.lagMs);
      const bSync = await b.sync();
      assertCleanSync(bSync, `E1 N=${n} B`);

      const truth = await serverRecords(ctx.conn, fx.organizationId);
      const bState = divergence(b, truth);

      const pushPhase = traffic(phase(aSync.exchanges, "push"));
      const echo = traffic(phase(aSync.exchanges, "resolutions", "pull"));
      const e1 = {
        n,
        rep,
        meanPayloadBytes: payloadBytes / n,
        pusher: {
          syncMs: aSync.ms,
          pushPhaseMs: phase(aSync.exchanges, "push").reduce((sum, x) => sum + x.ms, 0),
          accepted: aSync.accepted,
          whole: syncTraffic(aSync),
          push: pushPhase,
          // The pull every sync ends with. Before the pull left out a device's
          // own writes, A's records came back in it once they were older than
          // the server's commit lag — skipped on arrival, paid for in bytes.
          // Kept as a column so the absence of that echo is measured, not assumed.
          echoPull: echo,
          echoRows: aSync.pulled,
        },
        puller: {
          syncMs: bSync.ms,
          received: bSync.received,
          pages: bSync.pullPages,
          whole: syncTraffic(bSync),
        },
        correctness: bState,
        exchanges: { pusher: aSync.exchanges.map(publicExchange), puller: bSync.exchanges.map(publicExchange) },
      };
      e1Runs.push(e1);
      ctx.writeRaw("E1", `N${n}-rep${rep}`, e1);

      // ---- E2: change k% from A; B pulls the delta ----
      const editRng = rng.fork("edits");
      for (const percent of CHANGE_PERCENTS) {
        const count = Math.round((n * percent) / 100);
        const candidates = a.editableRecords().sort((x, y) => (x.id < y.id ? -1 : 1));
        const chosen = editRng.sample(candidates, count);
        for (const row of chosen) a.updateRecord(row.id, editedPayload(editRng, row.payload));

        const aEdit = await a.sync();
        assertCleanSync(aEdit, `E2 N=${n} k=${percent}% A`);
        if (aEdit.accepted !== count) throw new Error(`E2: ${aEdit.accepted} of ${count} edits accepted`);

        await sleep(ctx.lagMs);
        const delta = await b.sync();
        assertCleanSync(delta, `E2 N=${n} k=${percent}% B`);

        // The comparison: the same state, fetched whole by a phone with no cursor.
        const fresh = ctx.device({ name: "B-fresh", rng: rng.fork(`fresh-${percent}`) });
        await fresh.login(fx.workers[1].phone, fx.workers[1].password);
        const full = await fresh.sync();
        assertCleanSync(full, `E2 N=${n} k=${percent}% full`);

        const truthNow = await serverRecords(ctx.conn, fx.organizationId);
        const e2 = {
          n,
          rep,
          percent,
          changed: count,
          delta: {
            syncMs: delta.ms,
            rowsPulled: delta.pulled,
            rowsApplied: delta.applied,
            whole: syncTraffic(delta),
          },
          full: {
            syncMs: full.ms,
            rowsPulled: full.pulled,
            whole: syncTraffic(full),
          },
          correctness: { delta: divergence(b, truthNow), full: divergence(fresh, truthNow) },
          exchanges: { delta: delta.exchanges.map(publicExchange), full: full.exchanges.map(publicExchange) },
        };
        e2Runs.push(e2);
        ctx.writeRaw("E2", `N${n}-k${percent}-rep${rep}`, e2);
        fresh.close();
      }

      a.close();
      b.close();
    }
  }

  return [reportE1(e1Runs, sizes, ctx), reportE2(e2Runs, sizes, ctx)];
}

function byN(runs, n) {
  return runs.filter((run) => run.n === n);
}

function reportE1(runs, sizes) {
  const metrics = [];
  const measured = [];
  const modeled = [];
  let correctnessProblems = 0;

  for (const n of sizes) {
    const rs = byN(runs, n);
    const c = `N=${n}`;
    const v = (fn) => rs.map(fn);
    metrics.push(
      metric(c, "pusher_sync_time", "ms", v((r) => r.pusher.syncMs)),
      metric(c, "push_phase_time", "ms", v((r) => r.pusher.pushPhaseMs)),
      metric(c, "push_phase_requests", "count", v((r) => r.pusher.push.requests)),
      metric(c, "push_phase_bytes_up", "bytes", v((r) => r.pusher.push.reqBytes)),
      metric(c, "push_phase_bytes_down", "bytes", v((r) => r.pusher.push.resBytes)),
      metric(c, "pusher_whole_sync_requests", "count", v((r) => r.pusher.whole.requests)),
      metric(c, "pusher_whole_sync_bytes", "bytes", v((r) => r.pusher.whole.totalBytes)),
      metric(c, "pusher_echo_rows", "count", v((r) => r.pusher.echoRows)),
      metric(c, "pusher_echo_bytes", "bytes", v((r) => r.pusher.echoPull.totalBytes)),
      metric(c, "puller_sync_time", "ms", v((r) => r.puller.syncMs)),
      metric(c, "puller_requests", "count", v((r) => r.puller.whole.requests)),
      metric(c, "puller_bytes_up", "bytes", v((r) => r.puller.whole.reqBytes)),
      metric(c, "puller_bytes_down", "bytes", v((r) => r.puller.whole.resBytes)),
      metric(c, "puller_bytes_gzip_bodies_modeled", "bytes", v((r) => r.puller.whole.totalBytesGzipBodies)),
      metric(c, "mean_payload", "bytes", v((r) => r.meanPayloadBytes)),
      metric(c, "push_phase_modeled_2g", "s", v((r) => r.pusher.push.modeledSeconds["2g"])),
      metric(c, "push_phase_modeled_3g", "s", v((r) => r.pusher.push.modeledSeconds["3g"])),
      metric(c, "puller_modeled_2g", "s", v((r) => r.puller.whole.modeledSeconds["2g"])),
      metric(c, "puller_modeled_3g", "s", v((r) => r.puller.whole.modeledSeconds["3g"])),
    );

    measured.push([
      n.toLocaleString("en-US"),
      cell(v((r) => r.pusher.pushPhaseMs), 0),
      cell(v((r) => r.pusher.push.requests), 0),
      cell(v((r) => kb(r.pusher.push.reqBytes)), 1),
      cell(v((r) => kb(r.pusher.push.resBytes)), 1),
      cell(v((r) => r.pusher.echoRows), 0),
      cell(v((r) => kb(r.pusher.echoPull.totalBytes)), 1),
      cell(v((r) => r.puller.syncMs), 0),
      cell(v((r) => r.puller.whole.requests), 0),
      cell(v((r) => kb(r.puller.whole.reqBytes)), 1),
      cell(v((r) => kb(r.puller.whole.resBytes)), 1),
      cell(v((r) => kb(r.puller.whole.totalBytesGzipBodies)), 1),
    ]);
    modeled.push([
      n.toLocaleString("en-US"),
      cell(v((r) => r.pusher.push.modeledSeconds["2g"]), 1),
      cell(v((r) => r.puller.whole.modeledSeconds["2g"]), 1),
      cell(v((r) => r.pusher.push.modeledSeconds["3g"]), 1),
      cell(v((r) => r.puller.whole.modeledSeconds["3g"]), 1),
    ]);
    for (const r of rs) {
      correctnessProblems += r.correctness.missing + r.correctness.stale + r.correctness.extra;
    }
  }

  const payloads = runs.map((r) => r.meanPayloadBytes);
  return {
    id: "E1",
    title: "Initial sync",
    method: [
      "Device A (a field worker) captures N household_survey records offline, then runs one sync: GET /api/forms, the push in batches of the app's PUSH_BATCH_SIZE, then the pull every sync ends with. After waiting out the server's commit lag, device B (a second worker in the same area, empty, never synced) runs one sync and receives all N.",
      `Payloads are generated through the client's own toPayload()/checkAnswers() (bench/lib/payloads.js); mean payload JSON size over all runs was ${cell(payloads, 0)} bytes (median (p95) of per-run means).`,
      "\"Push phase\" counts only the POST /api/sync/push requests. \"Echo\" is the pull at the end of A's own sync: rows A receives there, and its traffic. The pull leaves out rows whose current version the requesting install wrote (the device sends its id), so A should receive none of its own records; before that change they came back once each, as rows A already held. B's columns are its whole sync (forms, resolutions, pull pages).",
      "Every run checks that B ends holding every server record at the server's version and content.",
    ],
    tables: [
      {
        title: "E1a — measured on localhost",
        columns: [
          "N (records)",
          "A push phase time (ms)",
          "A push requests",
          "A push up (kB)",
          "A push down (kB)",
          "A echo rows",
          "A echo traffic (kB)",
          "B sync time (ms)",
          "B requests",
          "B up (kB)",
          "B down (kB)",
          "B total, bodies gzipped (kB, modeled)",
        ],
        rows: measured,
      },
      {
        title: "E1b — modeled transfer time from measured bytes and requests",
        columns: ["N (records)", "A push, 2G (s)", "B sync, 2G (s)", "A push, 3G (s)", "B sync, 3G (s)"],
        rows: modeled,
      },
    ],
    metrics,
    checks: [
      {
        name: "B holds every server record at the server's version (missing + stale + extra, all runs)",
        expected: 0,
        observed: correctnessProblems,
      },
    ],
  };
}

function reportE2(runs, sizes) {
  const metrics = [];
  const rows = [];
  const modeledRows = [];
  let correctnessProblems = 0;

  for (const n of sizes) {
    for (const percent of CHANGE_PERCENTS) {
      const rs = runs.filter((r) => r.n === n && r.percent === percent);
      if (rs.length === 0) continue;
      const c = `N=${n},k=${percent}%`;
      const v = (fn) => rs.map(fn);
      const reduction = v((r) => 100 * (1 - r.delta.whole.totalBytes / r.full.whole.totalBytes));
      const reductionDown = v((r) => 100 * (1 - r.delta.whole.resBytes / r.full.whole.resBytes));
      metrics.push(
        metric(c, "changed_records", "count", v((r) => r.changed)),
        metric(c, "delta_sync_bytes", "bytes", v((r) => r.delta.whole.totalBytes)),
        metric(c, "delta_sync_requests", "count", v((r) => r.delta.whole.requests)),
        metric(c, "delta_sync_time", "ms", v((r) => r.delta.syncMs)),
        metric(c, "full_redownload_bytes", "bytes", v((r) => r.full.whole.totalBytes)),
        metric(c, "full_redownload_requests", "count", v((r) => r.full.whole.requests)),
        metric(c, "full_redownload_time", "ms", v((r) => r.full.syncMs)),
        metric(c, "bytes_reduction_vs_full", "percent", reduction),
        metric(c, "download_bytes_reduction_vs_full", "percent", reductionDown),
        metric(c, "delta_modeled_2g", "s", v((r) => r.delta.whole.modeledSeconds["2g"])),
        metric(c, "full_modeled_2g", "s", v((r) => r.full.whole.modeledSeconds["2g"])),
        metric(c, "delta_modeled_3g", "s", v((r) => r.delta.whole.modeledSeconds["3g"])),
        metric(c, "full_modeled_3g", "s", v((r) => r.full.whole.modeledSeconds["3g"])),
      );
      rows.push([
        n.toLocaleString("en-US"),
        percent === 0 ? "0 (no change)" : String(percent),
        cell(v((r) => r.changed), 0),
        cell(v((r) => r.delta.whole.requests), 0),
        cell(v((r) => kb(r.delta.whole.totalBytes)), 1),
        cell(v((r) => r.full.whole.requests), 0),
        cell(v((r) => kb(r.full.whole.totalBytes)), 1),
        cell(reduction, 2),
        cell(v((r) => r.delta.syncMs), 0),
        cell(v((r) => r.full.syncMs), 0),
      ]);
      modeledRows.push([
        n.toLocaleString("en-US"),
        percent === 0 ? "0 (no change)" : String(percent),
        cell(v((r) => r.delta.whole.modeledSeconds["2g"]), 1),
        cell(v((r) => r.full.whole.modeledSeconds["2g"]), 1),
        cell(v((r) => r.delta.whole.modeledSeconds["3g"]), 1),
        cell(v((r) => r.full.whole.modeledSeconds["3g"]), 1),
      ]);
      for (const r of rs) {
        const d = r.correctness.delta;
        const f = r.correctness.full;
        correctnessProblems += d.missing + d.stale + d.extra + f.missing + f.stale + f.extra;
      }
    }
  }

  return {
    id: "E2",
    title: "Delta sync",
    method: [
      "Continues from each E1 run. Device A edits k% of the N records (one or two answers each, records chosen with the seeded generator) and syncs; after the commit lag, device B syncs. Steps run in the order 0%, 1%, 5%, 10% on the same records, so each delta is measured from B's cursor after the previous step.",
      "The baseline is a fresh phone signed in as the same worker (no cursor, as after a reinstall), which syncs the same server state whole. Both columns are a complete sync: forms, resolutions feed and record pages, request and response bytes including headers.",
      "Reduction = 1 − (delta sync bytes ÷ full re-download bytes). The 0% row is the fixed cost of a sync that finds nothing new; it was not one of the requested conditions and is shown for context.",
      "Every run checks that both B and the fresh phone end holding every server record at the server's version.",
    ],
    tables: [
      {
        title: "E2a — delta vs full re-download, measured on localhost",
        columns: [
          "N (records)",
          "changed (%)",
          "changed records",
          "delta requests",
          "delta bytes (kB)",
          "full requests",
          "full bytes (kB)",
          "bytes saved vs full (%)",
          "delta sync time (ms)",
          "full sync time (ms)",
        ],
        rows,
      },
      {
        title: "E2b — modeled transfer time",
        columns: ["N (records)", "changed (%)", "delta, 2G (s)", "full, 2G (s)", "delta, 3G (s)", "full, 3G (s)"],
        rows: modeledRows,
      },
    ],
    metrics,
    checks: [
      {
        name: "after each step, B and the fresh phone match the server (missing + stale + extra, all runs)",
        expected: 0,
        observed: correctnessProblems,
      },
    ],
  };
}
