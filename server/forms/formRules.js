// What a form definition may say, and whether a payload answers one.
//
// Pure functions over plain objects, like sync/pushRules.js and
// admin/adminRules.js: no Express, no MySQL. A wrong answer here does not throw
// — it refuses a household visit that should have been kept, or keeps one that
// the next reader cannot interpret — so every rule is tested with literals.
//
// A DEFINITION is { title, fields, followUpField, matchFields, consent },
// where each field is
//
//   { key, label, type, required, sensitive?, ...type-specific }
//
// sensitive (any type) marks an answer the supervisor and admin APIs mask
// until someone reveals it with a reason (server/masking/maskRules.js). Once a
// key is sensitive in a published version it stays sensitive: see
// checkKeyStability.
//
//   text      maxLength (optional, at most MAX_STRING_LENGTH), multiline (a
//             display hint: a textarea instead of a one-line input)
//   number    min, max (optional), integer (optional)
//   date      nothing more; the answer is a calendar date "YYYY-MM-DD"
//   select    options: the strings a worker chooses between; the answer is one
//   yesno     nothing more; the answer is true or false
//   location  nothing more; the answer is { lat, lng, accuracyM, capturedAt }
//             from the phone's GPS — see checkLocation below
//   photo     maxCount (1 to MAX_PHOTOS_PER_FIELD, default 1); the answer is
//             an array of attachment ids, one per photo, never the image. The
//             bytes are uploaded apart from the record (routes/attachments.js)
//             and a push naming an id the server does not hold complete is
//             refused retryably (attachments/attachmentRules.js).
//
// followUpField is the key of ONE date field whose answer is when the
// household should next be visited, or null. Phones list records by it
// ("Visits due"); the server only checks that it names a date field of the
// same version. A single key rather than a flag on each field, so "at most one"
// is a fact of the shape instead of a rule someone has to remember to check.
//
// matchFields is { name, phone, location }: which field duplicate detection
// reads as the household's name (a text field), its phone number (text or
// number) and its location (a location field), each a key or null. One key
// per role for the same reason as followUpField, and no field in two roles.
// See server/duplicates/matchRules.js.
//
// consent is { required, statement }: whether a worker reads the statement to
// the household and records their agreement before a NEW record on this
// version is saved. See server/consent/consentRules.js.
//
// An unanswered field is null, or absent, for every type. "Nobody answered"
// and "answered zero / no" are different facts about a household.
//
// WHY A PAYLOAD IS CHECKED AGAINST THE VERSION IT CLAIMS, STRICTLY
//
// Before definitions existed the server accepted unknown form versions and
// unknown keys, because a phone could be ahead of the server and its answers
// were real data. That is no longer possible: a phone can only capture against
// a version the server published and sent it, and a published version never
// changes. So anything a payload says that its own version does not declare is
// not "a newer form" — it is a bug or a hand-made request, and the time to say
// so is at the push, while the worker still has the record in front of them.
//
// And checking each record against ITS version is what lets the form change at
// all. A select option dropped in version 3 does not invalidate the answers
// captured under version 2, because those are read against version 2.

import { Buffer } from "node:buffer";
import { checkConsentSettings } from "../consent/consentRules.js";

export const FIELD_TYPES = Object.freeze(["text", "number", "date", "select", "yesno", "location", "photo"]);

// How many photos one photo question may ask for. Small on purpose: each is
// up to ~400 KB a worker uploads over a field connection, and every phone in
// the area may later fetch it.
export const MAX_PHOTOS_PER_FIELD = 5;

// An attachment id: a UUID in its canonical lower-case spelling, the one the
// phone mints. One spelling only, so the same photo is the same id in every
// comparison (the reference check, the merge check, a retry's payload).
export const ATTACHMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------
// Limits. The byte limits are the ones push has always enforced; they moved
// here with the payload check and are re-exported from sync/pushRules.js.
// ---------------------------------------------------------------------------

// Real UTF-8 bytes of the payload's JSON text — what the JSON column stores —
// not JavaScript string length. A Devanagari character is one UTF-16 unit and
// three UTF-8 bytes. Sized so a 65,536-character Devanagari payload fits.
export const MAX_PAYLOAD_UTF8_BYTES = 256 * 1024;
export const MAX_PAYLOAD_FIELDS = 200;
// UTF-16 units, the same unit an <input maxLength> counts, so a limit the
// browser enforced at capture is the limit checked here.
export const MAX_STRING_LENGTH = 10_000;

