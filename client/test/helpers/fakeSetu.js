// A phone and a server for tests that run the real client modules under Node:
// IndexedDB from fake-indexeddb (a devDependency), a stand-in `window` for the
// events the app dispatches, and a small fake of the server's API behind
// `fetch`. Imported FIRST by a test file, before any module that opens Dexie.

import "fake-indexeddb/auto";
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import Dexie from "dexie";

// Dexie.maxKey is one shared array object, and formStore.js puts it twice in
// one compound key ([org, maxKey, maxKey]). fake-indexeddb applies the
// IndexedDB spec's "seen" check across siblings and rejects that as a cycle
// (DataError); browsers accept it. Tests only: hand out a fresh [[]] each time,
// which compares exactly the same.
Object.defineProperty(Dexie, "maxKey", { get: () => [[]], configurable: true });

if (typeof globalThis.window === "undefined") {
  const target = new EventTarget();
  globalThis.window = target;
}

export const ORG = "11111111-1111-4111-8111-111111111111";
export const AREA = "22222222-2222-4222-8222-222222222222";
export const SERVER_TIME = "2026-12-10 10:00:00.000000";

let counter = 0;
const nextId = () => `${(counter += 1)}`.padStart(12, "0");

export function makeUser(overrides = {}) {
  return {
    id: crypto.randomUUID(),
    phone: `98${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`,
    password: "correct horse",
    fullName: "Asha Kamble",
    role: "field_worker",
    active: true,
    areaId: AREA,
    areaName: "Wadgaon",
    recoveryKey: crypto.randomBytes(32).toString("base64"),
    ...overrides,
  };
}

/**
 * The fake server. `users` by phone; `records` the server's copies by id;
 * `conflictIds` makes the next push of those ids answer conflict with
 * `conflictCopies[id]`; `reviews` and `pullRecords` are what the feeds hand
 * out; `calls` lists every request.
 */
