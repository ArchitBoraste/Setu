-- ============================================================
-- 011 — possible duplicate households.
--
-- Two workers covering one village both register the same household, each
-- offline, each sure it is new. Nothing at capture time can stop that, and
-- nothing should try: a phone with no network cannot know what another phone
-- captured, and refusing to save a visit loses the visit. So duplicates are
-- caught afterwards, by the server, and decided by a supervisor.
--
-- DUPLICATE DETECTION NEVER CHANGES A PUSH VERDICT, AND ONLY A SUPERVISOR'S
-- DECISION WRITES TO records. Detection runs after the push has answered the
-- phone, on what the push already committed, and its failures are logged and
-- forgotten. A flag is a question for a person, never an answer.
--
-- form_definitions.match_*_field: which field of a form version is the
-- household's name, its phone number and its location, or NULL. An admin marks
-- at most one field for each in the form builder, and they are published with
-- the version, like follow_up_field. A record is matched by the keys of its
-- OWN form version, so publishing a new version never re-reads old records.
--
-- record_match_keys: one row per record, its keys normalised once
-- (server/duplicates/matchRules.js), so finding candidates reads three small
-- indexed columns and never the payload JSON. Written after an insert or an
-- accepted push, after a conflict resolution, and after a duplicate is
-- removed. record_version guards against an older write landing last; live is
-- 0 for a deleted record, which is never offered as a candidate. A record whose
-- form marks no keys has no row here, and is never matched.
--
--   name_norm   NFC, lower case, punctuation gone, spaces collapsed. Compared
--               by Jaro-Winkler similarity in JavaScript, so the index that
--               finds name candidates is the location one: a name is only a
--               reason together with being nearby.
--   phone_norm  the last ten ASCII digits. Equal phone numbers are found by
--               idx_match_keys_org_phone.
--   lat, lng    only when the fix was accurate enough to mean something.
--               Candidates nearby are a bounding box on
--               idx_match_keys_org_lat_lng, then measured exactly.
--
-- duplicate_flags: "record_id looks like candidate_id". One row per PAIR,
-- whichever way round it was found: pair_low and pair_high are the two ids in
-- order, and the unique key on them refuses a second flag for B~A after A~B.
-- A dismissed pair is therefore never flagged again, which is what "Not
-- duplicates" promises.
--
--   open        waiting for a supervisor
--   dismissed   "not duplicates"
--   resolved    one of the two was removed: removed_record_id, and a copy of
--               what it said (removed_version, removed_form_type,
--               removed_form_version, removed_payload), because the removal
--               writes a tombstone over it and records keeps no history.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE (after 009 and 010). The new
-- push route writes these tables after it answers; the old server names none
-- of them, so applying it under the old server is safe. From PowerShell, in
-- the repo root:
--
--   Get-Content server/db/migrations/011_duplicates.sql | mysql -u root -p setu
--
-- RUN ONCE. A second run fails at the first ALTER TABLE and changes nothing.
-- ============================================================

ALTER TABLE form_definitions
  ADD COLUMN match_name_field     VARCHAR(64) NULL AFTER follow_up_field,
  ADD COLUMN match_phone_field    VARCHAR(64) NULL AFTER match_name_field,
  ADD COLUMN match_location_field VARCHAR(64) NULL AFTER match_phone_field;

CREATE TABLE record_match_keys (
  record_id       CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  area_id         CHAR(36)     NULL,
  record_version  INT          NOT NULL,          -- the version these keys were read from
  live            TINYINT(1)   NOT NULL DEFAULT 1, -- 0 once the record is deleted
  name_norm       VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  phone_norm      CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  lat             DOUBLE       NULL,
  lng             DOUBLE       NULL,
  updated_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (record_id),
  KEY idx_match_keys_org_phone (organization_id, phone_norm),
  KEY idx_match_keys_org_lat_lng (organization_id, lat, lng),
  CONSTRAINT fk_match_keys_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_match_keys_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT
) ENGINE=InnoDB;

CREATE TABLE duplicate_flags (
  id                   CHAR(36)     NOT NULL,
  organization_id      CHAR(36)     NOT NULL,
  record_id            CHAR(36)     NOT NULL,     -- the record whose write found the pair
  candidate_id         CHAR(36)     NOT NULL,     -- the record it looks like
  pair_low             CHAR(36) GENERATED ALWAYS AS (LEAST(record_id, candidate_id)) STORED,
  pair_high            CHAR(36) GENERATED ALWAYS AS (GREATEST(record_id, candidate_id)) STORED,
  score                DECIMAL(4,3) NOT NULL,
  reasons              JSON         NOT NULL,     -- ["same phone", "name 92% similar, 30 m apart"]
  status               ENUM('open','dismissed','resolved') NOT NULL DEFAULT 'open',
  created_at           DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_by           CHAR(36)     NULL,
  decided_at           DATETIME(3)  NULL,
  removed_record_id    CHAR(36)     NULL,
  removed_version      INT          NULL,         -- the version the supervisor removed
  removed_form_type    VARCHAR(64)  NULL,
  removed_form_version INT          NULL,
  removed_payload      JSON         NULL,
  PRIMARY KEY (id),
  -- One flag per pair, whichever way round it was found.
  UNIQUE KEY uq_duplicate_flags_pair (pair_low, pair_high),
  -- The supervisor queue's keyset, and the dashboard's open count.
  KEY idx_duplicate_flags_org_status (organization_id, status, created_at, id),
  KEY idx_duplicate_flags_record (record_id),
  KEY idx_duplicate_flags_candidate (candidate_id),
  CONSTRAINT fk_duplicate_flags_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_duplicate_flags_candidate FOREIGN KEY (candidate_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_duplicate_flags_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_duplicate_flags_decided_by FOREIGN KEY (decided_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_duplicate_flags_pair CHECK (record_id <> candidate_id),
  CONSTRAINT chk_duplicate_flags_decided
    CHECK ((status = 'open') = (decided_at IS NULL)),
  CONSTRAINT chk_duplicate_flags_removed
    CHECK ((status = 'resolved') = (removed_record_id IS NOT NULL))
) ENGINE=InnoDB;
