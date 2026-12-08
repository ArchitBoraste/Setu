-- ============================================================
-- 008 — supervisor reviews: approve or reject one version of a record.
--
-- A supervisor or admin reads a captured record and either approves it or
-- rejects it with remarks. The worker sees the decision on their phone after
-- their next sync, fixes a rejected record, syncs again, and it is back in the
-- supervisor's queue.
--
-- A REVIEW NEVER WRITES TO `records`. No version bump, no updated_at, no
-- device_id. Those three columns are what the sync engine reads to tell "this
-- device is behind" from "two people edited", and a review is neither: it is a
-- remark about the record, not a change to it. Writing there would turn every
-- approval into a version a worker's offline edit then collides with — a
-- conflict raised by somebody agreeing with them. So reviews live here, in a
-- table of their own, and the records table never learns they exist.
--
-- A REVIEW IS ABOUT ONE VERSION. record_version is the version the supervisor
-- read. The record's review status is the latest review (by reviewed_at, then
-- id) whose record_version equals records.version NOW; with none, the record is
-- pending review. That one rule is the whole workflow:
--
--   rejected v3, worker edits      records.version is 4, no review of v4:
--                                  pending again, back in the queue
--   approved v3, anybody edits     the approval was of answers that are gone:
--                                  pending again
--   rejected v3, then approved v3  the later review of the same version wins
--
-- No status column anywhere, so nothing has to be kept in step with anything.
-- server/reviews/reviewRules.js states the rule in JavaScript, and
-- server/reviews/reviewSql.js in the one SQL fragment every reader uses.
--
-- APPEND-ONLY. Rows are inserted and never updated or deleted, so reviewed_at
-- is written once and can be a feed cursor without the updated_at machinery a
-- syncable table needs: devices read this table (GET /api/sync/reviews), and
-- never write it. A server-made UUID, like record_conflicts.
--
-- reviewed_at comes from the database clock, NOW(3) read once inside the
-- review's transaction, exactly as the conflict resolution route does it.
-- DATETIME(3), never DATETIME: the feed pages on it.
--
-- remarks is utf8mb4 on the column itself, not left to the database default, so
-- a Marathi or Hindi remark is stored as typed whatever the database was
-- created with. 500 characters at most, counted as MySQL's CHAR_LENGTH counts
-- them. A rejection must say why; an approval may.
--
-- organization_id is copied from the record under its row lock, never from the
-- request, so the feed and the queue filter on it without a join.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE. The new sync route reads this
-- table on every sync; the old code never names it, so applying it under the
-- old server is safe. From PowerShell, in the repo root:
--
--   Get-Content server/db/migrations/008_record_reviews.sql | mysql -u root -p setu
--
-- RUN ONCE. A second run fails at CREATE TABLE and changes nothing.
-- ============================================================

CREATE TABLE record_reviews (
  id              CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  record_id       CHAR(36)     NOT NULL,
  record_version  INT          NOT NULL,          -- the version the reviewer read
  decision        ENUM('approved','rejected') NOT NULL,
  remarks         TEXT CHARACTER SET utf8mb4 NULL, -- plain text, trimmed; required to reject
  reviewed_by     CHAR(36)     NOT NULL,
  reviewed_at     DATETIME(3)  NOT NULL,          -- NOW(3) in the review's transaction
  PRIMARY KEY (id),
  -- The device feed: one organisation's reviews in (reviewed_at, id) order,
  -- the keyset GET /api/sync/reviews pages on.
  KEY idx_reviews_org_reviewed (organization_id, reviewed_at, id),
  -- "The latest review of this version of this record": the lookup behind
  -- every status, served in order straight from the index.
  KEY idx_reviews_record_version (record_id, record_version, reviewed_at, id),
  KEY idx_reviews_reviewed_by (reviewed_by),
  CONSTRAINT fk_reviews_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_reviews_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  -- RESTRICT, like every other actor column: removing a user must never
  -- quietly erase who made a decision about someone's household.
  CONSTRAINT fk_reviews_reviewer FOREIGN KEY (reviewed_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  -- The route checks both; these are the backstop if anything else ever
  -- inserts. The rules are simple enough to state twice without drifting.
  CONSTRAINT chk_reviews_rejection_has_remarks
    CHECK (decision = 'approved' OR remarks IS NOT NULL),
  CONSTRAINT chk_reviews_remarks_length
    CHECK (remarks IS NULL OR CHAR_LENGTH(remarks) BETWEEN 1 AND 500)
) ENGINE=InnoDB;
