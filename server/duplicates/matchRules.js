// Does this household look like that one?
//
// The pure half of duplicate detection: how a name, a phone number and a
// location are normalised, and how two households' keys are scored. No MySQL,
// no Express, no Dexie — so every threshold is pinned by a test with literals.
//
// TWO COPIES, ONE RULE. client/src/duplicates/matchRules.js is the device's
// copy: a phone checks its own records when a worker saves a new one, offline,
// and must reach the same answer the server reaches later. client/test/
// matchRulesParity.test.js runs both over the same inputs, Devanagari and
// full-width digits included. Change one, change both.
//
// ADVISORY, ALWAYS. A score is a reason for a person to look, never a reason
// to refuse a save or a push. Two families can share a surname and a
// courtyard; one family can have two phones.

// ---------------------------------------------------------------------------
// Every threshold, in one place.
// ---------------------------------------------------------------------------
export const MATCH_RULES = Object.freeze({
  // A location fix less accurate than this is not used for matching at all.
  // Phones indoors or under tin roofs report 100 m and worse, and two houses
  // "within 50 m" of each other by fixes that bad are not evidence of anything.
  MAX_LOCATION_ACCURACY_M: 50,
  // Two locations this close may be the same household.
  NEARBY_M: 50,
  // Jaro-Winkler similarity at or above this counts as "similar names".
  // "sunita patil" / "sunita paatil" is 0.985, and the two spellings of सुनीता
  // (ी and ि) 0.967: typing slips, caught. "ramesh pawar" / "ramesh more" is
  // 0.879: not caught. But "sunita patil" / "savita patil" (0.903) and
  // "sunita patil" / "sunil patil" (0.948) ARE caught when they live within
  // NEARBY_M — two people sharing a surname and most of a first name is as
  // far as a string measure can see, which is why this is only ever a
  // question for a supervisor.
  NAME_SIMILARITY: 0.9,
  // Scores, 0 to 1. A shared phone number is strong evidence on its own; a
  // similar name is evidence only together with being nearby.
  SCORE_PHONE: 0.9,
  SCORE_NAME_NEARBY: 0.7,
  SCORE_BOTH: 1,
  // A pair scoring at least this is a likely duplicate: flagged on the
  // server, shown to the worker on the phone.
  LIKELY_SCORE: 0.6,
  // Ten digits: an Indian mobile number without its country code. Fewer is
  // not a phone number anyone can be matched on.
  PHONE_DIGITS: 10,
  // record_match_keys.name_norm is VARCHAR(100).
  MAX_NAME_LENGTH: 100,
});

export const MATCH_STRENGTH = Object.freeze({
  STRONG: "strong", // same phone
  MEDIUM: "medium", // similar name, nearby
});

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

/**
 * A name as it is compared: NFC, lower case, punctuation and symbols gone,
 * whitespace collapsed. null for anything that leaves nothing.
 *
 * NFC first, so a vowel sign typed as one code point and the same sign typed
 * as two compare equal. Zero-width joiners and non-joiners (\p{Cf}) go too:
 * they change how a Devanagari conjunct is drawn, not which letters it is.
 *
 * NOT transliterated. "सुनीता पाटील" and "Sunita Patil" are the same person
 * and score as strangers. Doing better needs a transliteration table that
 * both copies of this file would have to carry, and Marathi names romanise
 * several ways; it is a known gap, not an oversight.
 */
export function normaliseName(value) {
  if (typeof value !== "string") return null;
  const cleaned = value
    .normalize("NFC")
    .toLowerCase()
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  // Cut by code point, never by UTF-16 unit, or a cut could split a pair.
  const name = Array.from(cleaned).slice(0, MATCH_RULES.MAX_NAME_LENGTH).join("").trim();
  return name === "" ? null : name;
}

// The decimal digits a phone number may be typed in on an Indian keyboard,
// by the code point of their zero. Each block runs zero to nine.
const DIGIT_ZEROS = [
  0x0660, // Arabic-Indic
  0x06f0, // Extended Arabic-Indic (Urdu)
  0x0966, // Devanagari
  0x09e6, // Bengali
  0x0a66, // Gurmukhi
  0x0ae6, // Gujarati
  0x0b66, // Oriya
  0x0be6, // Tamil
  0x0c66, // Telugu
  0x0ce6, // Kannada
  0x0d66, // Malayalam
  0xff10, // full-width
];

function asciiDigit(char) {
  const code = char.codePointAt(0);
  if (code >= 0x30 && code <= 0x39) return char;
  for (const zero of DIGIT_ZEROS) {
    if (code >= zero && code <= zero + 9) return String(code - zero);
  }
  return "";
}