export const MAX_TITLE_LENGTH = 200; // form_definitions.title VARCHAR(200)
export const MAX_LABEL_LENGTH = 200;
export const MAX_OPTIONS = 100;
export const MAX_OPTION_LENGTH = 200;

// The same narrow shape records.form_type has always been held to.
export const FORM_TYPE_RE = /^[a-z0-9_]{1,64}$/;

// A key is stored inside every answer, for ever, so it is a plain identifier:
// a letter first, then letters, digits or underscores. camelCase is allowed
// because version 1's keys are camelCase. Starting with a letter also keeps
// "__proto__" and friends out.
export const FIELD_KEY_RE = /^[a-z][A-Za-z0-9_]{0,63}$/;

// A location answer has exactly these properties. client/src/forms/location.js
// holds the same list and bounds, and a client test holds it to these.
export const LOCATION_KEYS = Object.freeze(["lat", "lng", "accuracyM", "capturedAt"]);

// A bound on the radius a phone reports, in metres, to refuse garbage rather
// than to judge a fix. A real GPS fix is metres to hundreds of metres; a
// cell-tower or Wi-Fi guess can be a few kilometres. Beyond 100 km the answer
// says nothing about which household this was, and no position source a phone
// has produces it — but a hand-made request, or a unit bug (centimetres, say),
// would. The phone applies the same bound, so the worker hears it at capture.
export const MAX_LOCATION_ACCURACY_M = 100_000;

export const PAYLOAD_ERROR = {
  INVALID: "invalid_payload",
  TOO_LARGE: "too_large",
};

export const DEFINITION_ERROR = "invalid_definition";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Exactly what Date.prototype.toISOString() writes, which is how a phone
// produces capturedAt. One spelling only — no offsets, no missing milliseconds
// — so two copies of the same instant are the same text in every comparison.
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Which properties each type may carry beyond key, label, type and required.
const TYPE_PROPS = {
  text: ["maxLength", "multiline"],
  number: ["min", "max", "integer"],
  date: [],
  select: ["options"],
  yesno: [],
  location: [],
  photo: ["maxCount"],
};

