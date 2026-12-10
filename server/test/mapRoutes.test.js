import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { createMapHandlers } from "../maps/mapHandlers.js";
import { createMapPackStore } from "../maps/mapPackStore.js";
import { packEtag, packVersion } from "../maps/mapRules.js";
import { WADGAON_BBOX, pmtilesHeader } from "./helpers/pmtiles.js";

// The map handlers against a fake database and a real temporary folder: who
// gets which area's map, what the metadata says, and the Range protocol a
// phone's pmtiles reader speaks. Then the router itself, mounted in Express,
// for the one thing a handler test cannot show: no token, no map.

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9e8d7c6b-5a49-4382-a716-05f4e3d2c1b0";
const AREA = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
const OTHER_AREA = "6f5e4d3c-2b1a-4098-a7b6-c5d4e3f2a1b0";
const FOREIGN_AREA = "0f0e0d0c-0b0a-4908-a706-050403020100";
const NO_PACK_AREA = "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c";

const WORKER = { id: "4a5b6c7d-8e9f-4a0b-8c1d-2e3f4a5b6c7d", role: "field_worker", organizationId: ORG, areaId: AREA };
const STRANGER = { ...WORKER, id: "0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d", areaId: OTHER_AREA };
const NO_AREA_WORKER = { ...WORKER, id: "1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a", areaId: null };
const SUPERVISOR = { id: "5b6c7d8e-9fa0-4b1c-8d2e-3f4a5b6c7d8e", role: "supervisor", organizationId: ORG, areaId: null };
const ADMIN = { ...SUPERVISOR, role: "admin" };

const AREAS = [
  { id: AREA, organizationId: ORG, name: "Wadgaon", bbox: WADGAON_BBOX },
  { id: OTHER_AREA, organizationId: ORG, name: "Katraj", bbox: null },
  { id: NO_PACK_AREA, organizationId: ORG, name: "Dhankawadi", bbox: null },
  { id: FOREIGN_AREA, organizationId: OTHER_ORG, name: "Elsewhere", bbox: null },
];

// A pack: a real header and then bytes whose values say where they are.
const BODY_LENGTH = 1000;
function packBytes(bounds = WADGAON_BBOX) {
  const header = pmtilesHeader({ bounds });
  const bytes = Buffer.alloc(header.length + BODY_LENGTH);
  bytes.set(header, 0);
  for (let i = header.length; i < bytes.length; i += 1) bytes[i] = i % 251;
  return bytes;
}

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function rowOf(area) {
  const box = area.bbox;
  const decimal = (value) => (value == null ? null : value.toFixed(6));
  return {
    id: area.id,
    organizationId: area.organizationId,
    name: area.name,
    bboxWest: decimal(box?.west),
    bboxSouth: decimal(box?.south),
    bboxEast: decimal(box?.east),
    bboxNorth: decimal(box?.north),
  };
}

