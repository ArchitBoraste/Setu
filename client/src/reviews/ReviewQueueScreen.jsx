import { Fragment, useCallback, useEffect, useId, useState } from "react";
import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { shortTime } from "../lib/time.js";
import { describeFields, findDefinition, summarise } from "../forms/formRules.js";
import { useFormCatalog } from "../forms/useFormCatalog.js";
import { refreshForms } from "../sync/formSync.js";
import AnswerValue from "../forms/AnswerValue.jsx";
import { getRecordForReview, listReviewQueue, submitReview } from "./reviewService.js";
import RevealField from "../masking/RevealField.jsx";
import { withdrawConsent } from "../masking/revealService.js";
import { WITHDRAWAL_REASON, withdrawalReasonProblem } from "../consent/consentRules.js";
import { Icon, PageHeader, StateMessage } from "../console/ConsoleUi.jsx";
import {
  MAX_REMARKS_LENGTH,
  REVIEW_DECISION,
  remarksLength,
  remarksProblem,
} from "./reviewRules.js";

// The review queue in the supervisor console (styles/console.css): a table of
// records, and one record at a time beside the decision about it.
//
// ONLINE-ONLY, and says so: a review is a decision about one version of a
// record, taken against the record as the server holds it now (see
// reviewService.js). Offline the screen draws nothing but that sentence.
//
// Drawn for supervisors and admins — a choice about what to RENDER. What keeps
// a field worker out is the server: every route this calls checks the role in
// the verified token and then in the database.
//
// Remarks are a person's free text about somebody's work, and they are shown
// as text, always: React escapes them, and nothing here builds markup from them.
//
// Sensitive answers arrive masked (server/reviews/reviewViews.js) and are
// shown masked, each with a Reveal that asks the server, with a reason it
// logs. Withdrawing a household's consent is here too, on the record view: it
// is a supervisor's decision about one record, made online, like a review.

const OFFLINE_MESSAGE = "Reviewing records needs an internet connection.";

const TABS = [
  { status: "pending", label: "Pending" },
  { status: "approved", label: "Approved" },
  { status: "rejected", label: "Rejected" },
];

const DECISION_LABEL = {
  [REVIEW_DECISION.APPROVED]: "Approved",
  [REVIEW_DECISION.REJECTED]: "Rejected",
};

const STATUS_CHIP = {
  pending: { tone: "pending", label: "Pending review" },
  [REVIEW_DECISION.APPROVED]: { tone: "approved", label: "Approved" },
  [REVIEW_DECISION.REJECTED]: { tone: "rejected", label: "Rejected" },
};

function StatusChip({ status }) {
  const chip = STATUS_CHIP[status] ?? { tone: "pending", label: status };
  return <span className={`chip chip--${chip.tone}`}>{chip.label}</span>;
}

// UUIDs are unreadable at full length and a supervisor only ever needs to tell
// two of them apart, never to retype one.
const short = (id) => (typeof id === "string" ? id.slice(0, 8) : "—");
// What the record is called: its short code, the name a worker uses for it,
// or the start of its id for a record an older build sent without one.
const recordName = (shortCode, id) => shortCode ?? short(id);

function describe(error) {
  if (error instanceof NotAuthenticatedError) {
    return "This device has no session with the server. Sign in again while you have a connection.";
  }
  if (error instanceof NetworkError) {
    return `Could not reach the server. ${OFFLINE_MESSAGE} Nothing was sent.`;
  }
  if (error instanceof ApiError && error.status === 403) {
    return "Only supervisors and admins can review records. If your role was changed, sign out and sign in again.";
  }
  return error.message;
}

/**
 * Why the server refused a review with a 409, in words a supervisor can act on.
 * Each one is followed by a fresh read of the record, so the screen beneath the
 * message is already the record as it now stands.
 */
function refusalMessage(body) {
  switch (body?.reason) {
    case "stale_version":
      return `This record was changed after you opened it${
        Number.isInteger(body.currentVersion) ? ` — it is now version ${body.currentVersion}` : ""
      }. Nothing was saved. It has been reloaded below: read the answers again before you decide. Your remarks are kept.`;
    case "deleted":
      return "This record was deleted after you opened it, so there is nothing left to review. Nothing was saved.";
    case "open_conflict":
      return "Two devices changed this record and nobody has decided which version stands. Resolve the conflict under Conflicts first, then review the version that results. Nothing was saved.";
    default:
      return body?.error ?? "The server refused this review. Nothing was saved.";
  }
}