const COMMON_PROPS = ["key", "label", "type", "required", "sensitive"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The key a loaded definition is filed under: one form type, one version. */
export function definitionKey(formType, version) {
  return `${formType}#${version}`;
}

// Keys and options come off the wire in a push; quoting one in a message that
// goes back to the device and into a log should not echo ten thousand bytes.
function quote(text) {
  return JSON.stringify(String(text).slice(0, 64));
}

// Code points, which is what VARCHAR(n) counts under utf8mb4.
function codePoints(text) {
  return [...text].length;
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

/**
 * One field, checked and normalised. Returns { value } or { errors }, where
 * each error is { prop, message } — the caller adds the field's position.
 *
 * Normalised means: label and options trimmed, required a real boolean, and
 * optional properties present only when they say something. Properties that do
 * not belong to the field's type are refused rather than dropped, so a builder
 * bug that sets a minimum on a text field is a message, not a silent loss.
 */
function checkField(field) {
  const errors = [];
  const fail = (prop, message) => errors.push({ prop, message });

  if (!isPlainObject(field)) {
    return { errors: [{ prop: null, message: "Each field must be an object." }] };
  }

  const { key, label, type, required, sensitive } = field;

  if (typeof key !== "string" || !FIELD_KEY_RE.test(key)) {
    fail(
      "key",
      "Key must start with a lowercase letter and use only letters, digits and _ (at most 64)."
    );
  }

  const cleanLabel = typeof label === "string" ? label.trim() : "";
  if (cleanLabel === "") fail("label", "Label is required.");
  else if (codePoints(cleanLabel) > MAX_LABEL_LENGTH) {
    fail("label", `Label must be at most ${MAX_LABEL_LENGTH} characters.`);
  }

  if (!FIELD_TYPES.includes(type)) {
    fail("type", `Type must be one of ${FIELD_TYPES.join(", ")}.`);
    // Nothing type-specific can be judged without a type.
    return { errors };
  }

  if (required !== undefined && typeof required !== "boolean") {
    fail("required", "Required must be true or false.");
  }
  if (sensitive !== undefined && sensitive !== null && typeof sensitive !== "boolean") {
    fail("sensitive", "Sensitive must be true or false.");
  }

  const allowed = new Set([...COMMON_PROPS, ...TYPE_PROPS[type]]);
  for (const prop of Object.keys(field)) {
    // null is how a builder says "not set", so it is tolerated anywhere.
    if (!allowed.has(prop) && field[prop] !== null && field[prop] !== undefined) {
      fail(prop, `"${prop}" does not apply to a ${type} field.`);
    }
  }

  const value = { key, label: cleanLabel, type, required: required === true };
  // Present only when it says something, like multiline: a field stored
  // before masking existed and one left unticked read the same.
  if (sensitive === true) value.sensitive = true;
  const isSet = (v) => v !== null && v !== undefined;

  if (type === "text") {
    if (isSet(field.maxLength)) {
      if (
        !Number.isInteger(field.maxLength) ||
        field.maxLength < 1 ||
        field.maxLength > MAX_STRING_LENGTH
      ) {
        fail("maxLength", `Maximum length must be a whole number from 1 to ${MAX_STRING_LENGTH}.`);
      } else {
        value.maxLength = field.maxLength;
      }
    }
    if (isSet(field.multiline)) {
      if (typeof field.multiline !== "boolean") {
        fail("multiline", "Multiline must be true or false.");
      } else if (field.multiline) {
        value.multiline = true;
      }
    }
  }

  if (type === "number") {
    for (const bound of ["min", "max"]) {
      if (!isSet(field[bound])) continue;
      if (typeof field[bound] !== "number" || !Number.isFinite(field[bound])) {
        fail(bound, `${bound === "min" ? "Minimum" : "Maximum"} must be a number.`);
      } else {
        value[bound] = field[bound];
      }
    }
    if (value.min !== undefined && value.max !== undefined && value.min > value.max) {
      fail("max", "Maximum must not be less than the minimum.");
    }
    if (isSet(field.integer)) {
      if (typeof field.integer !== "boolean") {
        fail("integer", "Whole numbers only must be true or false.");
      } else if (field.integer) {
        value.integer = true;
      }
    }
  }

  if (type === "select") {
    if (!Array.isArray(field.options) || field.options.length === 0) {
      fail("options", "A choice field needs at least one option.");
    } else if (field.options.length > MAX_OPTIONS) {
      fail("options", `A choice field may have at most ${MAX_OPTIONS} options.`);
    } else {
      const options = [];
      for (const option of field.options) {
        const text = typeof option === "string" ? option.trim() : "";
        if (text === "") {
          fail("options", "Options must not be empty.");
          break;
        }
        if (codePoints(text) > MAX_OPTION_LENGTH) {
          fail("options", `Each option must be at most ${MAX_OPTION_LENGTH} characters.`);
          break;
        }
        // The answer IS the option text, so two equal options would be two
        // buttons that store the same thing.
        if (options.includes(text)) {
          fail("options", `Option ${quote(text)} is listed twice.`);
          break;
        }
        options.push(text);
      }
      value.options = options;
    }
  }

  if (type === "photo") {
    // Always stored, default 1, so every reader of a published version sees
    // the limit it was published with rather than guessing a default.
    if (isSet(field.maxCount)) {
      if (!Number.isInteger(field.maxCount) || field.maxCount < 1 || field.maxCount > MAX_PHOTOS_PER_FIELD) {
        fail("maxCount", `Photos allowed must be a whole number from 1 to ${MAX_PHOTOS_PER_FIELD}.`);
      } else {
        value.maxCount = field.maxCount;
      }
    } else {
      value.maxCount = 1;
    }
  }

  return errors.length > 0 ? { errors } : { value };
}

/**
 * Which field, if any, is the follow-up date. Returns { value: key | null } or
 * { errors } in validateDefinition's shape. Judged against the fields as SENT,
 * so the error lands on the card that is the wrong type, and a key that names
 * no field at all is said at the top of the form.
 */
function checkFollowUpField(followUpField, fields) {
  if (followUpField === null || followUpField === undefined) return { value: null };
  const fail = (index, key, message) => ({
    errors: [{ index, key, prop: "followUpField", message }],
  });

  if (typeof followUpField !== "string") {
    return fail(null, null, "The follow-up date must be chosen by its field's key.");
  }
  const index = fields.findIndex((field) => isPlainObject(field) && field.key === followUpField);
  if (index === -1) {
    return fail(null, null, `The follow-up date ${quote(followUpField)} is not a question on this form.`);
  }
  // Phones compare it with today's calendar date, which only a date field holds.
  if (fields[index].type !== "date") {
    return fail(index, followUpField, "Only a date question can be the follow-up date.");
  }
  return { value: followUpField };
}

// Which field types may play each duplicate-detection role.
export const MATCH_ROLE_TYPES = Object.freeze({
  name: Object.freeze(["text"]),
  phone: Object.freeze(["text", "number"]),
  location: Object.freeze(["location"]),
});

const MATCH_ROLE_LABELS = { name: "name", phone: "phone number", location: "location" };

/** { name: null, phone: null, location: null }: no field marked. */
export function emptyMatchFields() {
  return { name: null, phone: null, location: null };
}

/**
 * Which fields duplicate detection reads. Returns { value: { name, phone,
 * location } } with absent roles as null, or { errors } in validateDefinition's
 * shape. Absent altogether means none marked, which is every form built before
 * duplicate detection existed.
 */
function checkMatchFields(matchFields, fields) {
  if (matchFields === null || matchFields === undefined) return { value: emptyMatchFields() };
  if (!isPlainObject(matchFields)) {
    return {
      errors: [
        { index: null, key: null, prop: "matchFields", message: "Duplicate check fields must be an object." },
      ],
    };
  }

  const errors = [];
  for (const role of Object.keys(matchFields)) {
    if (!Object.hasOwn(MATCH_ROLE_TYPES, role)) {
      errors.push({
        index: null,
        key: null,
        prop: "matchFields",
        message: `${quote(role)} is not a duplicate check role. The roles are name, phone and location.`,
      });
    }
  }

  const value = emptyMatchFields();
  const roleOf = new Map(); // field key -> the role it already plays
  for (const role of Object.keys(MATCH_ROLE_TYPES)) {
    const key = matchFields[role];
    if (key === null || key === undefined) continue;
    const prop = `matchFields.${role}`;
    const label = MATCH_ROLE_LABELS[role];

    if (typeof key !== "string") {
      errors.push({ index: null, key: null, prop, message: `The household ${label} must be chosen by its field's key.` });
      continue;
    }
    const index = fields.findIndex((field) => isPlainObject(field) && field.key === key);
    if (index === -1) {
      errors.push({
        index: null,
        key: null,
        prop,
        message: `The household ${label} ${quote(key)} is not a question on this form.`,
      });
      continue;
    }
    const allowed = MATCH_ROLE_TYPES[role];
    if (!allowed.includes(fields[index].type)) {
      errors.push({
        index,
        key,
        prop,
        message: `Only a ${allowed.join(" or ")} question can be the household ${label}.`,
      });
      continue;
    }
    if (roleOf.has(key)) {
      errors.push({
        index,
        key,
        prop,
        message: `This question is already the household ${MATCH_ROLE_LABELS[roleOf.get(key)]}. One question plays one role.`,
      });
      continue;
    }
    roleOf.set(key, role);
    value[role] = key;
  }

  return errors.length > 0 ? { errors } : { value };
}

/**
 * A whole definition: { title, fields, followUpField, matchFields, consent }.
 *
 * Returns { value: { title, fields, followUpField, matchFields, consent } }
 * with everything normalised (followUpField null when none is chosen,
 * matchFields with every role present and null when unmarked, consent as
 * { required, statement|null }), or
 *   { error: { reason, message, errors: [{ index, key, prop, message }] } }
 * listing EVERY problem, not just the first, so the builder can mark each
 * field at once. `index` is the field's position in the array sent (null for
 * the title or the list as a whole), which is how the screen finds the card.
 */
export function validateDefinition(definition) {
  const errors = [];

  if (!isPlainObject(definition)) {
    errors.push({ index: null, key: null, prop: null, message: "A form must be an object." });
    return failDefinition(errors);
  }

  const title = typeof definition.title === "string" ? definition.title.trim() : "";
  if (title === "") {
    errors.push({ index: null, key: null, prop: "title", message: "Title is required." });
  } else if (codePoints(title) > MAX_TITLE_LENGTH) {
    errors.push({
      index: null,
      key: null,
      prop: "title",
      message: `Title must be at most ${MAX_TITLE_LENGTH} characters.`,
    });
  }

  const { fields } = definition;
  if (!Array.isArray(fields) || fields.length === 0) {
    errors.push({ index: null, key: null, prop: "fields", message: "A form needs at least one field." });
    return failDefinition(errors);
  }
  if (fields.length > MAX_PAYLOAD_FIELDS) {
    errors.push({
      index: null,
      key: null,
      prop: "fields",
      message: `A form may have at most ${MAX_PAYLOAD_FIELDS} fields.`,
    });
    return failDefinition(errors);
  }

  const clean = [];
  const seen = new Map(); // key -> first index
  fields.forEach((field, index) => {
    const key = isPlainObject(field) && typeof field.key === "string" ? field.key : null;
    const checked = checkField(field);
    if (checked.errors) {
      for (const error of checked.errors) errors.push({ index, key, ...error });
    } else {
      clean.push(checked.value);
    }
    // Reported on the second occurrence, which is the one the admin just added.
    if (key !== null && FIELD_KEY_RE.test(key)) {
      if (seen.has(key)) {
        errors.push({
          index,
          key,
          prop: "key",
          message: `Key ${quote(key)} is already used by field ${seen.get(key) + 1}.`,
        });
      } else {
        seen.set(key, index);
      }
    }
  });

  const followUp = checkFollowUpField(definition.followUpField, fields);
  if (followUp.errors) errors.push(...followUp.errors);

  const match = checkMatchFields(definition.matchFields, fields);
  if (match.errors) errors.push(...match.errors);

  const consent = checkConsentSettings(definition.consent);
  if (consent.errors) {
    for (const error of consent.errors) errors.push({ index: null, key: null, ...error });
  }

  if (errors.length > 0) return failDefinition(errors);
  return {
    value: {
      title,
      fields: clean,
      followUpField: followUp.value,
      matchFields: match.value,
      consent: consent.value,
    },
  };
}

function failDefinition(errors) {
  return {
    error: {
      reason: DEFINITION_ERROR,
      message:
        errors.length === 1
          ? errors[0].message
          : `This form has ${errors.length} problems. Each is shown next to what it concerns.`,
      errors,
    },
  };
}

/**
 * A key keeps its type for ever, across every version of one form type.
 *
 * Reports are read across versions — "how many households have piped water"
 * reads waterSource from version 1 and version 4 alike — and that only works if
 * waterSource means the same kind of thing in both. A key removed in version 3
 * and brought back in version 5 is the same key, so it is checked against every
 * published version, not just the latest.
 *
 * Options, labels, required and ranges may change: each record is validated
 * against its own version, so old answers stay valid.
 *
 * "Sensitive" may be added in a later version but never taken away. Masking
 * reads a key as sensitive if ANY published version marks it, so the answers
 * captured before it was marked are masked too; a draft that unticked it would
 * be promising to unmask them, which publishing it would not do. Refused here,
 * where the admin sees why, rather than ignored at read time.
 *
 * @param {Array<{version, fields}>} published  every published version
 * @param {Array} fields                         the draft's fields, validated
 * @returns {Array<{index, key, prop, message}>} empty when every key is stable
 */
export function checkKeyStability(published, fields) {
  const errors = [];
  const ordered = [...published].sort((a, b) => a.version - b.version);

  fields.forEach((field, index) => {
    for (const earlier of ordered) {
      const before = earlier.fields.find((f) => f.key === field.key);
      if (before && before.type !== field.type) {
        errors.push({
          index,
          key: field.key,
          prop: "type",
          message:
            `Key ${quote(field.key)} was a ${before.type} field in version ${earlier.version}. ` +
            `A key keeps its type for ever, so give a ${field.type} field a new key.`,
        });
        break;
      }
    }
    const wasSensitive = ordered.find((earlier) =>
      earlier.fields.some((f) => f.key === field.key && f.sensitive === true)
    );
    if (wasSensitive && field.sensitive !== true) {
      errors.push({
        index,
        key: field.key,
        prop: "sensitive",
        message:
          `Key ${quote(field.key)} is sensitive in version ${wasSensitive.version}. ` +
          "A sensitive question stays sensitive, so its answers stay masked in every version.",
      });
    }
  });

  return errors;
}

/** The highest published version, or null when there is none. */
export function latestPublished(published) {
  return published.reduce(
    (latest, def) => (latest === null || def.version > latest.version ? def : latest),
    null
  );
}

/**
 * What publishing a draft writes: the definition as validated, under the next
 * version number. Every rule is re-checked here, under the publish lock, even
 * though a draft is checked when it is saved — the published set it was
 * checked against may have moved since.
 *
 * @param {object} args
 * @param {object} args.draft      { title, fields, followUpField, matchFields, consent }
 * @param {Array}  args.published  every published version of the same form type
 */
export function planPublish({ draft, published }) {
  const checked = validateDefinition(draft);
  if (checked.error) return checked;

  const unstable = checkKeyStability(published, checked.value.fields);
  if (unstable.length > 0) return failDefinition(unstable);

  const latest = latestPublished(published);
  return {
    value: {
      title: checked.value.title,
      fields: checked.value.fields,
      followUpField: checked.value.followUpField,
      matchFields: checked.value.matchFields,
      consent: checked.value.consent,
      version: latest === null ? 1 : latest.version + 1,
    },
  };
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

// new Date() reads a date-only ISO string as UTC midnight, so a real date
// round-trips exactly. The round trip is what refuses an impossible one: V8
// rolls "2026-02-30" forward to 2 March rather than rejecting it.
function isCalendarDate(text) {
  if (!ISO_DATE_RE.test(text)) return false;
  const parsed = new Date(text);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

// The same round trip as a calendar date, for the same reason: the pattern
// alone would let "2026-02-30T10:00:00.000Z" through as 2 March.
function isIsoTimestamp(text) {
  if (!ISO_TIMESTAMP_RE.test(text)) return false;
  const parsed = new Date(text);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === text;
}

const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * Why a location answer is malformed, or null.
 *
 * Exactly four properties, so an answer cannot smuggle anything else into the
 * record under a field's name (an address, a photo) past a check that only
 * looked at the four it knew. capturedAt is the PHONE's clock: it is shown,
 * labelled as device time, and never used to order anything, so it is checked
 * for shape only. A phone whose clock is a year out still found the household.
 *
 * Messages describe the rule, never the value: a coordinate is where somebody
 * lives, and rejections are logged.
 */
function checkLocation(name, value) {
  if (!isPlainObject(value)) return `${name} must be a location (latitude, longitude, accuracy, time)`;
  for (const key of Object.keys(value)) {
    if (!LOCATION_KEYS.includes(key)) {
      return `${name} has ${quote(key)}, which a location does not have`;
    }
  }
  for (const key of LOCATION_KEYS) {
    if (!Object.hasOwn(value, key)) return `${name} is missing ${key}`;
  }

  const { lat, lng, accuracyM, capturedAt } = value;
  if (!isFiniteNumber(lat) || lat < -90 || lat > 90) {
    return `${name} latitude must be a number from -90 to 90`;
  }
  if (!isFiniteNumber(lng) || lng < -180 || lng > 180) {
    return `${name} longitude must be a number from -180 to 180`;
  }
  if (!isFiniteNumber(accuracyM) || accuracyM < 0 || accuracyM > MAX_LOCATION_ACCURACY_M) {
    return `${name} accuracy must be a number of metres from 0 to ${MAX_LOCATION_ACCURACY_M}`;
  }
  if (typeof capturedAt !== "string" || !isIsoTimestamp(capturedAt)) {
    return `${name} capturedAt must be a time written as YYYY-MM-DDTHH:MM:SS.sssZ`;
  }
  return null;
}

/**
 * Why a photo answer is malformed, or null: an array of 1 to maxCount distinct
 * attachment ids. An empty array is refused rather than read as unanswered:
 * "no photo" is null, one spelling only, as for every other type. Whether the
 * ids name photos that were really uploaded is decided at the push, against
 * the attachments table (attachmentsVerdict in attachments/attachmentRules.js).
 */
function checkPhotos(name, field, value) {
  if (!Array.isArray(value)) return `${name} must be a list of photos`;
  if (value.length === 0) return `${name} must hold at least one photo, or be unanswered`;
  const limit = field.maxCount ?? 1;
  if (value.length > limit) return `${name} may hold at most ${limit} photo${limit === 1 ? "" : "s"}`;
  for (const id of value) {
    if (typeof id !== "string" || !ATTACHMENT_ID_RE.test(id)) {
      return `${name} must list photos by their attachment ids`;
    }
  }
  if (new Set(value).size !== value.length) return `${name} lists the same photo twice`;
  return null;
}

/**
 * Every attachment id a payload names, by the photo field naming it:
 * Map(fieldKey -> ids). Only fields the definition declares as photos, and
 * only arrays: anything else has already been refused by validatePayload, or
 * is not a photo (a mask, on a supervisor's phone).
 */
export function attachmentIdsOf(definition, payload) {
  const byField = new Map();
  if (!isPlainObject(payload)) return byField;
  for (const field of definition?.fields ?? []) {
    if (field.type !== "photo") continue;
    const value = payload[field.key];
    if (!Array.isArray(value)) continue;
    const ids = value.filter((id) => typeof id === "string");
    if (ids.length > 0) byField.set(field.key, ids);
  }
  return byField;
}

/** Why one answer does not fit its field, or null. Never quotes the answer. */
function checkAnswer(field, value) {
  const name = `field ${quote(field.key)}`;

  switch (field.type) {
    case "text": {
      if (typeof value !== "string") return `${name} must be text, not a ${typeof value}`;
      const limit = Math.min(field.maxLength ?? MAX_STRING_LENGTH, MAX_STRING_LENGTH);
      if (value.length > limit) return `${name} is longer than ${limit} characters`;
      if (field.required && value.trim() === "") return `${name} is required`;
      return null;
    }
    case "number": {
      if (typeof value !== "number") return `${name} must be a number, not a ${typeof value}`;
      // JSON cannot carry NaN or Infinity, but a non-JSON caller can, and both
      // would land in the column as an invented measurement.
      if (!Number.isFinite(value)) return `${name} must be a finite number`;
      if (field.integer && !Number.isInteger(value)) return `${name} must be a whole number`;
      if (field.min !== undefined && value < field.min) {
        return `${name} must be at least ${field.min}`;
      }
      if (field.max !== undefined && value > field.max) {
        return `${name} must be at most ${field.max}`;
      }
      return null;
    }
    case "date":
      return typeof value === "string" && isCalendarDate(value)
        ? null
        : `${name} must be a date written as YYYY-MM-DD`;
    case "select":
      // Membership is checked against THIS version's options. An answer from a
      // list that has since grown or shrunk is read against the version that
      // offered it, so it is never refused for a later edit to the list.
      return typeof value === "string" && field.options.includes(value)
        ? null
        : `${name} must be one of the options this form version offers`;
    case "yesno":
      return typeof value === "boolean" ? null : `${name} must be yes (true) or no (false)`;
    case "location":
      return checkLocation(name, value);
    case "photo":
      return checkPhotos(name, field, value);
    default:
      return `${name} has a type this server does not know`;
  }
}

/**
 * Do these answers fit this definition?
 *
 * Returns { value: { payload, payloadText } } — payloadText being the exact
 * JSON that is stored — or { error: { reason, message, field? } }.
 *
 * Messages name the field but never quote the value: a rejection is logged
 * and shown on screen, and the value is a real household's data. A problem is
 * a rejection, never a throw: one malformed record is one worker's problem,
 * not a reason to fail the other records in the batch.
 *
 * @param {object} definition  { formType, version, fields }
 * @param {*}      payload
 */
export function validatePayload(definition, payload) {
  const fail = (message, field, reason = PAYLOAD_ERROR.INVALID) => ({
    error: { reason, message, ...(field ? { field } : {}) },
  });

  if (!isPlainObject(payload)) return fail("payload must be an object");

  const keys = Object.keys(payload);
  // Before anything walks the keys, so a body with a million of them costs
  // one comparison.
  if (keys.length > MAX_PAYLOAD_FIELDS) {
    return fail(
      `payload has more than ${MAX_PAYLOAD_FIELDS} fields`,
      null,
      PAYLOAD_ERROR.TOO_LARGE
    );
  }

  // A Map, not an object lookup: a key such as "constructor" must not find
  // something on Object.prototype and pass as declared.
  const fields = new Map(definition.fields.map((field) => [field.key, field]));
  const form = `form ${definition.formType} version ${definition.version}`;

  for (const key of keys) {
    if (!fields.has(key)) return fail(`field ${quote(key)} is not part of ${form}`, key);
  }

  for (const field of definition.fields) {
    const value = Object.hasOwn(payload, field.key) ? payload[field.key] : null;
    if (value === null) {
      if (field.required) return fail(`field ${quote(field.key)} is required`, field.key);
      continue;
    }
    const problem = checkAnswer(field, value);
    if (problem) return fail(problem, field.key);
  }

  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, "utf8") > MAX_PAYLOAD_UTF8_BYTES) {
    return fail(
      `payload is larger than ${MAX_PAYLOAD_UTF8_BYTES} bytes`,
      null,
      PAYLOAD_ERROR.TOO_LARGE
    );
  }

  return { value: { payload, payloadText: text } };
}
