import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WITHDRAWAL_SCRUB, createWithdrawHandler, withdrawConsent } from "../consent/withdrawConsent.js";
import { REDACTED_REMARKS } from "../consent/consentRules.js";
import { RESOLVED_DEVICE_ID } from "../sync/pushRules.js";

// Withdrawal, run against an in-memory copy of the tables it touches.
//
// The fake applies each statement withdrawConsent sends, recognised by its
// opening words, to rows held in arrays; any statement it does not recognise
// fails the test, so a new write cannot slip past it. Then every row of every
// table is searched for any trace of the household's answers.
//
// The schema half: every JSON column, and every column of free text, in
// schema.sql is either scrubbed by a withdrawal or listed as kept with a
// reason (WITHDRAWAL_SCRUB). A migration adding a column that could hold an
// answer fails here until someone decides which it is.

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const AREA = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const SUPERVISOR = "5b6c7d8e-9fa0-4b1c-8d2e-3f4a5b6c7d8e";
const WORKER = "4a5b6c7d-8e9f-4a0b-9c1d-2e3f4a5b6c7d";
const RECORD = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const NEIGHBOUR = "7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b";
const NOW = "2026-12-10 11:00:00.000000";

const ANSWERS = {
  name: "Sunita Patil",
  mobile: "9876543210",
  home: { lat: 18.520431, lng: 73.856743, accuracyM: 8, capturedAt: "2026-12-10T05:30:00.000Z" },
  notes: "Diabetic, lives with her son Ravi",
};
const EDIT = { ...ANSWERS, mobile: "9000000001", notes: "Moved in with daughter" };
const NEIGHBOUR_ANSWERS = { name: "Asha Jadhav", mobile: "9123456789" };

// Anything that would identify the household, from every copy above.
const TRACES = ["Sunita", "9876543210", "9000000001", "18.520431", "73.856743", "Diabetic", "Ravi", "daughter", "sunita patil"];

function tables() {
  return {
    records: [
      {
        id: RECORD, organization_id: ORG, area_id: AREA, form_type: "survey", form_version: 2,
        payload: ANSWERS, consent: { given: true, method: "verbal", formVersion: 2 }, version: 4,
        device_id: "0f8e5c1a-6b2d-4e7f-9a3c-5d1e2f3a4b5c", updated_by: WORKER, updated_at: "2026-12-09 10:00:00.000000",
        deleted_at: null, consent_withdrawn_at: null, short_code: "K7QM-00042",
      },
      {
        id: NEIGHBOUR, organization_id: ORG, area_id: AREA, form_type: "survey", form_version: 2,
        payload: NEIGHBOUR_ANSWERS, consent: null, version: 1, deleted_at: null, consent_withdrawn_at: null,
      },
    ],
    record_conflicts: [
      { id: "c-open", record_id: RECORD, status: "open", resolution: null, resolved_by: null, resolved_at: null, payload: EDIT, superseded_payload: null },
      { id: "c-done", record_id: RECORD, status: "resolved", resolution: "kept_client", resolved_by: SUPERVISOR, resolved_at: "2026-12-01 09:00:00.000000", payload: EDIT, superseded_payload: ANSWERS },
      { id: "c-other", record_id: NEIGHBOUR, status: "open", resolution: null, resolved_by: null, resolved_at: null, payload: NEIGHBOUR_ANSWERS, superseded_payload: null },
    ],
    duplicate_flags: [
      // This household was removed as a duplicate of the neighbour once.
      { id: "f-removed", record_id: NEIGHBOUR, candidate_id: RECORD, reasons: ["name 92% similar, 30 m apart"], removed_record_id: RECORD, removed_payload: ANSWERS },
      // And the neighbour was removed as a duplicate of this one.
      { id: "f-kept", record_id: RECORD, candidate_id: NEIGHBOUR, reasons: ["same phone"], removed_record_id: NEIGHBOUR, removed_payload: NEIGHBOUR_ANSWERS },
    ],
    record_match_keys: [
      { record_id: RECORD, organization_id: ORG, area_id: AREA, record_version: 4, live: 1, name_norm: "sunita patil", phone_norm: "9876543210", lat: 18.520431, lng: 73.856743 },
      { record_id: NEIGHBOUR, organization_id: ORG, area_id: AREA, record_version: 1, live: 1, name_norm: "asha jadhav", phone_norm: "9123456789", lat: null, lng: null },
    ],
    record_reviews: [
      { id: "rv-1", record_id: RECORD, decision: "rejected", remarks: "Sunita's number 9876543210 has a digit missing" },
      { id: "rv-2", record_id: RECORD, decision: "approved", remarks: null },
      { id: "rv-3", record_id: NEIGHBOUR, decision: "approved", remarks: "Fine" },
    ],
    consent_events: [],
    attachments: [
      { id: "a-photo", organization_id: ORG, record_id: RECORD, field_key: "house", status: "complete" },
      { id: "a-half", organization_id: ORG, record_id: RECORD, field_key: "house", status: "uploading" },
      { id: "a-neighbour", organization_id: ORG, record_id: NEIGHBOUR, field_key: "house", status: "complete" },
    ],
  };
}

