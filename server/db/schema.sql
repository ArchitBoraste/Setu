-- ============================================================
-- Setu — schema v1 (authentication and organisation)
-- ============================================================

-- An NGO or health department. Everything else belongs to one.
CREATE TABLE organizations (
  id          CHAR(36)     NOT NULL,
  name        VARCHAR(200) NOT NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at  DATETIME(3)  NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB;

-- A village or ward. The unit field workers share records within: a worker
-- sees and changes the records of their own area, so a lost phone exposes one
-- area rather than the organisation. See migrations/004_areas.sql.
CREATE TABLE areas (
  id              CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  name            VARCHAR(150) NOT NULL,
  -- The extent of the area's offline map pack (migration 015); all NULL = none.
  bbox_west       DECIMAL(9,6) NULL,
  bbox_south      DECIMAL(9,6) NULL,
  bbox_east       DECIMAL(9,6) NULL,
  bbox_north      DECIMAL(9,6) NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  -- One "Wadgaon" per organisation. Also what lets the seed be re-run safely.
  UNIQUE KEY uq_areas_org_name (organization_id, name),
  -- The target of the composite foreign keys on users and records, which is
  -- what stops anyone being placed in another organisation's area.
  UNIQUE KEY uq_areas_org_id (organization_id, id),
  CONSTRAINT fk_areas_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT chk_areas_bbox CHECK (
    (bbox_west IS NULL AND bbox_south IS NULL AND bbox_east IS NULL AND bbox_north IS NULL)
    OR (bbox_west IS NOT NULL AND bbox_south IS NOT NULL
        AND bbox_east IS NOT NULL AND bbox_north IS NOT NULL
        AND bbox_west < bbox_east AND bbox_south < bbox_north
        AND bbox_west >= -180 AND bbox_east <= 180
        AND bbox_south >= -85.051129 AND bbox_north <= 85.051129)
  )
) ENGINE=InnoDB;

-- Field workers, supervisors, admins. Created online only.
CREATE TABLE users (
  id              CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  full_name       VARCHAR(150) NOT NULL,
  phone           VARCHAR(20)  NOT NULL,          -- phone-first: field staff often have no email
  email           VARCHAR(200) NULL,
  password_hash   VARCHAR(255) NOT NULL,          -- bcrypt output, never the password
  role            ENUM('field_worker','supervisor','admin') NOT NULL DEFAULT 'field_worker',
  -- The area a field worker covers. NULL: no area, so they see only what they
  -- captured themselves. Ignored for supervisors and admins, who see the
  -- organisation. Read from here on every sync request, never from the token,
  -- so moving a worker takes effect without a new sign-in.
  area_id         CHAR(36)     NULL,
  is_active       TINYINT(1)   NOT NULL DEFAULT 1,
  -- This user's recovery key, AES-256-GCM under RECOVERY_MASTER_KEY
  -- ("v1:iv:ct:tag", base64). Made at the first online sign-in after
  -- migration 013 and never changed. Sent only with a successful online
  -- sign-in by an active user; a phone uses it to rewrap its data key after a
  -- password reset. See server/auth/recoveryKeys.js.
  recovery_key_enc VARCHAR(160) CHARACTER SET ascii NULL,
  last_login_at   DATETIME(3)  NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at      DATETIME(3)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_phone (phone),              -- login identifier, must be unique
  KEY idx_users_org (organization_id),
  KEY idx_users_org_area (organization_id, area_id),
  CONSTRAINT fk_users_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_users_area FOREIGN KEY (organization_id, area_id)
    REFERENCES areas (organization_id, id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Long-lived refresh tokens. Access tokens stay short-lived and are never stored.
-- Each sign-in is a family of tokens, one per rotation, so a session can be
-- revoked whole. See migrations/005_refresh_token_families.sql.
CREATE TABLE refresh_tokens (
  id          CHAR(36)     NOT NULL,
  user_id     CHAR(36)     NOT NULL,
  -- The sign-in this token belongs to: the id of the family's first token.
  -- No default, so every insert has to say which session it continues.
  family_id   CHAR(36)     NOT NULL,
  token_hash  CHAR(64)     NOT NULL,              -- SHA-256 of the token, not the token itself
  expires_at  DATETIME(3)  NOT NULL,
  revoked_at  DATETIME(3)  NULL,
  -- The token minted when this one was rotated; NULL if it never was. Not a
  -- foreign key: an audit pointer, and a self-reference would make deleting a
  -- user's tokens order-dependent.
  replaced_by CHAR(36)     NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_refresh_hash (token_hash),
  KEY idx_refresh_user (user_id),
  -- Sign-out revokes every token sharing one family_id.
  KEY idx_refresh_family (family_id),
  CONSTRAINT fk_refresh_user FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================
-- Collected field data. The first syncable table, so every later one copies
-- this shape:
--
--   id           the device generates the UUID. A phone with no network cannot
--                ask for an identifier, and two devices each taking "the next
--                number" would hand back the same id for different households.
--   version      counts writes to the row. The sync engine compares versions to
--                tell "this device is behind" from "both sides edited", which a
--                timestamp cannot do when two clocks disagree.
--   updated_at   the sync cursor. A device asks for everything changed since
--                the last value the SERVER gave it, so this column must be
--                written by the server's clock, never by a phone's.
--   deleted_at   deletes are soft. A row removed with DELETE simply stops
--                appearing in results, which an offline device reads as "no
--                change" and keeps its copy forever. A tombstone is a change it
--                can see and apply.
--   DATETIME(3)  millisecond precision. With second precision, several rows
--                saved in the same second share a timestamp, and a cursor of
--                "> last seen" either loses rows or returns them forever.
-- ============================================================
CREATE TABLE records (
  id              CHAR(36)     NOT NULL,          -- client-generated UUID
  -- K7QM-00042: the install's prefix and its own counter, made on the phone
  -- and set by the push that inserts the row, never changed after. NULL for a
  -- row an older build inserted. See migrations/009_short_codes.sql.
  short_code      VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
  organization_id CHAR(36)     NOT NULL,
  created_by      CHAR(36)     NOT NULL,          -- the worker who captured it
  -- Set by the server at first insert from the capturing user's area, and
  -- never changed by a push. NULL for records captured before areas existed or
  -- by a user with no area: visible only to their creator and to supervisors.
  area_id         CHAR(36)     NULL,
  -- Whose change the server last accepted: the pusher, or the resolver of a
  -- conflict. NULL means not recorded (rows written before migration 004).
  updated_by      CHAR(36)     NULL,
  device_id       CHAR(36)     NOT NULL,          -- which phone it came from, for audit and conflict attribution
  form_type       VARCHAR(64)  NOT NULL,          -- one table holds several survey kinds until the form builder lands
  form_version    INT          NOT NULL DEFAULT 1, -- which revision of that form produced the payload
  payload         JSON         NOT NULL,          -- the answers, shaped by form_type + form_version
  -- The household's recorded consent, set by the push that inserts a record on
  -- a consent-required form version and never changed after. NULL when the
  -- form did not ask. See migrations/012_consent_and_masking.sql.
  consent         JSON         NULL,
  version         INT          NOT NULL DEFAULT 1,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at      DATETIME(3)  NULL,
  -- Consent withdrawn and the record erased: a tombstone with payload {}. A
  -- push for it is refused as consent_withdrawn; a phone pulling it deletes its
  -- copy. See consent/withdrawConsent.js.
  consent_withdrawn_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  -- A code names one record in an organisation. A second insert with the same
  -- code is refused as short_code_conflict.
  UNIQUE KEY uq_records_org_short_code (organization_id, short_code),
  -- A supervisor's delta pull: everything in my org changed since my cursor.
  KEY idx_records_org_updated (organization_id, updated_at),
  -- A worker's own records with no area, the second half of a field worker's
  -- pull.
  KEY idx_records_user_updated (created_by, updated_at),
  -- A field worker's delta pull: everything in my area changed since my cursor.
  KEY idx_records_org_area_updated (organization_id, area_id, updated_at),
  KEY idx_records_updated_by (updated_by),
  CONSTRAINT fk_records_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  -- RESTRICT, not CASCADE: deleting a user must never silently destroy the
  -- field data they collected.
  CONSTRAINT fk_records_user FOREIGN KEY (created_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  -- Composite, so a record can never sit in another organisation's area.
  CONSTRAINT fk_records_area FOREIGN KEY (organization_id, area_id)
    REFERENCES areas (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT fk_records_updated_by FOREIGN KEY (updated_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  -- A withdrawn record is always a tombstone.
  CONSTRAINT chk_records_withdrawn_deleted
    CHECK (consent_withdrawn_at IS NULL OR deleted_at IS NOT NULL)
) ENGINE=InnoDB;

-- ============================================================
-- Rejected pushes, kept whole.
--
-- How the server decides, comparing the base_version a client sends (the last
-- version the SERVER confirmed to it) against records.version as stored:
--
--   base_version = records.version   the client edited from exactly what the
--                                    server still holds. Accept the write and
--                                    set version = version + 1.
--   base_version < records.version   somebody else's write landed in between.
--                                    Both sides changed the row from the same
--                                    ancestor, so this is a real conflict: keep
--                                    the stored row, write the incoming copy
--                                    here, and tell the client.
--   base_version > records.version   the client claims a version the server
--                                    never issued. Not a conflict but a bug or
--                                    a tampered payload — reject it, and do not
--                                    let it overwrite anything.
--
-- A separate table rather than a column on records, because a conflict has a
-- lifecycle of its own: raised, reviewed by a supervisor, resolved one way or
-- another. That is rows with their own status, timestamps and actor — which a
-- JSON blob hanging off the record cannot express, and cannot be queried
-- ("every open conflict in my organisation, oldest first") without scanning.
-- It also keeps one record's several conflicts apart instead of overwriting.
--
-- Nothing here is ever deleted on resolution. A rejected household visit is
-- collected data; losing a version compare is not a reason to destroy it.
--
-- And nothing a resolution REPLACES is destroyed either. `payload` is the copy
-- that lost the push; `superseded_*` is the copy the record held immediately
-- before a resolution overwrote it. Between them, both sides of every decision
-- survive the decision. See migrations/002_preserve_superseded.sql for why the
-- second half was added late, and why conflicts resolved before it cannot be
-- recovered.
-- ============================================================
CREATE TABLE record_conflicts (
  id              CHAR(36)     NOT NULL,
  record_id       CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,          -- denormalised so a supervisor's queue query never joins
  submitted_by    CHAR(36)     NOT NULL,          -- whose push was rejected
  device_id       CHAR(36)     NOT NULL,          -- and from which phone
  base_version    INT          NOT NULL,          -- the version that client edited from
  server_version  INT          NOT NULL,          -- what the server held at rejection time
  form_type       VARCHAR(64)  NOT NULL,
  form_version    INT          NOT NULL DEFAULT 1,
  payload         JSON         NOT NULL,          -- the rejected copy, verbatim
  -- Whether the rejected push was a deletion: 1 yes, 0 no, NULL not recorded
  -- (filed before migration 002, or 0 before 003 — see that migration for why
  -- those were demoted). A resolution acts on 1 and 0, and never on NULL.
  submitted_deleted TINYINT(1) NULL DEFAULT NULL,
  status          ENUM('open','resolved') NOT NULL DEFAULT 'open',
  resolution      ENUM('kept_server','kept_client','merged') NULL,
  resolved_by     CHAR(36)     NULL,
  resolved_at     DATETIME(3)  NULL,
  -- The record as it stood immediately before a resolution replaced it. NULL
  -- for kept_server (nothing replaced), for open conflicts, and for anything
  -- resolved before 002 — that content was overwritten with no copy kept.
  superseded_version      INT         NULL,
  superseded_form_type    VARCHAR(64) NULL,
  superseded_form_version INT         NULL,
  superseded_payload      JSON        NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  -- The supervisor's queue: open conflicts in one organisation, oldest first.
  KEY idx_conflicts_org_status (organization_id, status, created_at),
  -- Every conflict on one record, for the compare view.
  KEY idx_conflicts_record (record_id),
  CONSTRAINT fk_conflicts_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_conflicts_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_conflicts_user FOREIGN KEY (submitted_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_conflicts_resolver FOREIGN KEY (resolved_by)
    REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- ============================================================
-- Form definitions: one row per version of one form type in one organisation.
-- What records.form_type + records.form_version point at, and what every
-- payload is validated against. See migrations/006_form_definitions.sql.
--
--   draft       edited by an admin, never sent to a device; carries the version
--               number it will be published as; at most one per form type.
--   published   immutable, sent to every device, validated against for ever.
--
-- created_by NULL: a version nobody built in the admin screen (the household
-- survey that was written into the app before definitions existed).
--
-- follow_up_field: the key of the one date field phones list as "Visits due",
-- or NULL. See migrations/007_form_follow_up_field.sql.
--
-- match_*_field: the keys of the fields duplicate detection reads as the
-- household's name, phone and location, or NULL. See
-- migrations/011_duplicates.sql.
--
-- requires_consent, consent_statement: whether a new record on this version
-- must carry the household's consent, and the words read out to them. A field
-- in `fields` may carry "sensitive": true, which the supervisor and admin APIs
-- mask. See migrations/012_consent_and_masking.sql.
--
-- A fresh install gets household_survey version 1 from `npm run seed`
-- (db/demoData.js); an existing database got it from migration 006.
-- ============================================================
CREATE TABLE form_definitions (
  id              CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  form_type       VARCHAR(64)  NOT NULL,          -- the slug records.form_type holds
  version         INT          NOT NULL,          -- what records.form_version holds
  title           VARCHAR(200) NOT NULL,
  fields          JSON         NOT NULL,          -- [{ key, label, type, required, ... }]
  follow_up_field VARCHAR(64)  NULL,              -- a date field's key, or NULL
  match_name_field     VARCHAR(64) NULL,          -- a text field's key, or NULL
  match_phone_field    VARCHAR(64) NULL,          -- a text or number field's key, or NULL
  match_location_field VARCHAR(64) NULL,          -- a location field's key, or NULL
  requires_consent  TINYINT(1) NOT NULL DEFAULT 0,
  consent_statement TEXT CHARACTER SET utf8mb4 NULL, -- NFC, trimmed; what the worker reads out
  status          ENUM('draft','published') NOT NULL DEFAULT 'draft',
  created_by      CHAR(36)     NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  published_at    DATETIME(3)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_form_definitions_version (organization_id, form_type, version),
  KEY idx_form_definitions_org_status (organization_id, status),
  CONSTRAINT fk_form_definitions_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_form_definitions_user FOREIGN KEY (created_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_form_definitions_published
    CHECK ((status = 'published') = (published_at IS NOT NULL)),
  CONSTRAINT chk_form_definitions_consent
    CHECK (requires_consent = 0 OR (consent_statement IS NOT NULL AND CHAR_LENGTH(consent_statement) > 0))
) ENGINE=InnoDB;

-- ============================================================
-- Supervisor reviews: an append-only record of "approved" or "rejected, with
-- remarks", each about ONE version of one record. See
-- migrations/008_record_reviews.sql.
--
-- A review never writes to `records`. A record's review status is the latest
-- review (reviewed_at, then id) whose record_version equals records.version;
-- with none, it is pending review. So an edit sends a record back to the queue
-- without anything here changing.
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
  -- The device feed's keyset.
  KEY idx_reviews_org_reviewed (organization_id, reviewed_at, id),
  -- The latest review of one version of one record.
  KEY idx_reviews_record_version (record_id, record_version, reviewed_at, id),
  KEY idx_reviews_reviewed_by (reviewed_by),
  CONSTRAINT fk_reviews_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_reviews_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_reviews_reviewer FOREIGN KEY (reviewed_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_reviews_rejection_has_remarks
    CHECK (decision = 'approved' OR remarks IS NOT NULL),
  CONSTRAINT chk_reviews_remarks_length
    CHECK (remarks IS NULL OR CHAR_LENGTH(remarks) BETWEEN 1 AND 500)
) ENGINE=InnoDB;

-- ============================================================
-- Installs and their short-code prefixes: one row per device_id, written by
-- POST /api/devices/register. A prefix belongs to one install, across every
-- organisation; ZZZZ is reserved for codes the backfill gave records captured
-- before codes existed. See migrations/009_short_codes.sql and
-- server/devices/shortCodeRules.js.
-- ============================================================
CREATE TABLE devices (
  device_id       CHAR(36)     NOT NULL,          -- the install's own UUID
  prefix          CHAR(4) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  organization_id CHAR(36)     NOT NULL,          -- of whoever registered it first
  registered_by   CHAR(36)     NOT NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (device_id),
  UNIQUE KEY uq_devices_prefix (prefix),
  KEY idx_devices_org (organization_id),
  KEY idx_devices_registered_by (registered_by),
  CONSTRAINT fk_devices_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_devices_registered_by FOREIGN KEY (registered_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  -- The route only ever draws prefixes that pass both; these are the backstop.
  -- ZZZZ is the backfill's (migration 010) and must never be an install's.
  CONSTRAINT chk_devices_prefix_shape
    CHECK (REGEXP_LIKE(prefix, '^[A-HJKMNP-TV-Z][0-9A-HJKMNP-TV-Z]{3}$', 'c')),
  CONSTRAINT chk_devices_prefix_not_reserved
    CHECK (prefix <> 'ZZZZ')
) ENGINE=InnoDB;

-- ============================================================
-- Possible duplicate households. record_match_keys holds each record's
-- normalised name, phone and location so candidates are found by index, never
-- by reading payloads; duplicate_flags holds one row per pair for a supervisor
-- to dismiss or resolve. Detection never changes a push verdict, and only a
-- supervisor's decision writes to records. See migrations/011_duplicates.sql.
-- ============================================================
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

-- ============================================================
-- Consent and access to sensitive answers: two append-only logs. See
-- migrations/012_consent_and_masking.sql.
--
-- consent_events: "given" when a consent-carrying record is inserted,
-- "withdrawn" when a supervisor withdraws it and the record is erased.
-- sensitive_access_log: every reveal of a masked answer, and every admin
-- export with sensitive fields, written before the value is sent.
-- ============================================================
CREATE TABLE consent_events (
  id              CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  record_id       CHAR(36)     NOT NULL,
  event           ENUM('given','withdrawn') NOT NULL,
  actor_id        CHAR(36)     NOT NULL,          -- the pusher (given) or the supervisor (withdrawn)
  method          VARCHAR(16)  NULL,              -- 'verbal' for given
  form_version    INT          NULL,              -- the version consent was given for
  statement_hash  CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  reason          VARCHAR(500) CHARACTER SET utf8mb4 NULL, -- required for withdrawn
  occurred_at     DATETIME(3)  NOT NULL,          -- the server's clock
  PRIMARY KEY (id),
  KEY idx_consent_events_record (record_id, occurred_at),
  KEY idx_consent_events_org (organization_id, occurred_at),
  CONSTRAINT fk_consent_events_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT fk_consent_events_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_consent_events_actor FOREIGN KEY (actor_id)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_consent_events_withdrawn_reason
    CHECK (event = 'given' OR (reason IS NOT NULL AND CHAR_LENGTH(reason) > 0))
) ENGINE=InnoDB;

CREATE TABLE sensitive_access_log (
  id              CHAR(36)     NOT NULL,
  organization_id CHAR(36)     NOT NULL,
  user_id         CHAR(36)     NOT NULL,          -- who saw it, from the verified token
  action          ENUM('reveal','export') NOT NULL,
  record_id       CHAR(36)     NULL,              -- reveal: whose answer
  field_key       VARCHAR(64)  NULL,              -- reveal: which answer
  form_type       VARCHAR(64)  NOT NULL,          -- the record's form, or the exported one
  reason          VARCHAR(200) CHARACTER SET utf8mb4 NOT NULL,
  accessed_at     DATETIME(3)  NOT NULL,          -- NOW(3) when it was written
  PRIMARY KEY (id),
  KEY idx_access_log_org_time (organization_id, accessed_at, id),
  KEY idx_access_log_org_user_time (organization_id, user_id, accessed_at, id),
  KEY idx_access_log_record (record_id),
  CONSTRAINT fk_access_log_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_access_log_user FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_access_log_record FOREIGN KEY (record_id)
    REFERENCES records (id) ON DELETE RESTRICT,
  CONSTRAINT chk_access_log_reveal_names_field
    CHECK ((action = 'reveal') = (record_id IS NOT NULL AND field_key IS NOT NULL)),
  CONSTRAINT chk_access_log_reason
    CHECK (CHAR_LENGTH(reason) BETWEEN 3 AND 200)
) ENGINE=InnoDB;


-- Photo metadata. The bytes are files under ATTACHMENT_DIR; see
-- migrations/014_attachments.sql and attachments/attachmentRules.js.
CREATE TABLE attachments (
  id              CHAR(36)     CHARACTER SET ascii NOT NULL,  -- client-generated UUID
  organization_id CHAR(36)     NOT NULL,          -- the uploader's, from the verified token
  record_id       CHAR(36)     CHARACTER SET ascii NOT NULL,  -- the record it belongs to (may not exist yet)
  field_key       VARCHAR(64)  CHARACTER SET ascii NOT NULL,  -- the photo question it answers
  uploaded_by     CHAR(36)     NOT NULL,          -- from the verified token
  status          ENUM('uploading','complete') NOT NULL DEFAULT 'uploading',
  -- Declared at init by the phone, checked at complete against the bytes.
  full_size       INT          NOT NULL,
  full_sha256     CHAR(64)     CHARACTER SET ascii NOT NULL,
  -- Read from the bytes' magic numbers at complete, never the phone's claim.
  full_mime       VARCHAR(32)  CHARACTER SET ascii NULL,
  thumb_size      INT          NOT NULL,
  thumb_sha256    CHAR(64)     CHARACTER SET ascii NOT NULL,
  thumb_mime      VARCHAR(32)  CHARACTER SET ascii NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  completed_at    DATETIME(3)  NULL,
  PRIMARY KEY (id),
  -- A record's photos: the push's reference check, withdrawal, removal.
  KEY idx_attachments_record (record_id),
  -- The per-user daily upload cap reads one user's last 24 hours.
  KEY idx_attachments_user_created (uploaded_by, created_at),
  -- The sweep of abandoned uploads.
  KEY idx_attachments_status_created (status, created_at),
  CONSTRAINT fk_attachments_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT,
  CONSTRAINT fk_attachments_user FOREIGN KEY (uploaded_by)
    REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT chk_attachments_sizes
    CHECK (full_size > 0 AND thumb_size > 0),
  CONSTRAINT chk_attachments_completed
    CHECK ((status = 'complete') = (completed_at IS NOT NULL))
) ENGINE=InnoDB;


-- Web Push subscriptions, one per install per user and one per endpoint. See
-- migrations/016_push_subscriptions.sql and push/pushRules.js.
CREATE TABLE push_subscriptions (
  id                CHAR(36)      CHARACTER SET ascii NOT NULL,  -- server-generated UUID
  user_id           CHAR(36)      NOT NULL,
  organization_id   CHAR(36)      NOT NULL,          -- the user's, from the verified token
  device_id         CHAR(36)      CHARACTER SET ascii NOT NULL,  -- the install's own UUID
  endpoint          VARCHAR(1024) CHARACTER SET ascii NOT NULL,
  endpoint_hash     CHAR(64)      CHARACTER SET ascii NOT NULL,  -- SHA-256 of endpoint, hex
  p256dh            VARCHAR(128)  CHARACTER SET ascii NOT NULL,  -- browser's P-256 key, base64url
  auth_secret       VARCHAR(48)   CHARACTER SET ascii NOT NULL,  -- 16-byte auth secret, base64url
  created_at        DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_success_at   DATETIME(3)   NULL,
  last_sync_at      DATETIME(3)   NULL,
  stale_notified_at DATETIME(3)   NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_push_subscriptions_endpoint (endpoint_hash),
  UNIQUE KEY uq_push_subscriptions_user_device (user_id, device_id),
  KEY idx_push_subscriptions_org (organization_id),
  CONSTRAINT fk_push_subscriptions_user FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_push_subscriptions_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT
) ENGINE=InnoDB;
