import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { EtagMismatch } from "pmtiles";
import {
  PACK_STATE,
  QUOTA_MARGIN_BYTES,
  fitsQuota,
  formatBytes,
  packState,
  percentOf,
  versionFromEtag,
} from "../src/maps/packRules.js";
import {
  PACK_ERROR,
  deletePack,
  downloadPack,
  listLocalPacks,
  readLocalPack,
  requestPersistence,
} from "../src/maps/packStore.js";
import {
  AREA_DIRECTORY_URL,
  MAP_PACK_CACHE,
  areaNameFor,
  packMetaUrl,
  packUrl,
  readAreaDirectory,
  removeMapPacks,
  saveAreaDirectory,
} from "../src/maps/packCache.js";
import { ApiRangeSource, BlobSource } from "../src/maps/packSources.js";
import { bboxToForm, formToBbox, mapPackCommand } from "../src/admin/mapPackCommand.js";
import { fakeScope } from "./helpers/fakeCaches.js";

// Offline map packs on the phone: which state the screen shows, the download
// (progress, version, checks, quota), what is stored and where, and the two
// pmtiles sources the map reads from.

const ORG = "11111111-1111-4111-8111-111111111111";
const AREA = "22222222-2222-4222-8222-222222222222";
const OTHER_AREA = "33333333-3333-4333-8333-333333333333";
const BBOX = { west: 73.8, south: 18.44, east: 73.88, north: 18.49 };

function packBytes(length = 5000) {
  const bytes = new Uint8Array(length);
  bytes.set(new TextEncoder().encode("PMTiles"), 0);
  bytes[7] = 3;
  for (let i = 8; i < length; i += 1) bytes[i] = i % 251;
  return bytes;
}

function area({ version = "v1", bytes = 5000 } = {}) {
  return {
    areaId: AREA,
    areaName: "Wadgaon",
    bbox: BBOX,
    pack: { bytes, version, minZoom: 0, maxZoom: 15, bounds: BBOX },
  };
}

/** A pack response streamed in several chunks, as a slow connection delivers it. */
function packResponse(bytes, { etag = '"v1"', length = bytes.length, chunk = 1024 } = {}) {
  let offset = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + chunk));
      offset += chunk;
    },
  });
  return new Response(body, { headers: { "Content-Length": String(length), ETag: etag } });
}

describe("packState", () => {
  const local = { version: "v1", bytes: 5000 };
  test("from what the phone holds and what the server last said", () => {
    assert.equal(packState(null, area()), PACK_STATE.NOT_DOWNLOADED);
    assert.equal(packState(local, area()), PACK_STATE.CURRENT);
    assert.equal(packState(local, area({ version: "v2" })), PACK_STATE.UPDATE_AVAILABLE);
    assert.equal(packState(null, { ...area(), pack: null }), PACK_STATE.UNAVAILABLE);
    assert.equal(packState(local, { ...area(), pack: null }), PACK_STATE.WITHDRAWN);
    assert.equal(packState(local, null), PACK_STATE.WITHDRAWN);
  });

  test("offline, the phone's own copy is used unchecked", () => {
    assert.equal(packState(local, undefined), PACK_STATE.DOWNLOADED_UNCHECKED);
    assert.equal(packState(null, undefined), PACK_STATE.UNKNOWN);
  });

  test("helpers: versions from ETags, sizes, quota and progress", () => {
    assert.equal(versionFromEtag('"rs-abc"'), "rs-abc");
    assert.equal(versionFromEtag('W/"rs-abc"'), null);
    assert.equal(versionFromEtag(null), null);
    assert.equal(formatBytes(7_400_000), "7.4 MB");
    assert.equal(formatBytes(23_600_000), "24 MB");
    assert.equal(formatBytes(820_000), "820 KB");
    assert.equal(formatBytes(-1), "?");
    assert.equal(fitsQuota({ quota: 100e6, usage: 10e6 }, 50e6), true);
    assert.equal(fitsQuota({ quota: 100e6, usage: 60e6 }, 40e6), false);
    assert.equal(fitsQuota({ quota: 100e6, usage: 60e6 }, 40e6 - QUOTA_MARGIN_BYTES), true);
    assert.equal(fitsQuota(null, 1e12), true);
    assert.equal(percentOf(512, 1024), 50);
    assert.equal(percentOf(2000, 1024), 100);
    assert.equal(percentOf(5, 0), null);
  });
});

