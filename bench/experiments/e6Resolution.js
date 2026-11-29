import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { SYNC_STATE } from "../../client/src/records/syncState.js";
import { samePayload } from "../../client/src/lib/payload.js";
import { PULL_COMMIT_LAG_MS } from "../../server/sync/pullRules.js";
import { serverRecords } from "../lib/db.js";
import { assertCleanSync, phase, traffic } from "../lib/measure.js";
import { FORM, editedPayload, householdPayload } from "../lib/payloads.js";
import { cell, kb, metric, total } from "../lib/report.js";

// E6 SUPERVISOR RESOLUTION.
//
// Two workers hold the same k records, both edit every one of them offline, A
// syncs first (accepted), then B (every record conflicts). A supervisor reads
// the queue and resolves each conflict one way; then both devices sync on a
// fixed cadence until they hold the same version of every record as the server.
//
// Timed from the devices' and supervisor's side, on localhost:
//   push → filed     B's push request(s), start to response. The conflict row
//                    is committed before the response is sent.
//   push → visible   B's push start until the supervisor's GET /api/conflicts
//                    lists every one of them (issued right after B's push).
//   resolve          the supervisor's POSTs, one per conflict, back to back.
//   resolve → converged   last resolve response until both devices match the
//                    server. Bounded below by the server's PULL_COMMIT_LAG_MS:
//                    a resolution enters a pull window only once it is that old.

const SIZES = [1, 50];
const RESOLUTIONS = ["kept_server", "kept_client", "merged"];
const CONVERGE_POLL_MS = 250;
const CONVERGE_TIMEOUT_MS = 30_000;

async function openConflicts(supervisor) {
  const all = [];
  let after = null;
  for (;;) {
    const params = new URLSearchParams({ status: "open", limit: "200" });
    if (after) {
      params.set("afterCreatedAt", after.createdAt);
      params.set("afterId", after.id);
    }
    const page = await supervisor.apiFetch(`/api/conflicts?${params.toString()}`);
    all.push(...page.conflicts);
    if (!page.hasMore || !page.nextCursor) return all;
    after = page.nextCursor;
  }
}

export async function runE6(ctx) {
  const runs = [];
  for (const k of SIZES) {
    for (const resolution of RESOLUTIONS) {
      for (let rep = 1; rep <= ctx.reps; rep += 1) {
        ctx.log(`E6 k=${k} ${resolution} rep ${rep}/${ctx.reps}`);
        const run = await runOne(ctx, { k, resolution, rep });
        runs.push(run);
        ctx.writeRaw("E6", `k${k}-${resolution}-rep${rep}`, run);
      }
    }
  }
  return report(runs);
}