/** One decision, its author, its time and its remarks. */
function ReviewNote({ review, lead, currentVersion }) {
  const isReject = review.decision === REVIEW_DECISION.REJECTED;
  return (
    <div>
      <span className="muted">
        {lead ? `${lead} ` : ""}
        <strong>{DECISION_LABEL[review.decision] ?? review.decision}</strong> (version{" "}
        {review.recordVersion}
        {currentVersion !== undefined && review.recordVersion !== currentVersion
          ? `, now ${currentVersion}`
          : ""}
        ) by {review.reviewedByName ?? "a reviewer no longer listed"},{" "}
        {shortTime(review.reviewedAt)} (server time)
      </span>
      {review.remarks && <p className={isReject ? "remarks remarks--rejected" : "remarks"}>{review.remarks}</p>}
    </div>
  );
}

function QueueRow({ item, catalog, onOpen }) {
  const definition = findDefinition(catalog, item.formType, item.formVersion);
  return (
    <tr>
      <td>
        <span className="code">{recordName(item.shortCode, item.recordId)}</span>
      </td>
      <td>
        <div className="cell-primary">{summarise(item.payload, definition)}</div>
        <div className="cell-meta">
          Captured by {item.createdByName} · last change by {item.updatedByName ?? "not recorded"},{" "}
          {shortTime(item.updatedAt)}
        </div>
      </td>
      <td>{item.areaName ?? "no area"}</td>
      <td className="num">{item.version}</td>
      <td>
        <div className="chip-row">
          {item.review ? (
            <StatusChip status={item.review.decision} />
          ) : (
            <span className="chip chip--pending">{item.lastReview ? "Changed since review" : "Pending review"}</span>
          )}
          {item.hasOpenConflict && <span className="chip chip--conflict">Open conflict</span>}
        </div>

        {item.review && <ReviewNote review={item.review} />}

        {/* On the Pending tab, a record that has been reviewed before came back
            because it was changed since. What it was sent back for is the first
            thing the supervisor needs to check the fix against. */}
        {!item.review && item.lastReview && (
          <ReviewNote review={item.lastReview} lead="Changed since it was" currentVersion={item.version} />
        )}

        {item.hasOpenConflict && (
          <p className="cell-meta">Resolve it under Conflicts before reviewing this record.</p>
        )}
      </td>
      <td className="actions">
        <button className="btn btn--sm" onClick={() => onOpen(item.recordId)}>
          Open
        </button>
      </td>
    </tr>
  );
}

/** How the household's consent was recorded, when the form asked for it. */
function ConsentLine({ record }) {
  if (record.consentWithdrawnAt) {
    return (
      <p className="notice notice--warn">
        The household withdrew consent ({shortTime(record.consentWithdrawnAt)}, server time). Its
        answers were erased here, in conflicts, duplicate flags and review remarks, and are
        removed from every phone at its next sync.
      </p>
    );
  }
  const consent = record.consent;
  if (!consent) return <p className="muted">No consent recorded: this record&apos;s form version did not ask for it.</p>;
  return (
    <p className="muted">
      Consent given ({consent.method}) on form v{consent.formVersion}, {consent.capturedAt.slice(0, 10)}{" "}
      by the phone&apos;s clock.
    </p>
  );
}

/**
 * Withdrawing a household's consent: an erasure, confirmed with a reason.
 * Inline rather than window.confirm(), because the consequence needs saying.
 */