/**
 * A phone number as it is compared: its last ten digits, in ASCII. null if
 * fewer than ten digits remain, or if all ten are one digit (9999999999 is
 * what gets typed when a household has no phone, and is everyone's).
 *
 * "+91 98765-43210", "098765 43210" and "९८७६५४३२१०" are all 9876543210. A
 * number field's answer is a JavaScript number, and is read the same way.
 */
export function normalisePhone(value) {
  let text;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    text = String(value);
  } else if (typeof value === "string") {
    text = value;
  } else {
    return null;
  }
  const digits = Array.from(text, asciiDigit).join("");
  if (digits.length < MATCH_RULES.PHONE_DIGITS) return null;
  const phone = digits.slice(-MATCH_RULES.PHONE_DIGITS);
  if (/^(\d)\1*$/.test(phone)) return null;
  return phone;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * { lat, lng } from a location answer, or null if there is none or its fix
 * was too rough to compare (see MAX_LOCATION_ACCURACY_M).
 */
export function normaliseLocation(value, maxAccuracyM = MATCH_RULES.MAX_LOCATION_ACCURACY_M) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const { lat, lng, accuracyM } = value;
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) return null;
  if (!isFiniteNumber(lng) || lng < -180 || lng > 180) return null;
  if (!isFiniteNumber(accuracyM) || accuracyM < 0 || accuracyM > maxAccuracyM) return null;
  return { lat, lng };
}

/**
 * Which field of a form version is the name, the phone and the location:
 * { name, phone, location }, each a field key or null. Stored on the form
 * definition (form_definitions.match_*_field), chosen by an admin.
 */
export function emptyMatchFields() {
  return { name: null, phone: null, location: null };
}

/**
 * A record's keys, read through ITS OWN form version's match fields.
 *
 * @param {{ name: string|null, phone: string|null, location: string|null }|null} matchFields
 * @param {object} payload
 * @returns {{ nameNorm, phoneNorm, lat, lng }}  each null when absent
 */
export function matchKeysFor(matchFields, payload) {
  const fields = matchFields ?? emptyMatchFields();
  const answers = payload !== null && typeof payload === "object" ? payload : {};
  const location = fields.location ? normaliseLocation(answers[fields.location]) : null;
  return {
    nameNorm: fields.name ? normaliseName(answers[fields.name]) : null,
    phoneNorm: fields.phone ? normalisePhone(answers[fields.phone]) : null,
    lat: location ? location.lat : null,
    lng: location ? location.lng : null,
  };
}

/** Whether keys carry anything a match could be found on. */
export function hasMatchKeys(keys) {
  return Boolean(keys && (keys.nameNorm || keys.phoneNorm || keys.lat !== null));
}

// ---------------------------------------------------------------------------
// Similarity and distance
// ---------------------------------------------------------------------------

/**
 * Jaro-Winkler similarity, 0 to 1, over code points (so a Devanagari letter
 * is one character, not two UTF-16 units).
 */