export function createFakeServer() {
  const server = {
    users: new Map(),
    records: new Map(),
    conflictIds: new Set(),
    conflictCopies: new Map(),
    reviews: [],
    resolutions: [],
    pullRecords: [],
    calls: [],
    sessions: new Map(), // accessToken -> user
    // Photos (server/attachments/attachmentHandlers.js, in miniature):
    // id -> { decl, ownerId, status, chunks: { full: Map(n -> bytes), thumb }, files }.
    attachments: new Map(),
    chunkBytes: 1024,
    // Network trouble: `offline` makes every request fail as fetch does with
    // no connection; `offlineAfterChunks` turns it on after that many chunks.
    offline: false,
    offlineAfterChunks: null,
    chunksStored: 0,
    // One-shot refusals, by kind: "chunkHash" (a chunk damaged on the way),
    // "notAnImage" (complete), "rateLimited" (init).
    refuseNext: new Set(),
  };

  const json = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
  const PHOTO_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const photoIdsOf = (payload) =>
    Object.values(payload ?? {})
      .filter(Array.isArray)
      .flat()
      .filter((id) => typeof id === "string" && PHOTO_ID.test(id));

  function uploadStatus(upload) {
    const variant = (name) => {
      const { size } = upload.decl[name];
      const chunks = Math.max(1, Math.ceil(size / server.chunkBytes));
      const all = Array.from({ length: chunks }, (_, n) => n);
      const received = upload.status === "complete" ? all : all.filter((n) => upload.chunks[name].has(n));
      return { size, chunks, received, missing: all.filter((n) => !received.includes(n)) };
    };
    return { id: upload.decl.id, status: upload.status, chunkBytes: server.chunkBytes, full: variant("full"), thumb: variant("thumb") };
  }

  function attachmentRoute(method, parts, user, body, rawBody, headers) {
    const refuse = (status, reason) => json(status, { error: reason, reason });
    if (method === "POST" && parts.length === 0) {
      if (server.refuseNext.delete("rateLimited")) return refuse(429, "rate_limited");
      const existing = server.attachments.get(body.id);
      if (existing) return existing.ownerId === user.id ? json(200, uploadStatus(existing)) : refuse(409, "id_taken");
      const upload = { decl: body, ownerId: user.id, status: "uploading", chunks: { full: new Map(), thumb: new Map() }, files: {} };
      server.attachments.set(body.id, upload);
      return json(201, uploadStatus(upload));
    }
    const upload = server.attachments.get(parts[0]);
    if (!upload || upload.ownerId !== user.id) {
      // Viewing is not limited to the uploader; everything else is.
      if (!(method === "GET" && upload && (parts[1] === "full" || parts[1] === "thumb"))) return refuse(404, "not_found");
    }
    if (method === "GET" && parts[1] === "status") return json(200, uploadStatus(upload));
    if (method === "PUT" && parts[2] === "chunks") {
      const [, variant, , n] = parts;
      if (server.refuseNext.delete("chunkHash")) return refuse(422, "chunk_hash_mismatch");
      if (headers?.["X-Chunk-Sha256"] !== sha256(rawBody)) return refuse(422, "chunk_hash_mismatch");
      upload.chunks[variant].set(Number(n), Buffer.from(rawBody));
      server.chunksStored += 1;
      if (server.offlineAfterChunks !== null && server.chunksStored >= server.offlineAfterChunks) server.offline = true;
      return json(200, { id: upload.decl.id, variant, n: Number(n), stored: true });
    }
    if (method === "POST" && parts[1] === "complete") {
      if (upload.status === "complete") return json(200, uploadStatus(upload));
      const status = uploadStatus(upload);
      for (const variant of ["full", "thumb"]) {
        if (status[variant].missing.length > 0) return json(409, { reason: "missing_chunks", variant, missing: status[variant].missing });
      }
      if (server.refuseNext.delete("notAnImage")) return refuse(422, "not_an_image");
      for (const variant of ["full", "thumb"]) {
        const joined = Buffer.concat([...upload.chunks[variant].keys()].sort((a, b) => a - b).map((n) => upload.chunks[variant].get(n)));
        if (sha256(joined) !== upload.decl[variant].sha256) {
          upload.chunks[variant].clear();
          return json(422, { reason: "hash_mismatch", variant, restart: true });
        }
        upload.files[variant] = joined;
      }
      upload.status = "complete";
      return json(200, uploadStatus(upload));
    }
    if (method === "GET" && (parts[1] === "full" || parts[1] === "thumb")) {
      if (upload.status !== "complete") return refuse(404, "not_found");
      return new Response(upload.files[parts[1]], { status: 200, headers: { "Content-Type": upload.decl[parts[1]].mime } });
    }
    return refuse(404, "not_found");
  }

  function userFor(headers) {
    const auth = headers?.Authorization ?? headers?.authorization ?? "";
    return server.sessions.get(auth.replace(/^Bearer /, "")) ?? null;
  }

  function scope(user) {
    return { key: `area:${user.areaId}`, areaId: user.areaId, areaName: user.areaName };
  }

  server.fetch = async (path, init = {}) => {
    const method = init.method ?? "GET";
    // A photo chunk is raw bytes (apiFetch's rawBody); everything else JSON.
    const rawBody = init.body instanceof Uint8Array ? init.body : undefined;
    const body = init.body && !rawBody ? JSON.parse(init.body) : undefined;
    const url = new URL(path, "http://setu.test");
    if (server.offline) throw new TypeError("fetch failed");
    server.calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });

    if (url.pathname === "/api/auth/login") {
      const user = server.users.get(body.phone);
      if (!user || !user.active || user.password !== body.password) return json(401, { error: "Invalid credentials" });
      const accessToken = `access-${user.id}-${nextId()}`;
      server.sessions.set(accessToken, user);
      return json(200, {
        accessToken,
        refreshToken: `refresh-${user.id}-${nextId()}`,
        offlineHash: "$2b$10$notusedbythenewclientxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        recoveryKey: user.recoveryKey,
        profile: {
          id: user.id,
          fullName: user.fullName,
          phone: user.phone,
          role: user.role,
          organizationId: ORG,
          areaId: user.areaId,
          areaName: user.areaName,
        },
      });
    }
    if (url.pathname === "/api/auth/logout") return json(200, { success: true });

    const user = userFor(init.headers);
    if (!user) return json(401, { error: "Invalid token" });

    if (url.pathname === "/api/forms") return json(200, { forms: [] });
    if (url.pathname === "/api/devices/register") return json(200, { prefix: "K7QM" });

    if (url.pathname.startsWith("/api/attachments")) {
      const parts = url.pathname.slice("/api/attachments".length).split("/").filter(Boolean);
      return attachmentRoute(method, parts, user, body, rawBody, init.headers);
    }

    if (url.pathname === "/api/sync/push") {
      const results = body.records.map((wire) => {
        if (server.conflictIds.has(wire.id)) {
          server.conflictIds.delete(wire.id);
          return { id: wire.id, status: "conflict", server: server.conflictCopies.get(wire.id) };
        }
        const previous = server.records.get(wire.id);
        // Photos new to the record must be here whole (pushRules.attachmentsVerdict).
        const had = new Set(photoIdsOf(previous?.payload));
        const missing = photoIdsOf(wire.payload).filter(
          (id) => !had.has(id) && server.attachments.get(id)?.status !== "complete"
        );
        if (missing.length > 0) {
          return { id: wire.id, status: "retry", reason: "attachments_pending", message: "Photos have not finished uploading.", missing };
        }
        const version = (previous?.version ?? 0) + 1;
        server.records.set(wire.id, { ...wire, version, createdBy: previous?.createdBy ?? user.id });
        return {
          id: wire.id,
          status: "accepted",
          version,
          serverUpdatedAt: SERVER_TIME,
          areaId: user.areaId,
          shortCode: previous?.shortCode ?? wire.shortCode,
          deletedAt: wire.deleted ? SERVER_TIME : null,
        };
      });
      return json(200, { results });
    }

    const page = (key, rows) => json(200, { serverTime: SERVER_TIME, scope: scope(user), [key]: rows, hasMore: false });
    if (url.pathname === "/api/sync/resolutions") return page("resolutions", server.resolutions);
    if (url.pathname === "/api/sync/reviews") return page("reviews", server.reviews);
    if (url.pathname === "/api/sync/pull") return page("records", server.pullRecords);

    return json(404, { error: `no fake for ${method} ${url.pathname}` });
  };

  globalThis.fetch = server.fetch;
  return server;
}

