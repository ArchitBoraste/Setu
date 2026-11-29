import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readNumberConstant, readStringConstant } from "../lib/clientConstants.js";
import { createRng } from "../lib/rng.js";
import { median, percentileNearestRank, summarize } from "../lib/stats.js";
import { modeledSeconds } from "../lib/transferModel.js";

describe("stats", () => {
  test("median of odd and even samples", () => {
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(median([]), null);
  });

  test("p95 is the nearest-rank value: the maximum of five, the 19th of twenty", () => {
    assert.equal(percentileNearestRank([5, 1, 4, 2, 3], 95), 5);
    const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
    assert.equal(percentileNearestRank(twenty, 95), 19);
  });

  test("summarize ignores non-numbers", () => {
    const s = summarize([1, null, 3, Number.NaN, 2]);
    assert.equal(s.n, 3);
    assert.equal(s.median, 2);
    assert.equal(s.sum, 6);
  });
});

describe("transfer model", () => {
  test("one RTT plus serialisation time per request", () => {
    // 6,250 bytes at 50 kbps is exactly one second.
    const seconds = modeledSeconds([{ reqBytes: 250, resBytes: 6_000 }], { bandwidthBps: 50_000, rttMs: 700 });
    assert.ok(Math.abs(seconds - 1.7) < 1e-9);
  });

  test("requests add up", () => {
    const profile = { bandwidthBps: 400_000, rttMs: 300 };
    const one = modeledSeconds([{ reqBytes: 1000, resBytes: 4000 }], profile);
    const two = modeledSeconds([{ reqBytes: 1000, resBytes: 4000 }, { reqBytes: 1000, resBytes: 4000 }], profile);
    assert.ok(Math.abs(two - 2 * one) < 1e-9);
  });
});

describe("seeded rng", () => {
  test("the same seed gives the same stream; a different seed does not", () => {
    const a = createRng("s");
    const b = createRng("s");
    const c = createRng("t");
    const draw = (rng) => Array.from({ length: 5 }, () => rng.next());
    const first = draw(a);
    assert.deepEqual(first, draw(b));
    assert.notDeepEqual(first, draw(c));
  });

  test("uuid() has the v4 shape the server accepts", () => {
    const rng = createRng("uuid");
    for (let i = 0; i < 100; i += 1) {
      assert.match(rng.uuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  test("forks are independent of later draws on the parent", () => {
    const parent = createRng("p");
    const before = parent.fork("x").next();
    parent.next();
    assert.equal(parent.fork("x").next(), before);
  });

  test("sample returns distinct items", () => {
    const rng = createRng("sample");
    const picked = rng.sample([1, 2, 3, 4, 5, 6, 7, 8], 5);
    assert.equal(new Set(picked).size, 5);
  });
});

describe("client constants are read from source, not guessed", () => {
  test("numbers with separators and strings", () => {
    assert.equal(readNumberConstant("const PAGE = 1_000;\n", "PAGE"), 1000);
    assert.equal(readStringConstant('const P = "/api/x";\n', "P"), "/api/x");
  });

  test("a missing constant stops the bench", () => {
    assert.throws(() => readNumberConstant("const OTHER = 5;\n", "PAGE"));
  });
});
