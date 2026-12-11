-- ============================================================
-- 016 — Web Push subscriptions.
--
-- A user who taps "Turn on notifications" gives the server the browser's push
-- subscription: an endpoint at the browser's push service (Google, Apple,
-- Mozilla, Microsoft) and the two public values the message is encrypted to.
-- The server then sends short, generic notices ("2 records were sent back for
-- fixing") that make the worker open the app, which unlocks and syncs as it
-- always does. A notification is a hint: it carries no household data, and
-- nothing on the phone or the server waits on one arriving.
--
-- ONE ROW PER INSTALL PER USER, AND ONE ROW PER ENDPOINT. A browser holds one
-- subscription per site, so a phone shared by two workers has one endpoint;
-- whoever subscribes last owns it (the route moves the row, never copies it).
-- UNIQUE(user_id, device_id) keeps a user to one row per install when the
-- browser hands out a new endpoint.
--
-- Rows are hard-deleted: on 404/410 from the push service, on sign-out and
-- Remove account (the phone asks first), and when a user is deactivated.
-- Nothing here is synced, so no phone needs a tombstone.
--
-- last_sync_at is when this install last finished a pull for this user, set
-- after the pull is answered. The daily check reads it to say "no sync for N
-- days"; stale_notified_at keeps that notice to once per stale spell.
--
-- Every text column is ASCII: an endpoint is a URL, the keys are base64url.
-- Nothing here holds a household's words.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE (after 015), then ship the
-- client. Not re-runnable as written.
-- ============================================================

CREATE TABLE push_subscriptions (
  id                CHAR(36)      CHARACTER SET ascii NOT NULL,  -- server-generated UUID
  user_id           CHAR(36)      NOT NULL,
  organization_id   CHAR(36)      NOT NULL,          -- the user's, from the verified token
  device_id         CHAR(36)      CHARACTER SET ascii NOT NULL,  -- the install's own UUID
  endpoint          VARCHAR(1024) CHARACTER SET ascii NOT NULL,
  -- SHA-256 of the endpoint, hex: a unique index on a 1024-byte column would
  -- exceed InnoDB's key length, and the hash is what lookups use.
  endpoint_hash     CHAR(64)      CHARACTER SET ascii NOT NULL,
  p256dh            VARCHAR(128)  CHARACTER SET ascii NOT NULL,  -- browser's P-256 key, base64url
  auth_secret       VARCHAR(48)   CHARACTER SET ascii NOT NULL,  -- 16-byte auth secret, base64url
  created_at        DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_success_at   DATETIME(3)   NULL,
  last_sync_at      DATETIME(3)   NULL,
  stale_notified_at DATETIME(3)   NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_push_subscriptions_endpoint (endpoint_hash),
  UNIQUE KEY uq_push_subscriptions_user_device (user_id, device_id),
  -- Recipients by organisation (form published, supervisor digests).
  KEY idx_push_subscriptions_org (organization_id),
  CONSTRAINT fk_push_subscriptions_user FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_push_subscriptions_org FOREIGN KEY (organization_id)
    REFERENCES organizations (id) ON DELETE RESTRICT
) ENGINE=InnoDB;
