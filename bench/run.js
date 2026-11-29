import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { PULL_COMMIT_LAG_MS } from "../server/sync/pullRules.js";
import { CLIENT_SYNC } from "./lib/clientConstants.js";
import {
  BENCH_DB,
  DEFAULT_REPS,
  DEFAULT_SEED,
  LAG_MARGIN_MS,
  RESULTS_DIR,
} from "./lib/config.js";
import {
  benchConnection,
  createAccountFactory,
  createBenchDatabase,
  dropBenchDatabase,
} from "./lib/db.js";
import { SimDevice } from "./lib/device.js";
import { captureEnvironment } from "./lib/environment.js";
import { assertCleanSync } from "./lib/measure.js";
import { FORM, householdPayload } from "./lib/payloads.js";
import { createRng } from "./lib/rng.js";
import { writeResultsMd, writeSummaryCsv } from "./lib/report.js";
import { runSelfCheck } from "./lib/selfCheck.js";
import { startBenchServer } from "./lib/serverProcess.js";
import { runE1E2 } from "./experiments/e1e2.js";
import { runE3 } from "./experiments/e3Concurrency.js";
import { runE4 } from "./experiments/e4ClockSkew.js";
import { runE5 } from "./experiments/e5Ties.js";
import { runE6 } from "./experiments/e6Resolution.js";
import { runE7 } from "./experiments/e7AppShell.js";

// npm run bench [-- --only E1,E3] [--reps 5] [--seed text] [--keep] [--quick]
//
//   --only    experiments to run (E1 and E2 always run together)
//   --reps    repetitions per condition (default 5)
//   --seed    base seed for every workload (default "setu-bench-v1")
//   --keep    leave setu_bench in MySQL afterwards (dropped by default)
//   --quick   small sizes and one repetition, to check the harness; marked as
//             such in RESULTS.md and not for publication

const EXPERIMENTS = [
  { ids: ["E1", "E2"], run: runE1E2, needsServer: true },
  { ids: ["E5"], run: runE5, needsServer: true },
  { ids: ["E6"], run: runE6, needsServer: true },
  { ids: ["E4"], run: runE4, needsServer: true },
  { ids: ["E3"], run: runE3, needsServer: true },
  { ids: ["E7"], run: runE7, needsServer: false },
];

