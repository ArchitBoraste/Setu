import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CROCKFORD_ALPHABET,
  INSERT_OUTCOME,
  MAX_COUNTER,
  MAX_PREFIX_ATTEMPTS,
  PREFIX_LETTERS,
  PrefixSpaceExhaustedError,
  RESERVED_PREFIX,
  SHORT_CODE_MAX_LENGTH,
  allocatePrefix,
  formatShortCode,
  isAllocatablePrefix,
  isPrefix,
  isShortCode,
  parseShortCode,
  randomPrefix,
} from "../devices/shortCodeRules.js";

describe("the alphabet", () => {
  test("is Crockford base32: 32 symbols, no I, L, O or U", () => {
    assert.equal(CROCKFORD_ALPHABET.length, 32);
    assert.equal(new Set(CROCKFORD_ALPHABET).size, 32);
    for (const letter of "ILOU") assert.equal(CROCKFORD_ALPHABET.includes(letter), false, letter);
    assert.equal(PREFIX_LETTERS, "ABCDEFGHJKMNPQRSTVWXYZ");
  });

  test("a whole code fits records.short_code VARCHAR(20)", () => {
    assert.equal(SHORT_CODE_MAX_LENGTH, 20);
    assert.equal(formatShortCode("K7QM", MAX_COUNTER).length, 20);
  });
});

describe("prefixes", () => {
  test("four symbols of the alphabet", () => {
    assert.equal(isPrefix("K7QM"), true);
    assert.equal(isPrefix("2026"), true); // a prefix shape, though never allocated
    assert.equal(isPrefix(RESERVED_PREFIX), true);
    for (const bad of ["K7Q", "K7QMX", "k7qm", "KIQM", "KLQM", "KOQM", "KUQM", "K-QM", null, 1234]) {
      assert.equal(isPrefix(bad), false, String(bad));
    }
  });

  test("an allocatable prefix starts with a letter and is not the reserved one", () => {
    assert.equal(isAllocatablePrefix("K7QM"), true);
    assert.equal(isAllocatablePrefix("A000"), true);
    // A digit first reads as a date or a number in a spreadsheet: 2026-00012.
    assert.equal(isAllocatablePrefix("2026"), false);
    assert.equal(isAllocatablePrefix("7KQM"), false);
    assert.equal(isAllocatablePrefix(RESERVED_PREFIX), false);
    assert.equal(isAllocatablePrefix("ZZZY"), true);
  });

  test("randomPrefix draws a letter, then three symbols, and redraws the reserved one", () => {
    // Draws that spell ZZZZ first, then K7QM.
    const draws = [21, 31, 31, 31, 9, 7, 23, 20];
    let i = 0;
    const prefix = randomPrefix((n) => {
      const value = draws[i++];
      assert.ok(value < n);
      return value;
    });
    assert.equal(prefix, "K7QM");
    assert.equal(i, 8);
  });

  test("randomPrefix only ever produces allocatable prefixes", () => {
    let seed = 7;
    const lcg = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let k = 0; k < 2000; k += 1) assert.equal(isAllocatablePrefix(randomPrefix(lcg)), true);
  });
});

describe("codes: format", () => {
  test("prefix, dash, counter padded to five digits", () => {
    assert.equal(formatShortCode("K7QM", 42), "K7QM-00042");
    assert.equal(formatShortCode("K7QM", 1), "K7QM-00001");
    assert.equal(formatShortCode("K7QM", 99999), "K7QM-99999");
  });

  test("grows past 99999 without a format change", () => {
    assert.equal(formatShortCode("K7QM", 100000), "K7QM-100000");
    assert.equal(formatShortCode("K7QM", 1234567), "K7QM-1234567");
  });

  test("nothing that cannot be a code", () => {
    assert.equal(formatShortCode("K7QM", 0), null);
    assert.equal(formatShortCode("K7QM", -1), null);
    assert.equal(formatShortCode("K7QM", 1.5), null);
    assert.equal(formatShortCode("K7QM", MAX_COUNTER + 1), null);
    assert.equal(formatShortCode("k7qm", 1), null);
    assert.equal(formatShortCode(null, 1), null);
  });
});

