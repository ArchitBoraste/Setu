import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_REMARKS_LENGTH,
  REVIEW_DECISION,
  REVIEW_REFUSAL,
  REVIEW_STATUS,
  compareReviews,
  currentReview,
  parseReviewStatus,
  planReview,
  reviewStatus,
  validateReviewInput,
} from "../reviews/reviewRules.js";
import {
  EPOCH_CURSOR,
  inFeedWindow,
  keysetFrom,
  resolveWindow,
  validateReviewQuery,
} from "../sync/pullRules.js";
import { canSeeRecord } from "../sync/scopeRules.js";

const ORG = "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d";
const OTHER_ORG = "9e8d7c6b-5a49-4382-8170-6f5e4d3c2b1a";
const RECORD_ID = "3d2c1b0a-9f8e-4d7c-b6a5-4f3e2d1c0b9a";
const SUPERVISOR = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const WORKER = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
const WADGAON = "2c3d4e5f-6071-4b8c-9d0e-1f2a3b4c5d6e";
const SHIRUR = "8d9e0f1a-2b3c-4d5e-8f6a-7b8c9d0e1f2a";

// A remark a supervisor in Maharashtra might actually type.
const MARATHI = "सदस्य संख्या चुकीची आहे, कृपया पुन्हा तपासा.";

// ---------------------------------------------------------------------------
// The request body
// ---------------------------------------------------------------------------

describe("validateReviewInput", () => {
  test("an approval needs no remarks, and stores none", () => {
    assert.deepEqual(validateReviewInput({ decision: "approved", version: 4 }), {
      value: { decision: "approved", version: 4, remarks: null },
    });
  });

  test("an approval's remarks are trimmed and kept", () => {
    assert.deepEqual(
      validateReviewInput({ decision: "approved", version: 1, remarks: "  Good visit.\n" }).value,
      { decision: "approved", version: 1, remarks: "Good visit." }
    );
  });

  test("an approval whose remarks are only whitespace stores NULL, not an empty string", () => {
    for (const remarks of ["", "   ", "\n\t ", null]) {
      assert.equal(validateReviewInput({ decision: "approved", version: 1, remarks }).value.remarks, null);
    }
  });

  test("a rejection without remarks is refused: a worker cannot fix 'rejected'", () => {
    for (const remarks of [undefined, null, "", "    ", "\n"]) {
      assert.equal(
        validateReviewInput({ decision: "rejected", version: 2, remarks }).error?.reason,
        REVIEW_REFUSAL.REMARKS_REQUIRED,
        JSON.stringify(remarks)
      );
    }
  });

  test("a rejection's remarks are trimmed, inner line breaks kept", () => {
    assert.equal(
      validateReviewInput({ decision: "rejected", version: 2, remarks: "\n Line one\nLine two  " }).value.remarks,
      "Line one\nLine two"
    );
  });

  test("Devanagari remarks pass through untouched", () => {
    assert.equal(
      validateReviewInput({ decision: "rejected", version: 2, remarks: ` ${MARATHI} ` }).value.remarks,
      MARATHI
    );
  });

  test("remarks of exactly 500 characters are accepted, 501 refused — Devanagari counted as MySQL counts it", () => {
    // "क" is one code point, as CHAR_LENGTH counts it.
    const at = "क".repeat(MAX_REMARKS_LENGTH);
    assert.equal(validateReviewInput({ decision: "rejected", version: 1, remarks: at }).value.remarks, at);
    assert.equal(
      validateReviewInput({ decision: "rejected", version: 1, remarks: `${at}क` }).error.reason,
      REVIEW_REFUSAL.REMARKS_TOO_LONG
    );
    assert.equal(
      validateReviewInput({ decision: "approved", version: 1, remarks: "x".repeat(501) }).error.reason,
      REVIEW_REFUSAL.REMARKS_TOO_LONG
    );
  });

  test("a character outside the BMP counts once, not twice", () => {
    // 500 emoji are 1000 UTF-16 units but 500 characters to MySQL.
    const emoji = "🙂".repeat(MAX_REMARKS_LENGTH);
    assert.equal(emoji.length, 1000);
    assert.ok(validateReviewInput({ decision: "rejected", version: 1, remarks: emoji }).value);
  });

  test("the length is measured after trimming", () => {
    const remarks = `   ${"x".repeat(MAX_REMARKS_LENGTH)}   `;
    assert.ok(validateReviewInput({ decision: "rejected", version: 1, remarks }).value);
  });

  test("remarks that are not text are refused", () => {
    for (const remarks of [42, true, ["fix"], { text: "fix" }]) {
      assert.equal(
        validateReviewInput({ decision: "rejected", version: 1, remarks }).error.reason,
        REVIEW_REFUSAL.INVALID_REMARKS
      );
    }
  });

  test("HTML in remarks is kept as text: nothing renders it, so nothing strips it", () => {
    const remarks = "<b>Fix</b> <script>alert(1)</script>";
    assert.equal(validateReviewInput({ decision: "rejected", version: 1, remarks }).value.remarks, remarks);
  });

  test("only approved and rejected are decisions", () => {
    for (const decision of [undefined, null, "", "approve", "APPROVED", "pending", "kept_server", 1]) {
      assert.equal(
        validateReviewInput({ decision, version: 1, remarks: "x" }).error.reason,
        REVIEW_REFUSAL.INVALID_DECISION,
        String(decision)
      );
    }
  });

  test("the version must be a positive whole number, sent as a number", () => {
    for (const version of [undefined, null, 0, -1, 1.5, "4", " 4", "4.0", NaN, Infinity]) {
      assert.equal(
        validateReviewInput({ decision: "approved", version }).error.reason,
        REVIEW_REFUSAL.INVALID_VERSION,
        String(version)
      );
    }
  });

  test("no body at all is a refusal, not a crash", () => {
    assert.equal(validateReviewInput(undefined).error.reason, REVIEW_REFUSAL.INVALID_DECISION);
    assert.equal(validateReviewInput(null).error.reason, REVIEW_REFUSAL.INVALID_DECISION);
  });
});

