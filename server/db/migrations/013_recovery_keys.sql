-- ============================================================
-- 013 — per-user recovery keys for encrypted local storage.
--
-- Phones now keep household data encrypted under a random data key (DEK),
-- wrapped twice: under a key derived from the user's password, and under this
-- per-user recovery key. After an admin resets a password, the worker signs in
-- online with the new one, the server sends the recovery key, and the phone
-- unwraps its DEK and wraps it again under the new password. Nothing on the
-- phone is re-encrypted and nothing unsent is lost.
--
-- users.recovery_key_enc: 32 random bytes, AES-256-GCM under the server's
-- RECOVERY_MASTER_KEY, written "v1:iv:ct:tag" in base64, bound to the user id.
-- NULL until the user's first online sign-in after this migration, which
-- makes it; never changed afterwards. ASCII only: it holds no words.
--
-- APPLY THIS BEFORE STARTING THE NEW SERVER CODE (after 012). Set
-- RECOVERY_MASTER_KEY in the server's environment first: in production the
-- server refuses to boot without it. Then ship the client.
--
-- Not re-runnable as written: MySQL has no ADD COLUMN IF NOT EXISTS.
-- ============================================================

ALTER TABLE users
  ADD COLUMN recovery_key_enc VARCHAR(160) CHARACTER SET ascii NULL AFTER is_active;
