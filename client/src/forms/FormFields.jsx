import { useId } from "react";
import LocationField from "./LocationField.jsx";
import PhotoField from "../photos/PhotoField.jsx";

// The inputs for one form definition, drawn from its fields.
//
// Used by the capture screen and by the admin's live preview, so what an admin
// sees while building a version is exactly what a worker will be shown. Values
// are the strings forms/formRules.js keeps (see toFormValues) — or, for a
// location, the captured answer; turning them into a payload, and checking it,
// is the caller's job.

const styles = {
  label: { display: "block", marginBottom: "0.75rem" },
  field: { display: "block", width: "100%", padding: "0.4rem", marginTop: 2, boxSizing: "border-box" },
  required: { color: "crimson" },
  problem: { display: "block", color: "crimson", fontSize: 13, marginTop: 2 },
  hint: { display: "block", fontSize: 13, opacity: 0.75, marginTop: 2 },
};

/**
 * A sensitive answer this phone may not change: shown as its mask, read-only.
 * See masking/lockedAnswers.js for which answers are locked and why.
 */
function LockedQuestion({ field, display }) {
  return (
    <label style={styles.label}>
      {field.label}
      {field.required && <RequiredMark />}
      <input style={styles.field} value={display} readOnly disabled aria-readonly="true" />
      <span style={styles.hint}>Hidden on this phone. It cannot be changed here.</span>
    </label>
  );
}

function Control({ field, value, onChange, disabled, invalid }) {
  const common = {
    style: styles.field,
    value,
    disabled,
    onChange: (event) => onChange(event.target.value),
    "aria-invalid": invalid || undefined,
  };

  switch (field.type) {
    case "text":
      return field.multiline ? (
        <textarea {...common} rows={3} maxLength={field.maxLength} />
      ) : (
        <input {...common} maxLength={field.maxLength} />
      );
    case "number":
      // The attributes are hints for the keypad and the spinner. The rules
      // themselves are checked by checkAnswers, so a worker gets the same
      // message whatever the browser does with them.
      return (
        <input
          {...common}
          type="number"
          inputMode={field.integer ? "numeric" : "decimal"}
          min={field.min}
          max={field.max}
          step={field.integer ? 1 : "any"}
        />
      );
    case "date":
      return <input {...common} type="date" />;
    case "select":
      return (
        <select {...common}>
          <option value="">Select…</option>
          {field.options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      );
    case "yesno":
      // A select rather than two radio buttons: it can say "not answered", and
      // an optional yes/no must be able to go back to that.
      return (
        <select {...common}>
          <option value="">Select…</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      );
    default:
      return <input {...common} disabled />;
  }
}

function RequiredMark() {
  return (
    <span style={styles.required} aria-label="required">
      {" "}
      *
    </span>
  );
}

/**
 * A location question. A group named by its label rather than a <label>
 * around it: a label forwards every click on its text to the first button
 * inside, so tapping the question's name would start a GPS request.
 */
function LocationQuestion({ field, value, onChange, problem, disabled }) {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId} style={styles.label}>
      <span id={labelId}>
        {field.label}
        {field.required && <RequiredMark />}
      </span>
      <LocationField value={value} onChange={onChange} disabled={disabled} invalid={Boolean(problem)} />
      {problem && (
        <span role="alert" style={styles.problem}>
          {problem}
        </span>
      )}
    </div>
  );
}

/**
 * @param {object}   props
 * @param {object}   props.definition  { fields }
 * @param {object}   props.values      key -> string (a location: its answer or "")
 * @param {Function} props.onChange    (nextValues) => void
 * @param {object}   [props.problems]  key -> message, shown under the field
 * @param {boolean}  [props.disabled]
 * @param {Map}      [props.locked]    key -> text shown, for answers that are
 *                                     read-only here (masking/lockedAnswers.js)
 * @param {string}   [props.recordId]  the record being captured or edited, which
 *                                     its photos belong to; none in the admin's
 *                                     preview
 */
export default function FormFields({
  definition,
  values,
  onChange,
  problems = {},
  disabled = false,
  locked = null,
  recordId = null,
}) {
  return definition.fields.map((field) => {
    if (locked?.has(field.key)) {
      return <LockedQuestion key={field.key} field={field} display={locked.get(field.key)} />;
    }
    const problem = problems[field.key];
    if (field.type === "photo") {
      return (
        <PhotoField
          key={field.key}
          field={field}
          recordId={recordId}
          value={values?.[field.key] ?? ""}
          onChange={(next) => onChange({ ...values, [field.key]: next })}
          problem={problem}
          disabled={disabled}
        />
      );
    }
    if (field.type === "location") {
      return (
        <LocationQuestion
          key={field.key}
          field={field}
          value={values?.[field.key] ?? ""}
          onChange={(next) => onChange({ ...values, [field.key]: next })}
          problem={problem}
          disabled={disabled}
        />
      );
    }
    return (
      <label key={field.key} style={styles.label}>
        {field.label}
        {field.required && <RequiredMark />}
        <Control
          field={field}
          value={values?.[field.key] ?? ""}
          onChange={(next) => onChange({ ...values, [field.key]: next })}
          disabled={disabled}
          invalid={Boolean(problem)}
        />
        {problem && (
          <span role="alert" style={styles.problem}>
            {problem}
          </span>
        )}
      </label>
    );
  });
}
