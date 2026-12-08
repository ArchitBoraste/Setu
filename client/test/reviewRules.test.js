import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { SYNC_STATE } from "../src/records/syncState.js";
import {
  MAX_REMARKS_LENGTH,
  REVIEW_BADGE,
  REVIEW_BADGE_LABEL,
  REVIEW_DECISION,
  isNewerReview,
  needsFixing,
  rejectionsToAnnounce,
  remarksLength,
  remarksProblem,
  reviewBadge,
  toStoredReview,
} from "../src/reviews/reviewRules.js";

const RECORD = "3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f";
const WORKER = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
const SUPERVISOR = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const REVIEW_A = "1a1a1a1a-0000-4000-8000-000000000001";
const REVIEW_B = "1a1a1a1a-0000-4000-8000-000000000002";

const T1 = "2026-12-01 10:00:00.000000";
const T2 = "2026-12-01 10:00:00.001000";
const T3 = "2026-12-02 09:30:00.000000";

// A Dexie row, frozen so a rule that tried to "fix up" what it was handed
// would throw instead of passing quietly.
function row(overrides = {}) {
  return Object.freeze({
    id: RECORD,
    createdBy: WORKER,
    lastEditedBy: WORKER,
    // The device's own counter: deliberately NOT the server's numbering.
    version: 3,
    syncedVersion: 2,
    syncState: SYNC_STATE.SYNCED,
    deletedAt: null,
    ...overrides,
  });
}

function review(overrides = {}) {
  return Object.freeze({
    recordId: RECORD,
    reviewId: REVIEW_A,
    recordVersion: 2,
    decision: REVIEW_DECISION.REJECTED,
    remarks: "Age is missing",
    reviewedById: SUPERVISOR,
    reviewedByName: "Sunita",
    reviewedAt: T1,
    ...overrides,
  });
}

// What applyReviews in the sync engine does with each delivered review, over a
// Map instead of Dexie: keep the stored one unless the candidate is newer.
function applyLatest(store, delivered) {
  for (const wire of delivered) {
    const candidate = toStoredReview(wire);
    if (isNewerReview(candidate, store.get(candidate.recordId) ?? null)) {
      store.set(candidate.recordId, candidate);
    }
  }
  return store;
}

describe("isNewerReview", () => {
  test("anything is newer than nothing stored", () => {
    assert.equal(isNewerReview(review(), null), true);
  });

  test("a later review replaces an earlier one", () => {
    assert.equal(isNewerReview(review({ reviewedAt: T3 }), review({ reviewedAt: T1 })), true);
  });

  test("an earlier review never replaces a later one", () => {
    assert.equal(isNewerReview(review({ reviewedAt: T1 }), review({ reviewedAt: T3 })), false);
  });

  test("a millisecond apart is enough", () => {
    assert.equal(isNewerReview(review({ reviewedAt: T2 }), review({ reviewedAt: T1 })), true);
  });

  test("two reviews in one millisecond are ordered by id, as the server orders them", () => {
    const a = review({ reviewId: REVIEW_A });
    const b = review({ reviewId: REVIEW_B });
    assert.equal(isNewerReview(b, a), true);
    assert.equal(isNewerReview(a, b), false);
  });

  test("the same review delivered again is not newer", () => {
    assert.equal(isNewerReview(review(), review()), false);
  });
});

describe("toStoredReview", () => {
  test("keeps the named fields and nothing else", () => {
    const stored = toStoredReview({
      reviewId: REVIEW_A,
      recordId: RECORD,
      recordVersion: 2,
      decision: "rejected",
      remarks: "वय लिहा",
      reviewedById: SUPERVISOR,
      reviewedByName: "Sunita",
      reviewedAt: T1,
      somethingNew: "<b>not stored</b>",
    });
    assert.deepEqual(stored, {
      recordId: RECORD,
      reviewId: REVIEW_A,
      recordVersion: 2,
      decision: "rejected",
      remarks: "वय लिहा",
      reviewedById: SUPERVISOR,
      reviewedByName: "Sunita",
      reviewedAt: T1,
    });
  });

  test("missing optional fields become null, not undefined", () => {
    const stored = toStoredReview({
      reviewId: REVIEW_A,
      recordId: RECORD,
      recordVersion: 1,
      decision: "approved",
      reviewedAt: T1,
    });
    assert.equal(stored.remarks, null);
    assert.equal(stored.reviewedById, null);
    assert.equal(stored.reviewedByName, null);
  });
});

