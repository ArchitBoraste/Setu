import { findDefinition, recordTitle } from "../forms/formRules.js";
import { hasMatchKeys, matchKeysFor, rankMatches } from "./matchRules.js";

// "Possible duplicate of K7QM-00042 (Sunita Patil, 30 m away)": the check a
// phone makes, offline, when a worker saves a NEW record.
//
// ADVISORY, NEVER BLOCKING. The worker is asked once, with "Open existing" and
// "Save anyway", and either answer goes ahead; a check that fails for any
// reason lets the save through untouched. A phone sees only the records on
// it, so this catches the commonest case — one worker, or two sharing a
// village, registering a household again — and the server's check after the
// push catches the rest for a supervisor.

// More than three on one prompt is a list nobody reads at a doorstep.
export const MAX_LOCAL_MATCHES = 3;

/**
 * The records on this phone that look like the answers being saved, best
 * first.
 *
 * Each record is read through ITS OWN form version's match fields, exactly as
 * the server does, so a record captured before a field was marked as the
 * household's phone is not matched on it.
 *
 * @param {object} input
 * @param {object} input.payload     the answers about to be saved
 * @param {object} input.definition  the form version they were captured with
 * @param {Array}  input.records     the records this user may see
 *                                   (listRecords); deleted ones are skipped
 * @param {Array}  input.catalog     the form definitions on this phone
 * @returns {Array<{ record, score, strength, reasons, distanceM }>}
 */
export function findLikelyDuplicates({ payload, definition, records, catalog }) {
  const keys = matchKeysFor(definition?.matchFields ?? null, payload);
  if (!hasMatchKeys(keys)) return [];

  const byId = new Map();
  const candidates = [];
  for (const row of records ?? []) {
    if (!row || row.deletedAt !== null) continue;
    const rowDefinition = findDefinition(catalog ?? [], row.formType, row.formVersion);
    const rowKeys = matchKeysFor(rowDefinition?.matchFields ?? null, row.payload);
    if (!hasMatchKeys(rowKeys)) continue;
    byId.set(row.id, row);
    candidates.push({ id: row.id, keys: rowKeys });
  }

  return rankMatches(keys, candidates)
    .slice(0, MAX_LOCAL_MATCHES)
    .map((match) => ({ ...match, record: byId.get(match.id) }));
}

/**
 * The sentence for one match. A record still waiting for its code (an install
 * with no prefix yet) is called by its name alone.
 */
export function describeDuplicate(match, definition) {
  const name = recordTitle(match.record.payload, definition);
  const where =
    match.distanceM === null || match.distanceM === undefined
      ? null
      : `${Math.round(match.distanceM)} m away`;
  const detail = [name, where].filter(Boolean).join(", ");
  const code = match.record.shortCode;
  return code ? `Possible duplicate of ${code} (${detail})` : `Possible duplicate of ${detail}`;
}