describe("downloadPack", () => {
  test("streams with progress, checks the file, and stores bytes and metadata", async () => {
    const scope = fakeScope();
    const bytes = packBytes(5000);
    const progress = [];
    const paths = [];
    const meta = await downloadPack({
      area: area(),
      scope,
      onProgress: (p) => progress.push(p),
      fetchPack: async (path) => {
        paths.push(path);
        return packResponse(bytes);
      },
    });
    assert.deepEqual(paths, [`/api/maps/${AREA}/pack`]);
    assert.equal(progress[0].received, 0);
    assert.deepEqual(progress.at(-1), { received: 5000, total: 5000 });
    assert.ok(progress.length >= 5, "several progress updates");
    assert.equal(meta.version, "v1");
    assert.equal(meta.bytes, 5000);

    const stored = await readLocalPack(AREA, scope);
    assert.deepEqual(new Uint8Array(await stored.blob.arrayBuffer()), bytes);
    assert.equal(stored.meta.areaName, "Wadgaon");
    assert.deepEqual([...(await listLocalPacks(scope)).keys()], [AREA]);
  });

  test("the version stored is the one the server's ETag names (a file replaced since the list)", async () => {
    const scope = fakeScope();
    const meta = await downloadPack({
      area: area({ version: "v1" }),
      scope,
      fetchPack: async () => packResponse(packBytes(5000), { etag: '"v2"' }),
    });
    assert.equal(meta.version, "v2");
  });

  test("a download that stops short stores nothing, and the old pack stays", async () => {
    const scope = fakeScope();
    await downloadPack({ area: area(), scope, fetchPack: async () => packResponse(packBytes(5000)) });
    const before = await readLocalPack(AREA, scope);

    await assert.rejects(
      downloadPack({
        area: area({ version: "v2", bytes: 6000 }),
        scope,
        fetchPack: async () => packResponse(packBytes(3000), { etag: '"v2"', length: 6000 }),
      }),
      (error) => error.reason === PACK_ERROR.INCOMPLETE
    );
    const after = await readLocalPack(AREA, scope);
    assert.equal(after.meta.version, before.meta.version);
    assert.equal(after.blob.size, before.blob.size);
  });

  test("something that is not a PMTiles file is refused", async () => {
    const scope = fakeScope();
    const html = new TextEncoder().encode("<!doctype html><p>captive portal</p>".padEnd(5000, " "));
    await assert.rejects(
      downloadPack({ area: area(), scope, fetchPack: async () => packResponse(html) }),
      (error) => error.reason === PACK_ERROR.NOT_A_PACK
    );
    assert.equal(await readLocalPack(AREA, scope), null);
  });

  test("too little space is said before anything is downloaded", async () => {
    const scope = fakeScope({ quota: 10_000_000, usage: 9_000_000 });
    let fetched = false;
    await assert.rejects(
      downloadPack({
        area: area({ bytes: 5_000_000 }),
        scope,
        fetchPack: async () => {
          fetched = true;
          return packResponse(packBytes(5000));
        },
      }),
      (error) => error.reason === PACK_ERROR.QUOTA && /not enough free space/.test(error.message)
    );
    assert.equal(fetched, false);
  });

  test("a quota error while storing leaves neither half behind", async () => {
    const quota = Object.assign(new Error("full"), { name: "QuotaExceededError" });
    const scope = fakeScope({ failPut: (href) => (href.endsWith(".json") ? quota : null) });
    await assert.rejects(
      downloadPack({ area: area(), scope, fetchPack: async () => packResponse(packBytes(5000)) }),
      (error) => error.reason === PACK_ERROR.QUOTA
    );
    const cache = await scope.caches.open(MAP_PACK_CACHE);
    assert.equal(await cache.match(packUrl(AREA)), undefined);
    assert.equal(await cache.match(packMetaUrl(AREA)), undefined);
  });

  test("a browser without Cache Storage says so", async () => {
    await assert.rejects(
      downloadPack({ area: area(), scope: {}, fetchPack: async () => packResponse(packBytes()) }),
      (error) => error.reason === PACK_ERROR.NO_STORAGE
    );
  });

  test("delete removes the pack and its metadata; metadata alone is not a pack", async () => {
    const scope = fakeScope();
    await downloadPack({ area: area(), scope, fetchPack: async () => packResponse(packBytes()) });
    const cache = await scope.caches.open(MAP_PACK_CACHE);
    await cache.put(packMetaUrl(OTHER_AREA), new Response(JSON.stringify({ areaId: OTHER_AREA, version: "x" })));
    assert.deepEqual([...(await listLocalPacks(scope)).keys()], [AREA]);

    await deletePack(AREA, scope);
    assert.equal(await readLocalPack(AREA, scope), null);
    assert.equal((await listLocalPacks(scope)).size, 0);
  });

  test("persistent storage is asked for, and an existing grant is reported", async () => {
    assert.equal(await requestPersistence(fakeScope({ persist: false })), false);
    assert.equal(await requestPersistence(fakeScope({ persisted: true, persist: false })), true);
    assert.equal(await requestPersistence({}), null);
  });
});

