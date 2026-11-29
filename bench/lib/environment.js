import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT, SERVER_DIR } from "./config.js";

// The machine and software the numbers came from, recorded beside them.

function packageVersion(...candidates) {
  for (const dir of candidates) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8")).version;
  }
  return null;
}

function git(args) {
  const result = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

export async function captureEnvironment(conn) {
  const cpus = os.cpus();
  const [[mysql]] = await conn.query(
    `SELECT VERSION() AS version, @@version_comment AS comment,
            @@innodb_buffer_pool_size AS bufferPool,
            @@innodb_flush_log_at_trx_commit AS flushLogAtTrxCommit,
            @@sync_binlog AS syncBinlog, @@log_bin AS logBin,
            @@transaction_isolation AS isolation,
            @@time_zone AS timeZone, @@system_time_zone AS systemTimeZone`
  );

  const nm = path.join(REPO_ROOT, "node_modules");
  // What the measurement was taken against: the code under test is client/ and
  // server/. Untracked bench files are expected; changes under client/ or
  // server/ would mean the numbers describe an unpublished build.
  const codeChanges = git(["status", "--porcelain", "--", "client", "server"]);
  // When the code under test is uncommitted, a hash of exactly what differs
  // from the commit, so a run can still be tied to the code that produced it.
  const codeDiff = codeChanges ? git(["diff", "HEAD", "--", "client", "server"]) : null;

  return {
    machine: {
      cpu: cpus[0]?.model?.trim() ?? null,
      logicalCores: cpus.length,
      cpuNominalMHz: cpus[0]?.speed ?? null,
      memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
      os: `${os.type()} ${os.release()}`,
      osVersion: os.version(),
      arch: os.arch(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    software: {
      node: process.version,
      mysql: `${mysql.version} (${mysql.comment})`,
      express: packageVersion(path.join(SERVER_DIR, "node_modules", "express"), path.join(nm, "express")),
      mysql2: packageVersion(path.join(nm, "mysql2")),
      vite: packageVersion(path.join(nm, "vite")),
      vitePluginPwa: packageVersion(path.join(nm, "vite-plugin-pwa")),
      dexie: packageVersion(path.join(nm, "dexie")),
    },
    mysqlSettings: {
      innodbBufferPoolBytes: Number(mysql.bufferPool),
      innodbFlushLogAtTrxCommit: Number(mysql.flushLogAtTrxCommit),
      syncBinlog: Number(mysql.syncBinlog),
      binaryLog: Number(mysql.logBin) === 1,
      transactionIsolation: mysql.isolation,
      timeZone: mysql.timeZone,
      systemTimeZone: mysql.systemTimeZone,
    },
    code: {
      commit: git(["rev-parse", "HEAD"]),
      branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
      codeUnderTestModified: codeChanges === null ? null : codeChanges.length > 0,
      // Each porcelain line is "<status> <path>"; the status is one or two
      // characters, and git() trims the first line's leading space.
      uncommittedFiles: codeChanges
        ? codeChanges.split("\n").map((line) => line.trim().replace(/^\S+\s+/, ""))
        : [],
      uncommittedDiffSha256: codeDiff
        ? crypto.createHash("sha256").update(codeDiff).digest("hex")
        : null,
    },
  };
}
