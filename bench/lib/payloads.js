import { HOUSEHOLD_SURVEY_V1 } from "../../client/src/forms/builtinForms.js";
import { checkAnswers, toPayload } from "../../client/src/forms/formRules.js";
import { samePayload } from "../../client/src/lib/payload.js";

// household_survey answers, made the way the capture screen makes them.
//
// The generator produces what the form's inputs would hold — strings, as a
// browser's <input> gives them — and hands them to the client's own toPayload()
// and checkAnswers(), the same two functions CaptureScreen runs before saving.
// So types, trimming and "empty means null" are the app's rules, not the
// harness's idea of them, and a payload the app would refuse fails here first.
//
// THE DISTRIBUTION (stated so the workload can be described in the paper):
//   householdName      always answered: "<given name> <surname>" from fixed lists
//   memberCount        1-12, uniform
//   childrenUnderFive  0-3, never more than memberCount; unanswered 10%
//   visitDate          a day in 2026-01-01 .. 2026-11-15, uniform; unanswered 5%
//   waterSource        one of the five options, uniform; unanswered 5%
//   notes              unanswered 35%; otherwise 1-3 phrases from a fixed list
//                      joined into one sentence (roughly 20-150 characters)

export const FORM = HOUSEHOLD_SURVEY_V1;

const GIVEN = [
  "Sunita", "Ramesh", "Lakshmi", "Anil", "Kavita", "Suresh", "Meena", "Vijay",
  "Asha", "Prakash", "Rekha", "Santosh", "Savita", "Mahesh", "Pooja", "Ganesh",
  "Shobha", "Dattatray", "Usha", "Balu",
];
const SURNAMES = [
  "Patil", "Jadhav", "Pawar", "Shinde", "Kale", "More", "Gaikwad", "Deshmukh",
  "Bhosale", "Chavan", "Kulkarni", "Salunkhe", "Thorat", "Mane", "Kadam",
  "Wagh", "Shelke", "Sonawane", "Gawade", "Borade",
];
const NOTE_PHRASES = [
  "Pregnant woman in household, ANC visit pending",
  "child immunisation card seen",
  "elderly member with hypertension",
  "family requested ORS packets",
  "household not at home on first visit",
  "drinking water stored in covered vessel",
  "referred to PHC for fever",
  "toilet under construction",
  "migrant member away for sugarcane harvest",
  "mosquito nets distributed",
  "follow up next month",
  "Aadhaar details to be verified",
];

const pad = (n) => String(n).padStart(2, "0");

function randomDate(rng) {
  // 2026-01-01 .. 2026-11-15 inclusive: day 0 .. 318.
  const day = rng.int(0, 318);
  const at = new Date(Date.UTC(2026, 0, 1 + day));
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}

function randomNotes(rng) {
  if (rng.chance(0.35)) return "";
  const phrases = rng.sample(NOTE_PHRASES, rng.int(1, 3));
  return `${phrases.join("; ")}.`;
}

/** What the capture form's inputs hold: every value a string, as the DOM gives it. */
export function randomFormValues(rng) {
  const members = rng.int(1, 12);
  return {
    householdName: `${rng.pick(GIVEN)} ${rng.pick(SURNAMES)}`,
    memberCount: String(members),
    childrenUnderFive: rng.chance(0.1) ? "" : String(rng.int(0, Math.min(3, members))),
    visitDate: rng.chance(0.05) ? "" : randomDate(rng),
    waterSource: rng.chance(0.05) ? "" : rng.pick(FORM.fields.find((f) => f.key === "waterSource").options),
    notes: randomNotes(rng),
  };
}

function finish(values) {
  const payload = toPayload(FORM, values);
  const problems = checkAnswers(FORM, payload);
  if (Object.keys(problems).length > 0) {
    throw new Error(`generated answers the app would refuse: ${JSON.stringify(problems)}`);
  }
  return payload;
}

export function householdPayload(rng) {
  return finish(randomFormValues(rng));
}

/**
 * A worker's edit: one or two answers changed, the rest as they were. Always a
 * real change, so a push of it is never mistaken for a retry of the old copy.
 */
export function editedPayload(rng, payload) {
  const fresh = randomFormValues(rng);
  const keys = rng.sample(["memberCount", "childrenUnderFive", "visitDate", "waterSource", "notes"], rng.int(1, 2));
  const values = {};
  for (const field of FORM.fields) {
    const current = payload?.[field.key];
    values[field.key] = current === null || current === undefined ? "" : String(current);
  }
  for (const key of keys) values[key] = fresh[key];
  // childrenUnderFive may not exceed memberCount: keep the edit valid.
  const members = Number(values.memberCount || "0");
  if (values.childrenUnderFive !== "" && Number(values.childrenUnderFive) > members) {
    values.childrenUnderFive = String(Math.min(3, members));
  }
  // Guarantee a difference: notes carry an edit counter if nothing else moved.
  // samePayload, not JSON text: a pulled payload's keys come back in MySQL's
  // order, not the form's.
  const next = finish(values);
  if (samePayload(next, payload)) {
    values.notes = `${values.notes} (revisited)`.trim().slice(0, 500);
    return finish(values);
  }
  return next;
}