// Understands exactly the handlers' three statements.
function fakeDb() {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/WHERE organization_id = \? AND id = \?/.test(sql)) {
        const [org, id] = params;
        return [AREAS.filter((a) => a.organizationId === org && a.id === id).map(rowOf)];
      }
      if (/WHERE organization_id = \?/.test(sql)) {
        return [AREAS.filter((a) => a.organizationId === params[0]).map(rowOf)];
      }
      if (/WHERE id = \?/.test(sql)) {
        return [AREAS.filter((a) => a.id === params[0]).map(rowOf)];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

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

function request(user, { params = {}, headers = {} } = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return { user, params, get: (name) => lower[name.toLowerCase()] };
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setu-maps-"));
  roots.push(root);
  const store = createMapPackStore(root);
  const bytes = packBytes();
  fs.writeFileSync(store.fileOf(AREA), bytes);
  fs.writeFileSync(store.fileOf(OTHER_AREA), packBytes({ west: 73.85, south: 18.44, east: 73.87, north: 18.46 }));
  fs.writeFileSync(store.fileOf(FOREIGN_AREA), packBytes());
  const db = fakeDb();
  const handlers = createMapHandlers({ db, store });

  async function call(name, user, args) {
    const res = fakeResponse();
    await handlers[name](request(user, args), res);
    await res.done;
    return res;
  }

  const etag = () => {
    const stat = fs.statSync(store.fileOf(AREA));
    return packEtag(packVersion({ size: stat.size, mtimeMs: stat.mtimeMs }));
  };

  return {
    root,
    store,
    db,
    bytes,
    etag,
    list: (user) => call("list", user, {}),
    meta: (user, areaId = AREA) => call("meta", user, { params: { areaId } }),
    pack: (user, { areaId = AREA, headers } = {}) => call("pack", user, { params: { areaId }, headers }),
  };
}

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

describe("who gets which map", () => {
  test("a field worker lists only their own area", async () => {
    const { list } = setup();
    const res = await list(WORKER);
    assert.deepEqual(res.body.areas.map((a) => a.areaName), ["Wadgaon"]);
    assert.equal(res.headers["Cache-Control"], "private, no-store");
  });

  test("a worker with no area lists none, without asking the database", async () => {
    const { list, db } = setup();
    const res = await list(NO_AREA_WORKER);
    assert.deepEqual(res.body.areas, []);
    assert.equal(db.calls.length, 0);
  });

  test("supervisors and admins list every area of their organisation, never another's", async () => {
    for (const user of [SUPERVISOR, ADMIN]) {
      const { list } = setup();
      const res = await list(user);
      const names = res.body.areas.map((a) => a.areaName).sort();
      assert.deepEqual(names, ["Dhankawadi", "Katraj", "Wadgaon"]);
    }
  });

  test("another area's or another organisation's map is a 404, like an id that names nothing", async () => {
    const { meta, pack } = setup();
    for (const [user, areaId] of [
      [WORKER, OTHER_AREA],
      [STRANGER, AREA],
      [NO_AREA_WORKER, AREA],
      [SUPERVISOR, FOREIGN_AREA],
      [WORKER, "7f7f7f7f-7f7f-4f7f-8f7f-7f7f7f7f7f7f"],
      [WORKER, "../../etc/passwd"],
      [WORKER, AREA.toUpperCase() + "x"],
    ]) {
      const m = await meta(user, areaId);
      assert.equal(m.statusCode, 404, `${user.id} ${areaId} meta`);
      const p = await pack(user, { areaId });
      assert.equal(p.statusCode, 404, `${user.id} ${areaId} pack`);
      assert.equal(p.bytes().length, 0);
    }
  });

  test("a worker moved to another area gets that area's map on the next request", async () => {
    const { meta } = setup();
    assert.equal((await meta(WORKER, AREA)).statusCode, 200);
    const moved = { ...WORKER, areaId: OTHER_AREA };
    assert.equal((await meta(moved, AREA)).statusCode, 404);
    assert.equal((await meta(moved, OTHER_AREA)).statusCode, 200);
  });
});

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------

describe("GET /api/maps/:areaId", () => {
  test("names the area, its box and the pack's size, version and zooms", async () => {
    const { meta, bytes, etag } = setup();
    const res = await meta(WORKER);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.areaId, AREA);
    assert.equal(res.body.areaName, "Wadgaon");
    assert.deepEqual(res.body.bbox, WADGAON_BBOX);
    assert.equal(res.body.pack.bytes, bytes.length);
    assert.equal(`"${res.body.pack.version}"`, etag());
    assert.equal(res.body.pack.minZoom, 0);
    assert.equal(res.body.pack.maxZoom, 15);
    assert.deepEqual(res.body.pack.bounds, WADGAON_BBOX);
    assert.equal(res.headers["Cache-Control"], "private, no-store");
  });

  test("an area with no pack placed says so, and the pack route answers no_pack", async () => {
    const { meta, pack } = setup();
    assert.equal((await meta(SUPERVISOR, NO_PACK_AREA)).body.pack, null);
    const res = await pack(SUPERVISOR, { areaId: NO_PACK_AREA });
    assert.equal(res.statusCode, 404);
    assert.equal(res.body.reason, "no_pack");
  });

  test("a file that is not a PMTiles vector pack counts as no pack", async () => {
    const { meta, store } = setup();
    fs.writeFileSync(store.fileOf(NO_PACK_AREA), Buffer.from("<html>not a map</html>"));
    assert.equal((await meta(SUPERVISOR, NO_PACK_AREA)).body.pack, null);
  });

  test("replacing the file changes the version", async () => {
    const { meta, store } = setup();
    const before = (await meta(WORKER)).body.pack.version;
    const bigger = Buffer.concat([packBytes(), Buffer.alloc(10)]);
    fs.writeFileSync(store.fileOf(AREA), bigger);
    const after = (await meta(WORKER)).body.pack;
    assert.notEqual(after.version, before);
    assert.equal(after.bytes, bigger.length);
  });
});

// ---------------------------------------------------------------------------
// The file, with Range
// ---------------------------------------------------------------------------

