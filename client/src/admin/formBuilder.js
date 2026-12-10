// The form builder's working copy of a draft, and the conversions between it
// and what the server stores. Pure, so the shapes are tested without React.
//
// The working copy differs from a definition in three ways:
//
//   uid       every field has one, minted here, so a card keeps its identity
//             (and its error messages) while it is moved, renamed or retyped.
//   strings   numbers and options are held as typed — "", "0", "Piped\nWell" —
//             and converted only when sent, so a half-typed "-" is not lost.
//   fixed     a key some published version already uses. Its key cannot be
//             edited and its type cannot change (the server's key-stability
//             rule); the builder says so instead of letting the admin find out
//             at publish.
//
// And the draft's follow-up date is held as the uid of its card
// (`followUpUid`), not as a key, so it stays on the right question while that
// question's key is still being typed. It becomes a key only when sent. The
// duplicate check fields the same way: `matchUids` is { name, phone,
// location }, each a card's uid or null.
//
// The server is the judge of every rule. Nothing here validates beyond what is
// needed to draw the card.

// Card ids only need to be unique on this page, for as long as it is open.
// A counter, not a UUID: nothing stores them, and the module stays free of
// browser APIs so it can be tested in Node.
let lastUid = 0;
const mintUid = () => `field-${(lastUid += 1)}`;

export const FIELD_TYPE_LABELS = {
  text: "Text",
  number: "Number",
  date: "Date",
  select: "Choice (one of a list)",
  yesno: "Yes / no",
  location: "Location (GPS)",
  photo: "Photo",
};

/**
 * Every key the published versions of a form use, with its type and the
 * latest version that used it. A removed key is still here: it may only come
 * back with the type it had.
 */
export function publishedKeyTypes(definitions, formType) {
  const keys = new Map();
  const published = definitions
    .filter((def) => def.formType === formType && def.status === "published")
    .sort((a, b) => a.version - b.version);
  for (const def of published) {
    for (const field of def.fields) {
      // sensitive sticks: once a published version marks a key, every later
      // version must too (the server's checkKeyStability refuses otherwise),
      // so the builder shows the box ticked and locked.
      const wasSensitive = keys.get(field.key)?.sensitive === true;
      keys.set(field.key, {
        type: field.type,
        version: def.version,
        sensitive: wasSensitive || field.sensitive === true,
      });
    }
  }
  return keys;
}

const asText = (value) => (value === null || value === undefined ? "" : String(value));

export function toEditorField(field, keyTypes, uid = mintUid()) {
  return {
    uid,
    key: field.key ?? "",
    // A key that came with the field was chosen on purpose; only a new field's
    // key follows its label.
    keyTouched: Boolean(field.key),
    fixed: keyTypes.has(field.key),
    label: field.label ?? "",
    type: field.type ?? "text",
    required: field.required === true,
    min: asText(field.min),
    max: asText(field.max),
    integer: field.integer === true,
    options: (field.options ?? []).join("\n"),
    maxLength: asText(field.maxLength),
    multiline: field.multiline === true,
    // Photos allowed for a photo question, 1-5. "1" for a new one, as the
    // server stores a photo field without it.
    maxCount: asText(field.maxCount ?? (field.type === "photo" ? 1 : "")),
    // Masked on every supervisor screen and export unless revealed, logged.
    sensitive: field.sensitive === true || keyTypes.get(field.key)?.sensitive === true,
  };
}

export function newEditorField(uid = mintUid()) {
  return toEditorField({ type: "text", required: false }, new Map(), uid);
}

// Which card types may be each duplicate check role. The same table as
// MATCH_ROLE_TYPES in server/forms/formRules.js, which is the judge.
export const MATCH_ROLES = Object.freeze({
  name: Object.freeze({ label: "Household name", types: Object.freeze(["text"]) }),
  phone: Object.freeze({ label: "Household phone", types: Object.freeze(["text", "number"]) }),
  location: Object.freeze({ label: "Household location", types: Object.freeze(["location"]) }),
});

