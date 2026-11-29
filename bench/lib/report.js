import fs from "node:fs";
import { NETWORK_PROFILES } from "./config.js";
import { summarize } from "./stats.js";

// RESULTS.md and summary.csv, built from what the experiments return.
//
// An experiment returns { id, title, method[], tables[], metrics[], checks[] }.
// Tables are already formatted cells; metrics carry the raw per-repetition
// values, so the CSV holds the numbers the tables were made from.

export const kb = (bytes) => bytes / 1000;

/** One metric over the repetitions of one condition. */
export function metric(condition, name, unit, values) {
  return { condition, metric: name, unit, values };
}

function format(value, digits) {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** "median (p95)", or a single number when the two are equal. */
export function cell(values, digits = 0) {
  const s = summarize(values);
  if (s.n === 0) return "—";
  const med = format(s.median, digits);
  const p95 = format(s.p95, digits);
  return med === p95 ? med : `${med} (${p95})`;
}

/** A total over repetitions, for counts that must be zero. */
export function total(values) {
  return format(values.reduce((a, b) => a + b, 0), 0);
}

function markdownTable({ columns, rows }) {
  const escape = (text) => String(text).replaceAll("|", "\\|");
  const lines = [
    `| ${columns.map(escape).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(escape).join(" | ")} |`),
  ];
  return lines.join("\n");
}

