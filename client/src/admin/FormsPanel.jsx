import { useCallback, useEffect, useId, useState } from "react";
import { ApiError } from "../lib/api.js";
import { shortTime } from "../lib/time.js";
import FormFields from "../forms/FormFields.jsx";
import { checkAnswers, toPayload } from "../forms/formRules.js";
import {
  createFormDraft,
  deleteFormDraft,
  listFormDefinitions,
  publishFormDraft,
  saveFormDraft,
} from "./adminService.js";
import { describe } from "./adminUi.js";
import { Icon, StateMessage } from "../console/ConsoleUi.jsx";
import {
  FIELD_TYPE_LABELS,
  MATCH_ROLES,
  fileServerErrors,
  matchRolesFor,
  moveField,
  newEditorField,
  publishedKeyTypes,
  removeField,
  replaceField,
  setFollowUp,
  setMatchField,
  suggestKey,
  toDefinitionBody,
  toEditor,
  toPreviewDefinition,
} from "./formBuilder.js";

// Admin → Forms: every form, its published versions, and the one draft being
// built. Online-only like the rest of admin, and mounted only while online, so
// a draft's unsaved changes do not survive the connection dropping — the
// screen says so beside Save.
//
// The server decides every rule (server/forms/formRules.js). This screen
// shows its answers next to the field each one concerns, and locks only what
// can never be allowed: changing the key or type of a field an earlier version
// published.

const NO_ERRORS = { form: [], byUid: {} };

// Which duplicate check role a published field plays, if any.
function matchRoleOf(definition, key) {
  const fields = definition.matchFields ?? {};
  return Object.keys(MATCH_ROLES).find((role) => fields[role] === key) ?? null;
}

/** A field's rules in a few words, for the read-only list of a version. */
function describeRules(field, isFollowUp, matchRole = null) {
  const parts = [FIELD_TYPE_LABELS[field.type] ?? field.type];
  if (field.required) parts.push("required");
  if (isFollowUp) parts.push("follow-up date (Visits due)");
  if (matchRole) parts.push(`${MATCH_ROLES[matchRole].label.toLowerCase()} (duplicate check)`);
  if (field.type === "number") {
    if (field.integer) parts.push("whole number");
    if (field.min !== undefined && field.max !== undefined) parts.push(`${field.min} to ${field.max}`);
    else if (field.min !== undefined) parts.push(`at least ${field.min}`);
    else if (field.max !== undefined) parts.push(`at most ${field.max}`);
  }
  if (field.type === "select") parts.push(field.options.join(" / "));
  if (field.type === "text") {
    if (field.maxLength !== undefined) parts.push(`at most ${field.maxLength} characters`);
    if (field.multiline) parts.push("several lines");
  }
  if (field.type === "photo") {
    const most = field.maxCount ?? 1;
    parts.push(`up to ${most} photo${most === 1 ? "" : "s"}`);
  }
  return parts.join(" · ");
}