const NO_MATCH = Object.freeze({ name: null, phone: null, location: null });

/** The roles a card of this type may be ticked for, in a fixed order. */
export function matchRolesFor(type) {
  return Object.keys(MATCH_ROLES).filter((role) => MATCH_ROLES[role].types.includes(type));
}

/** A draft as the builder edits it. */
export function toEditor(draft, keyTypes) {
  const fields = draft.fields.map((field) => toEditorField(field, keyTypes));
  const uidOf = (key) => (key ? (fields.find((field) => field.key === key)?.uid ?? null) : null);
  return {
    id: draft.id,
    formType: draft.formType,
    version: draft.version,
    title: draft.title,
    fields,
    // Whether a new record asks the household first, and what the worker
    // reads out. Part of the version, like the fields.
    consent: {
      required: draft.consent?.required === true,
      statement: draft.consent?.statement ?? "",
    },
    followUpUid: uidOf(draft.followUpField),
    matchUids: {
      name: uidOf(draft.matchFields?.name),
      phone: uidOf(draft.matchFields?.phone),
      location: uidOf(draft.matchFields?.location),
    },
  };
}

// The roles a card keeps after a change: none it no longer qualifies for.
function keepMatchRoles(matchUids, uid, type) {
  const next = { ...NO_MATCH, ...matchUids };
  for (const role of Object.keys(MATCH_ROLES)) {
    if (next[role] === uid && (type === null || !MATCH_ROLES[role].types.includes(type))) {
      next[role] = null;
    }
  }
  return next;
}

/**
 * The editor with one card replaced. A card that stops being a date stops
 * being the follow-up date: the choice is drawn only on date cards, so keeping
 * it would leave the admin a refusal at Save with no box left to untick. A
 * duplicate check role the new type cannot play goes the same way.
 */
export function replaceField(editor, next) {
  return {
    ...editor,
    fields: editor.fields.map((field) => (field.uid === next.uid ? next : field)),
    followUpUid: editor.followUpUid === next.uid && next.type !== "date" ? null : editor.followUpUid,
    matchUids: keepMatchRoles(editor.matchUids, next.uid, next.type),
  };
}

/** The editor without one card, and without any choice that card was. */
export function removeField(editor, uid) {
  return {
    ...editor,
    fields: editor.fields.filter((field) => field.uid !== uid),
    followUpUid: editor.followUpUid === uid ? null : editor.followUpUid,
    matchUids: keepMatchRoles(editor.matchUids, uid, null),
  };
}

/**
 * Ticking one card for a duplicate check role. One card per role, so ticking
 * a second card moves the role to it; and one role per card, so a card that
 * becomes the phone stops being the name. Unticking clears the role.
 */
export function setMatchField(editor, role, uid, chosen) {
  if (!Object.hasOwn(MATCH_ROLES, role)) return editor;
  const current = { ...NO_MATCH, ...editor.matchUids };
  if (!chosen) {
    return current[role] === uid ? { ...editor, matchUids: { ...current, [role]: null } } : editor;
  }
  const next = { ...current };
  for (const other of Object.keys(MATCH_ROLES)) {
    if (next[other] === uid) next[other] = null;
  }
  next[role] = uid;
  return { ...editor, matchUids: next };
}

/**
 * Ticking one card's follow-up box. One date per form, so ticking a second
 * card moves the choice rather than adding to it; unticking clears it.
 */
export function setFollowUp(editor, uid, chosen) {
  if (chosen) return { ...editor, followUpUid: uid };
  return editor.followUpUid === uid ? { ...editor, followUpUid: null } : editor;
}

/**
 * A key from a label: "Follow-up needed" -> "followUpNeeded". Only a starting
 * point for a new field; the admin can change it until the version is
 * published, after which it is permanent.
 */