describe("applying delivered reviews keeps only the latest per record", () => {
  test("a rejection, then an approval of the fix: the approval stays", () => {
    const store = applyLatest(new Map(), [
      review({ reviewId: REVIEW_A, recordVersion: 2, reviewedAt: T1 }),
      review({ reviewId: REVIEW_B, recordVersion: 3, decision: "approved", remarks: null, reviewedAt: T3 }),
    ]);
    assert.equal(store.size, 1);
    assert.equal(store.get(RECORD).reviewId, REVIEW_B);
  });

  test("delivered out of order, the later one still wins", () => {
    const store = applyLatest(new Map(), [
      review({ reviewId: REVIEW_B, decision: "approved", remarks: null, reviewedAt: T3 }),
      review({ reviewId: REVIEW_A, reviewedAt: T1 }),
    ]);
    assert.equal(store.get(RECORD).reviewId, REVIEW_B);
  });

  test("a replayed window changes nothing", () => {
    const delivered = [
      review({ reviewId: REVIEW_A, reviewedAt: T1 }),
      review({ reviewId: REVIEW_B, recordVersion: 3, decision: "approved", remarks: null, reviewedAt: T3 }),
    ];
    const once = applyLatest(new Map(), delivered);
    const twice = applyLatest(new Map(once), delivered);
    assert.deepEqual([...twice], [...once]);
  });

  test("a tie on reviewedAt settles on the larger id whichever arrives first", () => {
    const a = review({ reviewId: REVIEW_A, decision: "rejected" });
    const b = review({ reviewId: REVIEW_B, decision: "approved", remarks: null });
    assert.equal(applyLatest(new Map(), [a, b]).get(RECORD).reviewId, REVIEW_B);
    assert.equal(applyLatest(new Map(), [b, a]).get(RECORD).reviewId, REVIEW_B);
  });

  test("reviews of different records are kept apart", () => {
    const other = "4a3b2c1d-0e9f-4a8b-9c7d-6e5f4a3b2c1d";
    const store = applyLatest(new Map(), [review(), review({ recordId: other, reviewId: REVIEW_B })]);
    assert.equal(store.size, 2);
  });
});

describe("reviewBadge", () => {
  test("never reviewed, on the server: Pending review", () => {
    assert.equal(reviewBadge(row(), null), REVIEW_BADGE.PENDING);
  });

  test("captured here and never sent: no badge, the server has nothing to review", () => {
    assert.equal(
      reviewBadge(row({ syncedVersion: null, syncState: SYNC_STATE.PENDING }), null),
      null
    );
  });

  test("approved, of exactly the version this device holds", () => {
    assert.equal(
      reviewBadge(row(), review({ decision: "approved", remarks: null })),
      REVIEW_BADGE.APPROVED
    );
  });

  test("rejected, of exactly the version this device holds", () => {
    assert.equal(reviewBadge(row(), review()), REVIEW_BADGE.REJECTED);
  });

  test("compares the SERVER's version, not the device's own counter", () => {
    // Local version 3, synced as server version 2, reviewed at 2: current.
    const record = row({ version: 3, syncedVersion: 2 });
    assert.equal(reviewBadge(record, review({ recordVersion: 2 })), REVIEW_BADGE.REJECTED);
    // A review that happens to match the LOCAL counter is not about this copy.
    assert.equal(reviewBadge(record, review({ recordVersion: 3 })), REVIEW_BADGE.EDITED);
  });

  test("the worker's unsent fix: Edited since review, before any sync", () => {
    assert.equal(
      reviewBadge(row({ syncState: SYNC_STATE.PENDING, version: 4 }), review()),
      REVIEW_BADGE.EDITED
    );
  });

  test("an edit the server refused or found in conflict is still an edit since review", () => {
    for (const syncState of [SYNC_STATE.REJECTED, SYNC_STATE.CONFLICT]) {
      assert.equal(reviewBadge(row({ syncState }), review()), REVIEW_BADGE.EDITED, syncState);
    }
  });

  test("someone else's later version has reached this device: Edited since review", () => {
    assert.equal(reviewBadge(row({ syncedVersion: 3 }), review({ recordVersion: 2 })), REVIEW_BADGE.EDITED);
  });

  test("a device still behind the reviewed version does not claim the decision", () => {
    assert.equal(reviewBadge(row({ syncedVersion: 1 }), review({ recordVersion: 2 })), REVIEW_BADGE.EDITED);
  });

  test("a deleted record has no badge, reviewed or not", () => {
    const deleted = row({ deletedAt: T3 });
    assert.equal(reviewBadge(deleted, null), null);
    assert.equal(reviewBadge(deleted, review()), null);
  });

  test("no record, no badge", () => {
    assert.equal(reviewBadge(null, review()), null);
  });

  test("every badge has a label", () => {
    for (const badge of Object.values(REVIEW_BADGE)) {
      assert.equal(typeof REVIEW_BADGE_LABEL[badge], "string", badge);
    }
    assert.equal(REVIEW_BADGE_LABEL[REVIEW_BADGE.EDITED], "Edited since review");
  });
});