function VersionFields({ definition }) {
  return (
    <ol className="version-fields">
      {definition.fields.map((field) => (
        <li key={field.key}>
          {field.label} <code>{field.key}</code>{" "}
          <span className="muted">
            —{" "}
            {describeRules(
              field,
              field.key === definition.followUpField,
              matchRoleOf(definition, field.key)
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}

function FieldCard({
  field,
  index,
  count,
  keyTypes,
  problems,
  busy,
  isFollowUp,
  matchRole,
  onChange,
  onFollowUp,
  onMatch,
  onMove,
  onRemove,
}) {
  const set = (patch) => onChange({ ...field, ...patch });
  const earlier = keyTypes.get(field.key.trim());
  // A key typed by hand that an earlier version used: it may only come back
  // with the type it had. Said here, before Save, rather than as a refusal.
  const returning = !field.fixed && earlier;

  return (
    <li className={problems ? "field-card field-card--error" : "field-card"}>
      <div className="field-card__head">
        <span className="field-card__number">Question {index + 1}</span>
        <span className="field-card__tools">
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => onMove(-1)} disabled={busy || index === 0}>
            Move up
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => onMove(1)}
            disabled={busy || index === count - 1}
          >
            Move down
          </button>
          <button type="button" className="btn btn--danger btn--sm" onClick={onRemove} disabled={busy || count === 1}>
            Remove
          </button>
        </span>
      </div>

      <div className="form-grid">
        <label className="form-field">
          Label (what the worker reads)
          <input
            value={field.label}
            onChange={(event) => {
              const label = event.target.value;
              set(field.keyTouched || field.fixed ? { label } : { label, key: suggestKey(label) });
            }}
          />
        </label>

        {!field.fixed && (
          <label className="form-field">
            Key
            <span className="form-field__hint">Stored with every answer; cannot change once published</span>
            <input
              className="mono"
              value={field.key}
              onChange={(event) => set({ key: event.target.value, keyTouched: true })}
            />
          </label>
        )}

        <label className="form-field">
          Type
          <select value={field.type} disabled={field.fixed} onChange={(event) => set({ type: event.target.value })}>
            {Object.entries(FIELD_TYPE_LABELS).map(([type, label]) => (
              <option key={type} value={type}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {field.fixed && (
        <p className="muted">
          Key <code>{field.key}</code> — fixed: earlier versions use it, so its key and type stay as
          they are.
        </p>
      )}
      {returning && (
        <p className="muted">
          Version {earlier.version} used this key for a {FIELD_TYPE_LABELS[earlier.type]} field.
          It can only come back as one.
        </p>
      )}

      {field.type === "number" && (
        <div className="form-grid">
          <label className="form-field">
            Minimum
            <input inputMode="decimal" value={field.min} onChange={(event) => set({ min: event.target.value })} />
          </label>
          <label className="form-field">
            Maximum
            <input inputMode="decimal" value={field.max} onChange={(event) => set({ max: event.target.value })} />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={field.integer}
              onChange={(event) => set({ integer: event.target.checked })}
            />
            Whole numbers only
          </label>
        </div>
      )}

      {field.type === "select" && (
        <label className="form-field">
          Options, one per line
          <textarea rows={4} value={field.options} onChange={(event) => set({ options: event.target.value })} />
        </label>
      )}

      {field.type === "text" && (
        <div className="form-grid">
          <label className="form-field">
            Maximum length
            <input
              inputMode="numeric"
              value={field.maxLength}
              onChange={(event) => set({ maxLength: event.target.value })}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={field.multiline}
              onChange={(event) => set({ multiline: event.target.checked })}
            />
            Several lines
          </label>
        </div>
      )}

      {field.type === "photo" && (
        <div className="form-grid">
          <label className="form-field">
            Photos allowed (1–5)
            <span className="form-field__hint">
              Taken on the phone, compressed there, and uploaded when it syncs. Mark it sensitive for
              photos of documents or faces.
            </span>
            <input
              inputMode="numeric"
              value={field.maxCount}
              onChange={(event) => set({ maxCount: event.target.value })}
            />
          </label>
        </div>
      )}

      {field.type === "location" && (
        <p className="muted">
          The worker presses Capture location and the phone&apos;s GPS answers. Works
          offline; needs the app to be opened over https.
        </p>
      )}

      <div className="stack">
        <label className="check">
          <input
            type="checkbox"
            checked={field.required}
            onChange={(event) => set({ required: event.target.checked })}
          />
          Required
        </label>

        {field.type === "date" && (
          <label className="check">
            <input
              type="checkbox"
              checked={isFollowUp}
              onChange={(event) => onFollowUp(event.target.checked)}
            />
            Follow-up date — workers see records listed by this date under Visits due
          </label>
        )}

        {/* One card per role and one role per card; ticking another card moves
            the role (setMatchField). Advisory: a match only ever asks. */}
        {matchRolesFor(field.type).map((role) => (
          <label key={role} className="check">
            <input
              type="checkbox"
              checked={matchRole === role}
              onChange={(event) => onMatch(role, event.target.checked)}
            />
            {MATCH_ROLES[role].label} — used to spot a household registered twice
          </label>
        ))}

        {/* Sensitive: masked for supervisors and in exports unless someone
            reveals it with a reason, which is logged. Locked once a published
            version marked it, because the server refuses to unmark a key. */}
        <label className="check">
          <input
            type="checkbox"
            checked={field.sensitive}
            disabled={earlier?.sensitive === true}
            onChange={(event) => set({ sensitive: event.target.checked })}
          />
          <span>
            Sensitive — masked on supervisor screens and in exports; revealing it needs a reason
            {earlier?.sensitive === true && ` (marked in version ${earlier.version}, stays marked)`}
          </span>
        </label>
      </div>

      {problems?.map((message) => (
        <p key={message} role="alert" className="field-error">
          {message}
        </p>
      ))}
    </li>
  );
}

/**
 * The form's consent settings: whether a new record asks the household first,
 * and the statement the worker reads out. Any script; the phone shows exactly
 * what is published.
 */
function ConsentSettings({ consent, onChange }) {
  const set = (patch) => onChange({ ...consent, ...patch });
  const titleId = useId();
  return (
    <section className="builder-section" role="group" aria-labelledby={titleId}>
      <div>
        <h3 className="builder-section__title" id={titleId}>
          Consent
        </h3>
        <p className="builder-section__desc">
          Part of this version: once published, the statement cannot be changed. A new
          version with new wording asks again for every new record.
        </p>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={consent.required}
          onChange={(event) => set({ required: event.target.checked })}
        />
        <span>
          Requires consent — the worker reads the statement below and records the
          household&apos;s answer before anything is captured. A refusal saves nothing.
        </span>
      </label>
      <label className="form-field">
        Consent statement
        <textarea
          rows={4}
          value={consent.statement}
          onChange={(event) => set({ statement: event.target.value })}
          placeholder="What the worker reads to the household, in their language"
        />
      </label>
    </section>
  );
}

/**
 * The draft as a worker will see it, live, with a button that applies the
 * same checks a worker's Save does. Nothing typed here is stored.
 */
function Preview({ editor }) {
  const definition = toPreviewDefinition(editor);
  const [values, setValues] = useState({});
  const [problems, setProblems] = useState(null);

  return (
    <div className="preview-frame stack">
      <div>
        <strong>Preview — {editor.title || "(no title)"}</strong>
        <p className="muted">What a worker sees for version {editor.version}. Try it, then check the answers.</p>
      </div>
      <FormFields
        definition={definition}
        values={values}
        problems={problems ?? {}}
        onChange={(next) => {
          setValues(next);
          setProblems(null);
        }}
      />
      <div className="form-actions">
        <button
          type="button"
          className="btn"
          onClick={() => setProblems(checkAnswers(definition, toPayload(definition, values)))}
        >
          Check answers
        </button>
        <button
          type="button"
          className="btn btn--ghost"
          onClick={() => {
            setValues({});
            setProblems(null);
          }}
        >
          Clear
        </button>
      </div>
      {problems && Object.keys(problems).length === 0 && (
        <p role="status" className="notice notice--ok">
          These answers would be accepted.
        </p>
      )}
    </div>
  );
}

function DraftEditor({
  editor,
  keyTypes,
  errors,
  dirty,
  busy,
  onChange,
  onSave,
  onPublish,
  onDelete,
  onClose,
}) {
  // One confirmation open at a time: "publish", "delete", or null.
  const [confirming, setConfirming] = useState(null);
  const setFields = (fields) => onChange({ ...editor, fields });

  return (
    <section className="card" aria-label={`Draft of version ${editor.version}`}>
      <div className="card__header">
        <div>
          <h2 className="card__title">Draft of version {editor.version}</h2>
          <p className="card__subtitle">
            <code>{editor.formType}</code>
          </p>
        </div>
        <span className={dirty ? "chip chip--pending" : "chip chip--approved"}>{dirty ? "Unsaved changes" : "Saved"}</span>
      </div>

      <section className="builder-section">
        <h3 className="builder-section__title">Basics</h3>
        <label className="form-field">
          Title
          <input value={editor.title} onChange={(event) => onChange({ ...editor, title: event.target.value })} />
        </label>
      </section>

      <ConsentSettings
        consent={editor.consent ?? { required: false, statement: "" }}
        onChange={(consent) => onChange({ ...editor, consent })}
      />

      <section className="builder-section">
        <div>
          <h3 className="builder-section__title">Questions</h3>
          <p className="builder-section__desc">In the order the worker sees them.</p>
        </div>
        {errors.form.map((message) => (
          <p key={message} role="alert" className="field-error">
            {message}
          </p>
        ))}
        <ol className="list-reset stack">
          {editor.fields.map((field, index) => (
            <FieldCard
              key={field.uid}
              field={field}
              index={index}
              count={editor.fields.length}
              keyTypes={keyTypes}
              problems={errors.byUid[field.uid]}
              busy={busy}
              isFollowUp={editor.followUpUid === field.uid}
              matchRole={
                Object.keys(MATCH_ROLES).find((role) => editor.matchUids?.[role] === field.uid) ?? null
              }
              onChange={(next) => onChange(replaceField(editor, next))}
              onFollowUp={(chosen) => onChange(setFollowUp(editor, field.uid, chosen))}
              onMatch={(role, chosen) => onChange(setMatchField(editor, role, field.uid, chosen))}
              onMove={(delta) => setFields(moveField(editor.fields, index, delta))}
              onRemove={() => onChange(removeField(editor, field.uid))}
            />
          ))}
        </ol>
        <div>
          <button
            type="button"
            className="btn"
            onClick={() => setFields([...editor.fields, newEditorField()])}
            disabled={busy}
          >
            Add a question
          </button>
        </div>
      </section>

      <section className="builder-section">
        <h3 className="builder-section__title">Preview</h3>
        <Preview editor={editor} />
      </section>

      {confirming === "publish" && (
        // Inline, not window.confirm(), for RemoveAccountPanel's reasons: the
        // consequence needs saying, and a browser dialog is dismissed by reflex.
        <div className="builder-section">
          <div className="confirm confirm--accent">
            <p>
              Publish this as <strong>version {editor.version}</strong>? Every device gets it on
              its next sync, and new records use it from then on. Records already captured keep
              their own version. A published version can never be changed or deleted
              {dirty ? "; your unsaved changes are saved first." : "."}
            </p>
            <div className="form-actions">
              <button
                type="button"
                className="btn btn--primary"
                onClick={async () => {
                  if (await onPublish()) setConfirming(null);
                }}
                disabled={busy}
              >
                {busy ? "Publishing…" : `Publish version ${editor.version}`}
              </button>
              <button type="button" className="btn" onClick={() => setConfirming(null)} disabled={busy}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {confirming === "delete" && (
        <div className="builder-section">
          <div className="confirm">
            <p>Delete this draft? It has never reached a device, so no records are affected.</p>
            <div className="form-actions">
              <button type="button" className="btn btn--danger-solid" onClick={onDelete} disabled={busy}>
                Delete draft
              </button>
              <button type="button" className="btn" onClick={() => setConfirming(null)} disabled={busy}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="builder-actions">
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          Close
        </button>
        <button type="button" className="btn btn--danger" onClick={() => setConfirming("delete")} disabled={busy}>
          Delete draft…
        </button>
        <span className="builder-actions__spacer" />
        {dirty && <span className="muted">Unsaved changes. They are lost if you close this or the connection drops.</span>}
        <button type="button" className="btn" onClick={onSave} disabled={busy || !dirty}>
          {busy ? "Saving…" : dirty ? "Save draft" : "Saved"}
        </button>
        <button type="button" className="btn btn--primary" onClick={() => setConfirming("publish")} disabled={busy}>
          Publish…
        </button>
      </div>
    </section>
  );
}

function FormTypeCard({ formType, versions, busy, viewing, onView, onNewVersion, onEdit }) {
  const published = versions.filter((def) => def.status === "published");
  const draft = versions.find((def) => def.status === "draft");
  const latest = published[published.length - 1];

  return (
    <li className="card">
      <div className="card__header">
        <div>
          <h2 className="card__title">{latest?.title ?? draft?.title ?? formType}</h2>
          <p className="card__subtitle">
            <code>{formType}</code> · {published.length} published{" "}
            {published.length === 1 ? "version" : "versions"}
          </p>
        </div>
        {draft && <span className="chip chip--pending">Draft of version {draft.version}</span>}
      </div>
      <div className="card__body">
        <ul className="list-reset version-list">
          {published.map((def) => (
            <li key={def.id} className="version-row">
              <div className="version-row__main">
                <strong>Version {def.version}</strong>{" "}
                {def === latest && <span className="chip chip--approved">Used for new records</span>}
                <div className="cell-meta">
                  {def.fields.length} questions · published {shortTime(def.publishedAt) ?? "—"} ·{" "}
                  {def.createdByName ?? "built into the app"}
                </div>
              </div>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                aria-expanded={viewing === def.id}
                onClick={() => onView(def.id)}
              >
                {viewing === def.id ? "Hide" : "View"}
              </button>
              {viewing === def.id && <VersionFields definition={def} />}
            </li>
          ))}
        </ul>
      </div>
      <div className="card__footer">
        {draft ? (
          <button type="button" className="btn btn--primary" onClick={() => onEdit(draft)} disabled={busy}>
            Edit draft of version {draft.version}
          </button>
        ) : (
          <button type="button" className="btn" onClick={() => onNewVersion(formType)} disabled={busy || !latest}>
            New version (copy of version {latest?.version})
          </button>
        )}
      </div>
    </li>
  );
}

export default function FormsPanel() {
  const [definitions, setDefinitions] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  // The last outcome, for the whole panel: { tone, text }.
  const [notice, setNotice] = useState(null);
  const [viewing, setViewing] = useState(null);
  // The draft being built, or null. See formBuilder.js for its shape.
  const [editor, setEditor] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState(NO_ERRORS);
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  // State is set only from the promise callbacks, never in the effect body.
  useEffect(() => {
    let cancelled = false;
    listFormDefinitions()
      .then(({ definitions: rows }) => {
        if (cancelled) return;
        setDefinitions(rows);
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        setDefinitions(null);
        setLoadError(error);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const keyTypes = editor ? publishedKeyTypes(definitions ?? [], editor.formType) : new Map();

  const openEditor = (draft, rows = definitions ?? []) => {
    setEditor(toEditor(draft, publishedKeyTypes(rows, draft.formType)));
    setDirty(false);
    setErrors(NO_ERRORS);
    setNotice(null);
  };

  const closeEditor = () => {
    setEditor(null);
    setDirty(false);
    setErrors(NO_ERRORS);
  };

  /**
   * Shows a failure: the server's per-field errors on their cards when it gave
   * them (`sentUids` maps its positions back to cards), its sentence otherwise.
   */
  const showFailure = (error, sentUids) => {
    const listed = error instanceof ApiError ? error.body?.errors : null;
    setErrors(Array.isArray(listed) ? fileServerErrors(listed, sentUids) : NO_ERRORS);
    setNotice({ tone: "warn", text: describe(error) });
  };

  const handleNewVersion = async (formType) => {
    setBusy(true);
    setNotice(null);
    try {
      const draft = await createFormDraft(formType);
      openEditor(draft);
      reload();
    } catch (error) {
      setNotice({ tone: "warn", text: describe(error) });
      // A 409 means someone else's draft exists; showing the fresh list lets
      // the admin open it instead.
      reload();
    } finally {
      setBusy(false);
    }
  };

  // Resolves to true when the draft on the server now matches the screen.
  const save = async () => {
    const sentUids = editor.fields.map((field) => field.uid);
    try {
      await saveFormDraft(editor.id, toDefinitionBody(editor));
      setDirty(false);
      setErrors(NO_ERRORS);
      return true;
    } catch (error) {
      showFailure(error, sentUids);
      return false;
    }
  };

  const handleSave = async () => {
    setBusy(true);
    setNotice(null);
    if (await save()) {
      setNotice({ tone: "ok", text: "Draft saved. Publish it when it is ready." });
      reload();
    }
    setBusy(false);
  };

  const handlePublish = async () => {
    setBusy(true);
    setNotice(null);
    try {
      if (dirty && !(await save())) return false;
      // The stored draft now has the screen's order, so the server's positions
      // map onto these cards.
      const sentUids = editor.fields.map((field) => field.uid);
      try {
        const published = await publishFormDraft(editor.id);
        closeEditor();
        setNotice({
          tone: "ok",
          text:
            `Published version ${published.version} of ${published.title}. Devices get it on ` +
            "their next sync, and new records use it from then on.",
        });
        reload();
        return true;
      } catch (error) {
        showFailure(error, sentUids);
        return false;
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await deleteFormDraft(editor.id);
      closeEditor();
      setNotice({ tone: "ok", text: "Draft deleted." });
      reload();
    } catch (error) {
      setNotice({ tone: "warn", text: describe(error) });
    } finally {
      setBusy(false);
    }
  };

  if (loadError) {
    return (
      <section className="card">
        <StateMessage
          tone="error"
          title="The forms could not be loaded."
          action={
            <button className="btn" onClick={reload}>
              Try again
            </button>
          }
        >
          {describe(loadError)}
        </StateMessage>
      </section>
    );
  }
  if (!definitions) {
    return (
      <section className="card">
        <StateMessage tone="loading" title="Loading forms…" />
      </section>
    );
  }

  const formTypes = [...new Set(definitions.map((def) => def.formType))];

  return (
    <>
      {notice && (
        <p role={notice.tone === "warn" ? "alert" : "status"} className={`notice notice--${notice.tone}`}>
          {notice.text}
        </p>
      )}

      {editor ? (
        <DraftEditor
          editor={editor}
          keyTypes={keyTypes}
          errors={errors}
          dirty={dirty}
          busy={busy}
          onChange={(next) => {
            setEditor(next);
            setDirty(true);
          }}
          onSave={handleSave}
          onPublish={handlePublish}
          onDelete={handleDelete}
          onClose={closeEditor}
        />
      ) : (
        <>
          <div className="toolbar">
            <span className="muted">
              {formTypes.length} {formTypes.length === 1 ? "form" : "forms"}
            </span>
            <button type="button" className="btn" onClick={reload} disabled={busy}>
              <Icon name="refresh" className="btn__icon" />
              Refresh
            </button>
          </div>
          {formTypes.length === 0 ? (
            <section className="card">
              <StateMessage title="No forms yet." />
            </section>
          ) : (
            <ul className="list-reset stack stack--lg">
              {formTypes.map((formType) => (
                <FormTypeCard
                  key={formType}
                  formType={formType}
                  versions={definitions.filter((def) => def.formType === formType)}
                  busy={busy}
                  viewing={viewing}
                  onView={(id) => setViewing((current) => (current === id ? null : id))}
                  onNewVersion={handleNewVersion}
                  onEdit={(draft) => openEditor(draft)}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}
