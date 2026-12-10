import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import {
  RECOVERY_KEY_BYTES,
  developmentMasterKey,
  openRecoveryKey,
  parseMasterKey,
  recoveryKeyFor,
  sealRecoveryKey,
} from "../auth/recoveryKeys.js";

const USER = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const OTHER = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const MASTER = crypto.randomBytes(32);

// users.recovery_key_enc for one or more users, behind the two statements the
// module sends.
function fakeDb(initial = {}) {
  const stored = new Map(Object.entries(initial));
  const calls = [];
  return {
    calls,
    stored,
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.startsWith("SELECT recovery_key_enc")) {
        const [id] = params;
        return [[{ recoveryKeyEnc: stored.get(id) ?? null }]];
      }
      if (sql.startsWith("UPDATE users SET recovery_key_enc")) {
        const [value, id] = params;
        if (stored.get(id) == null) {
          stored.set(id, value);
          return [{ affectedRows: 1 }];
        }
        return [{ affectedRows: 0 }];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
}

describe("parseMasterKey", () => {
  test("accepts 32 bytes as base64 or hex, and nothing else", () => {
    const key = crypto.randomBytes(32);
    assert.deepEqual(parseMasterKey(key.toString("base64")), key);
    assert.deepEqual(parseMasterKey(` ${key.toString("hex")}\n`), key);
    assert.equal(parseMasterKey(crypto.randomBytes(16).toString("base64")), null);
    assert.equal(parseMasterKey("not a key"), null);
    assert.equal(parseMasterKey(""), null);
    assert.equal(parseMasterKey(undefined), null);
  });

  test("the development key is stable for one JWT secret and differs for another", () => {
    assert.deepEqual(developmentMasterKey("a"), developmentMasterKey("a"));
    assert.notDeepEqual(developmentMasterKey("a"), developmentMasterKey("b"));
    assert.equal(developmentMasterKey("a").length, 32);
  });
});

describe("sealRecoveryKey / openRecoveryKey", () => {
  test("round trip", () => {
    const raw = crypto.randomBytes(RECOVERY_KEY_BYTES);
    const stored = sealRecoveryKey(MASTER, USER, raw);
    assert.match(stored, /^v1:[^:]+:[^:]+:[^:]+$/);
    assert.ok(stored.length <= 160, "fits users.recovery_key_enc");
    assert.deepEqual(openRecoveryKey(MASTER, USER, stored), raw);
  });

  test("a stored key copied onto another user does not open", () => {
    const stored = sealRecoveryKey(MASTER, USER, crypto.randomBytes(RECOVERY_KEY_BYTES));
    assert.throws(() => openRecoveryKey(MASTER, OTHER, stored));
  });

  test("a different master key does not open it", () => {
    const stored = sealRecoveryKey(MASTER, USER, crypto.randomBytes(RECOVERY_KEY_BYTES));
    assert.throws(() => openRecoveryKey(crypto.randomBytes(32), USER, stored));
  });
});

describe("recoveryKeyFor", () => {
  test("makes the key on first use and answers the same one every time after", async () => {
    const db = fakeDb();
    const first = await recoveryKeyFor(db, MASTER, { id: USER, isActive: 1 });
    const second = await recoveryKeyFor(db, MASTER, { id: USER, isActive: 1 });
    assert.equal(Buffer.from(first, "base64").length, RECOVERY_KEY_BYTES);
    assert.equal(first, second);
    assert.equal(db.calls.filter((c) => c.sql.startsWith("UPDATE")).length, 1);
  });

  test("survives a password reset: the key is per user, not per password", async () => {
    // A reset changes password_hash only; the recovery key is read from the
    // same column before and after.
    const db = fakeDb();
    const before = await recoveryKeyFor(db, MASTER, { id: USER, isActive: 1 });
    const after = await recoveryKeyFor(db, MASTER, { id: USER, isActive: true });
    assert.equal(before, after);
  });

  test("a race to make it hands out the winner's key, never two", async () => {
    const db = fakeDb();
    const winner = sealRecoveryKey(MASTER, USER, crypto.randomBytes(RECOVERY_KEY_BYTES));
    const realQuery = db.query.bind(db);
    let raced = false;
    db.query = async (sql, params) => {
      // Another sign-in stores its key between this one's read and update.
      if (!raced && sql.startsWith("UPDATE")) {
        raced = true;
        db.stored.set(USER, winner);
      }
      return realQuery(sql, params);
    };
    const key = await recoveryKeyFor(db, MASTER, { id: USER, isActive: 1 });
    assert.equal(key, openRecoveryKey(MASTER, USER, winner).toString("base64"));
  });

  test("a deactivated user gets no recovery key, and nothing is read or written", async () => {
    const db = fakeDb({ [USER]: sealRecoveryKey(MASTER, USER, crypto.randomBytes(32)) });
    for (const user of [
      { id: USER, isActive: 0 },
      { id: USER, isActive: false },
      { id: USER, isActive: "1" },
      { id: USER },
      null,
    ]) {
      assert.equal(await recoveryKeyFor(db, MASTER, user), null);
    }
    assert.equal(db.calls.length, 0);
  });

  test("the login route asks for the key only after accepting the account", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../routes/auth.js", import.meta.url), "utf8");
    const refusal = source.indexOf("if (!user || !user.isActive || !passwordMatches)");
    const keyCall = source.indexOf("recoveryKeyFor(pool");
    assert.ok(refusal > 0 && keyCall > refusal, "recoveryKeyFor must come after the 401 for inactive accounts");
  });
});
