import { Fragment, useCallback, useEffect, useState } from "react";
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
import {
  MAX_REMARKS_LENGTH,
  REVIEW_DECISION,
  remarksLength,
  remarksProblem,
} from "./reviewRules.js";

// Temporary review screen, matching the rest of the app: minimal inline
// styling, enough to prove the decision path works end to end. A teammate
// builds the real UI later.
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

const styles = {
  section: { marginTop: "2rem", borderTop: "1px solid #ddd", paddingTop: "1rem" },
  muted: { color: "#666", fontSize: 14 },
  tabs: { display: "flex", gap: "0.5rem", margin: "0.5rem 0", flexWrap: "wrap" },
  card: {
    border: "1px solid #ddd",
    borderRadius: 4,
    padding: "0.75rem",
    marginBottom: "0.75rem",
  },
  notice: (tone) => ({
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: `1px solid ${tone === "warn" ? "#b45309" : "#15803d"}`,
    background: tone === "warn" ? "#fffbeb" : "#f0fdf4",
    color: "#111",
  }),
  answers: {
    display: "grid",
    gridTemplateColumns: "10rem 1fr",
    gap: "0.25rem 0.75rem",
    fontSize: 13,
    margin: "0.5rem 0",
    padding: "0.5rem",
    background: "#fafafa",
    border: "1px solid #eee",
    color: "#111",
    textAlign: "left",
  },
  // pre-wrap keeps the reviewer's line breaks; anywhere stops one long word
  // from pushing the page sideways on a phone.
  remarks: {
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    margin: "0.25rem 0",
    padding: "0.4rem 0.6rem",
    borderLeft: "3px solid #ccc",
    fontSize: 14,
    textAlign: "left",
  },
  rejected: { borderLeftColor: "#b91c1c" },
  textarea: { display: "block", width: "100%", boxSizing: "border-box", marginTop: 4, fontSize: 14 },
  over: { color: "#b91c1c" },
  history: { listStyle: "none", padding: 0, margin: "0.25rem 0" },
};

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
      <span style={styles.muted}>
        {lead ? `${lead} ` : ""}
        <strong>{DECISION_LABEL[review.decision] ?? review.decision}</strong> (version{" "}
        {review.recordVersion}
        {currentVersion !== undefined && review.recordVersion !== currentVersion
          ? `, now ${currentVersion}`
          : ""}
        ) by {review.reviewedByName ?? "a reviewer no longer listed"},{" "}
        {shortTime(review.reviewedAt)} (server time)
      </span>
      {review.remarks && (
        <p style={{ ...styles.remarks, ...(isReject ? styles.rejected : {}) }}>{review.remarks}</p>
      )}
    </div>
  );
}

function QueueCard({ item, catalog, onOpen }) {
  const definition = findDefinition(catalog, item.formType, item.formVersion);
  return (
    <li style={styles.card}>
      <strong>{summarise(item.payload, definition)}</strong>{" "}
      <span style={styles.muted}>
        {item.areaName ?? "no area"} · record {recordName(item.shortCode, item.recordId)} · version {item.version}
      </span>
      <div style={styles.muted}>
        Captured by {item.createdByName} · last change by {item.updatedByName ?? "not recorded"},{" "}
        {shortTime(item.updatedAt)}
      </div>

      {item.review && <ReviewNote review={item.review} />}

      {/* On the Pending tab, a record that has been reviewed before came back
          because it was changed since. What it was sent back for is the first
          thing the supervisor needs to check the fix against. */}
      {!item.review && item.lastReview && (
        <ReviewNote review={item.lastReview} lead="Changed since it was" currentVersion={item.version} />
      )}

      {item.hasOpenConflict && (
        <p style={styles.notice("warn")}>
          Open conflict: resolve it under Conflicts before reviewing this record.
        </p>
      )}

      <p style={{ marginBottom: 0 }}>
        <button onClick={() => onOpen(item.recordId)}>Open</button>
      </p>
    </li>
  );
}

