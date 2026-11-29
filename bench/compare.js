import fs from "node:fs";
import path from "node:path";

// Compares two bench runs, metric by metric, from their summary.csv files.
//
//   node bench/compare.js <before-results-dir> <after-results-dir>
//
// Writes COMPARE.md into the AFTER directory and prints where it went. Every
// figure is read from the two runs' own summary.csv; the change column is the
// only arithmetic, (after − before) ÷ before on the medians. Both runs' code
// identity (commit, and a hash of any uncommitted changes) heads the file, so
// a comparison can be traced to exactly what was measured.

function parseCsvLine(line) {
  const out = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(field);
      field = "";
    } else field += ch;
  }
  out.push(field);
  return out;
}

function readRun(dir) {
  const csv = fs.readFileSync(path.join(dir, "summary.csv"), "utf8").trim().split(/\r?\n/);
  const header = parseCsvLine(csv[0]);
  const rows = csv.slice(1).map((line) => Object.fromEntries(parseCsvLine(line).map((v, i) => [header[i], v])));
  const env = JSON.parse(fs.readFileSync(path.join(dir, "env.json"), "utf8"));
  return { dir, rows, env };
}

function identity(run) {
  const code = run.env.code;
  const extra = code.codeUnderTestModified
    ? ` + uncommitted (${code.uncommittedFiles?.join(", ") ?? "files not recorded"}; diff sha256 ${code.uncommittedDiffSha256 ?? "not recorded"})`
    : " (clean)";
  return `${path.basename(run.dir)} — ${code.branch}@${code.commit?.slice(0, 12)}${extra}, ${run.env.run.reps} reps, seed "${run.env.run.seed}"`;
}

function fmt(value) {
  if (value === "" || value === undefined) return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  return Math.abs(n) >= 100 ? Math.round(n).toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function change(before, after) {
  const b = Number(before);
  const a = Number(after);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return "—";
  if (b === 0) return a === 0 ? "0%" : "new";
  const pct = ((a - b) / b) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function main() {
  const [beforeDir, afterDir] = process.argv.slice(2);
  if (!beforeDir || !afterDir) {
    console.error("usage: node bench/compare.js <before-results-dir> <after-results-dir>");
    process.exit(2);
  }
  const before = readRun(beforeDir);
  const after = readRun(afterDir);
  const key = (r) => `${r.experiment}|${r.condition}|${r.metric}`;
  const beforeByKey = new Map(before.rows.map((r) => [key(r), r]));

  const out = [];
  out.push("# Bench comparison");
  out.push("");
  out.push(`- **Before:** ${identity(before)}`);
  out.push(`- **After:** ${identity(after)}`);
  out.push("");
  out.push(
    "Medians from each run's summary.csv. Change = (after − before) ÷ before. Timings are localhost wall-clock and vary run to run; bytes, requests and rows are what a design change moves."
  );

  const experiments = [...new Set(after.rows.map((r) => r.experiment))];
  for (const experiment of experiments) {
    out.push("");
    out.push(`## ${experiment}`);
    out.push("");
    out.push("| condition | metric | unit | before (median) | after (median) | change |");
    out.push("| --- | --- | --- | --- | --- | --- |");
    for (const row of after.rows.filter((r) => r.experiment === experiment)) {
      const old = beforeByKey.get(key(row));
      out.push(
        `| ${row.condition} | ${row.metric} | ${row.unit} | ${fmt(old?.median)} | ${fmt(row.median)} | ${old ? change(old.median, row.median) : "—"} |`
      );
    }
  }

  const file = path.join(afterDir, "COMPARE.md");
  fs.writeFileSync(file, `${out.join("\n")}\n`);
  console.log(`wrote ${file}`);
}

main();
