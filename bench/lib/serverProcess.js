import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { BENCH_ACCESS_TOKEN_TTL, BENCH_DB, BENCH_PORT, SERVER_DIR } from "./config.js";

// Runs the real server (server/index.js, unmodified) against setu_bench.
//
// Configuration is passed in the child's environment, never by editing .env.
// The server loads server/.env with dotenv, which does not override variables
// that are already set, so DB_NAME and PORT given here win and the developer's
// .env supplies only the connection details. JWT_SECRET is a fresh random
// value per run: a token minted by the bench server is useless against the
// developer's own server, and the other way round.

function portAnswers(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function getJson(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path, timeout: 2_000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/**
 * @param {object} options
 * @param {string} options.logFile  where the server's stdout and stderr go
 */
export async function startBenchServer({ logFile }) {
  if (await portAnswers(BENCH_PORT)) {
    throw new Error(
      `something is already listening on port ${BENCH_PORT}; the bench will not share a port ` +
        `with a server it did not start (it could be pointed at the app database)`
    );
  }

  const log = fs.createWriteStream(logFile, { flags: "a" });
  const env = {
    ...process.env,
    DB_NAME: BENCH_DB,
    PORT: String(BENCH_PORT),
    JWT_SECRET: crypto.randomBytes(32).toString("hex"),
    // The server refuses to boot in production without one (auth/recoveryKeys.js).
    // Fresh per run like JWT_SECRET: the bench never recovers a phone's data key.
    RECOVERY_MASTER_KEY: crypto.randomBytes(32).toString("base64"),
    ACCESS_TOKEN_TTL: BENCH_ACCESS_TOKEN_TTL,
    REFRESH_TOKEN_DAYS: "30",
    NODE_ENV: "production",
  };

  const child = spawn(process.execPath, ["index.js"], {
    cwd: SERVER_DIR,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  let exited = null;
  child.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  const stop = async () => {
    if (exited) return;
    child.kill();
    for (let i = 0; i < 50 && !exited; i += 1) await sleep(100);
    log.end();
  };

  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (exited) throw new Error(`bench server exited during start-up (${JSON.stringify(exited)}); see ${logFile}`);
      if (Date.now() > deadline) throw new Error(`bench server did not answer within 30 s; see ${logFile}`);
      try {
        const health = await getJson(BENCH_PORT, "/api/health");
        if (health.status === 200) break;
      } catch {
        // not listening yet
      }
      await sleep(200);
    }

    // THE GUARD. Before anything is written through this server, prove it is
    // connected to setu_bench: SHOW TABLES on its pool must list the marker
    // table that only the bench database has.
    const dbHealth = await getJson(BENCH_PORT, "/api/db-health");
    const tables = (dbHealth.body?.tables ?? []).map((row) => Object.values(row)[0]);
    if (!tables.includes("bench_meta")) {
      throw new Error(
        `the server on port ${BENCH_PORT} is not connected to ${BENCH_DB} (no bench_meta table); stopping before any write`
      );
    }
  } catch (error) {
    await stop();
    throw error;
  }

  return { port: BENCH_PORT, pid: child.pid, stop, nodeEnv: env.NODE_ENV, accessTokenTtl: env.ACCESS_TOKEN_TTL };
}