function WithdrawConsent({ record, busy, onWithdrawn, setBusy }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState(null);
  const problem = withdrawalReasonProblem(reason);

  async function submit() {
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await withdrawConsent(record.id, reason.trim());
      onWithdrawn(answer);
    } catch (err) {
      if (err instanceof ApiError && err.body?.reason === "already_withdrawn") {
        onWithdrawn(null);
      } else {
        setError(describe(err));
      }
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <div>
        <button type="button" className="btn btn--danger btn--sm" onClick={() => setOpen(true)} disabled={busy}>
          Withdraw consent…
        </button>
      </div>
    );
  }
  return (
    <div className="confirm">
      <p>
        <strong>Withdraw this household&apos;s consent?</strong> Its answers are erased on the
        server: this record, any conflict copies, duplicate flags that name it, and review
        remarks. Every phone deletes its copy at its next sync, including edits not yet sent.
        The record&apos;s code and the fact that consent was given and withdrawn are kept. This
        cannot be undone.
      </p>
      <label className="form-field">
        Reason
        <span className="form-field__hint">
          {WITHDRAWAL_REASON.min}–{WITHDRAWAL_REASON.max} characters, kept in the consent log. Do
          not write the household&apos;s details here.
        </span>
        <textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} disabled={busy} />
      </label>
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="btn btn--danger-solid" onClick={submit} disabled={busy || problem !== null}>
          Withdraw consent and erase
        </button>
        <button type="button" className="btn" onClick={() => setOpen(false)} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * One record, read fresh from the server, and the decision about it.
 *
 * Always read again on opening, never shown from the queue's copy: the queue
 * may be minutes old, and a review names the version it is about. After any
 * 409 the record is read again, so the supervisor decides against what is
 * there now.
 */
