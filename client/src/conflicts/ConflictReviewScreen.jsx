import { Fragment, useCallback, useEffect, useState } from "react";
import { NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { differingFields } from "../lib/payload.js";
import { shortTime } from "../lib/time.js";
import { describeFields, findDefinition, formatValue, summarise } from "../forms/formRules.js";
import { useFormCatalog } from "../forms/useFormCatalog.js";
import { refreshForms } from "../sync/formSync.js";
import CompareGrid from "../components/CompareGrid.jsx";
import AnswerValue from "../forms/AnswerValue.jsx";
import RevealField from "../masking/RevealField.jsx";
import { listConflicts, resolveConflict } from "./conflictService.js";
import { Icon, PageHeader, StateMessage } from "../console/ConsoleUi.jsx";

// The conflict queue in the supervisor console (styles/console.css): each
// conflict's two versions side by side, and the decision about them.
//
// Labels and values come from the form definitions the device holds, each
// copy read with the version it was captured under. This screen is online, so
// it asks for the latest forms whenever it loads; a version still missing is
// shown by its field keys rather than not at all.
//
// Rendered only for supervisors and admins — but that is a choice about what to
// DRAW. What keeps a field worker out is requireRole on every route this calls,
// read from the verified JWT. A bundle is not a permission.

// How each decision reads on a resolved conflict.
const RESOLUTION_LABEL = {
  kept_server: "kept the server's version",
  kept_client: "kept the worker's version",
  merged: "merged field by field",
};

// UUIDs are unreadable at full length and a supervisor only ever needs to tell
// two of them apart, never to retype one.
const short = (id) => (typeof id === "string" ? id.slice(0, 8) : "—");

function deviceLabel(side) {
  // A version written by a conflict resolution carries the reserved nil device
  // id. Printing it at a supervisor as though a phone called itself that would
  // be worse than useless — it is the audit trail of their own earlier decision.
  if (side.writtenByResolution) return "resolved on the server";
  return `device ${short(side.deviceId)}`;
}

/**
 * The two versions, side by side, with the fields that actually differ tinted.
 *
 * The tinting is the whole point of the screen. A household survey is twenty
 * fields and two devices usually disagree about one or two of them; without the
 * marking a supervisor is diffing twenty identical rows by eye, which is how a
 * wrong version gets kept.
 */
/**
 * Sensitive answers arrive masked on every copy (server/sync/conflictView.js).
 * Two masks can look alike while the answers differ, so for those keys the
 * server says which really differ (sensitiveDiffers), and this screen tints by
 * that instead of comparing the masks.
 */
function maskedKeysOf(conflict) {
  return new Set([
    ...(conflict.current.maskedFields ?? []),
    ...(conflict.submitted.maskedFields ?? []),
    ...(conflict.superseded?.maskedFields ?? []),
  ]);
}

/** Keys whose answers differ between the record and the worker's copy. */
function conflictDiffers(conflict) {
  const masked = maskedKeysOf(conflict);
  const differs = new Set(differingFields(conflict.current.payload, conflict.submitted.payload));
  for (const key of masked) {
    if ((conflict.sensitiveDiffers ?? []).includes(key)) differs.add(key);
    else differs.delete(key);
  }
  return differs;
}

/**
 * The record's current answer for a masked key, with a logged Reveal. The
 * server reveals only the record as it stands, so a mask on any other copy
 * (the worker's, a replaced version) is shown without one.
 */
function maskedCell(conflict, key, field, value, isCurrent) {
  return (
    <RevealField
      recordId={conflict.recordId}
      fieldKey={key}
      field={field}
      value={value}
      canReveal={isCurrent}
    />
  );
}

/** The definitions of a conflict's three copies, null where not on this device. */
function definitionsOf(conflict, catalog) {
  const of = (side) => (side ? findDefinition(catalog, side.formType, side.formVersion) : null);
  return {
    current: of(conflict.current),
    submitted: of(conflict.submitted),
    superseded: of(conflict.superseded),
  };
}

function VersionCompare({ conflict, definitions }) {
  const { current, submitted } = conflict;
  const rows = describeFields(
    [current.payload, submitted.payload],
    [definitions.current, definitions.submitted]
  );
  const differs = conflictDiffers(conflict);
  const masked = maskedKeysOf(conflict);

  const mark = (key) => (differs.has(key) ? " is-different" : "");

  return (
    <div className="compare-grid">
      <span className="compare-grid__head">Field</span>
      <span className="compare-grid__head compare-grid__head--server">Server version (v{current.version})</span>
      <span className="compare-grid__head compare-grid__head--worker">Worker&apos;s version</span>

      <span className="compare-grid__label">Captured by</span>
      <span className="compare-grid__meta">
        {current.capturedByName} · {deviceLabel(current)}
      </span>
      <span className="compare-grid__meta">
        {submitted.byName} · {deviceLabel(submitted)}
      </span>

      {/* Workers in one area now change each other's records, so the person
          whose version the worker's copy collided with is usually not the one
          who captured the household. */}
      <span className="compare-grid__label">Last change by</span>
      <span className="compare-grid__meta">{current.updatedByName ?? "not recorded"}</span>
      <span className="compare-grid__meta">{submitted.byName}</span>

      <span className="compare-grid__label">When</span>
      <span className="compare-grid__meta">{shortTime(current.updatedAt) ?? "—"}</span>
      {/* "Received", not "captured": record_conflicts stores when the push was
          refused, not when the worker sat with the family. Labelling it as a
          capture time would be a claim this screen cannot support. */}
      <span className="compare-grid__meta">{shortTime(submitted.receivedAt) ?? "—"} (received)</span>

      <span className="compare-grid__label">Version</span>
      <span className="compare-grid__meta">v{current.version}</span>
      <span className="compare-grid__meta">
        edited from v{submitted.baseVersion}, collided with v
        {submitted.collidedWithVersion}
      </span>

      {/* Two copies may come from two versions of the form. Shown, because it
          explains a field that one side has and the other never asked. */}
      <span className="compare-grid__label">Form version</span>
      <span className="compare-grid__meta">v{current.formVersion}</span>
      <span className="compare-grid__meta">v{submitted.formVersion}</span>

      {rows.map(({ key, label, field }) => (
        <Fragment key={key}>
          <span className={`compare-grid__label${mark(key)}`}>{label}</span>
          <span className={`compare-grid__cell${mark(key)}`}>
            {masked.has(key) ? (
              maskedCell(conflict, key, field, current.payload?.[key] ?? null, true)
            ) : (
              <AnswerValue field={field} value={current.payload?.[key] ?? null} recordId={conflict.recordId} />
            )}
          </span>
          <span className={`compare-grid__cell${mark(key)}`}>
            {masked.has(key) ? (
              maskedCell(conflict, key, field, submitted.payload?.[key] ?? null, false)
            ) : (
              <AnswerValue field={field} value={submitted.payload?.[key] ?? null} recordId={conflict.recordId} />
            )}
          </span>
        </Fragment>
      ))}

      {(current.deletedAt || submitted.deleted === true) && (
        <Fragment>
          {/* Either side being a deletion is a different decision from a
              disagreement about answers, and it is the one a supervisor can
              least afford to miss in a column of field values. The worker's
              side has three answers, not two: "not recorded" is shown as such,
              because it is what stops keep-worker from restoring. */}
          <span className="compare-grid__label is-different">Deleted</span>
          <span className="compare-grid__cell is-different">
            {current.deletedAt ? `yes, ${shortTime(current.deletedAt)}` : "no"}
          </span>
          <span className="compare-grid__cell is-different">
            {submitted.deleted === true
              ? "yes — this copy deletes the record"
              : submitted.deleted === false
                ? "no — a live edit"
                : "not recorded"}
          </span>
        </Fragment>
      )}
    </div>
  );
}

/**
 * What a kept_client or merged resolution will overwrite — shown BEFORE it does.
 *
 * Both overwrite the record's current answers, and until migration 002 those
 * answers were then gone from everywhere. They are kept now, but "recoverable
 * from an audit table" is not the same as "the supervisor saw it coming", and a
 * mis-click between two adjacent buttons should cost a second look, not a trip
 * to the database. So the supervisor is shown exactly what is about to be
 * replaced: how many fields, which, and the values that will leave the record.
 *
 * kept_server needs none of this. It writes nothing, so it replaces nothing.
 *
 * Inline rather than window.confirm(), for the reasons RemoveAccountPanel gives:
 * a browser dialog cannot show a table of values, and is dismissed by reflex.
 */
function ReplacementPreview({
  conflict,
  definitions,
  resolution,
  result,
  picks,
  busy,
  onConfirm,
  onBack,
}) {
  const { current, submitted } = conflict;
  // A masked answer is replaced when the worker's side is taken and the
  // server says the two answers differ; the masks alone cannot tell.
  const masked = maskedKeysOf(conflict);
  const takesWorker = (key) => resolution === "kept_client" || picks?.[key] === "worker";
  const replaced = [
    ...[...differingFields(current.payload, result)].filter((key) => !masked.has(key)),
    ...[...masked].filter(
      (key) => takesWorker(key) && (conflict.sensitiveDiffers ?? []).includes(key)
    ),
  ];
  const only = (payload) =>
    Object.fromEntries(replaced.map((field) => [field, payload?.[field] ?? null]));

  // Mirrors conflictRules.js exactly. kept_client takes the worker's existence
  // when it was RECORDED — a deletion deletes, a live edit restores — and leaves
  // it alone when it was not. Merges never change existence.
  const keepingWorker = resolution === "kept_client";
  const deletes = keepingWorker && submitted.deleted === true && !current.deletedAt;
  const restores = keepingWorker && submitted.deleted === false && Boolean(current.deletedAt);
  const staysDeleted = Boolean(current.deletedAt) && !restores;

  const count = replaced.length;
  const fieldsPhrase = `${count} ${count === 1 ? "field" : "fields"}`;

  return (
    <div className="confirm">
      <p className="confirm__title">
        {resolution === "kept_client" ? "Keep the worker's version?" : "Save this merged version?"}
      </p>

      {count === 0 ? (
        <p>No answer on the record changes.</p>
      ) : (
        <>
          <p>
            <strong>{fieldsPhrase}</strong> will be replaced. The values in the
            left column will be removed from the record:
          </p>
          <CompareGrid
            leftLabel={`Removed (now in v${current.version})`}
            rightLabel="Replaced with"
            left={only(current.payload)}
            right={only(result)}
            definitions={[definitions.current, definitions.submitted]}
            maskedKeys={[...masked]}
            maskedDiffers={conflict.sensitiveDiffers ?? []}
          />
        </>
      )}

      {deletes && (
        <p className="danger-text">
          This also <strong>deletes the record</strong>: the worker&apos;s copy was a
          deletion, and keeping it removes the household from the register.
        </p>
      )}

      {restores && (
        <p className="danger-text">
          {/* Stated as plainly as a deletion, because it is the same size of
              decision in the other direction: a household the server removed
              goes back into the register. If it was removed because the family
              withdrew consent, this is the moment to stop. */}
          This also <strong>restores the record</strong>: it was deleted on the
          server, and the worker&apos;s copy is a live edit — keeping it puts the
          household back in the register.
        </p>
      )}

      {staysDeleted && (
        <p className="muted">
          {keepingWorker && submitted.deleted === null
            ? "This record is deleted on the server and stays deleted: whether the worker's copy was a deletion was not recorded, so keeping it cannot restore the record."
            : keepingWorker
              ? "This record is deleted on the server and stays deleted: the worker's copy is a deletion too."
              : `A merge never changes whether a record exists, so this record stays deleted.${
                  submitted.deleted === false
                    ? " To restore it, keep the worker's version instead."
                    : ""
                }`}
        </p>
      )}

      <p className="muted">
        The replaced version is kept with this conflict and stays readable in the
        Resolved tab.
      </p>

      <div className="form-actions">
        <button className={deletes ? "btn btn--danger-solid" : "btn btn--primary"} onClick={onConfirm} disabled={busy}>
          {deletes
            ? "Keep the worker's version and delete the record"
            : restores
              ? "Keep the worker's version and restore the record"
              : count === 0
              ? "Confirm"
              : `Replace ${fieldsPhrase}`}
        </button>
        <button className="btn" onClick={onBack} disabled={busy}>
          Go back
        </button>
      </div>
    </div>
  );
}

/**
 * On a resolved conflict: what the decision replaced.
 *
 * Without this the Resolved tab shows the losing copy beside the record as it
 * stands NOW — which, after a kept_client, are the same thing, and the version
 * that was actually overwritten is nowhere on screen. An audit view that hides
 * the one thing a decision destroyed is worse than none.
 */
function ReplacedByDecision({ conflict, definitions }) {
  if (conflict.resolution === "kept_server") return null;

  if (!conflict.superseded) {
    // Resolved before migration 002. Said plainly rather than rendered as an
    // empty comparison, which would read as "nothing was replaced".
    return (
      <p className="muted">
        The version this decision replaced was not kept — it was resolved before
        replaced versions were recorded, and that content cannot be recovered.
      </p>
    );
  }

  return (
    <>
      <p className="muted">This decision replaced version v{conflict.superseded.version}:</p>
      <CompareGrid
        leftLabel={`Replaced (v${conflict.superseded.version})`}
        rightLabel={`Now (v${conflict.current.version})`}
        left={conflict.superseded.payload}
        right={conflict.current.payload}
        definitions={[definitions.superseded, definitions.current]}
        renderCell={(side, key, field, value) =>
          maskedKeysOf(conflict).has(key)
            ? maskedCell(conflict, key, field, value, side === "right")
            : undefined
        }
      />
    </>
  );
}

/**
 * Field by field: pick a side for each, and the result becomes the new version.
 *
 * Every field starts on the server's value, so a supervisor who only wants one
 * answer from the worker's copy changes one thing.
 *
 * The merge stays on the RECORD's form version — the server checks it against
 * that version and refuses any other key — so the rows are that version's
 * fields. An answer the worker gave to a question only their newer version
 * asks has nowhere to go in a merge; it is named below the grid, and keeping
 * the worker's version is how to keep it.
 */
function MergeEditor({ conflict, definitions, onCancel, onSubmit, busy, locked }) {
  // `locked` while the replacement preview is open. The preview describes the
  // picks as they were when Save was pressed; letting them change underneath it
  // would have the supervisor confirm one merge and send another.
  const frozen = busy || locked;
  const { current, submitted } = conflict;
  const target = definitions.current;
  // Without the record's definition on this device, the keys either copy holds
  // are all there is to go on; the server still has the final say.
  const rows = target
    ? target.fields.map((field) => ({ key: field.key, label: field.label, field }))
    : describeFields([current.payload, submitted.payload], [definitions.submitted]);
  const keys = rows.map((row) => row.key);
  const differs = conflictDiffers(conflict);
  const dropped = describeFields([submitted.payload], [definitions.submitted]).filter(
    ({ key }) => !keys.includes(key) && (submitted.payload?.[key] ?? null) !== null
  );

  const [picks, setPicks] = useState(() =>
    Object.fromEntries(keys.map((key) => [key, "server"]))
  );

  const build = () =>
    Object.fromEntries(
      keys.map((key) => [
        key,
        (picks[key] === "worker" ? submitted.payload?.[key] : current.payload?.[key]) ?? null,
      ])
    );

  return (
    <div className="stack">
      <p className="muted">
        Choose a side for each field. Fields the two versions disagree about are
        marked Changed; the rest are identical either way. The merged record stays on form
        version {current.formVersion}. A sensitive answer shows masked here; the
        server keeps the real answer from the side you pick.
      </p>

      <div className="compare-grid compare-grid--merge">
        <span className="compare-grid__head">Field</span>
        <span className="compare-grid__head compare-grid__head--server">Server version (v{current.version})</span>
        <span className="compare-grid__head compare-grid__head--worker">Worker&apos;s version</span>

        {rows.map(({ key, label, field }) => {
          const mark = differs.has(key) ? " is-different" : "";
          const pick = picks[key];
          return (
            <Fragment key={key}>
              <span className={`compare-grid__label${mark}`}>{label}</span>
              <span className={`compare-grid__cell${mark}`}>
                <button
                  type="button"
                  className="pick"
                  aria-pressed={pick === "server"}
                  onClick={() => setPicks((p) => ({ ...p, [key]: "server" }))}
                  disabled={frozen}
                >
                  {formatValue(field, current.payload?.[key] ?? null)}
                  <span className="pick__mark" aria-hidden="true">
                    ✓ Chosen
                  </span>
                </button>
              </span>
              <span className={`compare-grid__cell${mark}`}>
                <button
                  type="button"
                  className="pick"
                  aria-pressed={pick === "worker"}
                  onClick={() => setPicks((p) => ({ ...p, [key]: "worker" }))}
                  disabled={frozen}
                >
                  {formatValue(field, submitted.payload?.[key] ?? null)}
                  <span className="pick__mark" aria-hidden="true">
                    ✓ Chosen
                  </span>
                </button>
              </span>
            </Fragment>
          );
        })}
      </div>

      {dropped.length > 0 && (
        <p className="danger-text">
          The worker also answered{" "}
          <strong>{dropped.map(({ label }) => label).join(", ")}</strong>, which form version{" "}
          {current.formVersion} does not ask, so a merge cannot keep{" "}
          {dropped.length === 1 ? "that answer" : "those answers"}. To keep{" "}
          {dropped.length === 1 ? "it" : "them"}, keep the worker&apos;s version instead.
        </p>
      )}

      {!locked && (
        <div className="form-actions">
          <button className="btn btn--primary" onClick={() => onSubmit(build(), picks)} disabled={busy}>
            Save merged version
          </button>
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function ConflictCard({ conflict, catalog, onResolve, busy, merging, onMerge, onCancelMerge }) {
  const definitions = definitionsOf(conflict, catalog);
  const open = conflict.status === "open";
  // A resolution that overwrites the record, waiting on the supervisor to see
  // what it replaces: { resolution, payload }. kept_server never lands here.
  const [pending, setPending] = useState(null);

  const confirmPending = () =>
    onResolve(conflict, pending.resolution, pending.payload, pending.picks);

  return (
    <li className="card">
      <div className="card__header">
        <div>
          <h2 className="card__title">{summarise(conflict.current.payload, definitions.current)}</h2>
          <p className="card__subtitle">
            <span className="code">{conflict.shortCode ?? short(conflict.recordId)}</span> ·{" "}
            {conflict.areaName ? `${conflict.areaName} · ` : ""}
            {conflict.submitted.formType} · raised {shortTime(conflict.createdAt)}
          </p>
        </div>
        <span className={open ? "chip chip--conflict" : "chip chip--approved"}>{open ? "Open conflict" : "Resolved"}</span>
      </div>

      <div className="card__body">
        {!open && (
          <p className="muted">
            {/* Resolved conflicts stay listed rather than disappearing. The losing
                payload is the audit trail for a decision taken about someone's
                data, and a decision nobody can look at afterwards is not much of a
                record. */}
            Resolved: <strong>{RESOLUTION_LABEL[conflict.resolution] ?? conflict.resolution}</strong>, by{" "}
            {conflict.resolvedBy?.name ?? "a supervisor"} at{" "}
            {shortTime(conflict.resolvedAt)} (server time). Both versions are kept
            below.
          </p>
        )}

        <VersionCompare conflict={conflict} definitions={definitions} />

        {!open && <ReplacedByDecision conflict={conflict} definitions={definitions} />}

        {open && merging && (
          <MergeEditor
            conflict={conflict}
            definitions={definitions}
            busy={busy}
            locked={pending !== null}
            onCancel={onCancelMerge}
            onSubmit={(payload, picks) => setPending({ resolution: "merged", payload, picks })}
          />
        )}

        {open && pending && (
          <ReplacementPreview
            conflict={conflict}
            definitions={definitions}
            resolution={pending.resolution}
            // What the record's answers will be afterwards: the worker's copy
            // whole, or the supervisor's assembled merge.
            result={pending.payload ?? conflict.submitted.payload}
            picks={pending.picks}
            busy={busy}
            onConfirm={confirmPending}
            onBack={() => setPending(null)}
          />
        )}
      </div>

      {open && !merging && !pending && (
        <div className="card__footer">
          <span className="card__footer-label">Resolve</span>
          {/* Straight through: kept_server writes nothing, so there is nothing
              to preview and nothing it could replace. */}
          <button className="btn" onClick={() => onResolve(conflict, "kept_server")} disabled={busy}>
            Keep the server&apos;s version
          </button>
          <button
            className="btn"
            onClick={() => setPending({ resolution: "kept_client", payload: undefined })}
            disabled={busy}
          >
            Keep the worker&apos;s version
          </button>
          <button className="btn btn--primary" onClick={() => onMerge(conflict)} disabled={busy}>
            Merge field by field
          </button>
        </div>
      )}
    </li>
  );
}

export default function ConflictReviewScreen() {
  const [status, setStatus] = useState("open");
  const [conflicts, setConflicts] = useState([]);
  const [page, setPage] = useState({ hasMore: false, nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [mergingId, setMergingId] = useState(null);
  const [result, setResult] = useState(null);
  // Bumped by anything that wants the queue re-read: the Refresh button, and
  // every resolution, because resolving moves a row from one tab to the other.
  const [reloadToken, setReloadToken] = useState(0);
  const catalog = useFormCatalog();

  const applyPage = useCallback((data, append) => {
    setConflicts((rows) => (append ? [...rows, ...data.conflicts] : data.conflicts));
    setPage({ hasMore: data.hasMore, nextCursor: data.nextCursor });
    setError(null);
    setLoading(false);
  }, []);

  const applyError = useCallback((err, append) => {
    // Nothing stale is left on screen behind the message. A supervisor acting on
    // a cached queue would be deciding against a version of the world that has
    // moved, and this is the one screen where a stale read turns into a write
    // about somebody's data.
    if (!append) setConflicts([]);
    setError(describe(err));
    setLoading(false);
  }, []);

  // No setState in the effect body — state is set from the promise callbacks, so
  // a tab switch does not cascade renders. The `loading` flag is raised by the
  // handler that triggers the read, which is an event and may set state freely.
  useEffect(() => {
    let cancelled = false;
    // The conflicts may name a form version published since this device last
    // synced. This screen is online anyway, so the forms are asked for with
    // every read; useFormCatalog picks them up when they land. A failure leaves
    // the screen labelling such a version by its keys.
    void refreshForms().catch(() => {});
    listConflicts({ status })
      .then((data) => {
        if (!cancelled) applyPage(data, false);
      })
      .catch((err) => {
        if (!cancelled) applyError(err, false);
      });
    return () => {
      cancelled = true;
    };
  }, [status, reloadToken, applyPage, applyError]);

  function reload(nextStatus = status) {
    setLoading(true);
    setResult(null);
    setMergingId(null);
    if (nextStatus !== status) setStatus(nextStatus);
    else setReloadToken((token) => token + 1);
  }

  async function loadMore() {
    setLoading(true);
    try {
      applyPage(await listConflicts({ status, after: page.nextCursor }), true);
    } catch (err) {
      applyError(err, true);
    }
  }

  async function handleResolve(conflict, resolution, payload, picks) {
    setBusyId(conflict.id);
    setError(null);
    setResult(null);
    try {
      const answer = await resolveConflict(conflict.id, resolution, payload, picks);
      setMergingId(null);
      setResult(
        answer.recordDeleted
          ? `Saved. The record is deleted (version ${answer.version}), and the version it replaced is kept with the conflict.`
          : answer.recordRestored
            ? `Saved. The record is restored (version ${answer.version}): the household is back in the register, and the version it replaced is kept with the conflict.`
            : answer.recordChanged
            ? `Saved. The record is now version ${answer.version} and will reach every device on their next sync. The version it replaced is kept with the conflict.`
            : "Saved. The record was already right, so nothing was rewritten."
      );
      setReloadToken((token) => token + 1);
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Conflicts"
        onlineOnly
        // Said plainly and up front, because it is the one place in the app
        // where this is true, and a supervisor who discovers it by pressing a
        // button in a village with no signal has been misled by the rest.
        description="Two devices changed the same record. Both versions are kept until someone decides. This screen needs a connection — deciding is a server-side write and cannot be queued offline."
      />

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Conflict status">
          <button
            className="segmented__tab"
            aria-pressed={status === "open"}
            onClick={() => reload("open")}
            disabled={status === "open"}
          >
            Open
          </button>
          <button
            className="segmented__tab"
            aria-pressed={status === "resolved"}
            onClick={() => reload("resolved")}
            disabled={status === "resolved"}
          >
            Resolved
          </button>
        </div>
        <button className="btn" onClick={() => reload()} disabled={loading}>
          <Icon name="refresh" className="btn__icon" />
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error && conflicts.length > 0 && <p className="notice notice--warn">{error}</p>}
      {result && (
        <p role="status" className="notice notice--ok">
          {result}
        </p>
      )}

      {conflicts.length === 0 ? (
        <section className="card">
          {loading ? (
            <StateMessage tone="loading" title="Loading conflicts…" />
          ) : error ? (
            <StateMessage tone="error" title="The conflicts could not be loaded.">
              {error}
            </StateMessage>
          ) : (
            <StateMessage title={status === "open" ? "Nothing waiting to be decided." : "Nothing resolved yet."}>
              {status === "open" ? "When two devices change the same record, both versions wait here." : null}
            </StateMessage>
          )}
        </section>
      ) : (
        <ul className="list-reset stack stack--lg">
          {conflicts.map((conflict) => (
            <ConflictCard
              key={conflict.id}
              conflict={conflict}
              catalog={catalog}
              busy={busyId === conflict.id}
              merging={mergingId === conflict.id}
              onMerge={(c) => setMergingId(c.id)}
              onCancelMerge={() => setMergingId(null)}
              onResolve={handleResolve}
            />
          ))}
        </ul>
      )}

      {page.hasMore && (
        <div>
          <button className="btn" onClick={loadMore} disabled={loading}>
            Load more
          </button>
        </div>
      )}
    </div>
  );
}

function describe(error) {
  if (error instanceof NotAuthenticatedError) {
    return "This device has no session with the server. Sign in again while you have a connection.";
  }
  if (error instanceof NetworkError) {
    return "Could not reach the server. Conflicts can only be resolved online — nothing has been lost, and both versions are still kept.";
  }
  // Covers the 409 a second resolution gets: the conflict is already decided,
  // and the refresh below will show it in the resolved tab.
  return error.message;
}
