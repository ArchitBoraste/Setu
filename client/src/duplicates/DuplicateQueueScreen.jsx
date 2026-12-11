import { useCallback, useEffect, useState } from "react";
import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { shortTime } from "../lib/time.js";
import { findDefinition, summarise } from "../forms/formRules.js";
import { useFormCatalog } from "../forms/useFormCatalog.js";
import { refreshForms } from "../sync/formSync.js";
import CompareGrid from "../components/CompareGrid.jsx";
import RevealField from "../masking/RevealField.jsx";
import AnswerValue from "../forms/AnswerValue.jsx";
import { dismissDuplicate, listDuplicates, removeDuplicate } from "./duplicateService.js";
import { Icon, PageHeader, StateMessage } from "../console/ConsoleUi.jsx";

// The duplicate queue in the supervisor console (styles/console.css).
//
// ONLINE-ONLY, and says so: removing a household is a decision taken against
// the records as the server holds them now (see duplicateService.js).
//
// Drawn for supervisors and admins — a choice about what to RENDER. What keeps
// a field worker out is the server: every route checks the role in the
// verified token and then in the database.
//
// Each pair is shown side by side, with the fields that differ tinted, and
// the server's reasons for asking ("same phone", "name 92% similar, 30 m
// apart"). Three ways on: Not duplicates, or remove one or the other.

const OFFLINE_MESSAGE = "Checking duplicates needs an internet connection.";

const TABS = [
  { status: "open", label: "Open" },
  { status: "dismissed", label: "Not duplicates" },
  { status: "resolved", label: "Removed" },
];

const short = (id) => (typeof id === "string" ? id.slice(0, 8) : "—");
const nameOf = (side) => side.shortCode ?? `record ${short(side.id)}`;

function describe(error) {
  if (error instanceof NotAuthenticatedError) {
    return "This device has no session with the server. Sign in again while you have a connection.";
  }
  if (error instanceof NetworkError) {
    return `Could not reach the server. ${OFFLINE_MESSAGE} Nothing was changed.`;
  }
  if (error instanceof ApiError && error.status === 403) {
    return "Only supervisors and admins can decide about duplicates. If your role was changed, sign out and sign in again.";
  }
  return error.message;
}

/** Why the server refused a decision, in words a supervisor can act on. */
function refusalMessage(body) {
  switch (body?.reason) {
    case "stale_version":
      return "One of these records was changed after the list was loaded. Nothing was removed. The list has been reloaded: compare them again before you decide.";
    case "deleted":
      return "That record has already been deleted. Nothing was changed.";
    case "other_deleted":
      return "The record you meant to keep has been deleted since. Nothing was removed, so the household still has a record.";
    case "open_conflict":
      return "Two devices changed that record and nobody has decided which version stands. Resolve the conflict under Conflicts first. Nothing was removed.";
    case "already_decided":
      return "Someone has already decided about this pair. The list has been reloaded.";
    default:
      return body?.error ?? "The server refused this. Nothing was changed.";
  }
}

function sideCaption(side) {
  const parts = [
    side.areaName ?? "no area",
    `v${side.version}`,
    `captured by ${side.createdByName ?? "unknown"} ${shortTime(side.createdAt)}`,
  ];
  if (side.updatedByName) parts.push(`last changed by ${side.updatedByName}`);
  if (side.hasOpenConflict) parts.push("open conflict");
  if (side.deletedAt) parts.push("deleted");
  return parts.join(" · ");
}

function PairCard({ item, catalog, busy, onDismiss, onRemove }) {
  const left = item.record;
  const right = item.candidate;
  const leftDefinition = findDefinition(catalog, left.formType, left.formVersion);
  const rightDefinition = findDefinition(catalog, right.formType, right.formVersion);
  const open = item.status === "open";

  return (
    <li className="card">
      <div className="card__header">
        <div>
          <h2 className="card__title">
            <span className="code">{nameOf(left)}</span> and <span className="code">{nameOf(right)}</span>
          </h2>
          <p className="card__subtitle">Flagged {shortTime(item.createdAt)}</p>
        </div>
        {/* The server's reasons for asking: "same phone", "name 92% similar,
            30 m apart". */}
        <div className="chip-row">
          {item.reasons.map((reason) => (
            <span key={reason} className="chip chip--duplicate">
              {reason}
            </span>
          ))}
        </div>
      </div>

      <div className="card__body">
        <div className="pair-sides">
          {[
            [left, leftDefinition],
            [right, rightDefinition],
          ].map(([side, definition]) => (
            <div key={side.id} className="pair-side">
              <div className="pair-side__name">
                <span className="code">{nameOf(side)}</span>
                {summarise(side.payload, definition)}
              </div>
              <p className="cell-meta">{sideCaption(side)}</p>
            </div>
          ))}
        </div>

        {/* Sensitive answers come masked from the server; each side's Reveal
            asks for that record's current answer, logged. A deleted record's
            answer can still be revealed: soft-deleted is not erased. */}
        <CompareGrid
          leftLabel={nameOf(left)}
          rightLabel={nameOf(right)}
          left={left.payload}
          right={right.payload}
          definitions={[leftDefinition, rightDefinition]}
          maskedKeys={[...new Set([...(left.maskedFields ?? []), ...(right.maskedFields ?? [])])]}
          renderCell={(side, key, field, value) => {
            const record = side === "left" ? left : right;
            if (!(record.maskedFields ?? []).includes(key)) {
              // Photos drawn, not counted: telling two households apart is
              // what this screen is for.
              return field?.type === "photo" ? <AnswerValue field={field} value={value} recordId={record.id} /> : undefined;
            }
            return <RevealField recordId={record.id} fieldKey={key} field={field} value={value} />;
          }}
        />

        {!open && (
          <p className="muted">
            <span className={item.status === "dismissed" ? "chip" : "chip chip--rejected"}>
              {item.status === "dismissed" ? "Not duplicates" : "Removed"}
            </span>{" "}
            {item.status === "dismissed" ? "Marked not duplicates" : "Removed as a duplicate"} by{" "}
            {item.decidedByName ?? "someone no longer here"} {shortTime(item.decidedAt)}
            {item.removed &&
              ` · ${item.removed.recordId === left.id ? nameOf(left) : nameOf(right)} removed at version ${item.removed.version}; its answers are kept with this decision`}
          </p>
        )}
      </div>

      {open && (
        <div className="card__footer">
          <span className="card__footer-label">Decide</span>
          <button type="button" className="btn" disabled={busy} onClick={() => onDismiss(item)}>
            Not duplicates
          </button>
          <button type="button" className="btn btn--danger" disabled={busy} onClick={() => onRemove(item, left, right)}>
            Remove {nameOf(left)}
          </button>
          <button type="button" className="btn btn--danger" disabled={busy} onClick={() => onRemove(item, right, left)}>
            Remove {nameOf(right)}
          </button>
        </div>
      )}
    </li>
  );
}