function RecordReview({ recordId, catalog, onClose }) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // { tone, text } | null
  const countId = useId();

  // State is set from the promise callbacks, never in the effect body.
  useEffect(() => {
    let cancelled = false;
    getRecordForReview(recordId)
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        // Nothing stale left on screen to decide against.
        setData(null);
        setLoadError(error);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [recordId, reloadToken]);

  function reload() {
    setLoading(true);
    setReloadToken((token) => token + 1);
  }

  async function decide(decision) {
    const problem = remarksProblem(decision, remarks);
    if (problem) {
      setNotice({ tone: "warn", text: problem });
      return;
    }
    const version = data.record.version;
    setBusy(true);
    setNotice(null);
    try {
      const answer = await submitReview(recordId, {
        decision,
        remarks: remarks.trim(),
        version,
      });
      onClose({
        tone: "ok",
        text:
          answer.decision === REVIEW_DECISION.REJECTED
            ? `Rejected version ${answer.recordVersion}. Field workers see your remarks after their next sync; the record comes back to Pending when it is changed.`
            : `Approved version ${answer.recordVersion}.`,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setNotice({ tone: "warn", text: refusalMessage(error.body) });
        reload();
      } else if (error instanceof ApiError && error.status === 404) {
        // Gone from this organisation's register — back to a queue read afresh.
        onClose({ tone: "warn", text: "That record is no longer in your organisation's register. Nothing was saved." });
      } else {
        setNotice({ tone: "warn", text: describe(error) });
      }
    } finally {
      setBusy(false);
    }
  }

  const back = (
    <button className="btn btn--ghost" onClick={() => onClose(null)} disabled={busy}>
      ← Back to the queue
    </button>
  );

  if (loadError) {
    return (
      <div className="stack">
        <div className="toolbar">{back}</div>
        {notice && <p className={`notice notice--${notice.tone}`}>{notice.text}</p>}
        <StateMessage tone="error" title="This record could not be opened.">
          {loadError instanceof ApiError && loadError.status === 404
            ? "That record is no longer in your organisation's register."
            : describe(loadError)}
        </StateMessage>
      </div>
    );
  }
  if (!data) {
    return (
      <div className="stack">
        <div className="toolbar">{back}</div>
        <StateMessage tone="loading" title="Loading the record…" />
      </div>
    );
  }

  const { record, status, review, history } = data;
  const definition = findDefinition(catalog, record.formType, record.formVersion);
  const rows = describeFields([record.payload], [definition]);
  const deleted = record.deletedAt != null;
  const withdrawn = record.consentWithdrawnAt != null;
  const blocked = deleted || withdrawn || record.hasOpenConflict;
  const masked = new Set(record.maskedFields ?? []);
  const length = remarksLength(remarks);
  const frozen = busy || loading;

  return (
    <div className="stack stack--lg">
      <div className="toolbar">
        {back}
        <button className="btn" onClick={reload} disabled={frozen}>
          <Icon name="refresh" className="btn__icon" />
          {loading ? "Loading…" : "Reload"}
        </button>
      </div>

      {notice && (
        <p role={notice.tone === "warn" ? "alert" : "status"} className={`notice notice--${notice.tone}`}>
          {notice.text}
        </p>
      )}

      <div className="review-layout">
        <div className="stack stack--lg">
          <section className="card">
            <div className="card__header">
              <div>
                <h2 className="card__title">{summarise(record.payload, definition)}</h2>
                <p className="card__subtitle">
                  <span className="code">{recordName(record.shortCode, record.id)}</span> ·{" "}
                  {record.areaName ?? "no area"} · {record.formType} form v{record.formVersion} ·{" "}
                  <strong>version {record.version}</strong>
                </p>
                <p className="card__subtitle">
                  Captured by {record.createdByName}, {shortTime(record.createdAt)} · last change by{" "}
                  {record.updatedByName ?? "not recorded"}, {shortTime(record.updatedAt)} (server time)
                </p>
              </div>
              <StatusChip status={status} />
            </div>

            {rows.length === 0 ? (
              <StateMessage title="No answers." />
            ) : (
              <div className="kv">
                {rows.map(({ key, label, field }) => (
                  <Fragment key={key}>
                    <span className="kv__label">{label}</span>
                    <span>
                      {masked.has(key) ? (
                        <RevealField
                          recordId={record.id}
                          fieldKey={key}
                          field={field}
                          value={record.payload?.[key] ?? null}
                        />
                      ) : (
                        <AnswerValue field={field} value={record.payload?.[key] ?? null} recordId={record.id} />
                      )}
                    </span>
                  </Fragment>
                ))}
              </div>
            )}
          </section>

          {history.length > 0 && (
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">Review history</h2>
              </div>
              <div className="card__body">
                <ul className="list-reset history">
                  {history.map((entry) => (
                    <li key={entry.id}>
                      <ReviewNote review={entry} currentVersion={record.version} />
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          )}
        </div>

        <aside className="review-layout__aside" aria-label="Decision">
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Decision</h2>
            </div>
            <div className="card__body">
              {review ? (
                <ReviewNote review={review} lead="This version is" />
              ) : (
                <p className="muted">
                  {status === "pending" && history.length > 0
                    ? "Changed since its last review — this version has not been reviewed."
                    : "Not reviewed yet."}
                </p>
              )}

              {withdrawn ? null : deleted ? (
                <p className="notice notice--warn">
                  This record was deleted ({shortTime(record.deletedAt)}). There is nothing to review.
                </p>
              ) : record.hasOpenConflict ? (
                <p className="notice notice--warn">
                  This record has an open conflict. Resolve it under Conflicts first: a review now would
                  be about a version that the resolution may replace.
                </p>
              ) : null}

              {!blocked && (
                <>
                  <label className="form-field">
                    Remarks
                    <span className="form-field__hint">
                      Required to reject, optional to approve. The field workers in this area see them
                      exactly as written.
                    </span>
                    <textarea
                      rows={5}
                      value={remarks}
                      onChange={(e) => setRemarks(e.target.value)}
                      disabled={frozen}
                      aria-describedby={countId}
                    />
                  </label>
                  <p
                    id={countId}
                    className={length > MAX_REMARKS_LENGTH ? "char-count char-count--over" : "char-count"}
                  >
                    {length} / {MAX_REMARKS_LENGTH} characters
                  </p>
                  <div className="decision-actions">
                    <button
                      className="btn btn--primary"
                      onClick={() => decide(REVIEW_DECISION.APPROVED)}
                      disabled={frozen || remarksProblem(REVIEW_DECISION.APPROVED, remarks) !== null}
                    >
                      Approve version {record.version}
                    </button>
                    <button
                      className="btn btn--danger"
                      onClick={() => decide(REVIEW_DECISION.REJECTED)}
                      disabled={frozen || remarksProblem(REVIEW_DECISION.REJECTED, remarks) !== null}
                    >
                      Reject and send back
                    </button>
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Household consent</h2>
            </div>
            <div className="card__body">
              <ConsentLine record={record} />
              {!withdrawn && (
                <WithdrawConsent
                  record={record}
                  busy={frozen}
                  setBusy={setBusy}
                  onWithdrawn={(answer) =>
                    onClose({
                      tone: "ok",
                      text: answer
                        ? `Consent withdrawn for record ${recordName(record.shortCode, record.id)}. Its answers are erased on the server${
                            answer.conflictsClosed > 0 ? `, ${answer.conflictsClosed} open conflict closed` : ""
                          }; phones delete their copies at their next sync.`
                        : "Consent for this record had already been withdrawn.",
                    })
                  }
                />
              )}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

/**
 * Mounted only while the browser reports a connection, so going offline throws
 * the queue away with it, and coming back starts from a fresh read.
 */
function ReviewPanels() {
  const [status, setStatus] = useState("pending");
  const [items, setItems] = useState([]);
  const [page, setPage] = useState({ hasMore: false, nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null); // { tone, text } | null
  const [openId, setOpenId] = useState(null);
  // Bumped by anything that wants the queue re-read: Refresh, and coming back
  // from a record, since a decision moves it from one tab to another.
  const [reloadToken, setReloadToken] = useState(0);
  const catalog = useFormCatalog();

  const applyPage = useCallback((data, append) => {
    setItems((rows) => (append ? [...rows, ...data.records] : data.records));
    setPage({ hasMore: data.hasMore, nextCursor: data.nextCursor });
    setError(null);
    setLoading(false);
  }, []);

  const applyError = useCallback((err, append) => {
    // Nothing stale left on screen behind the message.
    if (!append) setItems([]);
    setError(describe(err));
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Records may be on a form version this device has not seen yet. Asked for
    // with every read; useFormCatalog picks them up when they land.
    void refreshForms().catch(() => {});
    listReviewQueue({ status })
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
    if (nextStatus !== status) setStatus(nextStatus);
    else setReloadToken((token) => token + 1);
  }

  async function loadMore() {
    setLoading(true);
    try {
      applyPage(await listReviewQueue({ status, after: page.nextCursor }), true);
    } catch (err) {
      applyError(err, true);
    }
  }

  function closeRecord(outcome) {
    setOpenId(null);
    setLoading(true);
    setResult(outcome);
    setReloadToken((token) => token + 1);
  }

  if (openId) {
    return <RecordReview key={openId} recordId={openId} catalog={catalog} onClose={closeRecord} />;
  }

  return (
    <div className="stack">
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Review status">
          {TABS.map((tab) => (
            <button
              key={tab.status}
              className="segmented__tab"
              aria-pressed={status === tab.status}
              onClick={() => reload(tab.status)}
              disabled={status === tab.status}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button className="btn" onClick={() => reload()} disabled={loading}>
          <Icon name="refresh" className="btn__icon" />
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error && items.length > 0 && <p className="notice notice--warn">{error}</p>}
      {result && (
        <p role={result.tone === "warn" ? "alert" : "status"} className={`notice notice--${result.tone}`}>
          {result.text}
        </p>
      )}

      <section className="card">
        {loading && items.length === 0 ? (
          <StateMessage tone="loading" title="Loading the queue…" />
        ) : error && items.length === 0 ? (
          <StateMessage tone="error" title="The queue could not be loaded.">
            {error}
          </StateMessage>
        ) : items.length === 0 ? (
          <StateMessage
            title={
              status === "pending"
                ? "Nothing waiting for review."
                : status === "approved"
                  ? "No approved records."
                  : "No records sent back."
            }
          >
            {status === "pending" ? "Records appear here when a field worker's change reaches the server." : null}
          </StateMessage>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Record</th>
                  <th>Household</th>
                  <th>Area</th>
                  <th className="num">Version</th>
                  <th>Review</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <QueueRow key={item.recordId} item={item} catalog={catalog} onOpen={setOpenId} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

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

export default function ReviewQueueScreen({ online }) {
  return (
    <div className="page">
      <PageHeader
        title="Review queue"
        onlineOnly
        // Said up front, like Conflicts and Dashboard: one of the places in the
        // app that do not work offline.
        description="Approve captured records, or send them back with remarks. A decision is about the version you read; if the record changes, it comes back here. This screen needs a connection — a review is a server-side decision and cannot be queued offline."
      />
      {/* navigator.onLine is trusted only in this direction: "offline" means no
          network interface at all. Online proves nothing, so a failed request
          says so as well. */}
      {online ? <ReviewPanels /> : <StateMessage tone="offline" title={OFFLINE_MESSAGE} />}
    </div>
  );
}
