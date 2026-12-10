import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  REGISTRATION_LIMITS,
  beginRegistration,
  createRegistrationLimiter,
  createRegistrationState,
  installCapDecision,
  installCapMessage,
  releaseRegistration,
  tooManyRegistrationsMessage,
} from "../devices/registrationLimits.js";
import { createRegisterHandler } from "../devices/registerDevice.js";
import { CROCKFORD_ALPHABET } from "../devices/shortCodeRules.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const RATE = REGISTRATION_LIMITS.perUser;
const CAP = REGISTRATION_LIMITS.activeInstalls;

// Any starting reading works: the limiter only ever subtracts clock readings.
const T0 = 1_000_000;

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const ME = { id: "aaaaaaaa-1111-4111-8111-111111111111", organizationId: ORG, role: "field_worker" };
const YOU = { id: "bbbbbbbb-2222-4222-8222-222222222222", organizationId: ORG, role: "field_worker" };

function deviceId(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

// `count` attempts for `userId`, one a second from `start`, all let through.
function attempt(state, userId, count, start = T0, limits = REGISTRATION_LIMITS) {
  for (let i = 0; i < count; i += 1) {
    const result = beginRegistration(state, userId, start + i * 1000, limits);
    assert.equal(result.allowed, true, `attempt ${i + 1} should be let through`);
  }
}

// ---------------------------------------------------------------------------
// The rate limit, as rules
// ---------------------------------------------------------------------------

describe("registration rate limit", () => {
  test(`lets ${RATE.max} attempts through in the window and refuses the next until the oldest ages out`, () => {
    const state = createRegistrationState(T0);
    attempt(state, ME.id, RATE.max);

    const now = T0 + RATE.max * 1000;
    const refused = beginRegistration(state, ME.id, now);
    assert.equal(refused.allowed, false);
    assert.equal(refused.retryAfterMs, T0 + RATE.windowMs - now);

    // Exactly when the first attempt leaves the window, one more is allowed.
    assert.equal(beginRegistration(state, ME.id, T0 + RATE.windowMs).allowed, true);
    assert.equal(beginRegistration(state, ME.id, T0 + RATE.windowMs).allowed, false);
  });

  test("a refused attempt records nothing, so retrying does not move the wait", () => {
    const state = createRegistrationState(T0);
    attempt(state, ME.id, RATE.max);
    const first = beginRegistration(state, ME.id, T0 + 20 * MINUTE_MS);
    const second = beginRegistration(state, ME.id, T0 + 30 * MINUTE_MS);
    assert.equal(first.retryAfterMs - second.retryAfterMs, 10 * MINUTE_MS);
    assert.equal(state.users.get(ME.id).length, RATE.max);
  });

  test("is per account", () => {
    const state = createRegistrationState(T0);
    attempt(state, ME.id, RATE.max);
    assert.equal(beginRegistration(state, ME.id, T0 + MINUTE_MS).allowed, false);
    assert.equal(beginRegistration(state, YOU.id, T0 + MINUTE_MS).allowed, true);
  });

  test("a released attempt no longer counts, and an account left with none is dropped", () => {
    const state = createRegistrationState(T0);
    const only = beginRegistration(state, ME.id, T0);
    releaseRegistration(state, only.attempt);
    assert.equal(state.users.has(ME.id), false);

    attempt(state, ME.id, RATE.max - 1);
    const last = beginRegistration(state, ME.id, T0 + HOUR_MS / 2);
    assert.equal(beginRegistration(state, ME.id, T0 + HOUR_MS / 2).allowed, false);
    releaseRegistration(state, last.attempt);
    assert.equal(beginRegistration(state, ME.id, T0 + HOUR_MS / 2).allowed, true);
  });

  test("a sweep forgets accounts whose attempts have all aged out", () => {
    const state = createRegistrationState(T0);
    attempt(state, ME.id, 3);
    beginRegistration(state, YOU.id, T0 + RATE.windowMs + REGISTRATION_LIMITS.sweepEveryMs);
    assert.equal(state.users.has(ME.id), false);
    assert.equal(state.users.has(YOU.id), true);
  });
});

// ---------------------------------------------------------------------------
// The install cap, as rules
// ---------------------------------------------------------------------------

describe("install cap", () => {
  test(`allows fewer than ${CAP.max} active installs`, () => {
    assert.deepEqual(installCapDecision([]), { allowed: true });
    assert.deepEqual(installCapDecision([0, DAY_MS, 2 * DAY_MS, 3 * DAY_MS]), { allowed: true });
  });

  test("refuses at the cap until the max-th newest install leaves the window", () => {
    // Newest first: the oldest of the five was seen 18 days ago, so it drops
    // out in 12.
    const ages = [0, 1, 2, 3, 18].map((days) => days * DAY_MS);
    const decision = installCapDecision(ages);
    assert.equal(decision.allowed, false);
    assert.equal(decision.retryAfterMs, (CAP.windowDays - 18) * DAY_MS);
  });

  test("the messages say how long, rounded up and never zero", () => {
    assert.match(installCapMessage(11.5 * DAY_MS), /in 12 days\./);
    assert.match(installCapMessage(11.5 * DAY_MS), new RegExp(`${CAP.max} phones or browsers`));
    assert.match(installCapMessage(11.5 * DAY_MS), /stay on this device and are not synced/);
    assert.match(installCapMessage(5 * HOUR_MS + 1), /in 6 hours\./);
    assert.match(tooManyRegistrationsMessage(41 * MINUTE_MS + 1), /in 42 minutes\./);
    assert.match(tooManyRegistrationsMessage(1), /in 1 minute\./);
    assert.match(tooManyRegistrationsMessage(-5), /in 1 minute\./);
  });
});

// ---------------------------------------------------------------------------
// The handler, against a fake devices table
// ---------------------------------------------------------------------------

// The statements the handler sends, answered from memory. `devices` rows are
// { deviceId, prefix, registeredBy, ageMs }, ageMs being how long ago the
// install was last seen. Like InnoDB, a failed INSERT changes nothing.
function fakeDatabase(devices = []) {
  const rows = new Map(devices.map((row) => [row.deviceId, { ...row }]));
  const log = [];
  const state = {
    connectionsTaken: 0,
    released: 0,
    committed: 0,
    rolledBack: 0,
    // (params) => void, run as an INSERT arrives: to simulate another request
    // or a broken connection.
    onInsert: null,
  };

  function duplicate(key) {
    return Object.assign(new Error("Duplicate entry"), {
      code: "ER_DUP_ENTRY",
      sqlMessage: `Duplicate entry 'x' for key '${key}'`,
    });
  }

  function answer(where, sql, params) {
    log.push({ where, sql, params });
    if (sql.startsWith("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")) return [[]];
    if (sql.includes("FROM users WHERE id = ? FOR UPDATE")) return [[{ id: params[0] }]];
    if (sql.includes("SELECT prefix FROM devices WHERE device_id = ?")) {
      const row = rows.get(params[0]);
      return [row ? [{ prefix: row.prefix }] : []];
    }
    if (sql.includes("TIMESTAMPDIFF")) {
      const [userId, windowDays, limit] = params;
      const recent = [...rows.values()]
        .filter((row) => row.registeredBy === userId && row.ageMs < windowDays * DAY_MS)
        .sort((a, b) => a.ageMs - b.ageMs)
        .slice(0, limit)
        // mysql2 may hand a BIGINT back as a string.
        .map((row) => ({ ageMs: String(row.ageMs) }));
      return [recent];
    }
    if (sql.includes("INSERT INTO devices")) {
      state.onInsert?.(params);
      const [id, prefix, , registeredBy] = params;
      if (rows.has(id)) throw duplicate("devices.PRIMARY");
      if ([...rows.values()].some((row) => row.prefix === prefix)) {
        throw duplicate("devices.uq_devices_prefix");
      }
      rows.set(id, { deviceId: id, prefix, registeredBy, ageMs: 0 });
      return [{ affectedRows: 1 }];
    }
    if (sql.includes("UPDATE devices SET last_seen_at")) {
      const row = rows.get(params[0]);
      if (row) row.ageMs = 0;
      return [{ affectedRows: row ? 1 : 0 }];
    }
    throw new Error(`Unexpected SQL: ${sql.slice(0, 80)}`);
  }

  const pool = {
    query: async (sql, params) => answer("pool", sql, params),
    getConnection: async () => {
      state.connectionsTaken += 1;
      return {
        query: async (sql, params) => answer("conn", sql, params),
        beginTransaction: async () => {
          log.push({ where: "conn", sql: "BEGIN" });
        },
        commit: async () => {
          state.committed += 1;
        },
        rollback: async () => {
          state.rolledBack += 1;
        },
        release: () => {
          state.released += 1;
        },
      };
    },
  };

  return { pool, rows, log, state, inserts: () => log.filter((e) => e.sql.includes("INSERT")) };
}

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

// Distinct allocatable prefixes, K000, K001, ...
function prefixDraws() {
  let n = 0;
  return () => {
    const i = n++;
    return `K${CROCKFORD_ALPHABET[(i >> 10) & 31]}${CROCKFORD_ALPHABET[(i >> 5) & 31]}${CROCKFORD_ALPHABET[i & 31]}`;
  };
}

function setup({ devices = [], limits = REGISTRATION_LIMITS } = {}) {
  const db = fakeDatabase(devices);
  let now = T0;
  const handler = createRegisterHandler({
    pool: db.pool,
    limiter: createRegistrationLimiter({ limits, now: () => now }),
    drawPrefix: prefixDraws(),
    limits,
  });
  return {
    db,
    advance(ms) {
      now += ms;
    },
    async register(user, id) {
      const res = fakeResponse();
      await handler({ body: { deviceId: id }, user }, res);
      return res;
    },
  };
}

// `count` installs registered by `user`, last seen `ageDays` ago.
function installsOf(user, count, ageDays = 1, from = 100) {
  return Array.from({ length: count }, (_, i) => ({
    deviceId: deviceId(from + i),
    prefix: `R${CROCKFORD_ALPHABET[i]}${CROCKFORD_ALPHABET[i]}${CROCKFORD_ALPHABET[i]}`,
    registeredBy: user.id,
    ageMs: ageDays * DAY_MS,
  }));
}

// Limits small enough to reach in a test, with the other limit out of the way.
const loose = (overrides) => ({
  perUser: { max: 1000, windowMs: HOUR_MS },
  activeInstalls: { max: 1000, windowDays: 30 },
  sweepEveryMs: MINUTE_MS,
  ...overrides,
});

describe("POST /api/devices/register — idempotency", () => {
  test("a known install gets its prefix again, with no limit, no cap and no transaction", async () => {
    // At the cap, and allowed only one attempt an hour: neither may matter.
    const devices = installsOf(ME, CAP.max);
    const known = devices[0];
    const { db, register } = setup({
      devices,
      limits: loose({ perUser: { max: 1, windowMs: HOUR_MS }, activeInstalls: CAP }),
    });

    for (let i = 0; i < 20; i += 1) {
      const res = await register(ME, known.deviceId);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.body, { deviceId: known.deviceId, prefix: known.prefix });
    }
    assert.equal(db.state.connectionsTaken, 0);
    assert.equal(db.inserts().length, 0);
    assert.ok(!db.log.some((e) => e.sql.includes("TIMESTAMPDIFF")));
    // last_seen_at moved: the install counts as active.
    assert.equal(db.rows.get(known.deviceId).ageMs, 0);
  });

  test("another account re-registering a shared phone gets the same prefix and uses up nothing of theirs", async () => {
    const shared = installsOf(ME, 1)[0];
    const { db, register } = setup({
      devices: [shared],
      limits: loose({ perUser: { max: 1, windowMs: HOUR_MS }, activeInstalls: { max: 1, windowDays: 30 } }),
    });

    assert.equal((await register(YOU, shared.deviceId)).body.prefix, shared.prefix);
    // YOU's one attempt and one install are both still free.
    const own = await register(YOU, deviceId(1));
    assert.equal(own.statusCode, 200);
    assert.equal(db.rows.get(deviceId(1)).registeredBy, YOU.id);
  });

  test("a new install asking again is answered the same and counted once", async () => {
    const { register } = setup({ limits: loose({ perUser: { max: 2, windowMs: HOUR_MS } }) });
    const first = await register(ME, deviceId(1));
    assert.equal(first.statusCode, 200);
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual((await register(ME, deviceId(1))).body, first.body);
    }
    // One of two attempts used: one more new install fits, the next does not.
    assert.equal((await register(ME, deviceId(2))).statusCode, 200);
    assert.equal((await register(ME, deviceId(3))).body.reason, "rate_limited");
  });

  test("the id is matched as the device stores it, in lower case", async () => {
    const known = installsOf(ME, 1)[0];
    const { register } = setup({ devices: [known] });
    const res = await register(ME, known.deviceId.toUpperCase());
    assert.deepEqual(res.body, { deviceId: known.deviceId, prefix: known.prefix });
  });

  test("400 for an id that is not a UUID or is the server's nil UUID, before anything is read", async () => {
    const { db, register } = setup();
    for (const id of ["phone-1", "", null, "00000000-0000-0000-0000-000000000000"]) {
      const res = await register(ME, id);
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.reason, "invalid_device");
    }
    assert.equal(db.log.length, 0);
  });
});

