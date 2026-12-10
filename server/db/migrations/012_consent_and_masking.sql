-- ============================================================
-- 012 — consent capture and withdrawal, and field-level masking with an
-- access log. DPDP Act 2023 alignment.
--
-- form_definitions.requires_consent, consent_statement: whether a NEW record
-- on this version must carry the household's recorded consent, and the words
-- the worker reads out (any script, stored NFC-normalised and trimmed). Part of
-- the version, immutable once published like its fields. A version from
-- before this migration asks nothing.
--
-- form_definitions.fields[].sensitive lives in the existing JSON, so it needs
-- no column: a field without it is not sensitive, which is every field today.
--
-- records.consent: the block a consent-required record was inserted with,
-- { given, method, formVersion, statementHash, capturedBy, capturedAt }. Set
-- only by the push that inserts the record, never changed afterwards (the
-- short_code rule). NULL for every record captured on a form that did not ask,
-- which is every record today. Adding it does not move updated_at.
--
-- records.consent_withdrawn_at: when a supervisor withdrew consent and the
-- record was erased, by the server's clock. The record is then a tombstone
-- with payload {}, written through sync/serverWrite.js, and every copy of its
-- answers elsewhere is scrubbed in the same transaction
-- (consent/withdrawConsent.js). A push for it is refused as consent_withdrawn
-- whatever its base version, and a phone that pulls it deletes its own copy.
--
-- consent_events: append-only, one row per given or withdrawn. "given" is
-- written by the push that inserts a consent-carrying record; "withdrawn" by
-- the withdrawal, with the supervisor's reason. occurred_at is the server's
-- clock for both; the phone's time of the conversation stays in
-- records.consent.capturedAt, informational only.
--
-- sensitive_access_log: append-only, one row each time a person saw what
-- masking hides. "reveal" names the record and field; "export" names the form
-- type of an admin's unmasked export. Written BEFORE the value is sent, in
-- its own committed statement, so nothing is seen that was not logged.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE (after 011). The new server
-- reads and writes these columns and tables; the old one names none of them,
-- so applying it under the old server is safe. Then ship the client. From
-- PowerShell, in the repo root:
--
--   Get-Content server/db/migrations/012_consent_and_masking.sql | mysql -u root -p setu
--
-- RUN ONCE. A second run fails at the first ALTER TABLE and changes nothing.
-- ============================================================

ALTER TABLE form_definitions
  ADD COLUMN requires_consent  TINYINT(1) NOT NULL DEFAULT 0 AFTER match_location_field,
  ADD COLUMN consent_statement TEXT CHARACTER SET utf8mb4 NULL AFTER requires_consent,
  ADD CONSTRAINT chk_form_definitions_consent
    CHECK (requires_consent = 0 OR (consent_statement IS NOT NULL AND CHAR_LENGTH(consent_statement) > 0));

ALTER TABLE records
  ADD COLUMN consent              JSON        NULL AFTER payload,
  ADD COLUMN consent_withdrawn_at DATETIME(3) NULL AFTER deleted_at,
  -- A withdrawn record is always a tombstone.
  ADD CONSTRAINT chk_records_withdrawn_deleted
    CHECK (consent_withdrawn_at IS NULL OR deleted_at IS NOT NULL);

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
  -- The admin view's keyset, newest first, for the organisation and for one user.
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
