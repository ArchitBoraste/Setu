-- ============================================================
-- 010 — give every record that has no short code one under the reserved
-- prefix ZZZZ.
--
-- Records captured before codes existed are numbered ZZZZ-00001, ZZZZ-00002,
-- ... within each organisation, oldest first (created_at, then id, so two
-- records captured in the same millisecond are still numbered the same way on
-- every run). ZZZZ is never given to an install: shortCodeRules.js refuses it,
-- and so does a CHECK on the devices table. So these codes cannot collide with
-- a code a phone makes.
--
-- SAFE TO RE-RUN. It touches only records whose short_code is NULL, and
-- numbers them after the highest ZZZZ number the organisation already has. Run
-- it again once every phone runs a build with short codes, to number the
-- records older builds pushed in between (the server accepts a record with no
-- code, so an old build keeps working while it waits for its update).
--
-- updated_at IS KEPT AS IT WAS. records.updated_at says ON UPDATE
-- CURRENT_TIMESTAMP(3), so an UPDATE that does not name it moves it to now —
-- and updated_at is the sync cursor. Moving every record's updated_at would
-- send the whole organisation down to every phone again, and a single UPDATE
-- across a large table runs longer than the pull's commit lag, so rows stamped
-- at its start could land below a cursor already handed out and never be
-- delivered at all. Phones learn these codes differently: the client that
-- brings short codes (Dexie version 10) re-reads every record in scope once,
-- after it is installed, and takes the codes from that read. That is why the
-- deploy order is this migration, then the server, then the client.
--
-- No version bump either. A code is a name the server gives the record, not a
-- change anyone made to it.
--
-- LPAD truncates: LPAD(123456, 5, '0') is '12345'. Counters of six digits and
-- more are written as they are, which is the format: padding only up to five.
--
-- From PowerShell, in the repo root, after 009:
--
--   Get-Content server/db/migrations/010_backfill_short_codes.sql | mysql -u root -p setu
-- ============================================================

-- A temporary table, not a derived table joined to the UPDATE: MySQL refuses
-- an UPDATE that reads the table it writes through some subquery shapes
-- (error 1093), and the numbering must be fixed before any row changes.
DROP TEMPORARY TABLE IF EXISTS short_code_backfill;

CREATE TEMPORARY TABLE short_code_backfill (
  id      CHAR(36)        NOT NULL,
  counter BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB;

INSERT INTO short_code_backfill (id, counter)
SELECT r.id,
       COALESCE(highest.counter, 0)
         + ROW_NUMBER() OVER (PARTITION BY r.organization_id ORDER BY r.created_at, r.id)
  FROM records r
  LEFT JOIN (
    SELECT organization_id,
           MAX(CAST(SUBSTRING(short_code, 6) AS UNSIGNED)) AS counter
      FROM records
     WHERE short_code LIKE 'ZZZZ-%'
     GROUP BY organization_id
  ) highest ON highest.organization_id = r.organization_id
 WHERE r.short_code IS NULL;

UPDATE records r
  JOIN short_code_backfill b ON b.id = r.id
   SET r.short_code = CONCAT('ZZZZ-', IF(b.counter < 100000, LPAD(b.counter, 5, '0'), b.counter)),
       r.updated_at = r.updated_at
 WHERE r.short_code IS NULL;

DROP TEMPORARY TABLE short_code_backfill;