function timestamp(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`
  );
}

function parse() {
  const { values } = parseArgs({
    options: {
      only: { type: "string" },
      reps: { type: "string" },
      seed: { type: "string" },
      keep: { type: "boolean", default: false },
      quick: { type: "boolean", default: false },
    },
  });
  const quick = values.quick;
  const reps = values.reps ? Number(values.reps) : quick ? 1 : DEFAULT_REPS;
  if (!Number.isInteger(reps) || reps < 1) throw new Error("--reps must be a positive integer");
  const only = values.only
    ? new Set(values.only.split(",").map((s) => s.trim().toUpperCase()))
    : null;
  return { quick, reps, only, keep: values.keep, seed: values.seed ?? DEFAULT_SEED };
}

const WARM_UP_RECORDS = 500;

async function warmUp(ctx) {
  const fx = await ctx.fixture("warm-up", { workers: 2 });
  const rng = ctx.rng("warm-up");
  const a = ctx.device({ name: "warm-A", rng: rng.fork("A") });
  const b = ctx.device({ name: "warm-B", rng: rng.fork("B") });
  await a.login(fx.workers[0].phone, fx.workers[0].password);
  await b.login(fx.workers[1].phone, fx.workers[1].password);
  const payloads = rng.fork("payloads");
  for (let i = 0; i < WARM_UP_RECORDS; i += 1) {
    a.createRecord({ formType: FORM.formType, formVersion: FORM.version, payload: householdPayload(payloads) });
  }
  assertCleanSync(await a.sync(), "warm-up A");
  await sleep(ctx.lagMs);
  assertCleanSync(await b.sync(), "warm-up B");
  a.close();
  b.close();
}

function countServerErrors(logFile) {
  if (!fs.existsSync(logFile)) return 0;
  const text = fs.readFileSync(logFile, "utf8");
  return text.split(/\r?\n/).filter((line) => /\[error\]|\[sync\/push\]|\[unhandledRejection\]|\[uncaughtException\]/.test(line)).length;
}

async function main() {
  const options = parse();
  const startedAt = new Date();
  const started = performance.now();
  const runId = `${timestamp(startedAt)}${options.quick ? "-quick" : ""}`;
  const outDir = path.join(RESULTS_DIR, runId);
  const rawDir = path.join(outDir, "raw");
  fs.mkdirSync(rawDir, { recursive: true });
  const logFile = path.join(outDir, "server.log");

  const log = (message) => {
    const elapsed = ((performance.now() - started) / 1000).toFixed(0).padStart(5);
    console.log(`[bench ${elapsed}s] ${message}`);
  };

  const selected = EXPERIMENTS.filter((e) => !options.only || e.ids.some((id) => options.only.has(id)));
  if (selected.length === 0) throw new Error("--only matched no experiment (E1..E7)");

  log(`results: ${outDir}`);

  let seedLines = [];
  let server = null;
  let conn = null;
  const devices = new Set();
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const device of devices) device.close();
    if (conn) await conn.end().catch(() => {});
    if (server) await server.stop();
    if (options.keep) {
      log(`--keep: ${BENCH_DB} left in place`);
    } else {
      try {
        const dropped = await dropBenchDatabase();
        log(dropped ? `dropped ${BENCH_DB}` : `${BENCH_DB} was already gone`);
      } catch (error) {
        // Reported, not thrown: a refusal here must not hide the error that
        // brought the run down.
        log(`${BENCH_DB} not dropped: ${error.message}`);
      }
    }
  };

  process.once("SIGINT", () => {
    log("interrupted; cleaning up");
    cleanup().finally(() => process.exit(130));
  });

  try {
    log(`creating ${BENCH_DB} from server/db/schema.sql and seeding it with server/db/demoData.js`);
    seedLines = await createBenchDatabase({ runId });
    conn = await benchConnection();
    const env = await captureEnvironment(conn);

    log("starting the server on the bench database");
    server = await startBenchServer({ logFile });
    log(`server pid ${server.pid} on port ${server.port}, connected to ${BENCH_DB} (verified)`);

    const accounts = createAccountFactory();
    const ctx = {
      quick: options.quick,
      reps: options.reps,
      conn,
      database: BENCH_DB,
      lagMs: PULL_COMMIT_LAG_MS + LAG_MARGIN_MS,
      log,
      rng: (...parts) => createRng([options.seed, ...parts].join("/")),
      fixture: (label, spec) => accounts.createFixture(conn, { label, ...spec }),
      device: (deviceOptions) => {
        const device = new SimDevice({ port: server.port, ...deviceOptions });
        devices.add(device);
        const close = device.close.bind(device);
        device.close = () => {
          devices.delete(device);
          close();
        };
        return device;
      },
      writeRaw: (experiment, name, data) => {
        const dir = path.join(rawDir, experiment);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data, null, 1));
      },
    };

    log("self-check");
    const selfCheck = await runSelfCheck(ctx);
    for (const check of selfCheck.checks) log(`  ${check.ok ? "PASS" : "FAIL"} ${check.name} ${check.detail}`);
    if (!selfCheck.ok) throw new Error("harness self-check failed; no experiment was run");

    // One discarded round trip of a realistic size, so the first measured
    // condition does not also pay for JIT compilation, the server's connection
    // pool filling and MySQL's buffer pool warming.
    log("warm-up (discarded)");
    await warmUp(ctx);

    const results = [];
    for (const experiment of selected) {
      const t0 = performance.now();
      const out = await experiment.run(ctx);
      const produced = Array.isArray(out) ? out : [out];
      for (const r of produced) {
        r.durationSeconds = (performance.now() - t0) / 1000 / produced.length;
        results.push(r);
        for (const check of r.checks ?? []) {
          const ok = check.observed === check.expected;
          log(`  ${r.id} ${ok ? "PASS" : "FAIL"} ${check.name}: expected ${check.expected}, observed ${check.observed}`);
        }
      }
      log(`${experiment.ids.join("+")} done in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    }
    results.sort((a, b) => a.id.localeCompare(b.id));

    const finishedAt = new Date();
    const run = {
      runId,
      quick: options.quick,
      reps: options.reps,
      seed: options.seed,
      database: BENCH_DB,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationSeconds: (performance.now() - started) / 1000,
      server: { port: server.port, nodeEnv: server.nodeEnv, accessTokenTtl: server.accessTokenTtl },
      clientConstants: CLIENT_SYNC,
      pullCommitLagMs: PULL_COMMIT_LAG_MS,
      lagWaitMs: ctx.lagMs,
      warmUpRecords: WARM_UP_RECORDS,
      seedOutput: seedLines,
      experiments: results.map((r) => ({ id: r.id, durationSeconds: r.durationSeconds })),
    };
    const serverLog = { errorLines: countServerErrors(logFile) };

    fs.writeFileSync(path.join(outDir, "env.json"), JSON.stringify({ ...env, run, selfCheck, serverLog }, null, 2));
    writeSummaryCsv(path.join(outDir, "summary.csv"), results);
    writeResultsMd(path.join(outDir, "RESULTS.md"), { env, run, experiments: results, selfCheck, serverLog });

    const failed = results.flatMap((r) => (r.checks ?? []).filter((c) => c.observed !== c.expected).map((c) => `${r.id}: ${c.name}`));
    log(`server log error lines: ${serverLog.errorLines}`);
    log(`wrote ${path.join(outDir, "RESULTS.md")}`);
    log(`total ${(run.durationSeconds / 60).toFixed(1)} min`);
    if (failed.length > 0) {
      log(`${failed.length} check(s) FAILED:`);
      for (const f of failed) log(`  ${f}`);
      process.exitCode = 1;
    }
  } finally {
    await cleanup();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
