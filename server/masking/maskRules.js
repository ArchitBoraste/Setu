// What a sensitive answer looks like to someone who has not asked to see it.
//
// Pure, with no imports, and copied VERBATIM to client/src/masking/maskRules.js
// (client/test/maskRulesParity.test.js holds the two to the same answers). The
// server masks what its supervisor and admin APIs send; the phone masks what a
// worker's screen shows until they tap to reveal. One set of rules, so a
// supervisor and a worker looking at the same household see the same "•••3210".
//
// THE SERVER IS THE BOUNDARY, NOT THE PHONE. A field worker's phone holds the
// full answers offline, because the worker needs them at the household; its
// masking only keeps them off the screen of whoever is looking over the
// worker's shoulder. The supervisor and admin APIs mask before anything leaves
// the server, and a value is unmasked only by POST /api/records/:id/reveal,
// which writes sensitive_access_log first.
//
// WHICH FIELDS. An admin marks a field "sensitive" in the form builder, and it
// is published with the version. A KEY is sensitive if any published version
// of the form type marks it, so records captured before the field was marked
// are masked too; publishing refuses to clear the flag again (see
// checkKeyStability in server/forms/formRules.js), the same way a key keeps its
// type for ever.
//
// HOW EACH KIND IS MASKED
//
//   phone     the field the form marks as the household phone (duplicate
//             detection's phone): the last four digits, "•••3210". Digits of
//             any script count, so a Devanagari number keeps its own last four.
//             Four digits or fewer: nothing shown.
//   text      the first character, "S•••". A single character: nothing shown.
//   number    "•••".
//   date      the year only, "2026-••-••".
//   location  rounded to two decimals, about a kilometre: "≈ 18.52, 73.86".
//   choice    select and yes/no: "•••". Which of a short list was picked is
//             the whole answer, so no part of it can be shown.
//   photo     how many, never which: "2 photos •••". The answer is a list of
//             attachment ids, and an id is a way to ask for the image, so the
//             ids go too. The image itself is refused to supervisors and
//             admins until revealed (server/attachments/attachmentRules.js).
//
// An unanswered field stays null: "nobody answered" is not sensitive, and
// masking it would make an empty answer look like a hidden one.

export const MASK = "•••";

// Added to an export column's header when its cells are masked.
export const MASKED_HEADER_SUFFIX = " (masked)";

export const MASK_KIND = Object.freeze({
  PHONE: "phone",
  TEXT: "text",
  NUMBER: "number",
  DATE: "date",
  LOCATION: "location",
  CHOICE: "choice",
  PHOTO: "photo",
});

const KIND_BY_TYPE = Object.freeze({
  text: MASK_KIND.TEXT,
  number: MASK_KIND.NUMBER,
  date: MASK_KIND.DATE,
  location: MASK_KIND.LOCATION,
  select: MASK_KIND.CHOICE,
  yesno: MASK_KIND.CHOICE,
  photo: MASK_KIND.PHOTO,
});

/** "1 photo •••", "3 photos •••": a photo answer's mask. */
export function photoMask(count) {
  return `${count} photo${count === 1 ? "" : "s"} ${MASK}`;
}

// Why a reveal or a sensitive export was asked for. Code points, trimmed.
export const ACCESS_REASON = Object.freeze({ min: 3, max: 200 });

const DATE_RE = /^(\d{4})-\d{2}-\d{2}$/;
const DIGIT_RE = /\p{Nd}/u;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * How a field is masked, from its definition. `phoneKeys` is every key any
 * version of the form marks as the household phone. A type this module does not
 * know is masked whole: failing closed is the only safe direction here.
 */
export function maskKindOf(field, phoneKeys) {
  if (!isPlainObject(field)) return MASK_KIND.CHOICE;
  if (phoneKeys?.has(field.key) && (field.type === "text" || field.type === "number")) {
    return MASK_KIND.PHONE;
  }
  return KIND_BY_TYPE[field.type] ?? MASK_KIND.CHOICE;
}

/**
 * The sensitive fields of every form type: Map(formType -> Map(key -> kind)).
 *
 * @param {Array<{ formType, version, fields, matchFields? , matchPhoneField? }>}
 *        definitions  published versions, any order, any number of form types.
 *        The phone role is read from matchFields.phone (the API's shape) or
 *        matchPhoneField (a database row's).
 *
 * Maps, not objects: a key such as "constructor" passes the key rule, and an
 * object lookup would find something on its prototype.
 */
export function sensitiveFieldsByForm(definitions) {
  const marked = new Map(); // formType -> Map(key -> field)
  const phones = new Map(); // formType -> Set(key)

  const ordered = [...(definitions ?? [])]
    .filter((def) => isPlainObject(def) && typeof def.formType === "string")
    .sort((a, b) => (a.version ?? 0) - (b.version ?? 0));

  for (const def of ordered) {
    const phoneKey = def.matchFields?.phone ?? def.matchPhoneField ?? null;
    if (typeof phoneKey === "string") {
      if (!phones.has(def.formType)) phones.set(def.formType, new Set());
      phones.get(def.formType).add(phoneKey);
    }
    for (const field of Array.isArray(def.fields) ? def.fields : []) {
      if (!isPlainObject(field) || field.sensitive !== true || typeof field.key !== "string") continue;
      if (!marked.has(def.formType)) marked.set(def.formType, new Map());
      // The latest version that marks it wins; a key keeps its type across
      // versions, so the kind is the same either way unless the phone role
      // moved, which the phone set below already covers.
      marked.get(def.formType).set(field.key, field);
    }
  }

  const byForm = new Map();
  for (const [formType, fields] of marked) {
    const kinds = new Map();
    for (const [key, field] of fields) kinds.set(key, maskKindOf(field, phones.get(formType)));
    byForm.set(formType, kinds);
  }
  return byForm;
}