async function runOne(ctx, { k, resolution, rep }) {
  const rng = ctx.rng("E6", `k=${k}`, resolution, `rep=${rep}`);
  const fx = await ctx.fixture(`E6 k${k} ${resolution} r${rep}`, { workers: 2, supervisors: 1 });
  const conflictIds = new Set();
  const a = ctx.device({ name: "A", rng: rng.fork("A") });
  const b = ctx.device({
    name: "B",
    rng: rng.fork("B"),
    observer: {
      onPushResult(device, wire, result) {
        if (result.status === "conflict") conflictIds.add(result.conflictId);
      },
    },
  });
  const supervisor = ctx.device({ name: "supervisor", rng: rng.fork("S") });
  await a.login(fx.workers[0].phone, fx.workers[0].password);
  await b.login(fx.workers[1].phone, fx.workers[1].password);
  await supervisor.login(fx.supervisors[0].phone, fx.supervisors[0].password);

  // Both hold the same k records.
  const payloadRng = rng.fork("payloads");
  for (let i = 0; i < k; i += 1) {
    a.createRecord({ formType: FORM.formType, formVersion: FORM.version, payload: householdPayload(payloadRng) });
  }
  assertCleanSync(await a.sync(), "E6 A capture");
  await sleep(ctx.lagMs);
  assertCleanSync(await b.sync(), "E6 B first pull");
  const ids = [...a.records.keys()].sort();
  if (!ids.every((id) => b.records.has(id))) throw new Error("E6: B did not receive A's records");

  // Both edit everything offline. A gets there first.
  for (const id of ids) a.updateRecord(id, editedPayload(payloadRng, a.records.get(id).payload));
  for (const id of ids) b.updateRecord(id, editedPayload(payloadRng, b.records.get(id).payload));
  const aSync = await a.sync();
  assertCleanSync(aSync, "E6 A edit");
  if (aSync.accepted !== k) throw new Error(`E6: A's edits: ${aSync.accepted} of ${k} accepted`);

  // B's push conflicts; the supervisor looks at the queue straight after it.
  let visibleAt = null;
  let queue = [];
  b.hooks.afterPush = async () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      supervisor.phase = "conflicts";
      queue = await openConflicts(supervisor);
      if ([...conflictIds].every((id) => queue.some((c) => c.id === id)) && conflictIds.size === k) {
        visibleAt = performance.now();
        return;
      }
    }
  };
  const bSync = await b.sync();
  b.hooks.afterPush = undefined;
  assertCleanSync(bSync, "E6 B conflicting push");
  if (bSync.conflicts !== k) throw new Error(`E6: expected ${k} conflicts, B saw ${bSync.conflicts}`);
  if (visibleAt === null) throw new Error("E6: conflicts never appeared in the supervisor's queue");

  const pushExchanges = phase(bSync.exchanges, "push");
  const pushStart = pushExchanges[0].startedAt;
  const pushEnd = Math.max(...pushExchanges.map((x) => x.startedAt + x.ms));

  // The supervisor decides.
  supervisor.phase = "resolve";
  const resolveStart = performance.now();
  const decisions = new Map();
  for (const conflict of queue.filter((c) => conflictIds.has(c.id))) {
    const body = { resolution };
    let expectedPayload = conflict.current.payload;
    if (resolution === "kept_client") expectedPayload = conflict.submitted.payload;
    if (resolution === "merged") {
      // A field-wise merge a supervisor might make: the server's copy, with
      // the worker's household name and notes.
      body.payload = {
        ...conflict.current.payload,
        householdName: conflict.submitted.payload.householdName,
        notes: conflict.submitted.payload.notes,
      };
      expectedPayload = body.payload;
    }
    const answer = await supervisor.apiFetch(`/api/conflicts/${conflict.id}/resolve`, {
      method: "POST",
      body,
    });
    decisions.set(conflict.recordId, { expectedPayload, version: answer.version });
  }
  const resolveEnd = performance.now();
  supervisor.phase = "idle";

  // Both devices sync on a fixed cadence until they match the server.
  const truth = await serverRecords(ctx.conn, fx.organizationId);
  const converged = () =>
    ids.every((id) => {
      const server = truth.get(id);
      return [a, b].every((device) => {
        const row = device.records.get(id);
        return (
          row &&
          row.syncState === SYNC_STATE.SYNCED &&
          row.syncedVersion === server.version &&
          samePayload(row.payload, server.payload)
        );
      });
    });

  let convergedAt = null;
  const convergenceSyncs = [];
  const loop = async (device) => {
    while (convergedAt === null && performance.now() - resolveEnd < CONVERGE_TIMEOUT_MS) {
      const summary = await device.sync();
      assertCleanSync(summary, `E6 converge ${device.name}`);
      convergenceSyncs.push(summary);
      if (convergedAt === null && converged()) convergedAt = performance.now();
      if (convergedAt === null) await sleep(CONVERGE_POLL_MS);
    }
  };
  await Promise.all([loop(a), loop(b)]);
  if (convergedAt === null) throw new Error(`E6 k=${k} ${resolution}: devices did not converge within ${CONVERGE_TIMEOUT_MS} ms`);

  // The decision is the one that was asked for.
  let wrongOutcome = 0;
  for (const id of ids) {
    const decision = decisions.get(id);
    const server = truth.get(id);
    if (!decision || !samePayload(server.payload, decision.expectedPayload) || server.version !== decision.version) {
      wrongOutcome += 1;
    }
  }
  const expectedVersion = resolution === "kept_server" ? 2 : 3;
  for (const id of ids) if (truth.get(id).version !== expectedVersion) wrongOutcome += 1;

  const notices = (device) => [...device.records.values()].filter((row) => row.resolvedNotice).length;
  const convergenceTraffic = traffic(convergenceSyncs.flatMap((s) => s.exchanges));

  a.close();
  b.close();
  supervisor.close();

  return {
    k,
    resolution,
    rep,
    pushToFiledMs: pushEnd - pushStart,
    pushToVisibleMs: visibleAt - pushStart,
    resolveMs: resolveEnd - resolveStart,
    resolveToConvergedMs: convergedAt - resolveEnd,
    convergenceSyncs: convergenceSyncs.length,
    convergenceBytes: convergenceTraffic.totalBytes,
    convergenceRequests: convergenceTraffic.requests,
    wrongOutcome,
    noticesOnA: notices(a),
    noticesOnB: notices(b),
  };
}