/** How the household's consent was recorded, when the form asked for it. */
function ConsentLine({ record }) {
  if (record.consentWithdrawnAt) {
    return (
      <p style={styles.notice("warn")}>
        The household withdrew consent ({shortTime(record.consentWithdrawnAt)}, server time). Its
        answers were erased here, in conflicts, duplicate flags and review remarks, and are
        removed from every phone at its next sync.
      </p>
    );
  }
  const consent = record.consent;
  if (!consent) return null;
  return (
    <p style={styles.muted}>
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
      <p>
        <button type="button" onClick={() => setOpen(true)} disabled={busy}>
          Withdraw consent…
        </button>
      </p>
    );
  }
  return (
    <div style={{ ...styles.notice("warn"), margin: "0.75rem 0" }}>
      <p style={{ marginTop: 0 }}>
        <strong>Withdraw this household&apos;s consent?</strong> Its answers are erased on the
        server: this record, any conflict copies, duplicate flags that name it, and review
        remarks. Every phone deletes its copy at its next sync, including edits not yet sent.
        The record&apos;s code and the fact that consent was given and withdrawn are kept. This
        cannot be undone.
      </p>
      <label style={{ display: "block", fontSize: 14, textAlign: "left" }}>
        Reason ({WITHDRAWAL_REASON.min}–{WITHDRAWAL_REASON.max} characters, kept in the consent
        log). Do not write the household&apos;s details here.
        <textarea
          style={styles.textarea}
          rows={2}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          disabled={busy}
        />
      </label>
      {error && (
        <p role="alert" style={{ ...styles.over, fontSize: 14 }}>
          {error}
        </p>
      )}
      <p style={{ marginBottom: 0 }}>
        <button type="button" onClick={submit} disabled={busy || problem !== null}>
          Withdraw consent and erase
        </button>{" "}
        <button type="button" onClick={() => setOpen(false)} disabled={busy}>
          Cancel
        </button>
      </p>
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
    <button onClick={() => onClose(null)} disabled={busy}>
      Back to the queue
    </button>
  );

  if (loadError) {
    return (
      <div>
        {back}
        {notice && <p style={styles.notice(notice.tone)}>{notice.text}</p>}
        <p style={styles.notice("warn")}>
          {loadError instanceof ApiError && loadError.status === 404
            ? "That record is no longer in your organisation's register."
            : describe(loadError)}
        </p>
      </div>
    );
  }
  if (!data) {
    return (
      <div>
        {back}
        <p style={styles.muted}>Loading…</p>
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
    <div>
      {back}{" "}
      <button onClick={reload} disabled={frozen}>
        {loading ? "Loading…" : "Reload"}
      </button>

      {notice && (
        <p role={notice.tone === "warn" ? "alert" : "status"} style={styles.notice(notice.tone)}>
          {notice.text}
        </p>
      )}

      <h3 style={{ marginBottom: 0 }}>{summarise(record.payload, definition)}</h3>
      <p style={styles.muted}>
        {record.areaName ?? "no area"} · record {recordName(record.shortCode, record.id)} · {record.formType} form v
        {record.formVersion} · <strong>version {record.version}</strong>
        <br />
        Captured by {record.createdByName}, {shortTime(record.createdAt)} · last change by{" "}
        {record.updatedByName ?? "not recorded"}, {shortTime(record.updatedAt)} (server time)
      </p>

      {review ? (
        <ReviewNote review={review} lead="This version is" />
      ) : (
        <p style={styles.muted}>
          {status === "pending" && history.length > 0
            ? "Changed since its last review — this version has not been reviewed."
            : "Not reviewed yet."}
        </p>
      )}

      <div style={styles.answers}>
        {rows.length === 0 ? (
          <span style={styles.muted}>No answers.</span>
        ) : (
          rows.map(({ key, label, field }) => (
            <Fragment key={key}>
              <span style={styles.muted}>{label}</span>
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
          ))
        )}
      </div>

      <ConsentLine record={record} />

      {withdrawn ? null : deleted ? (
        <p style={styles.notice("warn")}>
          This record was deleted ({shortTime(record.deletedAt)}). There is nothing to review.
        </p>
      ) : record.hasOpenConflict ? (
        <p style={styles.notice("warn")}>
          This record has an open conflict. Resolve it under Conflicts first: a review now would
          be about a version that the resolution may replace.
        </p>
      ) : null}

      {!blocked && (
        <div>
          <label style={{ display: "block", fontSize: 14, textAlign: "left" }}>
            Remarks — required to reject, optional to approve. The field workers in this area
            see them exactly as written.
            <textarea
              style={styles.textarea}
              rows={4}
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              disabled={frozen}
            />
          </label>
          <span style={length > MAX_REMARKS_LENGTH ? styles.over : styles.muted}>
            {length} / {MAX_REMARKS_LENGTH}
          </span>
          <p>
            <button
              onClick={() => decide(REVIEW_DECISION.APPROVED)}
              disabled={frozen || remarksProblem(REVIEW_DECISION.APPROVED, remarks) !== null}
            >
              Approve version {record.version}
            </button>{" "}
            <button
              onClick={() => decide(REVIEW_DECISION.REJECTED)}
              disabled={frozen || remarksProblem(REVIEW_DECISION.REJECTED, remarks) !== null}
            >
              Reject and send back
            </button>
          </p>
        </div>
      )}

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

      {history.length > 0 && (
        <>
          <h4 style={{ marginBottom: 0 }}>Review history</h4>
          <ul style={styles.history}>
            {history.map((entry) => (
              <li key={entry.id} style={{ marginBottom: "0.5rem" }}>
                <ReviewNote review={entry} currentVersion={record.version} />
              </li>
            ))}
          </ul>
        </>
      )}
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
    <>
      <div style={styles.tabs}>
        {TABS.map((tab) => (
          <button key={tab.status} onClick={() => reload(tab.status)} disabled={status === tab.status}>
            {tab.label}
          </button>
        ))}
        <button onClick={() => reload()} disabled={loading}>
          {loading ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error && <p style={styles.notice("warn")}>{error}</p>}
      {result && (
        <p role={result.tone === "warn" ? "alert" : "status"} style={styles.notice(result.tone)}>
          {result.text}
        </p>
      )}

      {loading && items.length === 0 ? (
        <p style={styles.muted}>Loading…</p>
      ) : items.length === 0 ? (
        <p style={styles.muted}>
          {status === "pending"
            ? "Nothing waiting for review."
            : status === "approved"
              ? "No approved records."
              : "No records sent back."}
        </p>
      ) : (
        <ul style={{ listStyle: "none", padding: 0 }}>
          {items.map((item) => (
            <QueueCard key={item.recordId} item={item} catalog={catalog} onOpen={setOpenId} />
          ))}
        </ul>
      )}

      {page.hasMore && (
        <button onClick={loadMore} disabled={loading}>
          Load more
        </button>
      )}
    </>
  );
}

export default function ReviewQueueScreen({ online }) {
  return (
    <div style={styles.section}>
      <h2>Reviews</h2>
      <p style={styles.muted}>
        {/* Said up front, like Conflicts and Dashboard: one of the places in the
            app that do not work offline. */}
        Approve captured records, or send them back with remarks. A decision is about the version
        you read; if the record changes, it comes back here. This screen needs a connection —
        a review is a server-side decision and cannot be queued offline.
      </p>
      {/* navigator.onLine is trusted only in this direction: "offline" means no
          network interface at all. Online proves nothing, so a failed request
          says so as well. */}
      {online ? <ReviewPanels /> : <p style={styles.notice("warn")}>{OFFLINE_MESSAGE}</p>}
    </div>
  );
}