export function suggestKey(label) {
  const words = String(label)
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (words.length === 0) return "";
  const key = words
    .map((word, i) =>
      i === 0 ? word.toLowerCase() : word[0].toUpperCase() + word.slice(1).toLowerCase()
    )
    .join("");
  // A key must start with a letter; "5 year plan" becomes "f5YearPlan".
  return (/^[a-z]/.test(key) ? key : `f${key}`).slice(0, 64);
}

// "" is "not set". Anything else is sent as a number when it is one, and as
// the text typed when it is not, so the server can say what is wrong with it.
function numberOrRaw(text) {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  const number = Number(trimmed);
  return Number.isFinite(number) ? number : trimmed;
}

/** One card as a definition field: only the properties its type has. */
export function toDefinitionField(field) {
  const out = { key: field.key.trim(), label: field.label, type: field.type, required: field.required };
  if (field.type === "number") {
    out.min = numberOrRaw(field.min);
    out.max = numberOrRaw(field.max);
    out.integer = field.integer;
  }
  if (field.type === "select") {
    out.options = field.options
      .split("\n")
      .map((option) => option.trim())
      .filter((option) => option !== "");
  }
  if (field.type === "text") {
    out.maxLength = numberOrRaw(field.maxLength);
    out.multiline = field.multiline;
  }
  if (field.type === "photo") {
    // Left out when empty: the server stores 1.
    const maxCount = numberOrRaw(field.maxCount ?? "");
    if (maxCount !== null) out.maxCount = maxCount;
  }
  // Sent only when ticked: the server keeps it only when true.
  if (field.sensitive === true) out.sensitive = true;
  return out;
}

/**
 * What PUT /api/admin/forms/drafts/:id is sent. The follow-up card's key as it
 * stands now; the server checks that it is still a date of this draft.
 */
export function toDefinitionBody(editor) {
  const keyOf = (uid) => {
    const field = uid ? editor.fields.find((candidate) => candidate.uid === uid) : null;
    return field ? field.key.trim() : null;
  };
  const match = { ...NO_MATCH, ...editor.matchUids };
  return {
    title: editor.title,
    fields: editor.fields.map(toDefinitionField),
    // The statement as typed, in any script; the server trims and
    // NFC-normalises it, and the phone hashes what the server publishes.
    consent: {
      required: editor.consent?.required === true,
      statement: editor.consent?.statement ?? "",
    },
    followUpField: keyOf(editor.followUpUid),
    matchFields: {
      name: keyOf(match.name),
      phone: keyOf(match.phone),
      location: keyOf(match.location),
    },
  };
}

/**
 * The draft as the live preview draws it. Keyed by uid, not by key, so two
 * cards that momentarily share a key (or have none) are still two inputs.
 */
export function toPreviewDefinition(editor) {
  return {
    fields: editor.fields.map((field) => {
      const def = toDefinitionField(field);
      return {
        ...def,
        key: field.uid,
        label: def.label.trim() || "(no label yet)",
        min: typeof def.min === "number" ? def.min : undefined,
        max: typeof def.max === "number" ? def.max : undefined,
        maxLength: typeof def.maxLength === "number" ? def.maxLength : undefined,
        maxCount: typeof def.maxCount === "number" ? def.maxCount : undefined,
        options: def.options ?? [],
      };
    }),
  };
}

/**
 * The server's errors, filed where the builder draws them. Each error names
 * the position of the field in the list that was SENT; `sentUids` is that
 * list's uids, so an error stays on its card even if the admin has since
 * moved it.
 *
 * @returns {{ form: string[], byUid: Record<string, string[]> }}
 */
export function fileServerErrors(errors, sentUids) {
  const filed = { form: [], byUid: {} };
  for (const error of errors ?? []) {
    const uid = Number.isInteger(error.index) ? sentUids[error.index] : null;
    if (uid) (filed.byUid[uid] ??= []).push(error.message);
    else filed.form.push(error.message);
  }
  return filed;
}

/** The list with one field moved up (-1) or down (+1); unchanged at an end. */
export function moveField(fields, index, delta) {
  const target = index + delta;
  if (target < 0 || target >= fields.length) return fields;
  const next = [...fields];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}