function report(runs) {
  const metrics = [];
  const rows = [];
  let wrong = 0;
  for (const k of SIZES) {
    for (const resolution of RESOLUTIONS) {
      const rs = runs.filter((r) => r.k === k && r.resolution === resolution);
      if (rs.length === 0) continue;
      const c = `k=${k},${resolution}`;
      const v = (fn) => rs.map(fn);
      metrics.push(
        metric(c, "push_to_filed", "ms", v((r) => r.pushToFiledMs)),
        metric(c, "push_to_visible_in_queue", "ms", v((r) => r.pushToVisibleMs)),
        metric(c, "resolve_all", "ms", v((r) => r.resolveMs)),
        metric(c, "resolve_to_converged", "ms", v((r) => r.resolveToConvergedMs)),
        metric(c, "convergence_syncs", "count", v((r) => r.convergenceSyncs)),
        metric(c, "convergence_bytes", "bytes", v((r) => r.convergenceBytes)),
      );
      rows.push([
        String(k),
        resolution,
        cell(v((r) => r.pushToFiledMs), 1),
        cell(v((r) => r.pushToVisibleMs), 1),
        cell(v((r) => r.resolveMs), 1),
        cell(v((r) => r.resolveToConvergedMs), 0),
        cell(v((r) => r.convergenceSyncs), 0),
        cell(v((r) => kb(r.convergenceBytes)), 1),
        cell(v((r) => r.noticesOnA), 0),
        cell(v((r) => r.noticesOnB), 0),
        total(v((r) => r.wrongOutcome)),
      ]);
      wrong += rs.reduce((a, r) => a + r.wrongOutcome, 0);
    }
  }

  return {
    id: "E6",
    title: "Supervisor resolution",
    method: [
      "Worker A captures k records and worker B pulls them. Both edit every record offline; A syncs first (accepted, version 2), then B (every record conflicts). Straight after B's push the supervisor lists open conflicts (GET /api/conflicts) until all k appear, then resolves each one (POST /api/conflicts/:id/resolve) with the given decision. For `merged` the supervisor sends the server's copy with the worker's household name and notes.",
      `Then both devices sync concurrently, each pausing ${CONVERGE_POLL_MS} ms between syncs, until both hold every record synced at the server's version and content. **push → filed** is B's push request time (the conflict row is committed before the response). **push → visible** runs from the start of B's push until the supervisor's queue lists every conflict. **resolve → converged** runs from the last resolve response until the devices match the server; it cannot be shorter than the server's commit lag (PULL_COMMIT_LAG_MS = ${PULL_COMMIT_LAG_MS} ms, read from server/sync/pullRules.js), because a resolution enters a pull window only once it is that old, plus up to one ${CONVERGE_POLL_MS} ms pause.`,
      "**Wrong outcome** counts records whose server copy after resolution is not the one the decision asked for (version and content). Notices are the rows carrying a resolution notice for the worker afterwards: in the app, B is told when its copy was discarded (kept_server, merged) and A when its accepted version was replaced (kept_client, merged).",
    ],
    tables: [
      {
        title: "E6 — conflict filing, resolution and convergence (localhost)",
        columns: [
          "conflicting records",
          "decision",
          "push → filed (ms)",
          "push → visible to supervisor (ms)",
          "resolve all (ms)",
          "resolve → both devices converged (ms)",
          "syncs to converge (both devices)",
          "convergence traffic (kB)",
          "notices on A",
          "notices on B",
          "wrong outcome (total)",
        ],
        rows,
      },
    ],
    metrics,
    checks: [{ name: "records whose resolved server copy is not the decision taken (all runs)", expected: 0, observed: wrong }],
  };
}
