import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  SHORT_CODE_META,
  insertWithShortCode,
  numberRows,
  takeNextCode,
} from "../src/records/shortCodeStore.js";

// The counter and the record it numbers must commit together. There is no
// IndexedDB under Node, so the store is a small transactional fake with the
// one property that matters: everything written inside transaction() is kept
// only if the work finishes, and nothing is visible from outside until then.

function fakeStore({ meta = {}, failAdd = null } = {}) {
  const committed = { meta: { ...meta }, records: [] };
  let open = null; // the transaction's working copy

  const view = () => open ?? committed;
  return {
    committed,
    meta: {
      get: async (key) => view().meta[key] ?? null,
      put: async (key, value) => {
        view().meta[key] = value;
      },
      delete: async (key) => {
        delete view().meta[key];
      },
    },
    addRecord: async (row) => {
      if (failAdd && failAdd(row)) throw new Error("ConstraintError: the write failed");
      view().records.push(row);
    },
    transaction: async (work) => {
      open = { meta: { ...committed.meta }, records: [...committed.records] };
      try {
        const result = await work();
        committed.meta = open.meta;
        committed.records = open.records;
        return result;
      } finally {
        open = null;
      }
    },
  };
}

describe("takeNextCode", () => {
  test("hands out the next number and moves the counter past it", async () => {
    const store = fakeStore({ meta: { [SHORT_CODE_META.PREFIX]: "K7QM" } });
    const codes = [];
    for (let i = 0; i < 3; i += 1) codes.push(await takeNextCode(store.meta));
    assert.deepEqual(codes, ["K7QM-00001", "K7QM-00002", "K7QM-00003"]);
    assert.equal(await store.meta.get(SHORT_CODE_META.COUNTER), 3);
  });

  test("carries on from the stored counter, past five digits", async () => {
    const store = fakeStore({
      meta: { [SHORT_CODE_META.PREFIX]: "K7QM", [SHORT_CODE_META.COUNTER]: 99999 },
    });
    assert.equal(await takeNextCode(store.meta), "K7QM-100000");
  });

  test("no prefix yet: no code, and the counter is not touched", async () => {
    const store = fakeStore();
    assert.equal(await takeNextCode(store.meta), null);
    assert.equal(await store.meta.get(SHORT_CODE_META.COUNTER), null);
  });
});

describe("insertWithShortCode", () => {
  test("the record and the counter are saved together", async () => {
    const store = fakeStore({ meta: { [SHORT_CODE_META.PREFIX]: "K7QM", [SHORT_CODE_META.COUNTER]: 41 } });
    const saved = await insertWithShortCode(store, { id: "a" });
    assert.equal(saved.shortCode, "K7QM-00042");
    assert.deepEqual(store.committed.records, [{ id: "a", shortCode: "K7QM-00042" }]);
    assert.equal(store.committed.meta[SHORT_CODE_META.COUNTER], 42);
  });

  test("a failed insert leaves the counter where it was", async () => {
    const store = fakeStore({
      meta: { [SHORT_CODE_META.PREFIX]: "K7QM", [SHORT_CODE_META.COUNTER]: 41 },
      failAdd: (row) => row.id === "bad",
    });
    await assert.rejects(insertWithShortCode(store, { id: "bad" }), /ConstraintError/);
    assert.equal(store.committed.meta[SHORT_CODE_META.COUNTER], 41);
    assert.deepEqual(store.committed.records, []);

    // So the next capture gets the number the failed one would have had,
    // and no number is handed out twice.
    const saved = await insertWithShortCode(store, { id: "good" });
    assert.equal(saved.shortCode, "K7QM-00042");
  });

  test("many captures in a row: every code different, in order", async () => {
    const store = fakeStore({ meta: { [SHORT_CODE_META.PREFIX]: "A2BC" } });
    for (let i = 0; i < 25; i += 1) await insertWithShortCode(store, { id: `r${i}` });
    const codes = store.committed.records.map((row) => row.shortCode);
    assert.equal(new Set(codes).size, 25);
    assert.equal(codes[0], "A2BC-00001");
    assert.equal(codes[24], "A2BC-00025");
  });

  test("before the install has a prefix: saved with no code, and a code is owed", async () => {
    const store = fakeStore();
    const saved = await insertWithShortCode(store, { id: "a" });
    assert.equal(saved.shortCode, null);
    assert.equal(store.committed.meta[SHORT_CODE_META.OWED], true);
    assert.equal(store.committed.meta[SHORT_CODE_META.COUNTER], undefined);
  });
});

describe("numberRows", () => {
  test("oldest capture first, unsent records only", async () => {
    const store = fakeStore({ meta: { [SHORT_CODE_META.PREFIX]: "K7QM", [SHORT_CODE_META.COUNTER]: 7 } });
    const rows = [
      { id: "c", createdAt: 300, syncedVersion: null },
      { id: "sent", createdAt: 50, syncedVersion: 1 },
      { id: "b", createdAt: 200, syncedVersion: null },
      { id: "a2", createdAt: 100, syncedVersion: null },
      { id: "a1", createdAt: 100 },
      undefined, // bulkGet's answer for a record no longer on the phone
    ];
    const numbered = await numberRows(store.meta, rows);
    assert.deepEqual(
      numbered.map(({ row, shortCode }) => [row.id, shortCode]),
      [
        ["a1", "K7QM-00008"],
        ["a2", "K7QM-00009"],
        ["b", "K7QM-00010"],
        ["c", "K7QM-00011"],
      ]
    );
    assert.equal(await store.meta.get(SHORT_CODE_META.COUNTER), 11);
  });

  test("a refused code is replaced by the next number, never reused", async () => {
    // short_code_conflict: the record held K7QM-00003 and the server refused
    // it. Renumbering takes the counter's next value, not the refused one.
    const store = fakeStore({ meta: { [SHORT_CODE_META.PREFIX]: "K7QM", [SHORT_CODE_META.COUNTER]: 5 } });
    const [{ shortCode }] = await numberRows(store.meta, [
      { id: "x", createdAt: 1, syncedVersion: null, shortCode: "K7QM-00003" },
    ]);
    assert.equal(shortCode, "K7QM-00006");
  });

  test("after a new prefix, the counter carries on rather than starting over", async () => {
    const store = fakeStore({ meta: { [SHORT_CODE_META.PREFIX]: "B4CD", [SHORT_CODE_META.COUNTER]: 12 } });
    const [{ shortCode }] = await numberRows(store.meta, [{ id: "x", createdAt: 1, syncedVersion: null }]);
    assert.equal(shortCode, "B4CD-00013");
  });
});
