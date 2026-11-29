import { setTimeout as sleep } from "node:timers/promises";
import { SYNC_STATE } from "../../client/src/records/syncState.js";
import { samePayload } from "../../client/src/lib/payload.js";
import { serverConflicts, serverRecords } from "../lib/db.js";
import { assertCleanSync } from "../lib/measure.js";
import { auditObservedOrder, contentKey, observedVerdict, predictSerialized, VERDICT } from "../lib/oracle.js";
import { FORM, editedPayload, householdPayload } from "../lib/payloads.js";
import { cell, metric, total } from "../lib/report.js";

// E3 CONCURRENCY CORRECTNESS.
//
// D devices, each a different field worker in the same village, so every
// record is visible to and editable by all of them. A seeded generator writes
// an operation log of create / edit / delete / sync steps across the devices;
// devices are offline between their own syncs, so edits to the same record
// diverge from a shared ancestor exactly as they would in the field.
//
// Two schedules run the same kind of log:
//
//   serialized  every sync finishes before the next step. The order in which
//               the server sees pushes is the log's order, so the oracle can
//               PREDICT every verdict, conflicts included, without looking at
//               the server's answers.
//   concurrent  a sync step starts that device's sync and moves on without
//               waiting; devices sync at the same time as each other and keep
//               editing while their own sync is in flight. The server's
//               processing order is then whatever the row locks made it, and
//               the oracle audits every verdict against that order instead.
//
// After the log, every device syncs until nothing is pending and every write is
// past the commit lag, and the invariants are checked.

const DEVICE_COUNTS = [2, 5, 10];
const MODES = ["serialized", "concurrent"];
const SEED_RECORDS = 30;
const OP_WEIGHTS = { edit: 55, sync: 25, create: 15, delete: 5 };

function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export async function runE3(ctx) {
  const opsPerRun = ctx.quick ? 200 : 1000;
  const runs = [];

  for (const deviceCount of DEVICE_COUNTS) {
    for (const mode of MODES) {
      for (let rep = 1; rep <= ctx.reps; rep += 1) {
        ctx.log(`E3 D=${deviceCount} ${mode} rep ${rep}/${ctx.reps}`);
        const run = await runOne(ctx, { deviceCount, mode, rep, opsPerRun });
        runs.push(run);
        ctx.writeRaw("E3", `D${deviceCount}-${mode}-rep${rep}`, run);
      }
    }
  }
  return report(runs, opsPerRun);
}