describe("codes: parse", () => {
  test("round-trips every format", () => {
    for (const counter of [1, 42, 99999, 100000, 1234567, MAX_COUNTER]) {
      const code = formatShortCode("K7QM", counter);
      assert.deepEqual(parseShortCode(code), { prefix: "K7QM", counter });
      assert.equal(isShortCode(code), true);
    }
  });

  test("the backfill's codes parse too", () => {
    assert.deepEqual(parseShortCode("ZZZZ-00001"), { prefix: "ZZZZ", counter: 1 });
  });

  test("one spelling per number: no extra padding, no lower case, no spaces", () => {
    for (const bad of [
      "K7QM-000042",
      "K7QM-0042",
      "K7QM-42",
      "k7qm-00042",
      " K7QM-00042",
      "K7QM-00042 ",
      "K7QM00042",
      "K7QM-00000",
      "K7QM--00042",
      "KIQM-00042",
      "K7QM-0000000000000001", // 16 digits
      "",
      null,
      42,
    ]) {
      assert.equal(parseShortCode(bad), null, String(bad));
      assert.equal(isShortCode(bad), false, String(bad));
    }
  });

  test("a six-digit counter with a leading zero is not a second spelling", () => {
    assert.equal(parseShortCode("K7QM-012345"), null);
    assert.deepEqual(parseShortCode("K7QM-12345"), { prefix: "K7QM", counter: 12345 });
  });
});

// A fake devices table with the two unique keys the real one has.
function fakeDevices(rows = []) {
  const byDevice = new Map(rows.map(([device, prefix]) => [device, prefix]));
  const inserts = [];
  return {
    byDevice,
    inserts,
    deps(device) {
      return {
        findPrefix: async () => byDevice.get(device) ?? null,
        insertPrefix: async (prefix) => {
          inserts.push(prefix);
          if (byDevice.has(device)) return INSERT_OUTCOME.DEVICE_TAKEN;
          if ([...byDevice.values()].includes(prefix)) return INSERT_OUTCOME.PREFIX_TAKEN;
          byDevice.set(device, prefix);
          return INSERT_OUTCOME.INSERTED;
        },
      };
    },
  };
}

function drawsOf(prefixes) {
  let i = 0;
  return () => prefixes[i++];
}

describe("allocatePrefix: idempotent", () => {
  test("a new install is given a prefix", async () => {
    const table = fakeDevices();
    const result = await allocatePrefix({ ...table.deps("dev-a"), drawPrefix: drawsOf(["K7QM"]) });
    assert.deepEqual(result, { prefix: "K7QM", created: true });
    assert.equal(table.byDevice.get("dev-a"), "K7QM");
  });

  test("the same install asking again gets the same prefix and nothing is drawn", async () => {
    const table = fakeDevices();
    const draw = drawsOf(["K7QM", "R2D2"]);
    const first = await allocatePrefix({ ...table.deps("dev-a"), drawPrefix: draw });
    let drew = false;
    const second = await allocatePrefix({
      ...table.deps("dev-a"),
      drawPrefix: () => {
        drew = true;
        return "R2D2";
      },
    });
    assert.equal(second.prefix, first.prefix);
    assert.equal(second.created, false);
    assert.equal(drew, false);
    assert.equal(table.inserts.length, 1);
  });

  test("losing a race for the same install reads the winner's prefix", async () => {
    // Between this request's find and its insert, another request for the
    // same install inserted R2D2.
    const byDevice = new Map();
    let finds = 0;
    const result = await allocatePrefix({
      findPrefix: async () => {
        finds += 1;
        return byDevice.get("dev-a") ?? null;
      },
      insertPrefix: async () => {
        byDevice.set("dev-a", "R2D2");
        return INSERT_OUTCOME.DEVICE_TAKEN;
      },
      drawPrefix: drawsOf(["K7QM"]),
    });
    assert.deepEqual(result, { prefix: "R2D2", created: false });
    assert.equal(finds, 2);
  });
});

