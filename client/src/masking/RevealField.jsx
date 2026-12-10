import { useState } from "react";
import { ApiError, NetworkError } from "../lib/api.js";
import AnswerValue from "../forms/AnswerValue.jsx";
import { ACCESS_REASON, checkAccessReason } from "./maskRules.js";
import { revealField } from "./revealService.js";

// A masked answer on a supervisor's screen, with a way to see the real one.
//
// The server sent the mask; the value is not in this page until somebody asks
// for it with a reason, and the server logs that request before it answers
// (POST /api/records/:id/reveal). What comes back is shown here only, held in
// this component's state, and forgotten when the screen closes. Nothing is
// written to IndexedDB: a revealed photo is fetched with its grant and shown
// from memory, never kept (photos/photoFetch.js).

const styles = {
  masked: { color: "#666", letterSpacing: "0.05em" },
  form: { display: "inline-flex", gap: "0.3rem", flexWrap: "wrap", alignItems: "center" },
  input: { fontSize: 13, minWidth: "12rem" },
  small: { fontSize: 12, padding: "0 0.4rem" },
  error: { color: "#b91c1c", fontSize: 12, display: "block" },
  revealed: { background: "#fff7d6", color: "#111", padding: "0 0.2rem" },
};

function describe(error) {
  if (error instanceof NetworkError) return "Could not reach the server. Revealing needs a connection.";
  if (error instanceof ApiError) {
    if (error.status === 429) return error.body?.error ?? "Too many reveals. Try again later.";
    if (error.body?.reason === "consent_withdrawn") {
      return "Consent for this record was withdrawn; its answers are erased.";
    }
    if (error.status === 404) return "There is no answer for this field now.";
    return error.body?.error ?? error.message;
  }
  return error.message;
}

/**
 * @param {object}      props
 * @param {string}      props.recordId
 * @param {string}      props.fieldKey
 * @param {object|null} props.field    the field's definition, for formatting
 * @param {*}           props.value    the masked value the server sent
 * @param {boolean}     [props.canReveal]  false where the value shown is not
 *        the record's current one (a conflict's losing copy): the server
 *        reveals only the current answer, and that would be a different value
 */
export default function RevealField({ recordId, fieldKey, field, value, canReveal = true }) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [revealed, setRevealed] = useState(null); // { value } | null

  if (revealed) {
    return (
      <span>
        <span style={styles.revealed}>
          <AnswerValue field={field} value={revealed.value} recordId={recordId} grants={revealed.grants} />
        </span>{" "}
        <button type="button" style={styles.small} onClick={() => setRevealed(null)}>
          Hide
        </button>
      </span>
    );
  }

  const problem = checkAccessReason(reason);

  async function submit(event) {
    event.preventDefault();
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await revealField(recordId, fieldKey, reason.trim());
      // A photo answer comes with a short-lived grant per photo: the image
      // routes refuse a sensitive photo to this role without one.
      setRevealed({ value: answer.value, grants: answer.grants ?? null });
      setAsking(false);
      setReason("");
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span>
      <span style={styles.masked} title="Sensitive: masked by the server">
        <AnswerValue field={field} value={value} />
      </span>{" "}
      {canReveal && !asking && (
        <button type="button" style={styles.small} onClick={() => setAsking(true)}>
          Reveal…
        </button>
      )}
      {asking && (
        <form style={styles.form} onSubmit={submit}>
          <input
            style={styles.input}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={`Why you need it (${ACCESS_REASON.min}–${ACCESS_REASON.max} characters, logged)`}
            aria-label="Reason for revealing this answer, recorded in the access log"
            maxLength={ACCESS_REASON.max * 2}
            disabled={busy}
            autoFocus
          />
          <button type="submit" style={styles.small} disabled={busy || problem !== null}>
            {busy ? "…" : "Reveal"}
          </button>
          <button
            type="button"
            style={styles.small}
            onClick={() => {
              setAsking(false);
              setError(null);
            }}
            disabled={busy}
          >
            Cancel
          </button>
        </form>
      )}
      {error && (
        <span role="alert" style={styles.error}>
          {error}
        </span>
      )}
    </span>
  );
}
