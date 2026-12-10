import { recordTitle } from "../forms/formRules.js";
import { shortCodeMatches } from "./shortCode.js";

// The search box above a worker's list: a short code read off a household
// card, or part of the household's name. Offline, over the rows already on
// screen.

/**
 * Whether a record answers what was typed.
 *
 *   a code, forgivingly   "k7qm 42", "K7QM-00042", "K7QM42" (see readCodeQuery)
 *   part of a code        "00042", "QM-0004"
 *   part of the name      "patil", "सुनी" — case-insensitive, NFC
 *
 * An empty query matches everything.
 *
 * @param {object} record      a local row
 * @param {string} query       what was typed
 * @param {object|null} definition  the record's own form version, for its name
 */
export function recordMatchesSearch(record, query, definition) {
  const text = typeof query === "string" ? query.trim() : "";
  if (text === "") return true;

  const code = record.shortCode ?? null;
  if (code !== null) {
    if (shortCodeMatches(code, text)) return true;
    if (code.includes(text.toUpperCase())) return true;
  }

  const fold = (value) => String(value).normalize("NFC").toLocaleLowerCase();
  return fold(recordTitle(record.payload, definition)).includes(fold(text));
}