// The photo store: records which folders were deleted, and whether the
// transaction had committed yet when it happened (see fakeConnection).
function photoStore({ fail = false } = {}) {
  const store = {
    deleted: [],
    connection: null,
    async deleteRecordFiles(organizationId, recordId) {
      if (fail) throw new Error("disk unavailable");
      store.deleted.push({ organizationId, recordId, committedBefore: store.connection?.state.committed ?? null });
    },
  };
  return store;
}

const norm = (sql) => sql.replace(/\s+/g, " ").trim();
const json = (text) => JSON.parse(text);

const HANDLERS = [
  [/^SELECT id, organization_id AS organizationId, area_id AS areaId, form_type AS formType/, (work, [id]) => {
    const row = work.records.find((row) => row.id === id);
    return [[row && {
      id: row.id, organizationId: row.organization_id, areaId: row.area_id, formType: row.form_type,
      formVersion: row.form_version, version: row.version, deletedAt: row.deleted_at,
      consentWithdrawnAt: row.consent_withdrawn_at,
    }].filter(Boolean)];
  }],
  [/^SELECT DATE_FORMAT\(NOW\(3\)/, () => [[{ serverNow: NOW }]]],
  [/^UPDATE records SET form_type = \?, form_version = \?, payload = CAST\(\? AS JSON\)/, (work, [formType, formVersion, payload, version, deviceId, updatedBy, updatedAt, deletedAt, id]) => {
    Object.assign(work.records.find((row) => row.id === id), {
      form_type: formType, form_version: formVersion, payload: json(payload), version,
      device_id: deviceId, updated_by: updatedBy, updated_at: updatedAt, deleted_at: deletedAt,
    });
    return [{ affectedRows: 1 }];
  }],
  [/^UPDATE records SET consent_withdrawn_at = \? WHERE id = \?$/, (work, [at, id]) => {
    work.records.find((row) => row.id === id).consent_withdrawn_at = at;
    return [{ affectedRows: 1 }];
  }],
  [/^UPDATE record_conflicts SET status = 'resolved', resolution = 'kept_server', resolved_by = \?, resolved_at = \? WHERE record_id = \? AND status = 'open'$/, (work, [by, at, recordId]) => {
    let affectedRows = 0;
    for (const row of work.record_conflicts) {
      if (row.record_id === recordId && row.status === "open") {
        Object.assign(row, { status: "resolved", resolution: "kept_server", resolved_by: by, resolved_at: at });
        affectedRows += 1;
      }
    }
    return [{ affectedRows }];
  }],
  [/^UPDATE record_conflicts SET payload = CAST\(\? AS JSON\), superseded_payload = IF\(superseded_payload IS NULL, NULL, CAST\(\? AS JSON\)\) WHERE record_id = \?$/, (work, [payload, superseded, recordId]) => {
    for (const row of work.record_conflicts.filter((r) => r.record_id === recordId)) {
      row.payload = json(payload);
      if (row.superseded_payload !== null) row.superseded_payload = json(superseded);
    }
    return [{}];
  }],
  [/^UPDATE duplicate_flags SET removed_payload = CAST\(\? AS JSON\) WHERE removed_record_id = \? AND removed_payload IS NOT NULL$/, (work, [payload, recordId]) => {
    for (const row of work.duplicate_flags) {
      if (row.removed_record_id === recordId && row.removed_payload !== null) row.removed_payload = json(payload);
    }
    return [{}];
  }],
  [/^UPDATE duplicate_flags SET reasons = JSON_ARRAY\(\?\) WHERE record_id = \? OR candidate_id = \?$/, (work, [reason, a, b]) => {
    for (const row of work.duplicate_flags) {
      if (row.record_id === a || row.candidate_id === b) row.reasons = [reason];
    }
    return [{}];
  }],
  [/^INSERT INTO record_match_keys .* ON DUPLICATE KEY UPDATE live = 0, name_norm = NULL, phone_norm = NULL, lat = NULL, lng = NULL, record_version = GREATEST\(record_version, \?\)$/, (work, [recordId, org, area, version, again]) => {
    const row = work.record_match_keys.find((r) => r.record_id === recordId);
    const blank = { live: 0, name_norm: null, phone_norm: null, lat: null, lng: null };
    if (row) Object.assign(row, blank, { record_version: Math.max(row.record_version, again) });
    else work.record_match_keys.push({ record_id: recordId, organization_id: org, area_id: area, record_version: version, ...blank });
    return [{}];
  }],
  [/^UPDATE record_reviews SET remarks = \? WHERE record_id = \? AND remarks IS NOT NULL$/, (work, [remarks, recordId]) => {
    for (const row of work.record_reviews) {
      if (row.record_id === recordId && row.remarks !== null) row.remarks = remarks;
    }
    return [{}];
  }],
  [/^DELETE FROM attachments WHERE record_id = \? AND organization_id = \?$/, (work, [recordId, org]) => {
    const before = work.attachments.length;
    work.attachments = work.attachments.filter((row) => !(row.record_id === recordId && row.organization_id === org));
    return [{ affectedRows: before - work.attachments.length }];
  }],
  [/^INSERT INTO consent_events .* VALUES \(\?, \?, \?, 'withdrawn', \?, NULL, \?, NULL, \?, \?\)$/, (work, [id, org, recordId, actor, formVersion, reason, at]) => {
    work.consent_events.push({ id, organization_id: org, record_id: recordId, event: "withdrawn", actor_id: actor, form_version: formVersion, reason, occurred_at: at });
    return [{}];
  }],
];

// A connection whose statements apply to a working copy of the tables, which
// replaces them only on commit: a rollback leaves them as they were, as InnoDB
// would.
function fakeConnection(db) {
  const state = { committed: 0, rolledBack: 0, released: 0, statements: [] };
  let work = null;
  return {
    state,
    async beginTransaction() {
      work = structuredClone(db);
    },
    async query(sql, params = []) {
      const text = norm(sql);
      state.statements.push(text);
      for (const [pattern, apply] of HANDLERS) {
        if (pattern.test(text)) return apply(work, params);
      }
      throw new Error(`Unexpected SQL: ${text.slice(0, 120)}`);
    },
    async commit() {
      state.committed += 1;
      for (const key of Object.keys(db)) db[key] = work[key];
      work = null;
    },
    async rollback() {
      state.rolledBack += 1;
      work = null;
    },
    release() {
      state.released += 1;
    },
  };
}

const actor = { id: SUPERVISOR, organizationId: ORG };
const REASON = "Household asked on the phone to be removed";

describe("withdrawConsent: what is scrubbed", () => {
  test("no answer of the household remains in any table", async () => {
    const db = tables();
    const conn = fakeConnection(db);
    const result = await withdrawConsent(conn, { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.equal(result.status, 200);
    assert.equal(conn.state.committed, 1);

    for (const [table, rows] of Object.entries(db)) {
      for (const row of rows) {
        const mine = [row.id, row.record_id, row.candidate_id, row.removed_record_id].includes(RECORD);
        if (!mine) continue;
        const text = JSON.stringify(row).toLowerCase();
        for (const trace of TRACES) {
          assert.equal(text.includes(trace.toLowerCase()), false, `${table} ${row.id ?? row.record_id} still holds "${trace}"`);
        }
      }
    }
  });

  test("the record becomes a withdrawn tombstone written like every server decision", async () => {
    const db = tables();
    const result = await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    const record = db.records.find((r) => r.id === RECORD);
    assert.deepEqual(record.payload, {});
    assert.equal(record.version, 5);
    assert.equal(record.device_id, RESOLVED_DEVICE_ID);
    assert.equal(record.updated_by, SUPERVISOR);
    assert.equal(record.updated_at, NOW);
    assert.equal(record.deleted_at, NOW);
    assert.equal(record.consent_withdrawn_at, NOW);
    // Kept: the proof that consent was given, and the code on the card.
    assert.deepEqual(record.consent, { given: true, method: "verbal", formVersion: 2 });
    assert.equal(record.short_code, "K7QM-00042");
    assert.deepEqual(result.body, { recordId: RECORD, version: 5, consentWithdrawnAt: NOW, conflictsClosed: 1, photosDeleted: 2 });
  });

  test("a tombstone keeps the time it was first deleted", async () => {
    const db = tables();
    db.records[0].deleted_at = "2026-11-30 08:00:00.000000";
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.equal(db.records[0].deleted_at, "2026-11-30 08:00:00.000000");
  });

  test("open conflicts are closed as kept_server; every copy of the answers in them is emptied", async () => {
    const db = tables();
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    const [open, done] = db.record_conflicts;
    assert.deepEqual([open.status, open.resolution, open.resolved_by, open.resolved_at], ["resolved", "kept_server", SUPERVISOR, NOW]);
    assert.deepEqual(open.payload, {});
    assert.equal(open.superseded_payload, null);
    // An earlier resolution stays as decided, with its copies emptied.
    assert.deepEqual([done.resolution, done.resolved_by], ["kept_client", SUPERVISOR]);
    assert.deepEqual(done.payload, {});
    assert.deepEqual(done.superseded_payload, {});
  });

  test("match keys are blanked at the new version, so a late detection cannot restore them", async () => {
    const db = tables();
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    const keys = db.record_match_keys.find((r) => r.record_id === RECORD);
    assert.deepEqual(
      [keys.live, keys.name_norm, keys.phone_norm, keys.lat, keys.lng, keys.record_version],
      [0, null, null, null, null, 5]
    );
  });

  test("a record that never had match keys gets a blank row at the new version", async () => {
    const db = tables();
    db.record_match_keys = db.record_match_keys.filter((r) => r.record_id !== RECORD);
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    const keys = db.record_match_keys.find((r) => r.record_id === RECORD);
    assert.equal(keys.record_version, 5);
    assert.equal(keys.phone_norm, null);
  });

  test("review remarks are redacted; the decisions stay", async () => {
    const db = tables();
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    const mine = db.record_reviews.filter((r) => r.record_id === RECORD);
    assert.deepEqual(mine.map((r) => [r.decision, r.remarks]), [["rejected", REDACTED_REMARKS], ["approved", null]]);
  });

  test("a withdrawn event is recorded with the reason, by the server's clock", async () => {
    const db = tables();
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.deepEqual(db.consent_events.map((e) => [e.event, e.record_id, e.actor_id, e.form_version, e.reason, e.occurred_at]), [
      ["withdrawn", RECORD, SUPERVISOR, 2, REASON, NOW],
    ]);
  });

  test("the other household is untouched, including its copy kept in a flag", async () => {
    const before = tables();
    const db = tables();
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.deepEqual(db.records[1], before.records[1]);
    assert.deepEqual(db.record_conflicts[2], before.record_conflicts[2]);
    assert.deepEqual(db.record_match_keys[1], before.record_match_keys[1]);
    assert.deepEqual(db.record_reviews[2], before.record_reviews[2]);
    assert.deepEqual(db.duplicate_flags[1].removed_payload, NEIGHBOUR_ANSWERS);
    // But a flag the household is part of says nothing about why any more.
    assert.deepEqual(db.duplicate_flags[1].reasons, [REDACTED_REMARKS]);
  });

  test("the record is locked first, as every writer of it locks it", async () => {
    const conn = fakeConnection(tables());
    await withdrawConsent(conn, { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.match(conn.state.statements[0], /FROM records WHERE id = \? FOR UPDATE$/);
  });
});

describe("withdrawConsent: photos", () => {
  test("every photo row of the record is deleted, finished or not; the neighbour's stay", async () => {
    const db = tables();
    const result = await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.equal(result.body.photosDeleted, 2);
    assert.deepEqual(db.attachments.map((row) => row.id), ["a-neighbour"]);
  });

  test("the record's photo folder is deleted, before the commit", async () => {
    const db = tables();
    const conn = fakeConnection(db);
    const store = photoStore();
    store.connection = conn;
    await withdrawConsent(conn, { actor, recordId: RECORD, reason: REASON, store });
    assert.deepEqual(store.deleted, [{ organizationId: ORG, recordId: RECORD, committedBefore: 0 }]);
    assert.equal(conn.state.committed, 1);
  });

  test("files that cannot be deleted fail the withdrawal, and nothing is erased", async () => {
    const db = tables();
    const before = structuredClone(db);
    const conn = fakeConnection(db);
    await assert.rejects(
      withdrawConsent(conn, { actor, recordId: RECORD, reason: REASON, store: photoStore({ fail: true }) }),
      /disk unavailable/
    );
    assert.equal(conn.state.rolledBack, 1);
    assert.deepEqual(db, before);
  });

  test("no withdrawal runs without the photo store", async () => {
    await assert.rejects(
      withdrawConsent(fakeConnection(tables()), { actor, recordId: RECORD, reason: REASON }),
      /photo store/
    );
  });

  test("a refused withdrawal deletes no files", async () => {
    const store = photoStore();
    await withdrawConsent(fakeConnection(tables()), {
      actor: { ...actor, organizationId: OTHER_ORG },
      recordId: RECORD,
      reason: REASON,
      store,
    });
    assert.deepEqual(store.deleted, []);
  });
});

describe("withdrawConsent: refusals", () => {
  test("another organisation's record is 404, and nothing is written", async () => {
    const db = tables();
    const before = structuredClone(db);
    const conn = fakeConnection(db);
    const result = await withdrawConsent(conn, { actor: { ...actor, organizationId: OTHER_ORG }, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.equal(result.status, 404);
    assert.equal(conn.state.rolledBack, 1);
    assert.deepEqual(db, before);
  });

  test("withdrawing twice is 409", async () => {
    const db = tables();
    await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    const again = await withdrawConsent(fakeConnection(db), { actor, recordId: RECORD, reason: REASON, store: photoStore() });
    assert.deepEqual([again.status, again.body.reason], [409, "already_withdrawn"]);
    assert.equal(db.consent_events.length, 1);
  });

  test("a failure part-way rolls the whole erasure back", async () => {
    const db = tables();
    const before = structuredClone(db);
    const conn = fakeConnection(db);
    const query = conn.query;
    conn.query = async (sql, params) => {
      if (norm(sql).startsWith("UPDATE record_reviews")) throw new Error("lock wait timeout");
      return query(sql, params);
    };
    await assert.rejects(withdrawConsent(conn, { actor, recordId: RECORD, reason: REASON, store: photoStore() }), /lock wait timeout/);
    assert.equal(conn.state.rolledBack, 1);
    assert.deepEqual(db, before);
  });
});

describe("createWithdrawHandler", () => {
  const response = () => ({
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
  });
  const req = (body, id = RECORD) => ({ params: { id }, body, user: { id: SUPERVISOR, organizationId: ORG } });

  test("a reason is required, and checked before a connection is taken", async () => {
    let connections = 0;
    const handler = createWithdrawHandler({ db: { getConnection: async () => (connections += 1) }, store: photoStore() });
    for (const body of [{}, { reason: "no" }, { reason: 7 }]) {
      const res = response();
      await handler(req(body), res);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
    }
    const bad = response();
    await handler(req({ reason: REASON, store: photoStore() }, "nope"), bad);
    assert.equal(bad.statusCode, 400);
    assert.equal(connections, 0);
  });

  test("withdraws as the verified caller and releases the connection", async () => {
    const db = tables();
    const conn = fakeConnection(db);
    const handler = createWithdrawHandler({ db: { getConnection: async () => conn }, store: photoStore() });
    const res = response();
    const log = console.log;
    console.log = () => {};
    try {
      await handler({ ...req({ reason: REASON, actorId: WORKER }) }, res);
    } finally {
      console.log = log;
    }
    assert.equal(res.statusCode, 200);
    assert.equal(db.consent_events[0].actor_id, SUPERVISOR);
    assert.equal(conn.state.released, 1);
  });
});

// ---------------------------------------------------------------------------
// Nothing in the schema can hold an answer without a decision about it
// ---------------------------------------------------------------------------

describe("schema coverage", () => {
  // Line endings normalised: a checkout on Windows may have CRLF.
  const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").split("\r\n").join("\n");

  // Every column that can hold a household's words: JSON, TEXT, and any text
  // column declared utf8mb4 (the ones meant for people's writing).
  function textColumns() {
    const found = [];
    for (const [, table, body] of schema.matchAll(/CREATE TABLE (\w+) \(([\s\S]*?)\n\) ENGINE/g)) {
      for (const line of body.split("\n")) {
        const match = /^\s+(\w+)\s+(JSON|TEXT|VARCHAR\(\d+\)|CHAR\(\d+\))(.*)$/.exec(line);
        if (!match) continue;
        const [, column, type, rest] = match;
        if (type === "JSON" || type === "TEXT" || /utf8mb4/.test(rest)) found.push(`${table}.${column}`);
      }
    }
    return found;
  }

  test("every JSON and free-text column is scrubbed or kept on purpose", () => {
    const decided = new Set([...WITHDRAWAL_SCRUB.scrubbed, ...Object.keys(WITHDRAWAL_SCRUB.kept)]);
    const columns = textColumns();
    assert.ok(columns.includes("records.payload"), "the parser found nothing");
    const undecided = columns.filter((column) => !decided.has(column));
    assert.deepEqual(undecided, [], "decide whether a withdrawal scrubs these, in consent/withdrawConsent.js");
  });

  test("everything listed as scrubbed is a real column", () => {
    for (const entry of WITHDRAWAL_SCRUB.scrubbed) {
      const [table, column] = entry.split(".");
      const body = schema.slice(schema.indexOf(`CREATE TABLE ${table} (`));
      assert.match(body.slice(0, body.indexOf(") ENGINE")), new RegExp(`\\n\\s+${column}\\s`), entry);
    }
  });
});
