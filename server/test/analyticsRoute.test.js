import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createAnalyticsHandler } from "../dashboard/analytics.js";

// The real handler, run against a fake connection: what it refuses before
// touching the database, what it binds, and what it answers. The SQL itself
// is only matched by a distinctive fragment, so these tests stay about the
// handler's decisions, not its whitespace.

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const WADGAON = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const OTHER_ORG_AREA = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";

// 2026-12-09 18:42:00 IST.
const NOW_EPOCH = String(Date.parse("2026-12-09T18:42:00+05:30") / 1000) + ".000";

function fakeConnection(overrides = {}) {
  const calls = [];
  const state = { committed: false, rolledBack: false, released: false };
  const answer = (sql) => {
    if (sql.startsWith("START TRANSACTION")) return [[]];
    if (sql.includes("UNIX_TIMESTAMP(NOW(3))")) return [[{ nowEpoch: NOW_EPOCH }]];
    if (sql.includes("FROM areas")) return [overrides.areas ?? [{ id: WADGAON, name: "Wadgaon" }]];
    if (sql.includes("DIV 86400")) return [overrides.dayRows ?? []];
    if (sql.includes("COUNT(*) AS records")) return [overrides.areaRows ?? []];
    if (sql.includes("FROM form_definitions")) return [overrides.definitions ?? []];
    if (sql.includes("JSON_EXTRACT")) return [overrides.visitRows ?? []];
    if (sql.includes("record_conflicts")) return [[{ openConflicts: overrides.openConflicts ?? 0 }]];
    throw new Error(`Unexpected SQL: ${sql.slice(0, 80)}`);
  };
  return {
    calls,
    state,
    async query(sql, params) {
      calls.push({ sql, params });
      return answer(sql);
    },
    async commit() {
      state.committed = true;
    },
    async rollback() {
      state.rolledBack = true;
    },
    release() {
      state.released = true;
    },
  };
}

function fakeResponse() {
  return {
    statusCode: 200,
    body: undefined,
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

function handlerWith(conn) {
  let connectionsTaken = 0;
  const handler = createAnalyticsHandler({
    getConnection: async () => {
      connectionsTaken += 1;
      if (!conn) throw new Error("the database must not be touched");
      return conn;
    },
    timeZone: "Asia/Kolkata",
    utcOffsetMinutes: 330,
  });
  return {
    run: async (query) => {
      const res = fakeResponse();
      await handler({ query, user: { id: "u", role: "supervisor", organizationId: ORG } }, res);
      return res;
    },
    connectionsTaken: () => connectionsTaken,
  };
}

describe("GET /api/dashboard/analytics — input", () => {
  const badQueries = [
    {},
    { from: "2026-12-01" },
    { from: "2026-12-10", to: "2026-12-01" },
    { from: "2026-01-01", to: "2027-01-02" },
    { from: "2026-02-30", to: "2026-03-01" },
    { from: "2026-12-01", to: "2026-12-09", areaId: "Wadgaon" },
    { from: ["2026-12-01", "2026-12-02"], to: "2026-12-09" },
  ];

  for (const query of badQueries) {
    test(`400 without a connection for ${JSON.stringify(query)}`, async () => {
      const { run, connectionsTaken } = handlerWith(null);
      const res = await run(query);
      assert.equal(res.statusCode, 400);
      assert.equal(typeof res.body.error, "string");
      assert.equal(connectionsTaken(), 0);
    });
  }

  test("404 for an area outside the organisation, and the connection goes back", async () => {
    const conn = fakeConnection();
    const { run } = handlerWith(conn);
    const res = await run({ from: "2026-12-01", to: "2026-12-09", areaId: OTHER_ORG_AREA });
    assert.equal(res.statusCode, 404);
    assert.equal(conn.state.rolledBack, true);
    assert.equal(conn.state.released, true);
    // Nothing about records was read.
    assert.ok(!conn.calls.some((c) => c.sql.includes("FROM records")));
  });
});

describe("GET /api/dashboard/analytics — answer", () => {
  test("binds the organisation, the IST bounds and the offset; answers aggregates only", async () => {
    const conn = fakeConnection({
      // 2026-12-03 in +05:30.
      dayRows: [{ dayNumber: Math.floor((Date.parse("2026-12-03T06:00:00Z") / 1000 + 19_800) / 86_400), count: 3 }],
      areaRows: [{ areaId: WADGAON, records: 3, pending: "1", approved: "2", rejected: "0" }],
      openConflicts: 1,
    });
    const { run } = handlerWith(conn);
    const res = await run({ from: "2026-12-01", to: "2026-12-09", areaId: WADGAON });

    assert.equal(res.statusCode, 200);
    assert.equal(conn.state.committed, true);
    assert.equal(conn.state.released, true);

    const perDay = conn.calls.find((c) => c.sql.includes("DIV 86400"));
    assert.deepEqual(perDay.params, [
      19_800,
      ORG,
      Date.parse("2026-11-30T18:30:00Z") / 1000,
      Date.parse("2026-12-09T18:30:00Z") / 1000,
      0,
      WADGAON,
    ]);
    // Every query that reads records is scoped to the caller's organisation.
    for (const call of conn.calls.filter((c) => /FROM (records|record_conflicts)/.test(c.sql))) {
      assert.ok(call.params.includes(ORG), call.sql.slice(0, 60));
    }

    const body = res.body;
    assert.equal(body.asOf, "2026-12-09T18:42:00.000+05:30");
    assert.equal(body.today, "2026-12-09");
    assert.equal(body.utcOffset, "+05:30");
    assert.deepEqual(body.area, { areaId: WADGAON, name: "Wadgaon" });
    assert.equal(body.captured.perDay.length, 9);
    assert.equal(body.captured.perDay[2].date, "2026-12-03");
    assert.equal(body.captured.perDay[2].count, 3);
    assert.deepEqual(body.captured.reviewStatus, { pending: 1, approved: 2, rejected: 0 });
    assert.equal(body.openConflicts, 1);
    // Aggregates only: nothing that looks like a record crosses the wire.
    assert.ok(!JSON.stringify(body).includes("payload"));
  });

  test("tombstones are excluded from every records query that counts captures", async () => {
    const conn = fakeConnection();
    await handlerWith(conn).run({ from: "2026-12-01", to: "2026-12-09" });
    const captureQueries = conn.calls.filter((c) => c.sql.includes("UNIX_TIMESTAMP(r.created_at)"));
    assert.equal(captureQueries.length, 2);
    for (const call of captureQueries) assert.match(call.sql, /r\.deleted_at IS NULL/);
  });

  test("no area filter binds 'every area'", async () => {
    const conn = fakeConnection();
    const res = await handlerWith(conn).run({ from: "2026-12-01", to: "2026-12-09" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.area, null);
    const conflicts = conn.calls.find((c) => c.sql.includes("record_conflicts"));
    assert.deepEqual(conflicts.params, [ORG, 1, null]);
  });

  test("a failing query rolls back, releases, and rethrows for the error handler", async () => {
    const conn = fakeConnection();
    const original = conn.query;
    conn.query = async (sql, params) => {
      if (sql.includes("DIV 86400")) throw new Error("boom");
      return original.call(conn, sql, params);
    };
    await assert.rejects(handlerWith(conn).run({ from: "2026-12-01", to: "2026-12-09" }), /boom/);
    assert.equal(conn.state.rolledBack, true);
    assert.equal(conn.state.released, true);
  });
});
