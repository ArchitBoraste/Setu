// The decisions about duplicate flags, apart from Express and MySQL: which
// pairs a write may flag, and whether a supervisor may dismiss a flag or remove
// one of its records. Pure, so every refusal is tested with literals.
//
// THE INVARIANT. Duplicate detection never changes a push verdict, and only a
// supervisor's decision writes to records. Finding a pair writes a flag and
// nothing else; removing a household is a person pressing a button, through
// the same server write a conflict resolution uses (sync/serverWrite.js).

export const FLAG_STATUS = Object.freeze({
  OPEN: "open",
  DISMISSED: "dismissed",
  RESOLVED: "resolved",
});

export const FLAG_STATUSES = Object.freeze(Object.values(FLAG_STATUS));

// At most this many flags from one write. A record that looks like twenty
// others has a form whose name field is a surname, or a phone typed as the
// village's one landline; twenty flags is a queue nobody reads.
export const MAX_FLAGS_PER_WRITE = 5;

// How many candidates each index lookup may return before scoring. Bounds the
// work one write can cause, whatever the data looks like.
export const MAX_CANDIDATES_PER_KEY = 50;

export const DUPLICATE_REFUSAL = Object.freeze({
  NOT_FOUND: "not_found",
  ALREADY_DECIDED: "already_decided",
  NOT_IN_PAIR: "not_in_pair",
  INVALID_VERSION: "invalid_version",
  DELETED: "deleted",
  OTHER_DELETED: "other_deleted",
  OPEN_CONFLICT: "open_conflict",
  STALE_VERSION: "stale_version",
});