function csvField(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function writeSummaryCsv(file, experiments) {
  const header = ["experiment", "condition", "metric", "unit", "n", "median", "p95", "min", "max"];
  const lines = [header.join(",")];
  for (const experiment of experiments) {
    for (const m of experiment.metrics ?? []) {
      const s = summarize(m.values);
      lines.push(
        [experiment.id, m.condition, m.metric, m.unit, s.n, s.median, s.p95, s.min, s.max]
          .map(csvField)
          .join(",")
      );
    }
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function environmentSection(env, run) {
  const m = env.machine;
  const s = env.software;
  const db = env.mysqlSettings;
  const rows = [
    ["CPU", `${m.cpu} (${m.logicalCores} logical cores, ${m.cpuNominalMHz} MHz nominal)`],
    ["Memory", `${m.memoryGiB} GiB`],
    ["OS", `${m.os} — ${m.osVersion} (${m.arch})`],
    ["Time zone (Node / MySQL)", `${m.timeZone} / ${db.timeZone} (system: ${db.systemTimeZone})`],
    ["Node.js", s.node],
    ["MySQL", s.mysql],
    [
      "MySQL durability",
      `innodb_flush_log_at_trx_commit=${db.innodbFlushLogAtTrxCommit}, sync_binlog=${db.syncBinlog}, binary log ${db.binaryLog ? "on" : "off"}, buffer pool ${format(db.innodbBufferPoolBytes / 2 ** 20, 0)} MiB, ${db.transactionIsolation}`,
    ],
    ["Express / mysql2", `${s.express} / ${s.mysql2}`],
    ["Vite / vite-plugin-pwa / Dexie", `${s.vite} / ${s.vitePluginPwa} / ${s.dexie}`],
    [
      "Code under test",
      `${env.code.branch}@${env.code.commit}${
        env.code.codeUnderTestModified
          ? ` plus uncommitted changes to ${env.code.uncommittedFiles.join(", ")} (diff sha256 ${env.code.uncommittedDiffSha256})`
          : " (client/ and server/ unmodified)"
      }`,
    ],
    ["Server", `server/index.js, unmodified, NODE_ENV=${run.server.nodeEnv}, port ${run.server.port}, database ${run.database}, access token TTL ${run.server.accessTokenTtl}`],
    [
      "Client constants (read from the app's source)",
      Object.entries(run.clientConstants)
        .map(([k, v]) => `${k}=${v}`)
        .join(", "),
    ],
    [
      "Server PULL_COMMIT_LAG_MS / reader wait after last write",
      `${run.pullCommitLagMs} ms / ${run.lagWaitMs} ms`,
    ],
    ["Warm-up", `one discarded sync of ${run.warmUpRecords} records (push and pull) before the first experiment`],
    ["Seed / repetitions", `"${run.seed}" / ${run.reps}`],
    ["Started / finished", `${run.startedAt} / ${run.finishedAt}`],
    ["Wall-clock duration of the whole run", `${format(run.durationSeconds / 60, 1)} min`],
  ];
  return markdownTable({ columns: ["Item", "Value"], rows });
}

export function writeResultsMd(file, { env, run, experiments, selfCheck, serverLog }) {
  const out = [];
  out.push(`# Setu sync measurements — ${run.startedAt}`);
  out.push("");
  if (run.quick) {
    out.push("> **QUICK MODE** — reduced sizes and repetitions, for checking the harness. Not for publication.");
    out.push("");
  }
  out.push(
    "Every number below was produced by `npm run bench` (bench/run.js) in this run. Raw per-run JSON is in `raw/`, every per-repetition value behind the tables is in `summary.csv`, and the server's own log is `server.log`."
  );
  out.push("");
  out.push("## How to read the tables");
  out.push("");
  out.push(
    `- A cell is **median (p95)** over ${run.reps} repetition(s); when the two are equal only one number is shown. p95 is the nearest-rank percentile, so with ${run.reps} repetitions it is the ${run.reps >= 20 ? "19th of 20" : "largest observed value"}.`
  );
  out.push("- kB = 1,000 bytes. Bytes are HTTP/1.1 bytes counted on the socket: request line, headers and body, both directions.");
  out.push(
    `- **Measured** times are wall-clock on localhost: no network latency, so they show server and client processing only.`
  );
  out.push(
    `- **Modeled** times are computed, not measured: Σ over requests of (RTT + bytes × 8 ÷ bandwidth), using the measured bytes and request counts, for ${NETWORK_PROFILES.map((p) => `${p.label} (${p.bandwidthBps / 1000} kbps, ${p.rttMs} ms RTT)`).join(" and ")}. The model assumes a warm connection and ignores TCP/TLS setup, slow start, loss and processing time (see docs/evaluation.md).`
  );
  out.push(
    "- \"bodies gzipped (modeled)\" re-sizes each JSON body with gzip (zlib level 6) and keeps headers as measured. The server does not compress; this is what a compressing reverse proxy would send."
  );
  out.push("");

  out.push("## Environment");
  out.push("");
  out.push(environmentSection(env, run));
  out.push("");

  out.push("## Harness self-check");
  out.push("");
  for (const check of selfCheck.checks) {
    out.push(`- ${check.ok ? "PASS" : "FAIL"} — ${check.name}${check.detail ? `: ${check.detail}` : ""}`);
  }
  out.push(
    `- Server log: ${serverLog.errorLines} line(s) matching \`[error]\`, \`[sync/push]\` or \`[unhandledRejection]\` (expected 0).`
  );
  out.push("");

  for (const experiment of experiments) {
    out.push(`## ${experiment.id} — ${experiment.title}`);
    out.push("");
    out.push("**Method.**");
    out.push("");
    for (const paragraph of experiment.method) {
      out.push(paragraph);
      out.push("");
    }
    for (const table of experiment.tables) {
      out.push(`**${table.title}**`);
      out.push("");
      out.push(markdownTable(table));
      out.push("");
      for (const note of table.notes ?? []) {
        out.push(`_${note}_`);
        out.push("");
      }
    }
    if (experiment.checks?.length) {
      out.push("**Checks.**");
      out.push("");
      for (const check of experiment.checks) {
        const ok = check.observed === check.expected;
        out.push(
          `- ${ok ? "PASS" : "FAIL"} — ${check.name}: expected ${check.expected}, observed ${check.observed}`
        );
      }
      out.push("");
    }
  }

  fs.writeFileSync(file, `${out.join("\n")}\n`);
}