/** A record as GET /api/sync/pull sends it. */
export function remoteRecord(overrides = {}) {
  return {
    id: crypto.randomUUID(),
    createdBy: crypto.randomUUID(),
    createdByName: "Meena Shinde",
    updatedBy: null,
    updatedByName: "Meena Shinde",
    areaId: AREA,
    deviceId: crypto.randomUUID(),
    formType: "household_survey",
    formVersion: 1,
    payload: { head_name: "Sunita Patil", phone: "9876543210", village: "वडगाव" },
    maskedFields: [],
    consent: null,
    version: 1,
    updatedAt: SERVER_TIME,
    deletedAt: null,
    shortCode: "K7QM-00001",
    ...overrides,
  };
}

/** Wipes the phone between tests: every table, and the key in memory. */
export async function resetPhone() {
  const { db } = await import("../../src/db/index.js");
  const { lockSession } = await import("../../src/crypto/keySession.js");
  lockSession("test");
  await db.transaction("rw", db.tables, () => Promise.all(db.tables.map((table) => table.clear())));
}

/** Every row of every table, as stored. */
export async function dumpDatabase() {
  const { db } = await import("../../src/db/index.js");
  const dump = {};
  for (const table of db.tables) dump[table.name] = await table.toArray();
  return dump;
}