function DuplicatePanels() {
  const [status, setStatus] = useState("open");
  const [items, setItems] = useState([]);
  const [page, setPage] = useState({ hasMore: false, nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null); // { tone, text } | null
  const [reloadToken, setReloadToken] = useState(0);
  const catalog = useFormCatalog();

  const applyPage = useCallback((data, append) => {
    setItems((rows) => (append ? [...rows, ...data.items] : data.items));
    setPage({ hasMore: data.hasMore, nextCursor: data.nextCursor });
    setError(null);
    setLoading(false);
  }, []);

  const applyError = useCallback((err, append) => {
    if (!append) setItems([]);
    setError(describe(err));
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Flagged records may be on a form version this device has not seen.
    void refreshForms().catch(() => {});
    listDuplicates({ status })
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
    if (nextStatus !== status) setStatus(nextStatus);
    else setReloadToken((token) => token + 1);
  }

  async function loadMore() {
    setLoading(true);
    try {
      applyPage(await listDuplicates({ status, after: page.nextCursor }), true);
    } catch (err) {
      applyError(err, true);
    }
  }

  // Not retried, like every decision here. Every answer, refusal included,
  // is followed by a fresh read, so the screen shows the records as they now
  // stand.
  async function decide(action, success) {
    setBusy(true);
    setResult(null);
    try {
      await action();
      setResult({ tone: "ok", text: success });
    } catch (err) {
      setResult({
        tone: "warn",
        text: err instanceof ApiError && err.status === 409 ? refusalMessage(err.body) : describe(err),
      });
    } finally {
      setBusy(false);
      reload();
    }
  }

  const handleDismiss = (item) =>
    decide(
      () => dismissDuplicate(item.id),
      `${nameOf(item.record)} and ${nameOf(item.candidate)} are marked not duplicates. They will not be flagged again.`
    );

  const handleRemove = (item, remove, keep) => {
    if (
      !window.confirm(
        `Remove ${nameOf(remove)} and keep ${nameOf(keep)}? ${nameOf(remove)} disappears from every phone at its next sync. Its answers are kept with this decision.`
      )
    ) {
      return;
    }
    return decide(
      () =>
        removeDuplicate(item.id, {
          recordId: remove.id,
          version: remove.version,
          otherVersion: keep.version,
        }),
      `${nameOf(remove)} was removed; ${nameOf(keep)} is the household's record. Phones drop it at their next sync.`
    );
  };

  return (
    <div className="stack">
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Duplicate status">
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

      {items.length === 0 ? (
        <section className="card">
          {loading ? (
            <StateMessage tone="loading" title="Loading possible duplicates…" />
          ) : error ? (
            <StateMessage tone="error" title="The list could not be loaded.">
              {error}
            </StateMessage>
          ) : (
            <StateMessage
              title={
                status === "open"
                  ? "No possible duplicates waiting."
                  : status === "dismissed"
                    ? "No pairs marked not duplicates."
                    : "No duplicates removed."
              }
            />
          )}
        </section>
      ) : (
        <ul className="list-reset stack stack--lg">
          {items.map((item) => (
            <PairCard
              key={item.id}
              item={item}
              catalog={catalog}
              busy={busy}
              onDismiss={handleDismiss}
              onRemove={handleRemove}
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

export default function DuplicateQueueScreen({ online }) {
  return (
    <div className="page">
      <PageHeader
        title="Possible duplicates"
        onlineOnly
        description="Households that look as if they were registered twice: the same phone number, or a similar name within a few metres. Nothing was blocked when they were captured; you decide here. This screen needs a connection — removing a record is a server-side decision and cannot be queued offline."
      />
      {online ? <DuplicatePanels /> : <StateMessage tone="offline" title={OFFLINE_MESSAGE} />}
    </div>
  );
}
