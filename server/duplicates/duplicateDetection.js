import crypto from "node:crypto";
import { definitionKey } from "../forms/formRules.js";
import { boundingBox, hasMatchKeys, matchKeysFor, rankMatches } from "./matchRules.js";
import { MAX_CANDIDATES_PER_KEY, pairKey, planFlags } from "./duplicateRules.js";

// Finding possible duplicate households after a write, on the server.
//
// DUPLICATE DETECTION NEVER CHANGES A PUSH VERDICT. Every caller runs this
// after its transaction has committed and after its response has been sent:
// the push route once the device has its results, the conflict and duplicate
// routes once the supervisor has theirs. Nothing here is in a transaction with
// the write, nothing here can roll it back, and a failure is logged and
// forgotten — the next write to either household looks again.
//
// What it does, per written record:
//
//   1. Reads the record's keys through its own form version's match fields
//      (matchRules.matchKeysFor) and stores them in record_match_keys, so no
//      later search reads a payload.
//   2. Finds candidates by index: the same phone number, and anything inside
//      a small box around its location. Never a scan of payload JSON, and
//      never more than MAX_CANDIDATES_PER_KEY per lookup.
//   3. Scores them (matchRules.rankMatches) and writes a duplicate_flags row
//      for each likely pair that has never been flagged, in either direction
//      (duplicateRules.planFlags).
//
// A write with no keys, or a deletion, clears the record's keys so it is never
// offered as a candidate again; its existing flags stay, and the queue hides
// any flag whose records are not both live.

/** A definition row's match fields as { name, phone, location }. */
export function matchFieldsOf(definition) {
  if (!definition) return null;
  return {
    name: definition.matchNameField ?? null,
    phone: definition.matchPhoneField ?? null,
    location: definition.matchLocationField ?? null,
  };
}

function hasAnyMatchField(fields) {
  return Boolean(fields && (fields.name || fields.phone || fields.location));
}

async function definitionFor(conn, write, definitions) {
  const key = definitionKey(write.formType, write.formVersion);
  if (definitions.has(key)) return definitions.get(key);
  const [[row]] = await conn.query(
    `SELECT form_type AS formType, version,
            match_name_field     AS matchNameField,
            match_phone_field    AS matchPhoneField,
            match_location_field AS matchLocationField
       FROM form_definitions
      WHERE organization_id = ? AND form_type = ? AND version = ?`,
    [write.organizationId, write.formType, write.formVersion]
  );
  definitions.set(key, row ?? null);
  return row ?? null;
}

/**
 * Stores a record's keys, unless a later version's are already stored.
 *
 * Detection runs after the write's transaction, so two writes of one record
 * can reach here out of order. record_version is the guard: every column
 * keeps its stored value when the stored version is newer, and
 * record_version is assigned LAST because MySQL evaluates ON DUPLICATE KEY
 * UPDATE assignments left to right — the conditions above it must see the
 * stored version, not the one being written.
 */
async function storeKeys(conn, write, keys, live) {
  await conn.query(
    `INSERT INTO record_match_keys
       (record_id, organization_id, area_id, record_version, live,
        name_norm, phone_norm, lat, lng)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) AS incoming
     ON DUPLICATE KEY UPDATE
       live       = IF(incoming.record_version >= record_match_keys.record_version, incoming.live,       record_match_keys.live),
       name_norm  = IF(incoming.record_version >= record_match_keys.record_version, incoming.name_norm,  record_match_keys.name_norm),
       phone_norm = IF(incoming.record_version >= record_match_keys.record_version, incoming.phone_norm, record_match_keys.phone_norm),
       lat        = IF(incoming.record_version >= record_match_keys.record_version, incoming.lat,        record_match_keys.lat),
       lng        = IF(incoming.record_version >= record_match_keys.record_version, incoming.lng,        record_match_keys.lng),
       record_version = GREATEST(record_match_keys.record_version, incoming.record_version)`,
    [
      write.id,
      write.organizationId,
      write.areaId ?? null,
      write.version,
      live ? 1 : 0,
      keys.nameNorm,
      keys.phoneNorm,
      keys.lat,
      keys.lng,
    ]
  );
}

/**
 * The record no longer has keys to match on: it was deleted, or its new form
 * version marks no match fields. Only an existing row is touched; a record
 * that never had keys gets no row.
 */
async function clearKeys(conn, write) {
  await conn.query(
    `UPDATE record_match_keys
        SET live = 0, name_norm = NULL, phone_norm = NULL, lat = NULL, lng = NULL,
            record_version = ?
      WHERE record_id = ? AND record_version <= ?`,
    [write.version, write.id, write.version]
  );
}

// Candidates are read with the record row they describe, so a deletion whose
// keys were not cleared (its detection failed) still never becomes a
// candidate.
const CANDIDATE_COLUMNS = `
  k.record_id  AS id,
  k.name_norm  AS nameNorm,
  k.phone_norm AS phoneNorm,
  k.lat,
  k.lng`;