async function runOne(ctx, { deviceCount, mode, rep, opsPerRun }) {
  const rng = ctx.rng("E3", `D=${deviceCount}`, mode, `rep=${rep}`);
  const fx = await ctx.fixture(`E3 D${deviceCount} ${mode} r${rep}`, { workers: deviceCount });

  // ---- observation ----
  const pushes = [];
  const lastDelivered = new Map();
  let duplicateDeliveries = 0;
  const regressions = [];

  const observer = {
    onPushResult(device, wire, result) {
      pushes.push({
        device: device.name,
        deviceId: wire.deviceId,
        recordId: wire.id,
        baseVersion: wire.baseVersion,
        deleted: wire.deleted,
        payload: wire.payload,
        content: contentKey(wire),
        result: {
          status: result.status,
          version: result.version ?? null,
          replayed: result.replayed === true,
          conflictId: result.conflictId ?? null,
          server: result.server
            ? { version: result.server.version, deviceId: result.server.deviceId }
            : null,
        },
      });
    },
    onPulledRow(device, remote) {
      const key = `${device.name}|${remote.id}`;
      const last = lastDelivered.get(key);
      if (last !== undefined) {
        if (remote.version === last) duplicateDeliveries += 1;
        if (remote.version < last) regressions.push({ kind: "delivered-older", key, last, got: remote.version });
      }
      lastDelivered.set(key, remote.version);
    },
    onLocalWrite(device, previous, next) {
      if (
        previous?.syncedVersion != null &&
        next.syncedVersion != null &&
        next.syncedVersion < previous.syncedVersion
      ) {
        regressions.push({ kind: "syncedVersion-decreased", device: device.name, id: next.id });
      }
    },
  };

  const devices = [];
  for (let i = 0; i < deviceCount; i += 1) {
    const device = ctx.device({ name: `D${i + 1}`, rng: rng.fork(`device-${i}`), observer });
    await device.login(fx.workers[i].phone, fx.workers[i].password);
    devices.push(device);
  }

  // Concurrency actually achieved, so the "concurrent" label is backed by data.
  let activeSyncs = 0;
  let maxActiveSyncs = 0;
  let syncsStartedWhileAnotherRan = 0;
  let syncsRun = 0;
  let syncsJoined = 0;
  let editedInFlight = 0;
  const failures = [];

  const runSync = (device, label) => {
    if (device.syncInFlight) {
      syncsJoined += 1;
      return device.syncInFlight;
    }
    if (activeSyncs > 0) syncsStartedWhileAnotherRan += 1;
    activeSyncs += 1;
    maxActiveSyncs = Math.max(maxActiveSyncs, activeSyncs);
    syncsRun += 1;
    return device.sync().then((summary) => {
      activeSyncs -= 1;
      editedInFlight += summary.editedInFlight;
      try {
        assertCleanSync(summary, label);
      } catch (error) {
        failures.push(error.message);
      }
      return summary;
    });
  };

  // ---- shared starting point: one device captures, everyone receives ----
  const payloadRng = rng.fork("payloads");
  for (let i = 0; i < SEED_RECORDS; i += 1) {
    devices[0].createRecord({ formType: FORM.formType, formVersion: FORM.version, payload: householdPayload(payloadRng) });
  }
  await runSync(devices[0], "E3 seed push");
  await sleep(ctx.lagMs);
  for (const device of devices) await runSync(device, "E3 seed pull");

  // ---- the operation log ----
  const opRng = rng.fork("ops");
  const opLog = [];
  const counts = { create: 0, edit: 0, delete: 0, sync: 0 };
  const inFlight = new Set();

  for (let step = 0; step < opsPerRun; step += 1) {
    const index = opRng.int(0, deviceCount - 1);
    const device = devices[index];
    let action = opRng.weighted(OP_WEIGHTS);
    let target = null;

    if (action === "edit" || action === "delete") {
      const candidates = device.editableRecords().sort(byId);
      if (candidates.length === 0) action = "create";
      else target = opRng.pick(candidates);
    }

    if (action === "create") {
      target = device.createRecord({
        formType: FORM.formType,
        formVersion: FORM.version,
        payload: householdPayload(payloadRng),
      });
    } else if (action === "edit") {
      device.updateRecord(target.id, editedPayload(payloadRng, target.payload));
    } else if (action === "delete") {
      device.softDeleteRecord(target.id);
    } else if (mode === "serialized") {
      await runSync(device, `E3 step ${step}`);
    } else {
      const promise = runSync(device, `E3 step ${step}`);
      inFlight.add(promise);
      promise.finally(() => inFlight.delete(promise));
    }

    counts[action] += 1;
    opLog.push({ step, device: device.name, action, recordId: target?.id ?? null });

    // Let in-flight requests progress between steps. A few milliseconds, drawn
    // from the seed: long enough that syncs overlap each other and local edits,
    // short enough that many steps happen while a sync is still running.
    if (mode === "concurrent") await sleep(opRng.int(0, 4));
  }
  await Promise.all([...inFlight]);

  // ---- drain: push what is left, then pull everything past the commit lag ----
  for (const device of devices) await runSync(device, "E3 drain push");
  await sleep(ctx.lagMs);
  for (const device of devices) await runSync(device, "E3 drain pull");
  await sleep(ctx.lagMs);
  for (const device of devices) await runSync(device, "E3 final pull");

  if (failures.length > 0) throw new Error(`E3 run had failed syncs: ${failures.slice(0, 3).join(" | ")}`);

  // ---- invariants ----
  const truth = await serverRecords(ctx.conn, fx.organizationId);
  const dbConflicts = await serverConflicts(ctx.conn, fx.organizationId);

  const oracle = mode === "serialized" ? predictSerialized(pushes) : auditObservedOrder(pushes);
  const detectedConflicts = pushes.filter((p) => p.result.status === "conflict").length;

  // No lost update, part 1: every version the server handed out for a record
  // was handed out once, and they run 1..final with no gap.
  let versionIssueViolations = 0;
  const acceptsByRecord = new Map();
  for (const push of pushes) {
    const observed = observedVerdict(push.result, push.baseVersion);
    if (observed.verdict === VERDICT.INSERT || observed.verdict === VERDICT.ACCEPT) {
      const list = acceptsByRecord.get(push.recordId) ?? [];
      list.push(push);
      acceptsByRecord.set(push.recordId, list);
    }
  }
  // No lost update, part 2: the server's final copy is the write that got the
  // highest version.
  let finalContentViolations = 0;
  for (const [recordId, server] of truth) {
    const accepts = (acceptsByRecord.get(recordId) ?? []).sort((a, b) => a.result.version - b.result.version);
    accepts.forEach((push, i) => {
      if (push.result.version !== i + 1) versionIssueViolations += 1;
    });
    if (accepts.length !== server.version) versionIssueViolations += 1;
    const last = accepts[accepts.length - 1];
    const serverContent = contentKey({
      formType: server.formType,
      formVersion: server.formVersion,
      deleted: server.deleted,
      payload: server.payload,
    });
    if (!last || last.content !== serverContent) finalContentViolations += 1;
  }
  for (const recordId of acceptsByRecord.keys()) if (!truth.has(recordId)) versionIssueViolations += 1;

  // No lost update, part 3: every push the server called a conflict is a row in
  // record_conflicts carrying exactly what was pushed.
  const conflictRows = new Map(dbConflicts.map((row) => [row.id, row]));
  let unfiledConflicts = 0;
  for (const push of pushes.filter((p) => p.result.status === "conflict")) {
    const row = conflictRows.get(push.result.conflictId);
    const filed =
      row &&
      row.recordId === push.recordId &&
      row.deviceId === push.deviceId &&
      row.baseVersion === (push.baseVersion ?? 0) &&
      row.submittedDeleted === (push.deleted ? 1 : 0) &&
      samePayload(row.payload, push.payload);
    if (!filed) unfiledConflicts += 1;
  }
  const distinctConflictIds = new Set(
    pushes.filter((p) => p.result.status === "conflict").map((p) => p.result.conflictId)
  ).size;

  // Every submitted change accounted for: accepted, replayed or filed.
  const unaccounted = pushes.filter(
    (p) => !["accepted", "conflict"].includes(p.result.status)
  ).length;

  // Final state: every device holds every server record, at the server's version.
  let finalStateMismatches = 0;
  let pendingLeft = 0;
  let conflictedRowsOnDevices = 0;
  for (const device of devices) {
    for (const row of device.records.values()) {
      if (row.syncState === SYNC_STATE.PENDING || row.syncState === SYNC_STATE.REJECTED) pendingLeft += 1;
      if (!truth.has(row.id)) finalStateMismatches += 1;
    }
    for (const [id, server] of truth) {
      const row = device.records.get(id);
      if (!row) {
        finalStateMismatches += 1;
        continue;
      }
      if (row.syncState === SYNC_STATE.CONFLICT) {
        // Locked until a supervisor decides (E3 resolves nothing). The device's
        // own copy is the losing push; what it must hold correctly is the
        // server's current copy beside it.
        conflictedRowsOnDevices += 1;
        if (row.serverConflict?.version !== server.version) finalStateMismatches += 1;
        continue;
      }
      const sameDeleted = (row.deletedAt !== null) === server.deleted;
      if (row.syncedVersion !== server.version || !samePayload(row.payload, server.payload) || !sameDeleted) {
        finalStateMismatches += 1;
      }
    }
  }

  for (const device of devices) device.close();

  return {
    deviceCount,
    mode,
    rep,
    seed: rng.seed,
    ops: opsPerRun,
    opCounts: counts,
    pushes: pushes.length,
    accepted: pushes.filter((p) => p.result.status === "accepted").length,
    replays: pushes.filter((p) => p.result.replayed).length,
    detectedConflicts,
    expectedConflicts: oracle.expectedConflicts,
    oracleMismatches: oracle.mismatches.length,
    oracleUnplaceable: oracle.unplaceable?.length ?? 0,
    dbConflictRows: dbConflicts.length,
    distinctConflictIds,
    unfiledConflicts,
    unaccounted,
    versionIssueViolations,
    finalContentViolations,
    versionRegressions: regressions.length,
    duplicateDeliveries,
    finalStateMismatches,
    pendingLeft,
    conflictedRowsOnDevices,
    serverRecords: truth.size,
    concurrency: {
      syncsRun,
      syncsJoined,
      maxActiveSyncs,
      syncsStartedWhileAnotherRan,
      editedInFlight,
    },
    samples: {
      mismatches: oracle.mismatches.slice(0, 10),
      unplaceable: oracle.unplaceable?.slice(0, 10) ?? [],
      regressions: regressions.slice(0, 10),
    },
    opLog,
  };
}