describe("the fix cycle, as the worker's list sees it", () => {
  test("rejected → fixed offline → pushed → reviewed again", () => {
    const rejected = review({ recordVersion: 2 });
    // Delivered by sync: needs fixing.
    assert.equal(needsFixing(row(), rejected), true);
    // Saved a fix, not yet synced: leaves the Needs fixing list at once.
    const fixed = row({ version: 4, syncState: SYNC_STATE.PENDING });
    assert.equal(needsFixing(fixed, rejected), false);
    assert.equal(reviewBadge(fixed, rejected), REVIEW_BADGE.EDITED);
    // Pushed and accepted as server version 3: back in the queue, still
    // edited since the review the device holds.
    const pushed = row({ version: 4, syncedVersion: 3 });
    assert.equal(reviewBadge(pushed, rejected), REVIEW_BADGE.EDITED);
    // Approved at 3 and delivered.
    const approved = review({ reviewId: REVIEW_B, recordVersion: 3, decision: "approved", remarks: null, reviewedAt: T3 });
    assert.equal(reviewBadge(pushed, approved), REVIEW_BADGE.APPROVED);
    assert.equal(needsFixing(pushed, approved), false);
  });
});

describe("rejectionsToAnnounce", () => {
  const worker = { userId: WORKER };

  test("counts delivered rejections that still need fixing here", () => {
    assert.equal(rejectionsToAnnounce([{ record: row(), review: review() }], worker), 1);
  });

  test("leaves out a supervisor's own rejections", () => {
    const supervisor = { userId: SUPERVISOR };
    assert.equal(rejectionsToAnnounce([{ record: row(), review: review() }], supervisor), 0);
  });

  test("leaves out a rejection the worker has already moved past", () => {
    const fixed = row({ syncState: SYNC_STATE.PENDING });
    assert.equal(rejectionsToAnnounce([{ record: fixed, review: review() }], worker), 0);
  });

  test("leaves out a record this device does not hold", () => {
    assert.equal(rejectionsToAnnounce([{ record: null, review: review() }], worker), 0);
  });

  test("leaves out a rejection superseded in the same sync by an approval", () => {
    const approved = review({ reviewId: REVIEW_B, decision: "approved", remarks: null, reviewedAt: T3 });
    assert.equal(rejectionsToAnnounce([{ record: row(), review: approved }], worker), 0);
  });

  test("leaves out a missing stored review", () => {
    assert.equal(rejectionsToAnnounce([{ record: row(), review: null }], worker), 0);
  });
});

describe("remarks", () => {
  test("are counted trimmed, by character as a person sees it", () => {
    assert.equal(remarksLength("  hello  "), 5);
    assert.equal(remarksLength("👍👍"), 2);
    assert.equal(remarksLength("वय"), 2);
    assert.equal(remarksLength(undefined), 0);
  });

  test("a rejection needs remarks; blank does not count", () => {
    assert.match(remarksProblem(REVIEW_DECISION.REJECTED, "   \n "), /what needs fixing/);
    assert.equal(remarksProblem(REVIEW_DECISION.REJECTED, "Age missing"), null);
  });

  test("an approval may have none", () => {
    assert.equal(remarksProblem(REVIEW_DECISION.APPROVED, ""), null);
  });

  test("either decision is refused past the server's limit", () => {
    const tooLong = "a".repeat(MAX_REMARKS_LENGTH + 1);
    assert.match(remarksProblem(REVIEW_DECISION.APPROVED, tooLong), /at most 500/);
    assert.match(remarksProblem(REVIEW_DECISION.REJECTED, tooLong), /at most 500/);
    assert.equal(remarksProblem(REVIEW_DECISION.REJECTED, "a".repeat(MAX_REMARKS_LENGTH)), null);
  });

  test("500 emoji are 500 characters, not 1000", () => {
    assert.equal(remarksProblem(REVIEW_DECISION.APPROVED, "👍".repeat(MAX_REMARKS_LENGTH)), null);
  });
});