describe("POST /api/devices/register — install cap", () => {
  test(`refuses a new install with ${CAP.max} active ones: 429, Retry-After, nothing written`, async () => {
    // Newest first: 0, 1, 2, 3 and 18 days. The 18-day one leaves in 12 days.
    const devices = [0, 1, 2, 3, 18].map((days, i) => ({ ...installsOf(ME, 1, days, 100 + i)[0], prefix: `RA${i}A` }));
    const { db, register } = setup({ devices });

    const res = await register(ME, deviceId(1));
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.reason, "install_cap");
    assert.equal(res.body.error, installCapMessage(12 * DAY_MS));
    assert.equal(res.headers["Retry-After"], String(12 * 24 * 60 * 60));
    assert.equal(db.inserts().length, 0);
    assert.equal(db.rows.has(deviceId(1)), false);
    assert.equal(db.state.rolledBack, 1);
    assert.equal(db.state.released, 1);
  });

  test("counts installs only after locking the account's row, inside READ COMMITTED", async () => {
    const { db, register } = setup();
    await register(ME, deviceId(1));
    const steps = db.log.filter((e) => e.where === "conn").map((e) => e.sql.trim().split(/\s+/).slice(0, 4).join(" "));
    assert.deepEqual(steps.slice(0, 4), [
      "SET TRANSACTION ISOLATION LEVEL",
      "BEGIN",
      "SELECT id FROM users",
      "SELECT prefix FROM devices",
    ]);
    const lock = db.log.find((e) => e.sql.includes("FOR UPDATE"));
    assert.deepEqual(lock.params, [ME.id]);
    const count = db.log.find((e) => e.sql.includes("TIMESTAMPDIFF"));
    assert.deepEqual(count.params, [ME.id, CAP.windowDays, CAP.max]);
    assert.ok(db.log.indexOf(count) < db.log.findIndex((e) => e.sql.includes("INSERT")));
    assert.equal(db.state.committed, 1);
  });

  test(`the ${CAP.max + 1}th new install in a row is refused`, async () => {
    const { register } = setup();
    for (let i = 1; i <= CAP.max; i += 1) {
      assert.equal((await register(ME, deviceId(i))).statusCode, 200, `install ${i}`);
    }
    const res = await register(ME, deviceId(CAP.max + 1));
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.reason, "install_cap");
    // ...while every one already registered keeps its prefix.
    assert.equal((await register(ME, deviceId(1))).statusCode, 200);
  });

  test("installs not seen inside the window do not count", async () => {
    const { register } = setup({ devices: installsOf(ME, CAP.max, CAP.windowDays + 1) });
    assert.equal((await register(ME, deviceId(1))).statusCode, 200);
  });

  test("installs another account registered do not count", async () => {
    const { register } = setup({ devices: installsOf(YOU, CAP.max) });
    assert.equal((await register(ME, deviceId(1))).statusCode, 200);
  });
});