/** One form type's sensitive fields, an empty Map when it has none. */
export function sensitiveFieldsOf(byForm, formType) {
  return byForm?.get(formType) ?? new Map();
}

/** A coordinate to two decimal places, about 1.1 km of latitude. */
export function roundCoordinate(value) {
  return Math.round(value * 100) / 100;
}

/**
 * One answer, masked. null and undefined stay null. Anything of a shape its
 * kind does not expect is masked whole rather than passed through.
 */
export function maskValue(kind, value) {
  if (value === null || value === undefined) return null;

  switch (kind) {
    case MASK_KIND.PHONE: {
      const digits = [...String(value)].filter((ch) => DIGIT_RE.test(ch));
      return digits.length > 4 ? `${MASK}${digits.slice(-4).join("")}` : MASK;
    }
    case MASK_KIND.TEXT: {
      if (typeof value !== "string") return MASK;
      const chars = [...value.trim()];
      return chars.length > 1 ? `${chars[0]}${MASK}` : MASK;
    }
    case MASK_KIND.DATE: {
      const match = typeof value === "string" ? DATE_RE.exec(value) : null;
      return match ? `${match[1]}-••-••` : MASK;
    }
    case MASK_KIND.LOCATION: {
      if (!isPlainObject(value)) return MASK;
      const { lat, lng } = value;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return MASK;
      return `≈ ${roundCoordinate(lat).toFixed(2)}, ${roundCoordinate(lng).toFixed(2)}`;
    }
    case MASK_KIND.PHOTO:
      return Array.isArray(value) && value.length > 0 ? photoMask(value.length) : MASK;
    default:
      // number, choice, and any kind this module does not know.
      return MASK;
  }
}

// The exact shapes maskValue produces, by kind. Anchored, so an answer that
// merely contains a bullet is not taken for a mask.
const MASK_SHAPES = Object.freeze({
  [MASK_KIND.PHONE]: /^•••\p{Nd}{4}$/u,
  [MASK_KIND.TEXT]: /^[^]•••$/u,
  [MASK_KIND.DATE]: /^\d{4}-••-••$/,
  [MASK_KIND.LOCATION]: /^≈ -?\d+\.\d{2}, -?\d+\.\d{2}$/,
  [MASK_KIND.PHOTO]: /^[1-9]\d* photos? •••$/,
});

/**
 * Whether a value is what maskValue would have written for this kind: the
 * bare MASK, or that kind's own partial mask ("•••3210", "S•••", "2026-••-••",
 * "≈ 18.52, 73.86"). A supervisor's phone holds masks where answers were, and
 * its pushes carry them back; this is how the server knows a key was left as
 * it was rather than answered with a string of bullets.
 */
export function isMaskedValue(kind, value) {
  if (typeof value !== "string") return false;
  if (value === MASK) return true;
  const shape = MASK_SHAPES[kind];
  return shape ? shape.test(value) : false;
}

/**
 * One part of a location answer as an export cell: latitude and longitude
 * rounded like maskValue rounds them, accuracy left out (it says how good the
 * exact fix was, which is beside the point once the fix is a kilometre wide).
 */
export function maskLocationPart(part, value) {
  if (!isPlainObject(value)) return null;
  if (part === "lat" || part === "lng") {
    return Number.isFinite(value[part]) ? roundCoordinate(value[part]) : null;
  }
  return null;
}

/**
 * A payload with its sensitive answers masked, and which keys were.
 *
 * @param {object} payload    the answers, as stored
 * @param {Map}    sensitive  key -> kind, from sensitiveFieldsOf
 * @returns {{ payload: object, maskedFields: string[] }}  a copy; the input is
 *          never changed. maskedFields lists the keys whose answer was hidden,
 *          in the payload's own order, so a screen can offer to reveal them.
 */
export function maskPayload(payload, sensitive) {
  if (!isPlainObject(payload) || !sensitive || sensitive.size === 0) {
    return { payload, maskedFields: [] };
  }
  const masked = {};
  const maskedFields = [];
  for (const [key, value] of Object.entries(payload)) {
    if (sensitive.has(key) && value !== null && value !== undefined) {
      // A mask is kept as it is: masking "•••3210" again would give "•••",
      // and a supervisor's phone holds masks where answers were.
      const kind = sensitive.get(key);
      masked[key] = isMaskedValue(kind, value) ? value : maskValue(kind, value);
      maskedFields.push(key);
    } else {
      masked[key] = value;
    }
  }
  return { payload: masked, maskedFields };
}

/**
 * Why a reason for seeing sensitive data is not acceptable, or null. Trimmed,
 * then counted in code points, so a Devanagari reason is held to the same
 * length as an English one.
 */
export function checkAccessReason(reason) {
  if (typeof reason !== "string") return "A reason is required.";
  const length = [...reason.trim()].length;
  if (length < ACCESS_REASON.min) {
    return `Give a reason of at least ${ACCESS_REASON.min} characters.`;
  }
  if (length > ACCESS_REASON.max) {
    return `The reason must be at most ${ACCESS_REASON.max} characters.`;
  }
  return null;
}
