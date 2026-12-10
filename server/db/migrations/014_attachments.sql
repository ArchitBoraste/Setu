-- ============================================================
-- 014 — photo attachments.
--
-- A form version may now ask for photos (field type "photo", 1 to 5 per
-- field). A phone compresses each photo, stores it encrypted, and before it
-- pushes a record uploads the record's photos in 256 KB chunks that resume
-- after an interruption. The record's payload holds only attachment ids; the
-- bytes live on disk under ATTACHMENT_DIR, never in MySQL. This table is the
-- metadata.
--
-- ONE ROW PER PHOTO, TWO FILES. Every photo has a full image (at most 1600 px)
-- and a 320 px thumbnail, uploaded separately and checked separately (each
-- variant's size and SHA-256 are declared at init and verified at complete).
--
-- NO FOREIGN KEY TO records, on purpose. A phone uploads a record's photos
-- BEFORE it pushes the record, so the row arrives first, naming a record id
-- the server does not have yet. The push is what ties the two together: it is
-- refused (retryably, attachments_pending) until every new photo it names is
-- complete, in this organisation, uploaded by the pusher, and bound to this
-- record and field (see attachments/attachmentRules.js).
--
-- Hard deletes, unlike records: a photo is not synced, so no phone needs a
-- tombstone for it. Rows and files go together when a household withdraws
-- consent, when a duplicate is removed, and when an upload is abandoned for
-- 24 hours. Every text column is ASCII: nothing here holds a household's words.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE (after 013), then ship the
-- client. Not re-runnable as written.
-- ============================================================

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
