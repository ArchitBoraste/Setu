// The household's consent, asked before a new record on a form version that
// requires it: the statement the admin wrote, in whatever script it was
// written, for the worker to read out; then their answer.
//
// Offline, like the rest of capture. The statement came down with the form.
// "Consent given (verbal)" opens the form; nothing is saved until the worker
// saves it, and the record then carries a consent block naming this version
// and the SHA-256 of these exact words (consent/consentRules.js). "Consent
// refused" saves nothing at all: no record, no trace that the door was
// knocked on.

const styles = {
  box: {
    border: "1px solid #c9b458",
    background: "#fff8dc",
    color: "#222",
    padding: "0.75rem 1rem",
    borderRadius: 6,
    margin: "0.5rem 0 1rem",
  },
  statement: {
    whiteSpace: "pre-wrap",
    fontSize: "1.05rem",
    lineHeight: 1.6,
    margin: "0.5rem 0 0.75rem",
  },
  actions: { display: "flex", gap: "0.5rem", flexWrap: "wrap" },
  muted: { color: "#555", fontSize: "0.85rem" },
};

/**
 * @param {object}   props
 * @param {object}   props.definition  the form version about to be captured on
 * @param {Function} props.onGiven     the household agreed, verbally
 * @param {Function} props.onRefused   the household said no
 * @param {boolean}  [props.busy]
 */
export default function ConsentPrompt({ definition, onGiven, onRefused, busy = false }) {
  return (
    <section style={styles.box} aria-labelledby="consent-heading">
      <h3 id="consent-heading" style={{ margin: 0 }}>
        Read this to the household before you ask anything
      </h3>
      <p style={styles.statement}>
        {definition.consent.statement}
      </p>
      <div style={styles.actions}>
        <button type="button" onClick={onGiven} disabled={busy}>
          Consent given (verbal)
        </button>
        <button type="button" onClick={onRefused} disabled={busy}>
          Consent refused
        </button>
      </div>
      <p style={styles.muted}>
        Form version {definition.version}. If the household refuses, nothing is saved.
      </p>
    </section>
  );
}