// ---------------------------------------------------------------------------
// Whether the review may be recorded — the route's edge cases (rule 5)
// ---------------------------------------------------------------------------

const actor = { id: SUPERVISOR, role: "supervisor", organizationId: ORG };

// The record as POST /api/records/:id/review reads it under FOR UPDATE.
function lockedRecord(overrides = {}) {
  return { id: RECORD_ID, organizationId: ORG, version: 4, deletedAt: null, ...overrides };
}

const approveV4 = { decision: "approved", version: 4, remarks: null };
const rejectV4 = { decision: "rejected", version: 4, remarks: "Member count is wrong." };

describe("planReview", () => {
  test("the version the supervisor read, live and undisputed: recorded", () => {
    assert.deepEqual(
      planReview({ actor, record: lockedRecord(), hasOpenConflict: false, review: rejectV4 }),
      {
        value: {
          organizationId: ORG,
          recordId: RECORD_ID,
          recordVersion: 4,
          decision: "rejected",
          remarks: "Member count is wrong.",
        },
      }
    );
  });

  test("no such record: 404", () => {
    const { error } = planReview({ actor, record: null, hasOpenConflict: false, review: approveV4 });
    assert.equal(error.status, 404);
    assert.equal(error.reason, REVIEW_REFUSAL.NOT_FOUND);
  });

  test("another organisation's record: the same 404, and no version leaked", () => {
    const { error } = planReview({
      actor,
      record: lockedRecord({ organizationId: OTHER_ORG }),
      hasOpenConflict: false,
      review: approveV4,
    });
    assert.deepEqual(error, {
      status: 404,
      reason: REVIEW_REFUSAL.NOT_FOUND,
      message: "Record not found.",
    });
  });

  test("a version that is no longer the record's: 409 with the current version", () => {
    const { error } = planReview({
      actor,
      record: lockedRecord({ version: 5 }),
      hasOpenConflict: false,
      review: approveV4,
    });
    assert.equal(error.status, 409);
    assert.equal(error.reason, REVIEW_REFUSAL.STALE_VERSION);
    assert.equal(error.currentVersion, 5);
  });

  test("a version AHEAD of the record is stale too, never filed", () => {
    const { error } = planReview({
      actor,
      record: lockedRecord({ version: 3 }),
      hasOpenConflict: false,
      review: approveV4,
    });
    assert.equal(error.reason, REVIEW_REFUSAL.STALE_VERSION);
  });

  test("a deleted record: 409", () => {
    const { error } = planReview({
      actor,
      record: lockedRecord({ deletedAt: "2026-12-01 10:00:00.000000" }),
      hasOpenConflict: false,
      review: approveV4,
    });
    assert.equal(error.status, 409);
    assert.equal(error.reason, REVIEW_REFUSAL.DELETED);
  });

  test("a record with an open conflict: 409, approve and reject alike", () => {
    for (const review of [approveV4, rejectV4]) {
      const { error } = planReview({ actor, record: lockedRecord(), hasOpenConflict: true, review });
      assert.equal(error.status, 409);
      assert.equal(error.reason, REVIEW_REFUSAL.OPEN_CONFLICT);
      assert.equal(error.currentVersion, 4);
    }
  });

  test("several reasons at once: the most final one is reported", () => {
    // Deleted beats everything: no reload can make it reviewable.
    assert.equal(
      planReview({
        actor,
        record: lockedRecord({ version: 6, deletedAt: "2026-12-01 10:00:00.000000" }),
        hasOpenConflict: true,
        review: approveV4,
      }).error.reason,
      REVIEW_REFUSAL.DELETED
    );
    // An open conflict beats a stale version: reloading would only meet it next.
    assert.equal(
      planReview({ actor, record: lockedRecord({ version: 6 }), hasOpenConflict: true, review: approveV4 })
        .error.reason,
      REVIEW_REFUSAL.OPEN_CONFLICT
    );
    // And not-found beats all of them, so another organisation learns nothing.
    assert.equal(
      planReview({
        actor,
        record: lockedRecord({ organizationId: OTHER_ORG, deletedAt: "2026-12-01 10:00:00.000000" }),
        hasOpenConflict: true,
        review: approveV4,
      }).error.status,
      404
    );
  });

  test("the review is filed under the record's organisation, never the request's", () => {
    const { value } = planReview({ actor, record: lockedRecord(), hasOpenConflict: false, review: approveV4 });
    assert.equal(value.organizationId, ORG);
    assert.equal(value.recordVersion, 4);
  });
});

