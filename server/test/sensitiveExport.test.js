import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSensitiveExportBody, sensitiveExportLogger } from "../export/sensitiveExport.js";
import {
  MAX_ACCESS_LOG_LIMIT,
  NEWEST_CURSOR,
  accessLogParams,
  parseAccessLogQuery,
  toAccessLogPage,
} from "../admin/accessLogRules.js";

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const ADMIN = "6c7d8e9f-a0b1-4c2d-9e3f-4a5b6c7d8e9f";
const REASON = "Annual report for the district health office";
const IST = 330;

const EXPORT_SOURCE = readFileSync(new URL("../routes/export.js", import.meta.url), "utf8");

describe("sensitive export: who may ask", () => {
  test("both sensitive routes are admin-only, from the token and the database", () => {
    assert.match(EXPORT_SOURCE, /const requireAdmin = \[requireRole\("admin"\), requireLiveRole\("admin"\)\];/);
    assert.match(EXPORT_SOURCE, /router\.post\(\s*"\/sensitive\/records\.csv",\s*requireAdmin,/);
    assert.match(EXPORT_SOURCE, /router\.post\(\s*"\/sensitive\/records\.xlsx",\s*requireAdmin,/);
    // And behind the router's own supervisor-or-admin check, like every export.
    assert.match(EXPORT_SOURCE, /router\.use\(\s*requireAuth,\s*requireRole\("supervisor", "admin"\),\s*requireLiveRole\("supervisor", "admin"\)\s*\)/);
  });

  test("the unmasked file is only ever produced by the logged routes", () => {
    const unmasked = [...EXPORT_SOURCE.matchAll(/mask: false/g)].length;
    const logged = [...EXPORT_SOURCE.matchAll(/mask: false,\s*beforeStream: sensitiveExportLogger\(pool, req, body\)/g)].length;
    assert.equal(unmasked, 2);
    assert.equal(logged, 2);
  });

  test("the log row is written before the response starts", () => {
    for (const fn of ["sendCsv", "sendXlsx"]) {
      const body = EXPORT_SOURCE.slice(EXPORT_SOURCE.indexOf(`async function ${fn}`));
      const hook = body.indexOf("if (beforeStream) await beforeStream();");
      const start = body.indexOf("res.status(200);");
      assert.ok(hook > 0 && hook < start, fn);
    }
  });

  test("withdrawn records are never exported, deleted rows included or not", () => {
    assert.match(EXPORT_SOURCE, /AND \(\? = 1 OR r\.deleted_at IS NULL\)\s*AND r\.consent_withdrawn_at IS NULL/);
  });
});

describe("parseSensitiveExportBody", () => {
  test("form type, include-deleted flag and a trimmed reason", () => {
    assert.deepEqual(parseSensitiveExportBody({ formType: "household_survey", reason: ` ${REASON} ` }), {
      formType: "household_survey",
      includeDeleted: false,
      reason: REASON,
    });
    assert.equal(
      parseSensitiveExportBody({ formType: "household_survey", includeDeleted: true, reason: REASON }).includeDeleted,
      true
    );
  });

  test("no reason, a short one, a bad form type or a stringly flag is refused", () => {
    for (const body of [
      { formType: "household_survey" },
      { formType: "household_survey", reason: "ok" },
      { formType: "Household Survey", reason: REASON },
      { formType: "household_survey", includeDeleted: "1", reason: REASON },
      undefined,
    ]) {
      assert.ok(parseSensitiveExportBody(body).error, JSON.stringify(body));
    }
  });
});

describe("sensitiveExportLogger", () => {
  test("writes an export row naming the admin, the form and the reason, by the server's clock", async () => {
    const calls = [];
    const db = { query: async (sql, params) => calls.push({ sql, params }) };
    const req = { user: { id: ADMIN, organizationId: ORG } };
    await sensitiveExportLogger(db, req, { formType: "household_survey", reason: REASON })();
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /INSERT INTO sensitive_access_log/);
    assert.match(calls[0].sql, /'export', NULL, NULL, \?, \?, NOW\(3\)/);
    assert.deepEqual(calls[0].params.slice(1), [ORG, ADMIN, "household_survey", REASON]);
  });

  test("nothing is written until the export calls it", () => {
    const calls = [];
    const db = { query: async (sql, params) => calls.push({ sql, params }) };
    sensitiveExportLogger(db, { user: { id: ADMIN, organizationId: ORG } }, { formType: "x", reason: REASON });
    assert.equal(calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// The access log screen's query
// ---------------------------------------------------------------------------

describe("parseAccessLogQuery", () => {
  test("no filters: newest first from the top, 50 a page", () => {
    const { value } = parseAccessLogQuery({}, IST);
    assert.deepEqual(value, {
      userId: null,
      bounds: { startEpochSeconds: null, endEpochSeconds: null },
      cursor: NEWEST_CURSOR,
      limit: 50,
    });
  });

  test("a date range is calendar days in the analytics offset, end inclusive", () => {
    const { value } = parseAccessLogQuery({ from: "2026-12-01", to: "2026-12-10" }, IST);
    assert.equal(value.bounds.startEpochSeconds, Date.parse("2026-12-01T00:00:00+05:30") / 1000);
    assert.equal(value.bounds.endEpochSeconds, Date.parse("2026-12-11T00:00:00+05:30") / 1000);
    // Either end may be open.
    assert.equal(parseAccessLogQuery({ to: "2026-12-10" }, IST).value.bounds.startEpochSeconds, null);
  });

  test("filters by user, and pages on (accessedAt, id)", () => {
    const { value } = parseAccessLogQuery(
      {
        userId: ADMIN.toUpperCase(),
        beforeAt: "2026-12-10 11:00:00.123000",
        beforeId: "3D2C1B0A-9F8E-4D7C-B6A5-4F3E2D1C0B9A",
        limit: "20",
      },
      IST
    );
    assert.equal(value.userId, ADMIN);
    assert.deepEqual(value.cursor, {
      beforeAt: "2026-12-10 11:00:00.123000",
      beforeId: "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a",
    });
    assert.equal(value.limit, 20);
  });

  test("malformed filters are refused, never guessed at", () => {
    for (const query of [
      { userId: "someone" },
      { from: "10-12-2026" },
      { from: "2026-02-30" },
      { from: "2026-12-10", to: "2026-12-01" },
      { beforeAt: "2026-12-10 11:00:00.123000" },
      { beforeAt: "yesterday", beforeId: ADMIN },
      { limit: "0" },
      { limit: String(MAX_ACCESS_LOG_LIMIT + 1) },
      { limit: ["10", "20"] },
    ]) {
      assert.ok(parseAccessLogQuery(query, IST).error, JSON.stringify(query));
    }
  });
});

describe("accessLogParams and toAccessLogPage", () => {
  test("every filter is switched by a flag in one statement's parameters", () => {
    const open = accessLogParams(ORG, parseAccessLogQuery({}, IST).value);
    assert.deepEqual(open, [ORG, 1, null, 1, 0, 1, 0, NEWEST_CURSOR.beforeAt, NEWEST_CURSOR.beforeAt, NEWEST_CURSOR.beforeId, 51]);

    const filtered = accessLogParams(
      ORG,
      parseAccessLogQuery({ userId: ADMIN, from: "2026-12-01", to: "2026-12-01", limit: "10" }, IST).value
    );
    const start = Date.parse("2026-12-01T00:00:00+05:30") / 1000;
    assert.deepEqual(filtered.slice(0, 7), [ORG, 0, ADMIN, 0, start, 0, start + 86_400]);
    assert.equal(filtered.at(-1), 11);
  });

  test("one row more than the page means a next page, cursored on the last row shown", () => {
    const rows = [1, 2, 3].map((n) => ({ id: `id-${n}`, accessedAt: `2026-12-10 11:00:0${n}.000000` }));
    assert.deepEqual(toAccessLogPage(rows, 2), {
      page: rows.slice(0, 2),
      nextCursor: { beforeAt: rows[1].accessedAt, beforeId: "id-2" },
    });
    assert.deepEqual(toAccessLogPage(rows.slice(0, 2), 2).nextCursor, null);
  });

  test("the route is admin-only, through the admin router", () => {
    const admin = readFileSync(new URL("../routes/admin.js", import.meta.url), "utf8");
    const guard = admin.indexOf('router.use(requireAuth, requireRole("admin"), requireLiveRole("admin"));');
    const mount = admin.indexOf('router.use("/access-log", accessLogRoutes);');
    assert.ok(guard > 0 && mount > guard);
  });
});