const CANDIDATE_FROM = `
    FROM record_match_keys k
    JOIN records r ON r.id = k.record_id
   WHERE k.organization_id = ?
     AND k.live = 1
     AND r.deleted_at IS NULL
     AND k.record_id <> ?`;

async function findCandidates(conn, write, keys) {
  const found = new Map();
  const take = (rows) => {
    for (const row of rows) {
      found.set(row.id, {
        id: row.id,
        keys: { nameNorm: row.nameNorm, phoneNorm: row.phoneNorm, lat: row.lat, lng: row.lng },
      });
    }
  };

  if (keys.phoneNorm) {
    const [rows] = await conn.query(
      `SELECT ${CANDIDATE_COLUMNS} ${CANDIDATE_FROM}
         AND k.phone_norm = ?
       LIMIT ?`,
      [write.organizationId, write.id, keys.phoneNorm, MAX_CANDIDATES_PER_KEY]
    );
    take(rows);
  }

  // A name is only ever a reason together with a location, so the location
  // index is how name candidates are found; see matchRules.scoreMatch.
  if (keys.lat !== null && keys.lng !== null) {
    const box = boundingBox({ lat: keys.lat, lng: keys.lng });
    const [rows] = await conn.query(
      `SELECT ${CANDIDATE_COLUMNS} ${CANDIDATE_FROM}
         AND k.lat BETWEEN ? AND ?
         AND k.lng BETWEEN ? AND ?
       LIMIT ?`,
      [
        write.organizationId,
        write.id,
        box.minLat,
        box.maxLat,
        box.minLng,
        box.maxLng,
        MAX_CANDIDATES_PER_KEY,
      ]
    );
    take(rows);
  }

  return [...found.values()];
}

async function existingPairs(conn, recordId) {
  const [rows] = await conn.query(
    `SELECT record_id AS recordId, candidate_id AS candidateId
       FROM duplicate_flags WHERE record_id = ?
     UNION ALL
     SELECT record_id AS recordId, candidate_id AS candidateId
       FROM duplicate_flags WHERE candidate_id = ?`,
    [recordId, recordId]
  );
  return new Set(rows.map((row) => pairKey(row.recordId, row.candidateId)));
}

async function detectOne(conn, write, definitions) {
  const definition = await definitionFor(conn, write, definitions);
  const fields = matchFieldsOf(definition);
  const keys = write.deleted ? null : matchKeysFor(fields, write.payload);

  if (!keys || !hasMatchKeys(keys)) {
    // A first version captured under a form with no match fields has never
    // had keys, so there is nothing to clear. That is every record of a
    // form nobody marked, which is most pushes.
    if (write.version > 1 || hasAnyMatchField(fields)) await clearKeys(conn, write);
    return { flagged: 0 };
  }

  await storeKeys(conn, write, keys, true);

  const candidates = await findCandidates(conn, write, keys);
  if (candidates.length === 0) return { flagged: 0 };

  const matches = rankMatches(keys, candidates);
  if (matches.length === 0) return { flagged: 0 };

  const flags = planFlags({
    recordId: write.id,
    matches,
    existingPairs: await existingPairs(conn, write.id),
  });

  for (const flag of flags) {
    // The no-op ON DUPLICATE KEY UPDATE is the backstop for two writes racing
    // to flag one pair: the unique key on (pair_low, pair_high) keeps the
    // first, and the second changes nothing.
    await conn.query(
      `INSERT INTO duplicate_flags
         (id, organization_id, record_id, candidate_id, score, reasons)
       VALUES (?, ?, ?, ?, ?, CAST(? AS JSON))
       ON DUPLICATE KEY UPDATE id = id`,
      [
        crypto.randomUUID(),
        write.organizationId,
        flag.recordId,
        flag.candidateId,
        flag.score,
        JSON.stringify(flag.reasons),
      ]
    );
  }
  return { flagged: flags.length };
}

/**
 * Keys and flags for records just written. Never throws: each record's
 * failure is logged and the rest go on.
 *
 * @param {object} conn  a connection with no transaction open
 * @param {Array<{ id, organizationId, areaId, formType, formVersion, version,
 *                 deleted, payload }>} writes  committed writes
 * @param {Map} [definitions]  definitionKey -> definition row with match
 *        fields, as the push route already loaded them; missing ones are read
 */
export async function detectAfterWrites(conn, writes, definitions = new Map()) {
  let flagged = 0;
  for (const write of writes) {
    try {
      const result = await detectOne(conn, write, definitions);
      flagged += result.flagged;
    } catch (error) {
      console.error(`[duplicates] detection for record ${write.id} failed`, error);
    }
  }
  return { flagged };
}