describe("the area directory and Remove account", () => {
  test("area names are kept per organisation, and a card finds its area's name", async () => {
    const scope = fakeScope();
    await saveAreaDirectory(
      {
        organizationId: ORG,
        areas: [
          { areaId: AREA, areaName: "Wadgaon", bbox: BBOX, pack: { bytes: 1 } },
          { areaId: OTHER_AREA, areaName: "Katraj", bbox: null, pack: null },
        ],
      },
      scope
    );
    const directory = await readAreaDirectory(ORG, scope);
    assert.deepEqual(directory, [
      { areaId: AREA, areaName: "Wadgaon", bbox: BBOX },
      { areaId: OTHER_AREA, areaName: "Katraj", bbox: null },
    ]);
    // Another organisation's user on the same phone gets nothing from it.
    assert.deepEqual(await readAreaDirectory("99999999-9999-4999-8999-999999999999", scope), []);

    const supervisor = { areaId: null, areaName: null };
    assert.equal(areaNameFor(OTHER_AREA, { user: supervisor, directory }), "Katraj");
    assert.equal(areaNameFor(AREA, { user: { areaId: AREA, areaName: "Wadgaon (from sign-in)" }, directory }), "Wadgaon (from sign-in)");
    assert.equal(areaNameFor("44444444-4444-4444-8444-444444444444", { user: supervisor, directory }), null);
    assert.equal(areaNameFor(null, { user: supervisor, directory }), null);
  });

  test("Remove account deletes every pack and the directory", async () => {
    const scope = fakeScope();
    await saveAreaDirectory({ organizationId: ORG, areas: [] }, scope);
    await downloadPack({ area: area(), scope, fetchPack: async () => packResponse(packBytes()) });
    assert.equal(await scope.caches.has(MAP_PACK_CACHE), true);
    await removeMapPacks(scope);
    assert.equal(await scope.caches.has(MAP_PACK_CACHE), false);
    assert.equal(await removeMapPacks({}), false);
  });

  test("the directory URL is not under /api/: nothing here is an HTTP response kept", () => {
    for (const url of [AREA_DIRECTORY_URL, packUrl(AREA), packMetaUrl(AREA)]) {
      assert.match(url, /^\/map-packs\//);
    }
  });
});

describe("pmtiles sources", () => {
  test("BlobSource reads exactly the slice asked for", async () => {
    const bytes = packBytes(1000);
    const source = new BlobSource(new Blob([bytes]), "setu-pack:a:v1");
    assert.equal(source.getKey(), "setu-pack:a:v1");
    const { data } = await source.getBytes(100, 27);
    assert.deepEqual(new Uint8Array(data), bytes.slice(100, 127));
  });

  test("ApiRangeSource asks for one range through the API and returns its ETag", async () => {
    const bytes = packBytes(1000);
    const calls = [];
    const source = new ApiRangeSource(AREA, {
      fetchRange: async (path, headers) => {
        calls.push({ path, headers });
        return {
          blob: new Blob([bytes.slice(0, 127)]),
          headers: new Headers({ "Content-Range": "bytes 0-126/1000", ETag: '"v1"' }),
        };
      },
    });
    const { data, etag } = await source.getBytes(0, 127);
    assert.deepEqual(calls, [{ path: `/api/maps/${AREA}/pack`, headers: { Range: "bytes=0-126" } }]);
    assert.equal(data.byteLength, 127);
    assert.equal(etag, '"v1"');
  });

  test("a server that ignored the range is sliced; a replaced file is an EtagMismatch", async () => {
    const bytes = packBytes(1000);
    const whole = new ApiRangeSource(AREA, {
      fetchRange: async () => ({ blob: new Blob([bytes]), headers: new Headers({ ETag: '"v1"' }) }),
    });
    const { data } = await whole.getBytes(500, 10);
    assert.deepEqual(new Uint8Array(data), bytes.slice(500, 510));

    const replaced = new ApiRangeSource(AREA, {
      fetchRange: async () => ({
        blob: new Blob([bytes.slice(0, 10)]),
        headers: new Headers({ "Content-Range": "bytes 0-9/1000", ETag: '"v2"' }),
      }),
    });
    await assert.rejects(replaced.getBytes(0, 10, undefined, '"v1"'), (error) => error instanceof EtagMismatch);
  });
});

describe("the admin's build command", () => {
  test("is filled in with the area's id and box, and absent without a box", () => {
    const command = mapPackCommand({ id: AREA, bbox: BBOX });
    assert.equal(
      command,
      `powershell -ExecutionPolicy Bypass -File scripts\\build-map-pack.ps1 -AreaId ${AREA} -West 73.8 -South 18.44 -East 73.88 -North 18.49`
    );
    assert.equal(mapPackCommand({ id: AREA, bbox: null }), null);
  });

  test("the box form round-trips, and four empty fields clear the box", () => {
    assert.deepEqual(formToBbox(bboxToForm(BBOX)), BBOX);
    assert.equal(formToBbox(bboxToForm(null)), null);
    assert.deepEqual(formToBbox({ west: " 73.8 ", south: "abc", east: "", north: "18.49" }), {
      west: 73.8,
      south: "abc",
      east: "",
      north: 18.49,
    });
  });
});
