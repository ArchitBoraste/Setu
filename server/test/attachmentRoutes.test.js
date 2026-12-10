import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createAttachmentHandlers } from "../attachments/attachmentHandlers.js";
import { createAttachmentStore } from "../attachments/attachmentStore.js";
import { createUploadLimiter } from "../attachments/uploadLimits.js";
import { GRANT_TTL_MS, issueGrant } from "../attachments/revealGrants.js";
import { sweepAbandonedUploads } from "../attachments/cleanup.js";

// The upload and viewing handlers against a fake database and a real
// temporary folder: the whole protocol (init, chunks, status, complete, view)
// as a phone drives it, and every way it refuses.

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0";
const AREA = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const OTHER_AREA = "6f5e4d3c-2b1a-4098-a7b6-c5d4e3f2a1b0";
const WORKER = "4a5b6c7d-8e9f-4a0b-8c1d-2e3f4a5b6c7d";
const NEIGHBOUR = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";
const STRANGER = "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d";
const SUPERVISOR = "5b6c7d8e-9fa0-4b1c-8d2e-3f4a5b6c7d8e";
const RECORD = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const PHOTO = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const PHOTO_2 = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";

const CHUNK = 64; // small chunks, so a few hundred bytes is several of them
const LIMITS = Object.freeze({
  chunkBytes: CHUNK,
  maxFullBytes: 4096,
  maxThumbBytes: 1024,
  maxPerRecord: 3,
  dailyBytesPerUser: 2000,
  abandonAfterMs: 24 * 60 * 60 * 1000,
});
const GRANT_KEY = Buffer.alloc(32, 7);

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function jpeg(length, seed = 1) {
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + seed) % 256;
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  return bytes;
}

function png(length) {
  const bytes = jpeg(length);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes;
}

const FULL = jpeg(200, 3); // 4 chunks: 64, 64, 64, 8
const THUMB = jpeg(70, 5); // 2 chunks: 64, 6

const WORKER_USER = { id: WORKER, role: "field_worker", organizationId: ORG, areaId: AREA };
const NEIGHBOUR_USER = { id: NEIGHBOUR, role: "field_worker", organizationId: ORG, areaId: AREA };
const STRANGER_USER = { id: STRANGER, role: "field_worker", organizationId: ORG, areaId: OTHER_AREA };
const SUPERVISOR_USER = { id: SUPERVISOR, role: "supervisor", organizationId: ORG, areaId: null };
const OUTSIDER_USER = { id: SUPERVISOR, role: "supervisor", organizationId: OTHER_ORG, areaId: null };

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// A fake database that understands exactly the handlers' statements
// ---------------------------------------------------------------------------