function report(runs, opsPerRun) {
  const metrics = [];
  const rows = [];
  const integrityRows = [];
  const concurrencyRows = [];
  const sums = {
    oracleMismatches: 0,
    oracleUnplaceable: 0,
    unfiledConflicts: 0,
    unaccounted: 0,
    versionIssueViolations: 0,
    finalContentViolations: 0,
    versionRegressions: 0,
    duplicateDeliveries: 0,
    finalStateMismatches: 0,
    pendingLeft: 0,
    conflictRowGap: 0,
  };

  for (const deviceCount of DEVICE_COUNTS) {
    for (const mode of MODES) {
      const rs = runs.filter((r) => r.deviceCount === deviceCount && r.mode === mode);
      if (rs.length === 0) continue;
      const c = `D=${deviceCount},${mode}`;
      const v = (fn) => rs.map(fn);
      metrics.push(
        metric(c, "pushes", "count", v((r) => r.pushes)),
        metric(c, "conflicts_detected", "count", v((r) => r.detectedConflicts)),
        metric(c, "conflicts_expected_oracle", "count", v((r) => r.expectedConflicts)),
        metric(c, "oracle_mismatches", "count", v((r) => r.oracleMismatches)),
        metric(c, "lost_updates", "count", v((r) => r.versionIssueViolations + r.finalContentViolations + r.unfiledConflicts + r.unaccounted)),
        metric(c, "version_regressions", "count", v((r) => r.versionRegressions)),
        metric(c, "duplicate_deliveries", "count", v((r) => r.duplicateDeliveries)),
        metric(c, "final_state_mismatches", "count", v((r) => r.finalStateMismatches)),
        metric(c, "max_concurrent_syncs", "count", v((r) => r.concurrency.maxActiveSyncs)),
        metric(c, "edits_while_own_sync_in_flight", "count", v((r) => r.concurrency.editedInFlight)),
      );

      rows.push([
        String(deviceCount),
        mode,
        cell(v((r) => r.pushes), 0),
        cell(v((r) => r.accepted), 0),
        cell(v((r) => r.detectedConflicts), 0),
        cell(v((r) => r.expectedConflicts), 0),
        total(v((r) => r.oracleMismatches + r.oracleUnplaceable)),
      ]);
      integrityRows.push([
        String(deviceCount),
        mode,
        total(v((r) => r.versionIssueViolations + r.finalContentViolations + r.unfiledConflicts + r.unaccounted)),
        total(v((r) => r.versionRegressions)),
        total(v((r) => r.duplicateDeliveries)),
        total(v((r) => r.finalStateMismatches)),
        total(v((r) => r.pendingLeft)),
        cell(v((r) => r.conflictedRowsOnDevices), 0),
      ]);
      concurrencyRows.push([
        String(deviceCount),
        mode,
        cell(v((r) => r.concurrency.syncsRun), 0),
        cell(v((r) => r.concurrency.syncsStartedWhileAnotherRan), 0),
        cell(v((r) => r.concurrency.maxActiveSyncs), 0),
        cell(v((r) => r.concurrency.editedInFlight), 0),
      ]);

      for (const r of rs) {
        sums.oracleMismatches += r.oracleMismatches;
        sums.oracleUnplaceable += r.oracleUnplaceable;
        sums.unfiledConflicts += r.unfiledConflicts;
        sums.unaccounted += r.unaccounted;
        sums.versionIssueViolations += r.versionIssueViolations;
        sums.finalContentViolations += r.finalContentViolations;
        sums.versionRegressions += r.versionRegressions;
        sums.duplicateDeliveries += r.duplicateDeliveries;
        sums.finalStateMismatches += r.finalStateMismatches;
        sums.pendingLeft += r.pendingLeft;
        sums.conflictRowGap += Math.abs(r.dbConflictRows - r.distinctConflictIds);
      }
    }
  }

  const serializedRuns = runs.filter((r) => r.mode === "serialized");
  const exactMatches = serializedRuns.filter((r) => r.detectedConflicts === r.expectedConflicts).length;

  return {
    id: "E3",
    title: "Concurrency correctness",
    method: [
      `D devices (${DEVICE_COUNTS.join(", ")}) are signed in as D different field workers of one area, so every record is visible to and editable by every device. Device 1 captures ${SEED_RECORDS} records and every device syncs them, giving all devices a shared starting point. A seeded generator then runs ${opsPerRun.toLocaleString("en-US")} steps; each step picks a device uniformly and an action with weights edit ${OP_WEIGHTS.edit}, sync ${OP_WEIGHTS.sync}, create ${OP_WEIGHTS.create}, delete ${OP_WEIGHTS.delete}. Edits and deletes target a uniformly chosen record the device can edit at that moment (visible, live, not locked by a conflict), exactly as the app's edit guard allows; with none available the step creates instead. Between its own syncs a device is offline, so edits to one record diverge from a shared ancestor.`,
      "Two schedules. **Serialized**: each sync completes before the next step, so the server sees pushes in log order. **Concurrent**: a sync step starts the device's sync and the log moves on after 0–4 ms (seeded); devices sync simultaneously and keep editing while their own sync is in flight. The third table shows the concurrency actually reached.",
      "After the log every device syncs (push), waits out the commit lag, syncs twice more, and the invariants are checked against the server's tables read directly from MySQL.",
      "**Expected conflicts** come from an independent oracle (bench/lib/oracle.js) that restates the push rule from its specification and imports no server or client code. In serialized runs it predicts each verdict from the log order alone, before looking at the server's answer. In concurrent runs the server's order is not known in advance, so the oracle recovers each record's order from the versions the server reported and re-decides every push in that order; a push that cannot be placed in a consistent per-record history would be counted as a mismatch.",
      "**Lost updates** counts any of: a record version issued twice or skipped; a server copy that is not the write holding the highest version; a push answered `conflict` with no matching record_conflicts row (same record, device, base version, deletion flag and payload); a push answered anything other than accepted or conflict. **Version regressions**: a device's syncedVersion decreasing, or a pull delivering an older version than one already delivered. **Duplicate deliveries**: one device receiving the same (record, version) twice. **Final-state mismatches**: after draining, any server record a device lacks or holds at another version or content (for a row still locked by its conflict, the server copy shown beside it is compared), or a device row the server does not have.",
    ],
    tables: [
      {
        title: "E3a — conflicts detected vs expected",
        columns: [
          "devices",
          "schedule",
          "pushed records",
          "accepted",
          "conflicts detected",
          "conflicts expected (oracle)",
          "verdict mismatches (total over reps)",
        ],
        rows,
      },
      {
        title: "E3b — invariants (totals over all repetitions; every column but the last must be 0)",
        columns: [
          "devices",
          "schedule",
          "lost updates",
          "version regressions",
          "duplicate deliveries",
          "final-state mismatches",
          "unsent rows left",
          "rows still locked by an open conflict (per run)",
        ],
        rows: integrityRows,
      },
      {
        title: "E3c — concurrency reached",
        columns: [
          "devices",
          "schedule",
          "syncs run",
          "syncs started while another device was syncing",
          "max simultaneous syncs",
          "edits made while the device's own push was in flight",
        ],
        rows: concurrencyRows,
      },
    ],
    metrics,
    checks: [
      { name: "serialized runs where detected conflicts = oracle's expected conflicts", expected: serializedRuns.length, observed: exactMatches },
      { name: "oracle verdict mismatches (all runs)", expected: 0, observed: sums.oracleMismatches + sums.oracleUnplaceable },
      { name: "lost updates (all runs)", expected: 0, observed: sums.versionIssueViolations + sums.finalContentViolations + sums.unfiledConflicts + sums.unaccounted },
      { name: "version regressions (all runs)", expected: 0, observed: sums.versionRegressions },
      { name: "duplicate deliveries (all runs)", expected: 0, observed: sums.duplicateDeliveries },
      { name: "final-state mismatches (all runs)", expected: 0, observed: sums.finalStateMismatches },
      { name: "unsent rows left after draining (all runs)", expected: 0, observed: sums.pendingLeft },
      { name: "record_conflicts rows vs distinct conflict ids answered (difference, all runs)", expected: 0, observed: sums.conflictRowGap },
    ],
  };
}
