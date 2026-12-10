-- ============================================================
-- 009 — short record codes: K7QM-00042 instead of a 36-character UUID.
--
-- A worker cannot read a UUID over the phone, write it on a household card or
-- type it back in. A short code they can. The UUID stays the primary key and
-- everything sync does still keys on it; the code is a second name for the
-- record, for people.
--
-- WHY CODES ARE MADE ON THE PHONE. A record is captured offline, and a worker
-- wants its code on the card before they leave the doorstep. So the code is
-- "<prefix>-<counter>": the server hands each install (devices.device_id, the
-- id in the phone's IndexedDB) a prefix of its own once, while it is online,
-- and the phone counts on its own after that. Two installs never share a
-- prefix and one install's counter only goes up, so no two records are given
-- the same code, with no network involved. The rules are in
-- server/devices/shortCodeRules.js.
--
-- devices: which install owns which prefix. Written by
-- POST /api/devices/register, which answers the same prefix to the same
-- device_id every time. prefix is UNIQUE across all organisations (a phone
-- moving between organisations keeps its install id, and its prefix with it).
-- ascii_bin: four ASCII characters, compared exactly, so "k7qm" is never taken
-- for "K7QM". organization_id and registered_by record who asked first, for
-- audit; ownership of the prefix is by install, not by person.
--
-- records.short_code: set once, by the push that INSERTS the record, and never
-- changed afterwards — a later push's code is ignored. NULL for a record
-- inserted by a build that predates codes; migration 010 numbers those.
-- UNIQUE per organisation: the second record to arrive with a code another
-- record already holds is refused as short_code_conflict, and its phone takes
-- the next number and pushes again. Several NULLs are allowed (a unique key
-- never compares NULLs).
--
-- Adding the column does not touch updated_at: no row is changed, so nothing
-- is pulled again because of it.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE, then 010, then 011. The new
-- push writes short_code and the new register route writes devices; the old
-- server names neither, so applying it under the old server is safe. From
-- PowerShell, in the repo root:
--
--   Get-Content server/db/migrations/009_short_codes.sql | mysql -u root -p setu
--
-- RUN ONCE. A second run fails at CREATE TABLE and changes nothing.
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

ALTER TABLE records
  ADD COLUMN short_code VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL
    AFTER id,
  ADD UNIQUE KEY uq_records_org_short_code (organization_id, short_code);
