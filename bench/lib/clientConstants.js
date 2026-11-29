import fs from "node:fs";
import path from "node:path";
import { CLIENT_DIR } from "./config.js";

// The app's own batch and page sizes, timeouts and retry policy, read from the
// app's source at run time.
//
// syncEngine.js and api.js cannot be imported into Node: they open Dexie, which
// needs IndexedDB, and dispatch window events. Copying their constants into the
// harness would let the two drift — the app changes its page size and the
// measurements quietly describe a build nobody ships. Reading the source keeps
// the simulated device on whatever the app does today, and a missing or renamed
// constant stops the bench rather than falling back to a guess.

const SOURCES = {
  syncEngine: path.join(CLIENT_DIR, "src", "sync", "syncEngine.js"),
  api: path.join(CLIENT_DIR, "src", "lib", "api.js"),
};

const WANTED = {
  syncEngine: [
    "PUSH_BATCH_SIZE",
    "PULL_PAGE_SIZE",
    "MAX_PUSH_ATTEMPTS",
    "BASE_BACKOFF_MS",
    "MAX_BACKOFF_MS",
  ],
  api: ["REQUEST_TIMEOUT_MS"],
};

const STRING_CONSTANTS = {
  syncEngine: ["PUSH_PATH", "PULL_PATH", "RESOLUTIONS_PATH"],
  api: ["REFRESH_PATH"],
};

export function readNumberConstant(source, name) {
  const match = source.match(new RegExp(`^const ${name} = ([0-9_]+);`, "m"));
  if (!match) throw new Error(`could not find "const ${name} = <number>;" in the client source`);
  return Number(match[1].replaceAll("_", ""));
}

export function readStringConstant(source, name) {
  const match = source.match(new RegExp(`^const ${name} = "([^"]+)";`, "m"));
  if (!match) throw new Error(`could not find "const ${name} = "<string>";" in the client source`);
  return match[1];
}

function load() {
  const values = {};
  for (const [key, file] of Object.entries(SOURCES)) {
    const source = fs.readFileSync(file, "utf8");
    for (const name of WANTED[key]) values[name] = readNumberConstant(source, name);
    for (const name of STRING_CONSTANTS[key]) values[name] = readStringConstant(source, name);
  }
  return Object.freeze(values);
}

export const CLIENT_SYNC = load();