// ---------------------------------------------------------------------------
// The status rule (rule 2)
// ---------------------------------------------------------------------------

// Two reviews filed inside one millisecond tie on reviewedAt; the id decides.
const T1 = "2026-12-01 10:00:00.000000";
const T2 = "2026-12-01 11:30:00.250000";
const T3 = "2026-12-02 09:15:00.000000";

function review(overrides) {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    recordVersion: 4,
    decision: REVIEW_DECISION.APPROVED,
    reviewedAt: T1,
    ...overrides,
  };
}

describe("currentReview and reviewStatus", () => {
  test("never reviewed: pending", () => {
    assert.equal(currentReview({ version: 1 }, []), null);
    assert.equal(reviewStatus({ version: 1 }, []), REVIEW_STATUS.PENDING);
  });

  test("a review of the version the record holds decides its status", () => {
    const rejected = review({ decision: "rejected", remarks: "Fix it" });
    assert.equal(reviewStatus({ version: 4 }, [rejected]), REVIEW_STATUS.REJECTED);
    assert.equal(currentReview({ version: 4 }, [rejected]), rejected);
  });

  test("edited after a rejection: pending again — back in the queue with no state changed", () => {
    const rejectedV3 = review({ recordVersion: 3, decision: "rejected", reviewedAt: T1 });
    assert.equal(reviewStatus({ version: 3 }, [rejectedV3]), REVIEW_STATUS.REJECTED);
    // The worker's fix is version 4; the rejection was of version 3.
    assert.equal(reviewStatus({ version: 4 }, [rejectedV3]), REVIEW_STATUS.PENDING);
  });

  test("edited after an approval: pending — the approval was of answers that are gone", () => {
    const approvedV3 = review({ recordVersion: 3 });
    assert.equal(reviewStatus({ version: 4 }, [approvedV3]), REVIEW_STATUS.PENDING);
  });

  test("the full loop: rejected v3, fixed to v4, approved v4", () => {
    const history = [
      review({ id: "00000000-0000-4000-8000-00000000000a", recordVersion: 3, decision: "rejected", reviewedAt: T1 }),
      review({ id: "00000000-0000-4000-8000-00000000000b", recordVersion: 4, decision: "approved", reviewedAt: T3 }),
    ];
    assert.equal(reviewStatus({ version: 4 }, history), REVIEW_STATUS.APPROVED);
  });

  test("two reviews of one version: the later one stands, whatever order they arrive in", () => {
    const rejected = review({ id: "00000000-0000-4000-8000-000000000001", decision: "rejected", reviewedAt: T1 });
    const approved = review({ id: "00000000-0000-4000-8000-000000000002", decision: "approved", reviewedAt: T2 });
    assert.equal(reviewStatus({ version: 4 }, [rejected, approved]), REVIEW_STATUS.APPROVED);
    assert.equal(reviewStatus({ version: 4 }, [approved, rejected]), REVIEW_STATUS.APPROVED);
  });

  test("a tie on reviewedAt is broken by id, the same way MySQL orders them", () => {
    const low = review({ id: "00000000-0000-4000-8000-0000000000aa", decision: "approved", reviewedAt: T2 });
    const high = review({ id: "00000000-0000-4000-8000-0000000000bb", decision: "rejected", reviewedAt: T2 });
    assert.equal(currentReview({ version: 4 }, [high, low]), high);
    assert.equal(currentReview({ version: 4 }, [low, high]), high);
  });

  test("a newer review of an OLDER version never decides the current one", () => {
    // Cannot be filed today — the route refuses a stale version — but the rule
    // must not depend on that.
    const v4 = review({ id: "00000000-0000-4000-8000-000000000001", decision: "approved", reviewedAt: T1 });
    const lateV3 = review({ id: "00000000-0000-4000-8000-000000000002", recordVersion: 3, decision: "rejected", reviewedAt: T3 });
    assert.equal(reviewStatus({ version: 4 }, [v4, lateV3]), REVIEW_STATUS.APPROVED);
  });
});