export function jaroWinkler(a, b) {
  const s = Array.from(a);
  const t = Array.from(b);
  if (s.length === 0 && t.length === 0) return 1;
  if (s.length === 0 || t.length === 0) return 0;

  const window = Math.max(0, Math.floor(Math.max(s.length, t.length) / 2) - 1);
  const sMatched = new Array(s.length).fill(false);
  const tMatched = new Array(t.length).fill(false);

  let matches = 0;
  for (let i = 0; i < s.length; i += 1) {
    const from = Math.max(0, i - window);
    const to = Math.min(t.length - 1, i + window);
    for (let j = from; j <= to; j += 1) {
      if (tMatched[j] || s[i] !== t[j]) continue;
      sMatched[i] = true;
      tMatched[j] = true;
      matches += 1;
      break;
    }
  }
  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (!sMatched[i]) continue;
    while (!tMatched[k]) k += 1;
    if (s[i] !== t[k]) transpositions += 1;
    k += 1;
  }

  const jaro =
    (matches / s.length + matches / t.length + (matches - transpositions / 2) / matches) / 3;

  let prefix = 0;
  while (prefix < 4 && prefix < s.length && prefix < t.length && s[prefix] === t[prefix]) {
    prefix += 1;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

function sortedWords(name) {
  return name.split(" ").sort().join(" ");
}

/**
 * How alike two normalised names are, 0 to 1. The better of the names as
 * typed and the names with their words sorted, because "Patil Sunita" on one
 * phone and "Sunita Patil" on another is the commonest way one name is
 * entered twice.
 */
export function nameSimilarity(a, b) {
  return Math.max(jaroWinkler(a, b), jaroWinkler(sortedWords(a), sortedWords(b)));
}

// The mean radius of the Earth, in metres (IUGG).
const EARTH_RADIUS_M = 6371008.8;
const RADIANS = Math.PI / 180;

/** Great-circle distance between two { lat, lng }, in metres. */
export function haversineM(a, b) {
  const dLat = (b.lat - a.lat) * RADIANS;
  const dLng = (b.lng - a.lng) * RADIANS;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * RADIANS) * Math.cos(b.lat * RADIANS) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * A latitude/longitude box that holds every point within radiusM of a centre,
 * for an index range scan; haversineM then measures what it finds. Slightly
 * generous, never short. Does not wrap the 180th meridian, which no
 * organisation working in India comes near.
 */
export function boundingBox({ lat, lng }, radiusM = MATCH_RULES.NEARBY_M) {
  const dLat = (radiusM / EARTH_RADIUS_M) / RADIANS;
  const cos = Math.max(Math.cos(lat * RADIANS), 1e-6);
  const dLng = dLat / cos;
  return {
    minLat: lat - dLat,
    maxLat: lat + dLat,
    minLng: lng - dLng,
    maxLng: lng + dLng,
  };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

function percent(fraction) {
  return Math.floor(fraction * 100);
}

/**
 * How likely two households are to be one, and why, in words a supervisor
 * reads: "same phone", "name 92% similar, 30 m apart".
 *
 *   same phone                         strong   SCORE_PHONE
 *   similar name AND within NEARBY_M   medium   SCORE_NAME_NEARBY
 *   both                               strong   SCORE_BOTH
 *   anything else                      none     0
 *
 * A similar name alone is not a reason (half a village can share a surname),
 * and nor is being nearby (that is what neighbours are).
 *
 * @param {{ nameNorm, phoneNorm, lat, lng }} a
 * @param {{ nameNorm, phoneNorm, lat, lng }} b
 * @returns {{ score: number, strength: string|null, likely: boolean,
 *             reasons: string[], distanceM: number|null, similarity: number|null }}
 */
export function scoreMatch(a, b) {
  const samePhone = Boolean(a.phoneNorm) && a.phoneNorm === b.phoneNorm;

  const distanceM =
    a.lat !== null && a.lng !== null && b.lat !== null && b.lng !== null
      ? haversineM({ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng })
      : null;
  const similarity = a.nameNorm && b.nameNorm ? nameSimilarity(a.nameNorm, b.nameNorm) : null;
  const nameNearby =
    similarity !== null &&
    similarity >= MATCH_RULES.NAME_SIMILARITY &&
    distanceM !== null &&
    distanceM <= MATCH_RULES.NEARBY_M;

  const reasons = [];
  if (samePhone) reasons.push("same phone");
  if (nameNearby) {
    const name = similarity === 1 ? "same name" : `name ${percent(similarity)}% similar`;
    reasons.push(`${name}, ${Math.round(distanceM)} m apart`);
  }

  let score = 0;
  if (samePhone && nameNearby) score = MATCH_RULES.SCORE_BOTH;
  else if (samePhone) score = MATCH_RULES.SCORE_PHONE;
  else if (nameNearby) score = MATCH_RULES.SCORE_NAME_NEARBY;

  return {
    score,
    strength: samePhone ? MATCH_STRENGTH.STRONG : nameNearby ? MATCH_STRENGTH.MEDIUM : null,
    likely: score >= MATCH_RULES.LIKELY_SCORE,
    reasons,
    distanceM,
    similarity,
  };
}

/**
 * The likely duplicates among candidates, best first: highest score, then
 * nearest, then id so the order is the same on every run.
 *
 * @param {{ nameNorm, phoneNorm, lat, lng }} keys  the household just written
 * @param {Array<{ id: string, keys: object }>} candidates
 * @returns {Array<{ id, score, strength, reasons, distanceM, similarity }>}
 */
export function rankMatches(keys, candidates) {
  const found = [];
  for (const candidate of candidates) {
    const match = scoreMatch(keys, candidate.keys);
    if (match.likely) found.push({ id: candidate.id, ...match });
  }
  return found.sort(
    (x, y) =>
      y.score - x.score ||
      (x.distanceM ?? Infinity) - (y.distanceM ?? Infinity) ||
      (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
  );
}
