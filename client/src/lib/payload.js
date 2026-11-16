// Comparing two versions of the same answers, field by field.
//
// Payload values are null, a finite number, a string, a boolean (yes/no), or —
// for a location field — one flat object of those: { lat, lng, accuracyM,
// capturedAt }. That rule is applied at capture (toPayload in
// forms/formRules.js) and enforced again on the server (validatePayload in
// server/forms/formRules.js), which refuses an object in every other type and
// anything nested inside a location.
//
// So a comparison needs exactly one level of depth, and it needs it for a
// reason that is easy to miss: `!==` between two objects compares identity,
// not content. The same location read from IndexedDB and from a pull are two
// objects, and — after MySQL's JSON column has reordered their keys — not
// even the same text. Compared with `!==` every location would be "changed",
// every resolution would raise a notice that nothing changed, and a supervisor
// would be shown a disagreement that does not exist.
//
// If the value rule ever changes again, this file is one of the places that has
// to change with it — which is exactly why the constraint is written down here
// rather than assumed.

/** Every field named by either version, in a stable order. */
export function unionFields(...payloads) {
  const seen = new Set();
  for (const payload of payloads) {
    for (const key of Object.keys(payload ?? {})) seen.add(key);
  }
  return [...seen];
}

/**
 * A missing key and an explicit null are the same fact: nobody answered. Folding
 * them together stops "this field is absent in the older form revision" from
 * being reported as a disagreement a supervisor has to adjudicate.
 */
function valueOf(payload, field) {
  return payload?.[field] ?? null;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Are two answers the same answer? Primitives by value; a flat object (a
 * location) by its properties, in any key order. Anything nested deeper is
 * compared by identity, which can only ever report a difference — the safe
 * direction to be wrong in, since it shows a supervisor more, never less.
 */
function sameAnswer(a, b) {
  if (a === b) return true;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  return unionFields(a, b).every((key) => valueOf(a, key) === valueOf(b, key));
}

/** The fields the two versions actually disagree about. */
export function differingFields(a, b) {
  return new Set(
    unionFields(a, b).filter((field) => !sameAnswer(valueOf(a, field), valueOf(b, field)))
  );
}

export function samePayload(a, b) {
  return differingFields(a, b).size === 0;
}
