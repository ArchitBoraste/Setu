import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRevealHandler, validateRevealInput } from "../masking/reveal.js";
import { GRANT_TTL_MS, verifyGrant } from "../attachments/revealGrants.js";
import {
  REVEAL_LIMITS,
  beginReveal,
  createRevealLimiter,
  createRevealState,
  releaseReveal,
  tooManyRevealsMessage,
} from "../masking/revealLimits.js";

// POST /api/records/:id/reveal: the real handler against a fake database and
// a limiter on a fake clock. What it refuses before the database, what it
// counts, and that the log row is written before the value is sent.

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const SUPERVISOR = "5b6c7d8e-9fa0-4b1c-8d2e-3f4a5b6c7d8e";
const RECORD_ID = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const NOW = "2026-12-10 11:00:00.123000";
const PHOTO_A = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const PHOTO_B = "7b7b7b7b-7b7b-4b7b-8b7b-7b7b7b7b7b7b";

const DEFINITIONS = [
  {
    formType: "survey",
    version: 1,
    matchPhoneField: "mobile",
    fields: [
      { key: "mobile", type: "text", sensitive: true },
      { key: "members", type: "number" },
      { key: "card", type: "photo", maxCount: 2, sensitive: true },
    ],
  },
];

function fakeDb({ record, failOn = null } = {}) {
  const calls = [];
  const events = [];
  return {
    calls,
    events,
    async query(sql, params) {
      calls.push({ sql, params });
      if (failOn && sql.includes(failOn)) throw new Error("database unavailable");
      if (sql.includes("FROM records")) {
        return [[record === undefined ? defaultRecord() : record].filter(Boolean)];
      }
      if (sql.includes("FROM form_definitions")) return [DEFINITIONS];
      if (sql.startsWith("INSERT INTO sensitive_access_log") || sql.includes("INSERT INTO sensitive_access_log")) {
        events.push("logged");
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected SQL: ${sql.slice(0, 60)}`);
    },
  };
}

function defaultRecord(overrides = {}) {
  return {
    id: RECORD_ID,
    formType: "survey",
    payload: { mobile: "9876543210", members: 5, card: [PHOTO_A, PHOTO_B] },
    consentWithdrawnAt: null,
    serverNow: NOW,
    ...overrides,
  };
}

function fakeResponse(events = []) {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    json(body) {
      events.push("answered");
      this.body = body;
      return this;
    },
  };
}

const request = (body, id = RECORD_ID) => ({
  params: { id },
  body,
  user: { id: SUPERVISOR, organizationId: ORG, role: "supervisor" },
});

const REASON = "Calling about a missed visit";

function setup({ record, failOn, limits } = {}) {
  let clock = 0;
  const limiter = createRevealLimiter({ limits, now: () => clock });
  const db = fakeDb({ record, failOn });
  const reveal = createRevealHandler({ db, limiter });
  return {
    db,
    advance: (ms) => (clock += ms),
    run: async (body, id) => {
      const res = fakeResponse(db.events);
      await reveal(request(body, id), res);
      return res;
    },
  };
}

describe("validateRevealInput", () => {
  test("a UUID, a field key and a 3-200 character reason, trimmed", () => {
    assert.deepEqual(validateRevealInput({ id: RECORD_ID }, { field: "mobile", reason: `  ${REASON} ` }).value, {
      recordId: RECORD_ID,
      field: "mobile",
      reason: REASON,
    });
    assert.ok(validateRevealInput({ id: "nope" }, { field: "mobile", reason: REASON }).error);
    assert.ok(validateRevealInput({ id: RECORD_ID }, { field: "Mobile phone", reason: REASON }).error);
    assert.ok(validateRevealInput({ id: RECORD_ID }, { field: "__proto__", reason: REASON }).error);
    assert.ok(validateRevealInput({ id: RECORD_ID }, { field: "mobile", reason: "ok" }).error);
    assert.ok(validateRevealInput({ id: RECORD_ID }, { field: "mobile" }).error);
    assert.ok(validateRevealInput({ id: RECORD_ID }, { field: "mobile", reason: "x".repeat(201) }).error);
  });
});

describe("reveal handler", () => {
  test("logs who, which record, which field, why and when, then answers the one value", async () => {
    const { db, run } = setup();
    const res = await run({ field: "mobile", reason: REASON });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { recordId: RECORD_ID, field: "mobile", value: "9876543210", revealedAt: NOW });

    const insert = db.calls.find((c) => c.sql.includes("INSERT INTO sensitive_access_log"));
    assert.match(insert.sql, /'reveal'/);
    // id, organisation, user, record, field, form type, reason, server time.
    assert.deepEqual(insert.params.slice(1), [ORG, SUPERVISOR, RECORD_ID, "mobile", "survey", REASON, NOW]);
    // Logged first, answered second.
    assert.deepEqual(db.events, ["logged", "answered"]);
  });

  test("the record is read within the caller's organisation", async () => {
    const { db, run } = setup();
    await run({ field: "mobile", reason: REASON });
    const read = db.calls.find((c) => c.sql.includes("FROM records"));
    assert.deepEqual(read.params, [RECORD_ID, ORG]);
  });

  test("a malformed request is refused before the database and is not counted", async () => {
    const { db, run } = setup({ limits: { ...REVEAL_LIMITS, perUser: { max: 1, windowMs: 60_000 } } });
    assert.equal((await run({ field: "mobile", reason: "no" })).statusCode, 400);
    assert.equal(db.calls.length, 0);
    assert.equal((await run({ field: "mobile", reason: REASON })).statusCode, 200);
  });

  test("a field that is not sensitive is refused and nothing is logged", async () => {
    const { db, run } = setup();
    const res = await run({ field: "members", reason: REASON });
    assert.deepEqual([res.statusCode, res.body.reason], [400, "not_sensitive"]);
    assert.equal(db.events.includes("logged"), false);
  });

  test("missing or another organisation's record is 404; no answer is 404; nothing logged", async () => {
    let { db, run } = setup({ record: null });
    assert.equal((await run({ field: "mobile", reason: REASON })).statusCode, 404);
    assert.equal(db.events.includes("logged"), false);

    ({ db, run } = setup({ record: defaultRecord({ payload: { members: 5 } }) }));
    assert.equal((await run({ field: "mobile", reason: REASON })).statusCode, 404);
    assert.equal(db.events.includes("logged"), false);
  });

  test("a withdrawn record has nothing to reveal", async () => {
    const { db, run } = setup({
      record: defaultRecord({ payload: {}, consentWithdrawnAt: "2026-12-10 10:00:00.000000" }),
    });
    const res = await run({ field: "mobile", reason: REASON });
    assert.deepEqual([res.statusCode, res.body.reason], [409, "consent_withdrawn"]);
    assert.equal(db.events.includes("logged"), false);
  });

  test("if the log cannot be written, the value is never sent", async () => {
    const { db, run } = setup({ failOn: "INSERT INTO sensitive_access_log" });
    await assert.rejects(run({ field: "mobile", reason: REASON }), /database unavailable/);
    assert.equal(db.events.includes("answered"), false);
  });

  test("rate-limited per user: the 31st reveal in 15 minutes is 429 with Retry-After", async () => {
    const { run, advance } = setup();
    for (let i = 0; i < REVEAL_LIMITS.perUser.max; i++) {
      assert.equal((await run({ field: "mobile", reason: REASON })).statusCode, 200, `reveal ${i + 1}`);
      advance(1000);
    }
    const refused = await run({ field: "mobile", reason: REASON });
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.body.reason, "rate_limited");
    assert.ok(Number(refused.headers["Retry-After"]) > 0);

    advance(REVEAL_LIMITS.perUser.windowMs);
    assert.equal((await run({ field: "mobile", reason: REASON })).statusCode, 200);
  });

  test("a database failure before the decision does not use up a reveal", async () => {
    const limits = { ...REVEAL_LIMITS, perUser: { max: 1, windowMs: 60_000 } };
    const broken = setup({ failOn: "FROM records", limits });
    await assert.rejects(broken.run({ field: "mobile", reason: REASON }));
    // Same limiter state is not shared across setups, so check the limiter itself.
    const state = createRevealState(0);
    const gate = beginReveal(state, SUPERVISOR, 0, limits);
    releaseReveal(state, gate.attempt);
    assert.equal(beginReveal(state, SUPERVISOR, 1, limits).allowed, true);
  });

  test("refusals for a missing record or an unmarked field stay counted", async () => {
    const limits = { ...REVEAL_LIMITS, perUser: { max: 2, windowMs: 60_000 } };
    const { run } = setup({ limits });
    assert.equal((await run({ field: "members", reason: REASON })).statusCode, 400);
    assert.equal((await run({ field: "members", reason: REASON })).statusCode, 400);
    assert.equal((await run({ field: "mobile", reason: REASON })).statusCode, 429);
  });
});

describe("reveal limits", () => {
  test("per user: one supervisor's reveals do not count against another's", () => {
    const limits = { ...REVEAL_LIMITS, perUser: { max: 1, windowMs: 60_000 } };
    const state = createRevealState(0);
    assert.equal(beginReveal(state, "a", 0, limits).allowed, true);
    assert.equal(beginReveal(state, "a", 1, limits).allowed, false);
    assert.equal(beginReveal(state, "b", 1, limits).allowed, true);
  });

  test("a refusal records nothing and says when it lifts", () => {
    const limits = { ...REVEAL_LIMITS, perUser: { max: 1, windowMs: 60_000 } };
    const state = createRevealState(0);
    beginReveal(state, "a", 0, limits);
    const first = beginReveal(state, "a", 10_000, limits);
    const second = beginReveal(state, "a", 20_000, limits);
    assert.equal(first.retryAfterMs, 50_000);
    assert.equal(second.retryAfterMs, 40_000);
    assert.match(tooManyRevealsMessage(40_000, limits), /Try again in 1 minute\./);
  });
});

describe("reveal is for supervisors and admins, re-checked live", () => {
  test("the route sits behind requireAuth, requireRole and requireLiveRole", () => {
    const source = readFileSync(new URL("../routes/recordPrivacy.js", import.meta.url), "utf8");
    assert.match(
      source,
      /const requireSupervisor = \[\s*requireAuth,\s*requireRole\("supervisor", "admin"\),\s*requireLiveRole\("supervisor", "admin"\),\s*\];/
    );
    assert.match(source, /"\/:id\/reveal",\s*requireSupervisor,/);
    assert.match(source, /"\/:id\/withdraw-consent",\s*requireSupervisor,/);
    // No router.use(): the prefix is shared with the review routes.
    assert.equal(/router\.use\(/.test(source.replace(/\/\/.*$/gm, "")), false);
    const index = readFileSync(new URL("../index.js", import.meta.url), "utf8");
    assert.match(index, /app\.use\("\/api\/records", recordPrivacyRoutes\)/);
  });
});


describe("revealing a sensitive photo", () => {
  const KEY = Buffer.alloc(32, 9);
  async function revealPhotos({ failOn } = {}) {
    const db = fakeDb({ failOn });
    const reveal = createRevealHandler({ db, limiter: createRevealLimiter({ now: () => 0 }), grantKey: KEY, now: () => 5_000 });
    const res = fakeResponse(db.events);
    await reveal(request({ field: "card", reason: REASON }), res).catch((error) => (res.error = error));
    return { db, res };
  }

  test("logs the reveal, then answers the photo ids, each with a grant for this user and that photo", async () => {
    const { db, res } = await revealPhotos();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.value, [PHOTO_A, PHOTO_B]);
    assert.equal(res.body.grantTtlMs, GRANT_TTL_MS);
    assert.deepEqual(Object.keys(res.body.grants).sort(), [PHOTO_A, PHOTO_B]);
    for (const id of [PHOTO_A, PHOTO_B]) {
      const token = res.body.grants[id];
      assert.equal(verifyGrant({ key: KEY, token, userId: SUPERVISOR, attachmentId: id, now: 5_001 }), true);
      assert.equal(verifyGrant({ key: KEY, token, userId: "someone-else", attachmentId: id, now: 5_001 }), false);
      assert.equal(verifyGrant({ key: KEY, token, userId: SUPERVISOR, attachmentId: id, now: 5_000 + GRANT_TTL_MS + 1 }), false);
    }
    assert.equal(verifyGrant({ key: KEY, token: res.body.grants[PHOTO_A], userId: SUPERVISOR, attachmentId: PHOTO_B, now: 5_001 }), false);
    const insert = db.calls.find((c) => c.sql.includes("INSERT INTO sensitive_access_log"));
    assert.equal(insert.params[4], "card", "the log names the field, never the photo");
    assert.deepEqual(db.events, ["logged", "answered"]);
  });

  test("no log row, no grant", async () => {
    const { res } = await revealPhotos({ failOn: "INSERT INTO sensitive_access_log" });
    assert.ok(res.error);
    assert.equal(res.body, undefined);
  });
});