/** One key per unordered pair: "A~B" and "B~A" are the same pair. */
export function pairKey(a, b) {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * The flags a write should raise.
 *
 * NO FLAG FOR A PAIR THAT ALREADY HAS ONE, IN EITHER DIRECTION. A~B found when
 * A was written and B~A found when B is edited later are one question, asked
 * once. A dismissed pair stays dismissed: "not duplicates" is a decision,
 * and the next edit to either household must not reopen it. A resolved pair
 * has had one of its records removed, and is not a candidate any more anyway.
 *
 * The unique key on duplicate_flags (pair_low, pair_high) holds the same rule
 * against two writes racing; this is what keeps the ordinary case from leaning
 * on it.
 *
 * @param {object} input
 * @param {string} input.recordId                 the record just written
 * @param {Array<{ id, score, reasons }>} input.matches  rankMatches(), best first
 * @param {Set<string>} input.existingPairs       pairKey()s already flagged, any status
 * @returns {Array<{ recordId, candidateId, score, reasons }>}
 */
export function planFlags({ recordId, matches, existingPairs }) {
  const seen = new Set(existingPairs);
  const flags = [];
  for (const match of matches) {
    if (flags.length >= MAX_FLAGS_PER_WRITE) break;
    if (!match || match.id === recordId) continue;
    const key = pairKey(recordId, match.id);
    if (seen.has(key)) continue;
    seen.add(key);
    flags.push({
      recordId,
      candidateId: match.id,
      // DECIMAL(4,3): three places, never more.
      score: Math.round(match.score * 1000) / 1000,
      reasons: match.reasons,
    });
  }
  return flags;
}

/** "open" when absent; null for anything that is not a status. */
export function parseFlagStatus(value) {
  if (value === undefined) return FLAG_STATUS.OPEN;
  return FLAG_STATUSES.includes(value) ? value : null;
}

function refusal(status, reason, message, extra = {}) {
  return { error: { status, reason, message, ...extra } };
}

/**
 * May this flag be dismissed ("not duplicates")?
 *
 * @param {object} input
 * @param {object} input.actor   { organizationId } from the verified token
 * @param {object|null} input.flag  { organizationId, status }, read under its lock
 */
export function planDismiss({ actor, flag }) {
  if (!flag || flag.organizationId !== actor.organizationId) {
    return refusal(404, DUPLICATE_REFUSAL.NOT_FOUND, "This possible duplicate was not found.");
  }
  if (flag.status !== FLAG_STATUS.OPEN) {
    return refusal(
      409,
      DUPLICATE_REFUSAL.ALREADY_DECIDED,
      "Someone has already decided this pair.",
      { flagStatus: flag.status }
    );
  }
  return { value: { status: FLAG_STATUS.DISMISSED } };
}

/**
 * The body of POST /api/duplicates/:id/remove: which of the pair to remove,
 * and the versions of BOTH the supervisor compared.
 *
 *   recordId      one of the flag's two records
 *   version       the version of that record on screen
 *   otherVersion  the version of the record being kept, on screen
 *
 * Both versions, because the decision is a comparison: if either household
 * changed after the supervisor read it, they compared answers that are no
 * longer there.
 */
export function validateRemoveInput(body) {
  const { recordId, version, otherVersion } = body ?? {};
  const isVersion = (value) => Number.isInteger(value) && value >= 1;
  if (typeof recordId !== "string" || recordId === "") {
    return refusal(400, DUPLICATE_REFUSAL.NOT_IN_PAIR, "Say which record to remove.");
  }
  if (!isVersion(version) || !isVersion(otherVersion)) {
    return refusal(
      400,
      DUPLICATE_REFUSAL.INVALID_VERSION,
      "version and otherVersion must be the record versions you compared."
    );
  }
  return { value: { recordId, version, otherVersion } };
}

/**
 * Whether a supervisor may remove one record of a flagged pair, decided on
 * everything read under the locks: the flag, both records, and whether the
 * record to remove has an open conflict.
 *
 *   404 not_found       no flag, or another organisation's
 *   409 already_decided the flag is no longer open
 *   400 not_in_pair     the record named is not one of the two
 *   409 deleted         the record to remove is already deleted
 *   409 other_deleted   the record to keep is deleted: removing this one too
 *                       would leave the household with no record at all
 *   409 open_conflict   two versions of the record to remove are in dispute;
 *                       resolve that first
 *   409 stale_version   either record changed after the supervisor read it
 *
 * Every 409 about a record carries both current versions, so the screen can
 * reload and say what changed.
 *
 * @returns {{ value: { remove, keep, version } } | { error }}
 *          version: the tombstone's version, the locked one + 1
 */
export function planRemoval({ actor, flag, input, removeRecord, keepRecord, hasOpenConflict }) {
  if (!flag || flag.organizationId !== actor.organizationId) {
    return refusal(404, DUPLICATE_REFUSAL.NOT_FOUND, "This possible duplicate was not found.");
  }
  if (flag.status !== FLAG_STATUS.OPEN) {
    return refusal(
      409,
      DUPLICATE_REFUSAL.ALREADY_DECIDED,
      "Someone has already decided this pair.",
      { flagStatus: flag.status }
    );
  }
  if (input.recordId !== flag.recordId && input.recordId !== flag.candidateId) {
    return refusal(
      400,
      DUPLICATE_REFUSAL.NOT_IN_PAIR,
      "That record is not one of this pair."
    );
  }
  // The flag's foreign keys mean both rows exist; another organisation's row
  // cannot be in this organisation's flag. Checked anyway, as one answer.
  if (
    !removeRecord ||
    !keepRecord ||
    removeRecord.organizationId !== actor.organizationId ||
    keepRecord.organizationId !== actor.organizationId
  ) {
    return refusal(404, DUPLICATE_REFUSAL.NOT_FOUND, "This possible duplicate was not found.");
  }

  const versions = {
    currentVersion: removeRecord.version,
    otherCurrentVersion: keepRecord.version,
  };
  const refuse = (reason, message) => refusal(409, reason, message, versions);

  if (removeRecord.deletedAt !== null && removeRecord.deletedAt !== undefined) {
    return refuse(DUPLICATE_REFUSAL.DELETED, "This record has already been deleted.");
  }
  if (keepRecord.deletedAt !== null && keepRecord.deletedAt !== undefined) {
    return refuse(
      DUPLICATE_REFUSAL.OTHER_DELETED,
      "The record you meant to keep has been deleted since. Removing this one too would leave the household with no record."
    );
  }
  if (hasOpenConflict) {
    return refuse(
      DUPLICATE_REFUSAL.OPEN_CONFLICT,
      "This record has an open conflict. Resolve it first, then decide about the duplicate."
    );
  }
  if (removeRecord.version !== input.version || keepRecord.version !== input.otherVersion) {
    return refuse(
      DUPLICATE_REFUSAL.STALE_VERSION,
      "One of these records changed after you opened them. Look at them again before deciding."
    );
  }

  return {
    value: {
      remove: removeRecord,
      keep: keepRecord,
      version: removeRecord.version + 1,
    },
  };
}