function fakeDb({ sensitive = false } = {}) {
  const attachments = new Map();
  const records = new Map();
  const calls = [];
  let clock = Date.parse("2026-12-10T10:00:00Z");

  const db = {
    attachments,
    records,
    calls,
    advance(ms) {
      clock += ms;
    },
    async query(sql, params) {
      calls.push({ sql, params });
      const text = sql.replace(/\s+/g, " ").trim();

      if (text.startsWith("SELECT a.id,")) {
        const row = attachments.get(params[0]);
        if (!row) return [[]];
        const record = records.get(row.recordId);
        const referenced = Boolean(record && (record.payload[row.fieldKey] ?? []).includes(row.id));
        return [
          [
            {
              ...row,
              recordFound: record ? row.recordId : null,
              recordOrganizationId: record?.organizationId ?? null,
              areaId: record?.areaId ?? null,
              createdBy: record?.createdBy ?? null,
              formType: record?.formType ?? null,
              consentWithdrawnAt: record?.consentWithdrawnAt ?? null,
              referenced: referenced ? 1 : 0,
            },
          ],
        ];
      }
      if (text.startsWith("SELECT") && text.includes("FROM attachments WHERE id = ?")) {
        const row = attachments.get(params[0]);
        return [row ? [{ ...row }] : []];
      }
      if (text.includes("FROM records WHERE id = ?")) {
        const record = records.get(params[0]);
        return [record ? [{ ...record }] : []];
      }
      if (text.startsWith("SELECT COUNT(*) AS count FROM attachments WHERE record_id = ?")) {
        return [[{ count: [...attachments.values()].filter((row) => row.recordId === params[0]).length }]];
      }
      if (text.startsWith("SELECT COALESCE(SUM(full_size + thumb_size), 0) AS bytes")) {
        const since = clock - 24 * 60 * 60 * 1000;
        const bytes = [...attachments.values()]
          .filter((row) => row.uploadedBy === params[0] && row.createdAtMs > since)
          .reduce((sum, row) => sum + row.fullSize + row.thumbSize, 0);
        return [[{ bytes }]];
      }
      if (text.startsWith("INSERT INTO attachments")) {
        const [id, organizationId, recordId, fieldKey, uploadedBy, fullSize, fullSha256, thumbSize, thumbSha256] = params;
        if (attachments.has(id)) throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
        attachments.set(id, {
          id,
          organizationId,
          recordId,
          fieldKey,
          uploadedBy,
          status: "uploading",
          fullSize,
          fullSha256,
          fullMime: null,
          thumbSize,
          thumbSha256,
          thumbMime: null,
          createdAtMs: clock,
        });
        return [{ affectedRows: 1 }];
      }
      if (text.startsWith("UPDATE attachments SET status = 'complete'")) {
        const [fullMime, thumbMime, id] = params;
        const row = attachments.get(id);
        if (!row || row.status !== "uploading") return [{ affectedRows: 0 }];
        Object.assign(row, { status: "complete", fullMime, thumbMime });
        return [{ affectedRows: 1 }];
      }
      if (text.includes("FROM form_definitions")) {
        return [
          [
            {
              formType: "survey",
              version: 1,
              fields: [
                { key: "household", type: "photo", maxCount: 2, sensitive },
                { key: "name", type: "text" },
              ],
            },
          ],
        ];
      }
      if (text.startsWith("SELECT id, organization_id AS organizationId, record_id AS recordId FROM attachments WHERE status = 'uploading'")) {
        const [seconds, limit] = params;
        const cutoff = clock - seconds * 1000;
        const rows = [...attachments.values()]
          .filter((row) => row.status === "uploading" && row.createdAtMs < cutoff)
          .slice(0, limit)
          .map(({ id, organizationId, recordId }) => ({ id, organizationId, recordId }));
        return [rows];
      }
      if (text.startsWith("DELETE FROM attachments WHERE id = ? AND status = 'uploading'")) {
        const row = attachments.get(params[0]);
        if (!row || row.status !== "uploading") return [{ affectedRows: 0 }];
        attachments.delete(params[0]);
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL: ${text.slice(0, 80)}`);
    },
  };
  return db;
}

// ---------------------------------------------------------------------------
// Requests and responses
// ---------------------------------------------------------------------------

function fakeResponse() {
  const pieces = [];
  let settle;
  const done = new Promise((resolve) => (settle = resolve));
  const res = new Writable({
    write(chunk, _encoding, callback) {
      pieces.push(Buffer.from(chunk));
      callback();
    },
  });
  res.on("finish", () => settle());
  Object.assign(res, {
    statusCode: 200,
    headers: {},
    body: undefined,
    headersSent: false,
    done,
    bytes: () => Buffer.concat(pieces),
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      if (typeof name === "object") for (const [key, v] of Object.entries(name)) this.headers[key] = v;
      else this.headers[name] = value;
      return this;
    },
    type(value) {
      this.headers["Content-Type"] = value;
      return this;
    },
    json(body) {
      this.body = body;
      settle();
      return this;
    },
  });
  const originalEnd = res.end.bind(res);
  res.end = (...args) => {
    settle();
    return originalEnd(...args);
  };
  return res;
}

function request(user, { params = {}, body, headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return { user, params, body, get: (name) => lower[name.toLowerCase()] };
}

function setup({ sensitive = false, rateMax = 10_000 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setu-attachments-"));
  roots.push(root);
  const db = fakeDb({ sensitive });
  const store = createAttachmentStore(root);
  let clock = 0;
  const limiter = createUploadLimiter({
    limits: { perUser: { max: rateMax, windowMs: 60_000 }, sweepEveryMs: 60_000 },
    now: () => clock,
  });
  const handlers = createAttachmentHandlers({ db, store, limits: LIMITS, limiter, grantKey: GRANT_KEY, now: () => 1_000 });

  async function call(name, user, args) {
    const res = fakeResponse();
    await handlers[name](request(user, args), res);
    await res.done;
    return res;
  }

  const declaration = (overrides = {}) => ({
    id: PHOTO,
    recordId: RECORD,
    fieldKey: "household",
    full: { size: FULL.length, sha256: sha(FULL) },
    thumb: { size: THUMB.length, sha256: sha(THUMB) },
    ...overrides,
  });

  const init = (user = WORKER_USER, overrides) => call("init", user, { body: declaration(overrides) });
  const status = (user = WORKER_USER, id = PHOTO) => call("status", user, { params: { id } });
  const complete = (user = WORKER_USER, id = PHOTO) => call("complete", user, { params: { id } });

  function chunk(variant, n, { user = WORKER_USER, id = PHOTO, bytes, hash } = {}) {
    const source = variant === "full" ? FULL : THUMB;
    const piece = bytes ?? source.subarray(n * CHUNK, (n + 1) * CHUNK);
    return call("chunk", user, {
      params: { id, variant, n: String(n) },
      body: piece,
      headers: { "X-Chunk-Sha256": hash ?? sha(piece) },
    });
  }

  async function uploadAll(user = WORKER_USER, id = PHOTO) {
    for (let n = 0; n < Math.ceil(FULL.length / CHUNK); n += 1) await chunk("full", n, { user, id });
    for (let n = 0; n < Math.ceil(THUMB.length / CHUNK); n += 1) await chunk("thumb", n, { user, id });
  }

  function view(variant, user, { id = PHOTO, headers } = {}) {
    return call(variant === "full" ? "viewFull" : "viewThumb", user, { params: { id }, headers });
  }

  function saveRecord(overrides = {}) {
    db.records.set(RECORD, {
      organizationId: ORG,
      areaId: AREA,
      createdBy: WORKER,
      formType: "survey",
      consentWithdrawnAt: null,
      payload: { household: [PHOTO], name: "Patil" },
      ...overrides,
    });
  }

  return {
    root,
    db,
    store,
    init,
    status,
    chunk,
    complete,
    uploadAll,
    view,
    saveRecord,
    advanceLimiter: (ms) => (clock += ms),
  };
}

const where = { organizationId: ORG, recordId: RECORD, id: PHOTO };

// ---------------------------------------------------------------------------

describe("upload: the whole protocol", () => {
  test("init, every chunk, complete: both files assembled, checked and marked complete", async () => {
    const app = setup();
    const started = await app.init();
    assert.equal(started.statusCode, 201);
    assert.deepEqual(started.body.full.missing, [0, 1, 2, 3]);
    assert.deepEqual(started.body.thumb.missing, [0, 1]);

    await app.uploadAll();
    const done = await app.complete();
    assert.equal(done.statusCode, 200);
    assert.equal(done.body.status, "complete");
    assert.deepEqual(done.body.full.missing, []);

    const row = app.db.attachments.get(PHOTO);
    assert.equal(row.status, "complete");
    assert.equal(row.fullMime, "image/jpeg");
    assert.equal(row.thumbMime, "image/jpeg");

    const dir = path.join(app.root, ORG, RECORD, PHOTO);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["full", "thumb"], "chunk files are gone once joined");
    assert.ok(fs.readFileSync(path.join(dir, "full")).equals(FULL));
    assert.ok(fs.readFileSync(path.join(dir, "thumb")).equals(THUMB));
  });

  test("resume: status lists what arrived, and only the rest is sent", async () => {
    const app = setup();
    await app.init();
    await app.chunk("full", 0);
    await app.chunk("full", 2);
    await app.chunk("thumb", 1);

    const resumed = await app.status();
    assert.deepEqual(resumed.body.full.received, [0, 2]);
    assert.deepEqual(resumed.body.full.missing, [1, 3]);
    assert.deepEqual(resumed.body.thumb.missing, [0]);

    for (const n of resumed.body.full.missing) await app.chunk("full", n);
    for (const n of resumed.body.thumb.missing) await app.chunk("thumb", n);
    assert.equal((await app.complete()).body.status, "complete");
  });

  test("init again with the same declaration answers where the upload got to; a different one is 409", async () => {
    const app = setup();
    await app.init();
    await app.chunk("full", 1);
    const again = await app.init();
    assert.equal(again.statusCode, 200);
    assert.deepEqual(again.body.full.received, [1]);

    const changed = await app.init(WORKER_USER, { thumb: { size: 10, sha256: sha(Buffer.alloc(10)) } });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.body.reason, "id_taken");
    const someoneElse = await app.init(NEIGHBOUR_USER);
    assert.equal(someoneElse.statusCode, 409);
  });

  test("a chunk sent twice is stored once; after complete, chunks change nothing", async () => {
    const app = setup();
    await app.init();
    assert.equal((await app.chunk("full", 0)).body.stored, true);
    assert.equal((await app.chunk("full", 0)).body.stored, true);
    await app.uploadAll();
    await app.complete();
    const late = await app.chunk("full", 0);
    assert.equal(late.statusCode, 200);
    assert.equal(late.body.stored, false);
    assert.equal((await app.complete()).body.status, "complete", "complete is idempotent too");
  });

  test("complete with chunks missing names them and changes nothing", async () => {
    const app = setup();
    await app.init();
    await app.chunk("full", 0);
    const early = await app.complete();
    assert.equal(early.statusCode, 409);
    assert.equal(early.body.reason, "missing_chunks");
    assert.deepEqual(early.body.missing, [1, 2, 3]);
    assert.equal(app.db.attachments.get(PHOTO).status, "uploading");
  });
});

describe("upload: hashes and magic bytes", () => {
  test("a chunk whose bytes do not match its hash is refused and not stored", async () => {
    const app = setup();
    await app.init();
    const bad = await app.chunk("full", 0, { hash: sha(Buffer.from("something else")) });
    assert.equal(bad.statusCode, 422);
    assert.equal(bad.body.reason, "chunk_hash_mismatch");
    assert.deepEqual((await app.status()).body.full.received, []);
  });

  test("a chunk of the wrong length is refused", async () => {
    const app = setup();
    await app.init();
    const short = await app.chunk("full", 0, { bytes: FULL.subarray(0, 10) });
    assert.equal(short.statusCode, 422);
    assert.equal(short.body.reason, "chunk_size_mismatch");
  });

  test("a chunk number past the end is refused", async () => {
    const app = setup();
    await app.init();
    const res = await app.chunk("full", 9, { bytes: FULL.subarray(0, 8) });
    assert.equal(res.statusCode, 400);
  });

  test("chunks that each match but join into the wrong file: complete refuses and asks for a restart", async () => {
    const app = setup();
    // Declared hash of a different file of the same size.
    const other = jpeg(FULL.length, 99);
    await app.init(WORKER_USER, { full: { size: FULL.length, sha256: sha(other) } });
    await app.uploadAll();
    const res = await app.complete();
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.reason, "hash_mismatch");
    assert.equal(res.body.restart, true);
    assert.equal(app.db.attachments.get(PHOTO).status, "uploading");
    assert.deepEqual((await app.status()).body.full.received, [], "the chunks are dropped, to be sent again");
  });

  test("a PNG (or anything but JPEG and WebP) is refused at complete, whatever it declared", async () => {
    const app = setup();
    const fake = png(FULL.length);
    await app.init(WORKER_USER, { full: { size: fake.length, sha256: sha(fake) } });
    for (let n = 0; n < 4; n += 1) {
      const piece = fake.subarray(n * CHUNK, (n + 1) * CHUNK);
      await app.chunk("full", n, { bytes: piece });
    }
    for (let n = 0; n < 2; n += 1) await app.chunk("thumb", n);
    const res = await app.complete();
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.reason, "not_an_image");
    assert.equal(res.body.restart, false);
    assert.equal(app.db.attachments.get(PHOTO).status, "uploading");
  });

  test("a body that is not raw bytes is refused", async () => {
    const app = setup();
    await app.init();
    const res = fakeResponse();
    const handlers = createAttachmentHandlers({
      db: app.db,
      store: app.store,
      limits: LIMITS,
      limiter: createUploadLimiter(),
      grantKey: GRANT_KEY,
    });
    await handlers.chunk(request(WORKER_USER, { params: { id: PHOTO, variant: "full", n: "0" }, body: { x: 1 } }), res);
    assert.equal(res.statusCode, 415);
  });
});

describe("upload: whose, and how much", () => {
  test("an upload in progress is someone else's 'not found': status, chunk and complete", async () => {
    const app = setup();
    await app.init();
    assert.equal((await app.status(NEIGHBOUR_USER)).statusCode, 404);
    assert.equal((await app.chunk("full", 0, { user: NEIGHBOUR_USER })).statusCode, 404);
    assert.equal((await app.complete(NEIGHBOUR_USER)).statusCode, 404);
    assert.equal((await app.status(OUTSIDER_USER)).statusCode, 404);
  });

  test("a record the server has must be one the uploader may write", async () => {
    const app = setup();
    app.saveRecord();
    assert.equal((await app.init(STRANGER_USER)).statusCode, 404, "another area's record");
    assert.equal((await app.init(OUTSIDER_USER)).statusCode, 404, "another organisation's record");
    assert.equal((await app.init(NEIGHBOUR_USER)).statusCode, 201, "a colleague in the same area");
  });

  test("a withdrawn record takes no photos", async () => {
    const app = setup();
    app.saveRecord({ consentWithdrawnAt: "2026-12-09 10:00:00.000" });
    const res = await app.init();
    assert.equal(res.statusCode, 410);
    assert.equal(res.body.reason, "consent_withdrawn");
  });

  test("a record holds at most maxPerRecord photos", async () => {
    const app = setup();
    const ids = [PHOTO, PHOTO_2, "7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c"];
    for (const id of ids) assert.equal((await app.init(WORKER_USER, { id })).statusCode, 201);
    const fourth = await app.init(WORKER_USER, { id: "7d7d7d7d-7d7d-4d7d-8d7d-7d7d7d7d7d7d" });
    assert.equal(fourth.statusCode, 409);
    assert.equal(fourth.body.reason, "too_many_photos");
  });

  test("the daily cap counts declared bytes over 24 hours and answers 429 with Retry-After", async () => {
    const app = setup();
    // 270 bytes a photo; the cap is 2000.
    for (let i = 0; i < 7; i += 1) {
      const id = `7${i}000000-0000-4000-8000-000000000000`;
      const recordId = `3${i}000000-0000-4000-8000-000000000000`;
      assert.equal((await app.init(WORKER_USER, { id, recordId })).statusCode, 201);
    }
    const over = await app.init(WORKER_USER, { id: "79000000-0000-4000-8000-000000000000", recordId: "39000000-0000-4000-8000-000000000000" });
    assert.equal(over.statusCode, 429);
    assert.equal(over.body.reason, "daily_cap");
    assert.equal(over.headers["Retry-After"], "3600");

    app.db.advance(24 * 60 * 60 * 1000 + 1);
    const nextDay = await app.init(WORKER_USER, { id: "79000000-0000-4000-8000-000000000000", recordId: "39000000-0000-4000-8000-000000000000" });
    assert.equal(nextDay.statusCode, 201);
  });

  test("a file larger than the limit is refused at init with 413", async () => {
    const app = setup();
    const res = await app.init(WORKER_USER, { full: { size: LIMITS.maxFullBytes + 1, sha256: sha(FULL) } });
    assert.equal(res.statusCode, 413);
    assert.equal(res.body.reason, "too_large");
  });

  test("the rate limit refuses with 429 and Retry-After before touching the database", async () => {
    const app = setup({ rateMax: 3 });
    await app.init();
    await app.status();
    await app.chunk("full", 0);
    const before = app.db.calls.length;
    const refused = await app.chunk("full", 1);
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.body.reason, "rate_limited");
    assert.ok(Number(refused.headers["Retry-After"]) >= 1);
    assert.equal(app.db.calls.length, before);

    app.advanceLimiter(60_000);
    assert.equal((await app.chunk("full", 1)).statusCode, 200);
  });
});

describe("viewing", () => {
  async function uploaded(options) {
    const app = setup(options);
    await app.init();
    await app.uploadAll();
    await app.complete();
    app.saveRecord();
    return app;
  }

  test("streams the file with its type, length, ETag and no-store", async () => {
    const app = await uploaded();
    const res = await app.view("full", WORKER_USER);
    assert.equal(res.statusCode, 200);
    assert.ok(res.bytes().equals(FULL));
    assert.equal(res.headers["Content-Type"], "image/jpeg");
    assert.equal(res.headers["Content-Length"], String(FULL.length));
    assert.equal(res.headers.ETag, `"${sha(FULL)}"`);
    assert.equal(res.headers["Cache-Control"], "private, no-store");
    assert.equal(res.headers["X-Content-Type-Options"], "nosniff");

    const thumb = await app.view("thumb", NEIGHBOUR_USER);
    assert.ok(thumb.bytes().equals(THUMB), "anyone who may see the record sees its photos");
  });

  test("If-None-Match with the ETag answers 304 with no body, after the scope check", async () => {
    const app = await uploaded();
    const etag = `"${sha(THUMB)}"`;
    const fresh = await app.view("thumb", WORKER_USER, { headers: { "If-None-Match": etag } });
    assert.equal(fresh.statusCode, 304);
    assert.equal(fresh.bytes().length, 0);
    const stranger = await app.view("thumb", STRANGER_USER, { headers: { "If-None-Match": etag } });
    assert.equal(stranger.statusCode, 404, "an ETag proves nothing about who may look");
  });

  test("out of scope, another organisation, unfinished or no record: all 'not found'", async () => {
    const app = await uploaded();
    assert.equal((await app.view("full", STRANGER_USER)).statusCode, 404);
    assert.equal((await app.view("full", OUTSIDER_USER)).statusCode, 404);

    const unpushed = setup();
    await unpushed.init();
    await unpushed.uploadAll();
    await unpushed.complete();
    assert.equal((await unpushed.view("full", WORKER_USER)).statusCode, 404, "record not pushed yet");

    const half = setup();
    await half.init();
    half.saveRecord();
    assert.equal((await half.view("full", WORKER_USER)).statusCode, 404, "upload not finished");
  });

  test("a photo the record no longer names is not shown", async () => {
    const app = await uploaded();
    app.saveRecord({ payload: { household: [PHOTO_2] } });
    assert.equal((await app.view("full", WORKER_USER)).statusCode, 404);
  });

  test("a withdrawn record's photo answers 410", async () => {
    const app = await uploaded();
    app.saveRecord({ consentWithdrawnAt: "2026-12-10 09:00:00.000" });
    assert.equal((await app.view("thumb", WORKER_USER)).statusCode, 410);
  });

  test("a sensitive photo: whole for the field worker, masked for a supervisor until revealed", async () => {
    const app = await uploaded({ sensitive: true });
    assert.equal((await app.view("full", WORKER_USER)).statusCode, 200);

    const masked = await app.view("full", SUPERVISOR_USER);
    assert.equal(masked.statusCode, 403);
    assert.equal(masked.body.reason, "masked");

    const grant = issueGrant({ key: GRANT_KEY, userId: SUPERVISOR, attachmentId: PHOTO, now: 0 });
    const revealed = await app.view("full", SUPERVISOR_USER, { headers: { "X-Reveal-Grant": grant } });
    assert.equal(revealed.statusCode, 200);
    assert.ok(revealed.bytes().equals(FULL));

    const forOther = issueGrant({ key: GRANT_KEY, userId: SUPERVISOR, attachmentId: PHOTO_2, now: 0 });
    assert.equal((await app.view("full", SUPERVISOR_USER, { headers: { "X-Reveal-Grant": forOther } })).statusCode, 403);
    const expired = issueGrant({ key: GRANT_KEY, userId: SUPERVISOR, attachmentId: PHOTO, now: -10 * 60 * 1000 });
    assert.equal((await app.view("full", SUPERVISOR_USER, { headers: { "X-Reveal-Grant": expired } })).statusCode, 403);

    // Passed on to a colleague (an admin of the same organisation), the grant
    // opens nothing: they reveal for themselves, and that is logged for them.
    const colleague = { id: "9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c9c", role: "admin", organizationId: ORG, areaId: null };
    const reused = await app.view("full", colleague, { headers: { "X-Reveal-Grant": grant } });
    assert.equal(reused.statusCode, 403);
    assert.equal(reused.body.reason, "masked");
  });

  test("a revealed photo is still answered no-store, so no browser cache keeps it", async () => {
    const app = await uploaded({ sensitive: true });
    const grant = issueGrant({ key: GRANT_KEY, userId: SUPERVISOR, attachmentId: PHOTO, now: 0 });
    const revealed = await app.view("thumb", SUPERVISOR_USER, { headers: { "X-Reveal-Grant": grant } });
    assert.equal(revealed.statusCode, 200);
    assert.equal(revealed.headers["Cache-Control"], "private, no-store");
    // And short-lived: five minutes at most, then reveal again (and be logged again).
    assert.ok(GRANT_TTL_MS <= 5 * 60 * 1000);
  });

  test("a photo on an ordinary question needs no grant", async () => {
    const app = await uploaded();
    assert.equal((await app.view("full", SUPERVISOR_USER)).statusCode, 200);
  });
});

describe("cleanup of abandoned uploads", () => {
  test("an unfinished upload older than 24 hours loses its row and files; finished and recent ones stay", async () => {
    const app = setup();
    await app.init();
    await app.chunk("full", 0);
    await app.init(WORKER_USER, { id: PHOTO_2 });
    await app.uploadAll(WORKER_USER, PHOTO_2);
    await app.complete(WORKER_USER, PHOTO_2);

    app.db.advance(LIMITS.abandonAfterMs + 1000);
    const recent = "7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e";
    await app.init(WORKER_USER, { id: recent });

    const swept = await sweepAbandonedUploads({ db: app.db, store: app.store, abandonAfterMs: LIMITS.abandonAfterMs });
    assert.equal(swept, 1);
    assert.equal(app.db.attachments.has(PHOTO), false);
    assert.equal(app.db.attachments.has(PHOTO_2), true);
    assert.equal(app.db.attachments.has(recent), true);
    assert.equal(fs.existsSync(path.join(app.root, ORG, RECORD, PHOTO)), false);
    assert.ok(fs.existsSync(path.join(app.root, ORG, RECORD, PHOTO_2, "full")));
  });
});

describe("attachment store", () => {
  test("deleteRecordFiles removes every photo of one record and nothing else", async () => {
    const app = setup();
    const otherRecord = "3e3e3e3e-3e3e-4e3e-8e3e-3e3e3e3e3e3e";
    await app.store.writeChunk(where, "full", 0, Buffer.from("a"));
    await app.store.writeChunk({ ...where, recordId: otherRecord }, "full", 0, Buffer.from("b"));
    await app.store.deleteRecordFiles(ORG, RECORD);
    assert.equal(fs.existsSync(path.join(app.root, ORG, RECORD)), false);
    assert.ok(fs.existsSync(path.join(app.root, ORG, otherRecord, PHOTO)));
  });

  test("refuses to build a path from anything but ids and a known variant", async () => {
    const app = setup();
    await assert.rejects(app.store.writeChunk({ ...where, id: "../../etc" }, "full", 0, Buffer.from("x")), /not an id/);
    await assert.rejects(app.store.writeChunk(where, "../full", 0, Buffer.from("x")), /not a variant/);
    await assert.rejects(app.store.deleteRecordFiles(ORG, ".."), /not an id/);
  });
});