describe("GET /api/maps/:areaId/pack", () => {
  test("the whole file, never cacheable, with Accept-Ranges and the ETag", async () => {
    const { pack, bytes, etag } = setup();
    const res = await pack(WORKER);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.bytes(), bytes);
    assert.equal(res.headers["Content-Length"], String(bytes.length));
    assert.equal(res.headers["Accept-Ranges"], "bytes");
    assert.equal(res.headers.ETag, etag());
    assert.equal(res.headers["Cache-Control"], "private, no-store");
    assert.equal(res.headers["Content-Range"], undefined);
  });

  test("one range is a 206 with exactly those bytes", async () => {
    const { pack, bytes } = setup();
    const res = await pack(WORKER, { headers: { Range: "bytes=0-126" } });
    assert.equal(res.statusCode, 206);
    assert.deepEqual(res.bytes(), bytes.subarray(0, 127));
    assert.equal(res.headers["Content-Range"], `bytes 0-126/${bytes.length}`);
    assert.equal(res.headers["Content-Length"], "127");

    const tail = await pack(WORKER, { headers: { Range: "bytes=-10" } });
    assert.equal(tail.statusCode, 206);
    assert.deepEqual(tail.bytes(), bytes.subarray(bytes.length - 10));

    const open = await pack(WORKER, { headers: { Range: `bytes=${bytes.length - 3}-` } });
    assert.deepEqual(open.bytes(), bytes.subarray(bytes.length - 3));
  });

  test("a range past the end is a 416 that says how long the file is", async () => {
    const { pack, bytes } = setup();
    const res = await pack(WORKER, { headers: { Range: `bytes=${bytes.length}-` } });
    assert.equal(res.statusCode, 416);
    assert.equal(res.headers["Content-Range"], `bytes */${bytes.length}`);
    assert.equal(res.bytes().length, 0);
  });

  test("several ranges, or a malformed one, get the whole file", async () => {
    const { pack, bytes } = setup();
    for (const range of ["bytes=0-10,20-30", "bytes=x-y", "lines=1-2"]) {
      const res = await pack(WORKER, { headers: { Range: range } });
      assert.equal(res.statusCode, 200, range);
      assert.equal(res.bytes().length, bytes.length);
    }
  });

  test("If-Range with an old version sends the whole new file, not a slice of it", async () => {
    const { pack, bytes, etag } = setup();
    const stale = await pack(WORKER, { headers: { Range: "bytes=0-9", "If-Range": '"old-version"' } });
    assert.equal(stale.statusCode, 200);
    assert.equal(stale.bytes().length, bytes.length);

    const current = await pack(WORKER, { headers: { Range: "bytes=0-9", "If-Range": etag() } });
    assert.equal(current.statusCode, 206);
    assert.equal(current.bytes().length, 10);
  });

  test("If-None-Match with the current version is a 304 with no body, after the scope check", async () => {
    const { pack, etag } = setup();
    const res = await pack(WORKER, { headers: { "If-None-Match": etag() } });
    assert.equal(res.statusCode, 304);
    assert.equal(res.bytes().length, 0);

    const outsider = await pack(STRANGER, { headers: { "If-None-Match": etag() } });
    assert.equal(outsider.statusCode, 404);
  });
});

// ---------------------------------------------------------------------------
// The router: sign-in first
// ---------------------------------------------------------------------------

describe("routes/maps.js", () => {
  let server;
  let base;

  before(async () => {
    // config/env.js refuses to load without these. Nothing here reaches
    // MySQL: requireAuth refuses before loadArea asks.
    process.env.DB_HOST ??= "127.0.0.1";
    process.env.DB_USER ??= "test";
    process.env.DB_NAME ??= "setu_test";
    process.env.JWT_SECRET ??= "test-secret-for-map-routes";
    const { default: express } = await import("express");
    const { default: mapRoutes } = await import("../routes/maps.js");
    const app = express();
    app.use("/api/maps", mapRoutes);
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${server.address().port}/api/maps`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    const { pool } = await import("../db/index.js");
    await pool.end().catch(() => {});
  });

  test("no token, or a forged one, is a 401 on every map route", async () => {
    for (const url of [base, `${base}/${AREA}`, `${base}/${AREA}/pack`]) {
      for (const headers of [{}, { Authorization: "Bearer not-a-token" }]) {
        const res = await fetch(url, { headers });
        assert.equal(res.status, 401, `${url} ${JSON.stringify(headers)}`);
      }
    }
  });

  test("the router signs in and reads the area from the database before every route", () => {
    const source = fs.readFileSync(new URL("../routes/maps.js", import.meta.url), "utf8");
    const guard = source.indexOf("router.use(requireAuth, loadArea);");
    assert.ok(guard > 0);
    for (const route of ['router.get("/"', 'router.get("/:areaId"', 'router.get("/:areaId/pack"']) {
      assert.ok(source.indexOf(route) > guard, route);
    }
    const index = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(index, /app\.use\("\/api\/maps", mapRoutes\)/);
  });
});