describe("POST /api/devices/register — rate limit", () => {
  test(`refuses the ${RATE.max + 1}th new install in an hour without touching the database`, async () => {
    const limits = loose({ perUser: RATE });
    const { db, register, advance } = setup({ limits });
    for (let i = 1; i <= RATE.max; i += 1) {
      assert.equal((await register(ME, deviceId(i))).statusCode, 200, `install ${i}`);
      advance(MINUTE_MS);
    }
    const connections = db.state.connectionsTaken;

    const res = await register(ME, deviceId(99));
    assert.equal(res.statusCode, 429);
    assert.equal(res.body.reason, "rate_limited");
    assert.equal(res.body.error, tooManyRegistrationsMessage(RATE.windowMs - RATE.max * MINUTE_MS));
    assert.equal(res.headers["Retry-After"], String((RATE.windowMs - RATE.max * MINUTE_MS) / 1000));
    assert.equal(db.state.connectionsTaken, connections);

    // Another account is not held up, and the first attempt's ageing out lets one more through.
    assert.equal((await register(YOU, deviceId(98))).statusCode, 200);
    advance(RATE.windowMs - RATE.max * MINUTE_MS);
    assert.equal((await register(ME, deviceId(99))).statusCode, 200);
  });

  test("cap refusals count as attempts", async () => {
    const { register } = setup({
      devices: installsOf(ME, 1),
      limits: loose({ perUser: { max: 3, windowMs: HOUR_MS }, activeInstalls: { max: 1, windowDays: 30 } }),
    });
    for (let i = 1; i <= 3; i += 1) {
      assert.equal((await register(ME, deviceId(i))).body.reason, "install_cap");
    }
    assert.equal((await register(ME, deviceId(4))).body.reason, "rate_limited");
  });

  test("a request that broke before deciding does not use up an attempt", async () => {
    const { db, register } = setup({ limits: loose({ perUser: { max: 1, windowMs: HOUR_MS } }) });
    db.state.onInsert = () => {
      throw Object.assign(new Error("connection lost"), { code: "PROTOCOL_CONNECTION_LOST" });
    };
    await assert.rejects(register(ME, deviceId(1)), /connection lost/);
    assert.equal(db.state.rolledBack, 1);
    assert.equal(db.state.released, 1);

    db.state.onInsert = null;
    assert.equal((await register(ME, deviceId(1))).statusCode, 200);
  });

  test("losing a race for the same install answers the winner's prefix and uses up nothing", async () => {
    const { db, register } = setup({ limits: loose({ perUser: { max: 1, windowMs: HOUR_MS } }) });
    // Between this request's lookup and its insert, YOU registered the same
    // install (a shared phone signing two people in at once).
    db.state.onInsert = ([id]) => {
      db.state.onInsert = null;
      db.rows.set(id, { deviceId: id, prefix: "HXJ4", registeredBy: YOU.id, ageMs: 0 });
    };
    const res = await register(ME, deviceId(1));
    assert.deepEqual(res.body, { deviceId: deviceId(1), prefix: "HXJ4" });
    // ME's one attempt is still there.
    assert.equal((await register(ME, deviceId(2))).statusCode, 200);
  });
});