describe("compareReviews", () => {
  test("orders by reviewedAt, then id", () => {
    const a = review({ id: "00000000-0000-4000-8000-000000000002", reviewedAt: T1 });
    const b = review({ id: "00000000-0000-4000-8000-000000000001", reviewedAt: T2 });
    const c = review({ id: "00000000-0000-4000-8000-000000000003", reviewedAt: T2 });
    assert.deepEqual([c, b, a].sort(compareReviews), [a, b, c]);
    assert.equal(compareReviews(a, a), 0);
  });
});

describe("parseReviewStatus", () => {
  test("the queue's three tabs, pending by default", () => {
    assert.equal(parseReviewStatus(undefined), "pending");
    for (const status of ["pending", "approved", "rejected"]) assert.equal(parseReviewStatus(status), status);
  });

  test("anything else is refused, never guessed at", () => {
    for (const status of ["", "open", "Approved", "all", ["pending"]]) {
      assert.equal(parseReviewStatus(status), null, String(status));
    }
  });
});

// ---------------------------------------------------------------------------
// The device feed: GET /api/sync/reviews
// ---------------------------------------------------------------------------

describe("validateReviewQuery", () => {
  const CURSOR = "2026-12-01 10:00:00.000000";

  test("a first sync names nothing and reads from the epoch", () => {
    assert.deepEqual(validateReviewQuery({}).value, {
      since: EPOCH_CURSOR,
      requestedUntil: null,
      afterReviewedAt: null,
      afterId: null,
      pageSize: 100,
      requestedScope: null,
    });
  });

  test("the keyset is named for reviewed_at, so another feed's position cannot page it", () => {
    const parsed = validateReviewQuery({ afterReviewedAt: CURSOR, afterId: RECORD_ID });
    assert.equal(parsed.value.afterReviewedAt, CURSOR);
    assert.equal(parsed.value.afterId, RECORD_ID);
    // The resolutions feed's parameter name is not this feed's.
    assert.equal(
      validateReviewQuery({ afterResolvedAt: CURSOR, afterId: RECORD_ID }).error,
      "afterReviewedAt must be a server timestamp"
    );
  });

  test("half a keyset is refused: it would restart the window and resend every row", () => {
    assert.ok(validateReviewQuery({ afterReviewedAt: CURSOR }).error);
    assert.ok(validateReviewQuery({ afterId: RECORD_ID }).error);
  });

  test("a device-clock timestamp is refused as a cursor", () => {
    for (const since of ["2026-12-01T10:00:00.000Z", "1790083255000", "2026-12-01 10:00:00"]) {
      assert.ok(validateReviewQuery({ since }).error, since);
    }
  });

  test("the page size is capped like every other feed's", () => {
    assert.equal(validateReviewQuery({ limit: "10000" }).value.pageSize, 500);
    assert.ok(validateReviewQuery({ limit: "0" }).error);
  });
});

