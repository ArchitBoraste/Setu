import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { CLIENT_DIR, REPO_ROOT } from "../lib/config.js";
import { cell, kb, metric } from "../lib/report.js";

// E7 APP SHELL.
//
// What a phone downloads once, on its first online visit, so that the app can
// open with no network afterwards: the service worker's precache list.
//
// A production build is made with the project's own vite.config.js, into a
// temporary directory — never client/dist, which may hold a developer's build.
// The precache list is read from the generated sw.js (Workbox writes it there
// as precacheAndRoute([{url, revision}, ...])), and each listed file's size is
// measured raw and gzip-compressed (zlib level 6; modeled, as for the API: what
// is actually sent depends on the web server's compression settings). sw.js and
// the Workbox runtime it imports are fetched at install too but are not in
// their own precache list; they are reported beside it.

const PRECACHE_ENTRY = /\{url:"([^"]+)",revision:(?:null|"[0-9a-f]+")\}/g;
const WORKBOX_IMPORT = /define\(\["\.\/(workbox-[0-9a-f]+)"\]/;

function build(outDir) {
  const vite = path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js");
  const started = performance.now();
  const result = spawnSync(process.execPath, [vite, "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: CLIENT_DIR,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`vite build failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return performance.now() - started;
}

function measure(outDir) {
  const sw = fs.readFileSync(path.join(outDir, "sw.js"), "utf8");
  const urls = [...sw.matchAll(PRECACHE_ENTRY)].map((m) => m[1]);
  if (urls.length === 0) throw new Error("no precache entries found in sw.js; has the Workbox output format changed?");

  const files = urls.map((url) => {
    const bytes = fs.readFileSync(path.join(outDir, url));
    return {
      url: url.replace(/-[A-Za-z0-9_-]{8}\./, "-[hash]."),
      rawBytes: bytes.length,
      gzipBytes: zlib.gzipSync(bytes).length,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    };
  });

  const workbox = sw.match(WORKBOX_IMPORT)?.[1];
  const installExtras = ["sw.js", workbox ? `${workbox}.js` : null].filter(Boolean).map((name) => {
    const bytes = fs.readFileSync(path.join(outDir, name));
    return { url: name.replace(/workbox-[0-9a-f]+/, "workbox-[hash]"), rawBytes: bytes.length, gzipBytes: zlib.gzipSync(bytes).length };
  });

  return {
    precacheCount: files.length,
    precacheRawBytes: files.reduce((a, f) => a + f.rawBytes, 0),
    precacheGzipBytes: files.reduce((a, f) => a + f.gzipBytes, 0),
    installExtraRawBytes: installExtras.reduce((a, f) => a + f.rawBytes, 0),
    installExtraGzipBytes: installExtras.reduce((a, f) => a + f.gzipBytes, 0),
    files,
    installExtras,
  };
}

export async function runE7(ctx) {
  const runs = [];
  for (let rep = 1; rep <= ctx.reps; rep += 1) {
    ctx.log(`E7 build ${rep}/${ctx.reps}`);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "setu-bench-e7-"));
    try {
      const buildMs = build(outDir);
      const run = { rep, buildMs, ...measure(outDir) };
      runs.push(run);
      ctx.writeRaw("E7", `build-rep${rep}`, run);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }
  return report(runs);
}

function report(runs) {
  const v = (fn) => runs.map(fn);
  const fingerprint = (run) => run.files.map((f) => `${f.url}:${f.sha256}`).sort().join("|");
  const identical = new Set(runs.map(fingerprint)).size === 1;
  const largest = [...runs[0].files].sort((a, b) => b.rawBytes - a.rawBytes);

  return {
    id: "E7",
    title: "App shell",
    method: [
      "A production build (`vite build` with the project's own vite.config.js and vite-plugin-pwa, into a temporary directory) is made once per repetition. The precache list is read from the generated service worker, and every listed file is measured on disk, raw and gzip-compressed (zlib level 6, modeled). This is what a phone downloads once, online, so that the app opens offline afterwards.",
      "The service worker script and the Workbox runtime it loads are fetched at install as well but are not in their own precache list; they are reported separately. Build time is wall-clock and depends on the machine's disk cache.",
      `Builds identical across repetitions (same files, byte for byte): ${identical ? "yes" : "NO"}.`,
    ],
    tables: [
      {
        title: "E7a — precached app shell",
        columns: [
          "precached files",
          "precache raw (kB)",
          "precache gzip (kB, modeled)",
          "+ sw.js and Workbox runtime raw (kB)",
          "+ sw.js and Workbox runtime gzip (kB, modeled)",
          "build time (ms)",
        ],
        rows: [
          [
            cell(v((r) => r.precacheCount), 0),
            cell(v((r) => kb(r.precacheRawBytes)), 1),
            cell(v((r) => kb(r.precacheGzipBytes)), 1),
            cell(v((r) => kb(r.installExtraRawBytes)), 1),
            cell(v((r) => kb(r.installExtraGzipBytes)), 1),
            cell(v((r) => r.buildMs), 0),
          ],
        ],
      },
      {
        title: "E7b — precached files (first build)",
        columns: ["file", "raw (kB)", "gzip (kB, modeled)"],
        rows: largest.map((f) => [f.url, (f.rawBytes / 1000).toFixed(2), (f.gzipBytes / 1000).toFixed(2)]),
      },
    ],
    metrics: [
      metric("production build", "precache_files", "count", v((r) => r.precacheCount)),
      metric("production build", "precache_raw", "bytes", v((r) => r.precacheRawBytes)),
      metric("production build", "precache_gzip_modeled", "bytes", v((r) => r.precacheGzipBytes)),
      metric("production build", "sw_and_runtime_raw", "bytes", v((r) => r.installExtraRawBytes)),
      metric("production build", "sw_and_runtime_gzip_modeled", "bytes", v((r) => r.installExtraGzipBytes)),
      metric("production build", "build_time", "ms", v((r) => r.buildMs)),
    ],
    checks: [{ name: "builds byte-identical across repetitions", expected: "yes", observed: identical ? "yes" : "no" }],
  };
}
