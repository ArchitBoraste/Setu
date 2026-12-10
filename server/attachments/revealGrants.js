import crypto from "crypto";

// A short-lived permission to see one sensitive photo.
//
// A photo on a sensitive question is masked for supervisors and admins like any
// sensitive answer (attachments/attachmentRules.js, viewRefusal). Revealing it
// goes through the one reveal route, POST /api/records/:id/reveal, which writes
// sensitive_access_log before it answers. For a photo field the answer is the
// list of attachment ids, and beside each id a grant: proof, for the next few
// minutes, that THIS user revealed THIS photo. The image routes accept it in
// the X-Reveal-Grant header.
//
// Stateless on purpose: an HMAC over the user, the attachment and the expiry,
// under a key derived from JWT_SECRET (attachmentGrantKey in config/env.js).
// Nothing to store or sweep, and a grant is useless to anyone else or for any
// other photo. Five minutes covers opening the thumbnails and the full image
// after a reveal; after that, revealing again logs again, which is the point.

export const GRANT_TTL_MS = 5 * 60 * 1000;

export const GRANT_HEADER = "x-reveal-grant";

function signature(key, userId, attachmentId, expiresAt) {
  return crypto
    .createHmac("sha256", key)
    .update(`setu/v1/photo-reveal\n${userId}\n${attachmentId}\n${expiresAt}`)
    .digest("base64url");
}

/** "<expiresAt>.<signature>" for this user and photo. */
export function issueGrant({ key, userId, attachmentId, now = Date.now(), ttlMs = GRANT_TTL_MS }) {
  const expiresAt = Math.floor(now + ttlMs);
  return `${expiresAt}.${signature(key, userId, attachmentId, expiresAt)}`;
}

/** Whether `token` is a live grant for exactly this user and photo. */
export function verifyGrant({ key, token, userId, attachmentId, now = Date.now() }) {
  if (!key || typeof token !== "string" || token.length > 200) return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expiresText = token.slice(0, dot);
  if (!/^\d{1,16}$/.test(expiresText)) return false;
  const expiresAt = Number(expiresText);
  if (expiresAt <= now) return false;

  const expected = Buffer.from(signature(key, userId, attachmentId, expiresAt));
  const given = Buffer.from(token.slice(dot + 1));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