describe("allocatePrefix: collision retry", () => {
  test("a prefix another install owns is drawn again", async () => {
    const table = fakeDevices([["dev-b", "K7QM"], ["dev-c", "R2D2"]]);
    const result = await allocatePrefix({
      ...table.deps("dev-a"),
      drawPrefix: drawsOf(["K7QM", "R2D2", "HXJ4"]),
    });
    assert.deepEqual(result, { prefix: "HXJ4", created: true });
    assert.deepEqual(table.inserts, ["K7QM", "R2D2", "HXJ4"]);
    // The other installs keep theirs.
    assert.equal(table.byDevice.get("dev-b"), "K7QM");
    assert.equal(table.byDevice.get("dev-c"), "R2D2");
  });

  test("a draw that is not allocatable is never inserted", async () => {
    const table = fakeDevices();
    const result = await allocatePrefix({
      ...table.deps("dev-a"),
      drawPrefix: drawsOf([RESERVED_PREFIX, "2026", "k7qm", "K7QM"]),
    });
    assert.equal(result.prefix, "K7QM");
    assert.deepEqual(table.inserts, ["K7QM"]);
  });

  test("gives up after MAX_PREFIX_ATTEMPTS taken draws", async () => {
    const table = fakeDevices([["dev-b", "K7QM"]]);
    await assert.rejects(
      allocatePrefix({ ...table.deps("dev-a"), drawPrefix: () => "K7QM" }),
      PrefixSpaceExhaustedError
    );
    assert.equal(table.inserts.length, MAX_PREFIX_ATTEMPTS);
    assert.equal(table.byDevice.has("dev-a"), false);
  });

  test("a database error is not a collision: it propagates", async () => {
    await assert.rejects(
      allocatePrefix({
        findPrefix: async () => null,
        insertPrefix: async () => {
          throw new Error("connection lost");
        },
        drawPrefix: () => "K7QM",
      }),
      /connection lost/
    );
  });
});

describe("allocatePrefix: beforeCreate (the registration limits)", () => {
  test("a known install never reaches it", async () => {
    const table = fakeDevices([["dev-a", "K7QM"]]);
    let asked = 0;
    const result = await allocatePrefix({
      ...table.deps("dev-a"),
      drawPrefix: drawsOf(["R2D2"]),
      beforeCreate: async () => {
        asked += 1;
        throw new Error("a known install must not be limited");
      },
    });
    assert.deepEqual(result, { prefix: "K7QM", created: false });
    assert.equal(asked, 0);
  });

  test("a new install asks once, before the first insert, however many draws it takes", async () => {
    const table = fakeDevices([["dev-b", "K7QM"]]);
    const order = [];
    const deps = table.deps("dev-a");
    const result = await allocatePrefix({
      ...deps,
      insertPrefix: async (prefix) => {
        order.push(`insert ${prefix}`);
        return deps.insertPrefix(prefix);
      },
      drawPrefix: drawsOf(["K7QM", "R2D2"]),
      beforeCreate: async () => {
        order.push("beforeCreate");
      },
    });
    assert.deepEqual(result, { prefix: "R2D2", created: true });
    assert.deepEqual(order, ["beforeCreate", "insert K7QM", "insert R2D2"]);
  });

  test("a refusal propagates and nothing is drawn or inserted", async () => {
    const table = fakeDevices();
    let drew = false;
    await assert.rejects(
      allocatePrefix({
        ...table.deps("dev-a"),
        drawPrefix: () => {
          drew = true;
          return "K7QM";
        },
        beforeCreate: async () => {
          throw new Error("cap reached");
        },
      }),
      /cap reached/
    );
    assert.equal(drew, false);
    assert.deepEqual(table.inserts, []);
  });
});