/**
 * The feed's SQL, run over an array: the scope predicate (canSeeRecord is the
 * rule AREA_SCOPE states), the window and keyset (inFeedWindow is the rule
 * REVIEWS_WINDOW states), ORDER BY (reviewed_at, id), and LIMIT pageSize + 1.
 */
function feedPage({ reviews, records, actor: who, since, until, after, pageSize }) {
  const keyset = keysetFrom({
    since,
    afterUpdatedAt: after?.reviewedAt ?? null,
    afterId: after?.id ?? null,
  });
  const rows = reviews
    .filter((row) => canSeeRecord(who, records.get(row.recordId)))
    .filter((row) => inFeedWindow({ at: row.reviewedAt, id: row.id }, { since, until }, keyset))
    .sort(compareReviews)
    .slice(0, pageSize + 1);
  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const last = page[page.length - 1];
  return { page, nextCursor: hasMore ? { reviewedAt: last.reviewedAt, id: last.id } : null };
}

/** Every page of one window, as syncEngine.js walks it. */
function walkWindow(options) {
  const seen = [];
  let after = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const { page, nextCursor } = feedPage({ ...options, after });
    seen.push(...page.map((row) => row.id));
    if (!nextCursor) return seen;
    after = nextCursor;
  }
  throw new Error("the feed never ended");
}

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("the reviews feed — window, keyset and ties", () => {
  const records = new Map([[RECORD_ID, { organizationId: ORG, areaId: WADGAON, createdBy: WORKER }]]);
  const supervisor = { id: SUPERVISOR, role: "supervisor", organizationId: ORG, areaId: null };

  // Seven reviews; five of them filed in ONE millisecond, as a supervisor
  // clearing a queue can. Given in no particular order.
  const TIE = "2026-12-01 10:00:00.123000";
  const reviews = [
    { id: id(7), recordId: RECORD_ID, reviewedAt: "2026-12-01 10:00:00.124000" },
    { id: id(3), recordId: RECORD_ID, reviewedAt: TIE },
    { id: id(1), recordId: RECORD_ID, reviewedAt: "2026-12-01 09:59:59.999000" },
    { id: id(5), recordId: RECORD_ID, reviewedAt: TIE },
    { id: id(2), recordId: RECORD_ID, reviewedAt: TIE },
    { id: id(6), recordId: RECORD_ID, reviewedAt: TIE },
    { id: id(4), recordId: RECORD_ID, reviewedAt: TIE },
  ];
  const all = [1, 2, 3, 4, 5, 6, 7].map(id);
  const window = { since: EPOCH_CURSOR, until: "2026-12-02 00:00:00.000000" };

  test("every page size walks every review exactly once, in (reviewed_at, id) order, across a tie", () => {
    for (const pageSize of [1, 2, 3, 4, 6, 7, 50]) {
      assert.deepEqual(
        walkWindow({ reviews, records, actor: supervisor, ...window, pageSize }),
        all,
        `page size ${pageSize}`
      );
    }
  });

  test("a page boundary in the middle of the tied group skips nothing and repeats nothing", () => {
    // Pages of 2: [1, 2] [3, 4] [5, 6] [7] — two boundaries land inside TIE.
    const first = feedPage({ reviews, records, actor: supervisor, ...window, pageSize: 2 });
    assert.deepEqual(first.nextCursor, { reviewedAt: TIE, id: id(2) });
    const second = feedPage({ reviews, records, actor: supervisor, ...window, pageSize: 2, after: first.nextCursor });
    assert.deepEqual(second.page.map((row) => row.id), [id(3), id(4)]);
  });

  test("consecutive windows tile: a review exactly on the edge arrives once, in the earlier window", () => {
    const edge = TIE;
    const earlier = walkWindow({ reviews, records, actor: supervisor, since: EPOCH_CURSOR, until: edge, pageSize: 2 });
    const later = walkWindow({ reviews, records, actor: supervisor, since: edge, until: window.until, pageSize: 2 });
    assert.deepEqual(earlier, [1, 2, 3, 4, 5, 6].map(id));
    assert.deepEqual(later, [id(7)]);
    assert.deepEqual([...earlier, ...later], all);
  });

  test("the upper edge the resolutions feed fixed holds back a review filed after it", () => {
    // The device sends the resolutions feed's `until` on every reviews page.
    // A review filed later, while the sync was running, belongs to the next
    // window — not to this one, whose edge is about to become the cursor.
    const fixed = resolveWindow(EPOCH_CURSOR, "2026-12-01 10:00:00.123000", "2026-12-01 10:00:05.000000");
    assert.equal(fixed.until, TIE);
    const seen = walkWindow({ reviews, records, actor: supervisor, ...fixed, pageSize: 3 });
    assert.equal(seen.includes(id(7)), false);
  });

  test("a full replay from the epoch delivers the same reviews again — the device keeps the newest", () => {
    const once = walkWindow({ reviews, records, actor: supervisor, ...window, pageSize: 3 });
    const again = walkWindow({ reviews, records, actor: supervisor, ...window, pageSize: 5 });
    assert.deepEqual(again, once);
  });
});

describe("the reviews feed — scope", () => {
  const OWN_UNASSIGNED = "aaaaaaaa-0000-4000-8000-000000000001";
  const COLLEAGUE_UNASSIGNED = "aaaaaaaa-0000-4000-8000-000000000002";
  const IN_WADGAON = "aaaaaaaa-0000-4000-8000-000000000003";
  const IN_SHIRUR = "aaaaaaaa-0000-4000-8000-000000000004";
  const OTHER_ORGS = "aaaaaaaa-0000-4000-8000-000000000005";
  const COLLEAGUE = "6f5e4d3c-2b1a-4098-8f7e-6d5c4b3a2918";

  const records = new Map([
    [OWN_UNASSIGNED, { organizationId: ORG, areaId: null, createdBy: WORKER }],
    [COLLEAGUE_UNASSIGNED, { organizationId: ORG, areaId: null, createdBy: COLLEAGUE }],
    [IN_WADGAON, { organizationId: ORG, areaId: WADGAON, createdBy: COLLEAGUE }],
    [IN_SHIRUR, { organizationId: ORG, areaId: SHIRUR, createdBy: WORKER }],
    [OTHER_ORGS, { organizationId: OTHER_ORG, areaId: WADGAON, createdBy: WORKER }],
  ]);
  const reviews = [...records.keys()].map((recordId, i) => ({
    id: id(i + 1),
    recordId,
    reviewedAt: `2026-12-01 10:00:0${i}.000000`,
  }));
  const window = { since: EPOCH_CURSOR, until: "2026-12-02 00:00:00.000000", pageSize: 50 };
  const reviewedRecords = (who) =>
    walkWindow({ reviews, records, actor: who, ...window }).map(
      (reviewId) => reviews.find((row) => row.id === reviewId).recordId
    );

  test("a field worker hears about their area, plus their own records with no area — the pull's scope", () => {
    const worker = { id: WORKER, role: "field_worker", organizationId: ORG, areaId: WADGAON };
    // Including a colleague's capture in the same village: whoever is at the
    // door may be the one to fix it.
    assert.deepEqual(reviewedRecords(worker), [OWN_UNASSIGNED, IN_WADGAON]);
  });

  test("a field worker with no area hears only about their own unassigned records", () => {
    const worker = { id: WORKER, role: "field_worker", organizationId: ORG, areaId: null };
    assert.deepEqual(reviewedRecords(worker), [OWN_UNASSIGNED]);
  });

  test("a supervisor hears about the whole organisation — and nothing outside it", () => {
    const supervisor = { id: SUPERVISOR, role: "supervisor", organizationId: ORG, areaId: null };
    assert.deepEqual(reviewedRecords(supervisor), [OWN_UNASSIGNED, COLLEAGUE_UNASSIGNED, IN_WADGAON, IN_SHIRUR]);
  });

  test("a worker moved to another village hears about the new one, not the old", () => {
    const moved = { id: WORKER, role: "field_worker", organizationId: ORG, areaId: SHIRUR };
    assert.deepEqual(reviewedRecords(moved), [OWN_UNASSIGNED, IN_SHIRUR]);
  });
});
