import { useCallback, useEffect, useState } from "react";
import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { listAccessLog, listUsersForFilter } from "./accessLogService.js";
import { PageHeader, StateMessage } from "../console/ConsoleUi.jsx";

// Admins only, online only: every time someone saw a household's sensitive
// answers through the server — one answer revealed on a supervisor screen, or
// a whole form exported unmasked — who, when, which record and field, and the
// reason they gave. The log holds field keys, never values, so reading it
// reveals nothing.
//
// A lazy chunk of its own (AccessLogScreen-*), kept out of every field
// worker's precache like the other supervisor and admin screens.
//
// What is NOT here: a field worker tapping "Show sensitive answers" on their
// own phone. That is local, the phone already holds the answers, and nothing
// is sent (masking/deviceMasking.js). Nor the sync pull, which hands a
// supervisor's phone every answer in full; see CLAUDE.md, Known gaps.

const OFFLINE_MESSAGE = "The access log needs an internet connection.";

const ACTION_LABEL = {
  reveal: "Revealed",
  export: "Exported unmasked",
};

// Revealing one answer and exporting a whole form unmasked are both reads of
// sensitive data; the export reaches more households, so it reads as the
// stronger warning.
const ACTION_CHIP = {
  reveal: "chip chip--pending",
  export: "chip chip--rejected",
};

function describe(error) {
  if (error instanceof NotAuthenticatedError) {
    return "This device has no session with the server. Sign in again while you have a connection.";
  }
  if (error instanceof NetworkError) return `Could not reach the server. ${OFFLINE_MESSAGE}`;
  if (error instanceof ApiError && error.status === 403) {
    return "Only admins can read the access log. If your role was changed, sign out and sign in again.";
  }
  return error.message;
}

// "2026-12-10T14:03:22.123+05:30" -> "2026-12-10 14:03:22". Sliced, never
// parsed: the server wrote it in the organisation's zone.
const when = (iso) => (typeof iso === "string" ? iso.slice(0, 19).replace("T", " ") : "—");

function AccessLogPanels() {
  const [users, setUsers] = useState([]);
  // The filters as applied; the inputs edit `draft` until Apply.
  const [filters, setFilters] = useState({ userId: "", from: "", to: "" });
  const [draft, setDraft] = useState(filters);
  const [entries, setEntries] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    listUsersForFilter()
      .then((result) => {
        if (!cancelled) setUsers(result.users ?? []);
      })
      // The filter is a convenience; the log reads without it.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const query = useCallback(
    (before) =>
      listAccessLog({
        userId: filters.userId || undefined,
        from: filters.from || undefined,
        to: filters.to || undefined,
        before,
      }),
    [filters]
  );

  // State is set from the promise callbacks, never in the effect body.
  useEffect(() => {
    let cancelled = false;
    query(null)
      .then((page) => {
        if (cancelled) return;
        setEntries(page.entries);
        setNextCursor(page.nextCursor);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setEntries([]);
        setNextCursor(null);
        setError(describe(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [query, reloadToken]);

  function apply(event) {
    event.preventDefault();
    setLoading(true);
    setFilters({ ...draft });
    setReloadToken((token) => token + 1);
  }

  async function loadMore() {
    setLoading(true);
    try {
      const page = await query(nextCursor);
      setEntries((rows) => [...rows, ...page.entries]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(describe(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="stack">
      <form className="card" onSubmit={apply} aria-label="Filters">
        <div className="card__body">
          <div className="form-grid">
            <label className="form-field">
              User
              <select
                value={draft.userId}
                onChange={(e) => setDraft({ ...draft, userId: e.target.value })}
                disabled={loading}
              >
                <option value="">Everyone</option>
                {users.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.fullName} ({user.role})
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field">
              From
              <input
                type="date"
                value={draft.from}
                onChange={(e) => setDraft({ ...draft, from: e.target.value })}
                disabled={loading}
              />
            </label>
            <label className="form-field">
              To (inclusive)
              <input
                type="date"
                value={draft.to}
                onChange={(e) => setDraft({ ...draft, to: e.target.value })}
                disabled={loading}
              />
            </label>
            <div className="form-actions">
              <button type="submit" className="btn btn--primary" disabled={loading}>
                {loading ? "Loading…" : "Apply"}
              </button>
            </div>
          </div>
        </div>
      </form>

      {error && entries.length > 0 && (
        <p role="alert" className="notice notice--warn">
          {error}
        </p>
      )}

      <section className="card">
        {entries.length === 0 ? (
          loading ? (
            <StateMessage tone="loading" title="Loading the access log…" />
          ) : error ? (
            <StateMessage tone="error" title="The access log could not be loaded.">
              {error}
            </StateMessage>
          ) : (
            <StateMessage title="Nothing in the log for these filters.">
              Reveals and unmasked exports are listed here as they happen.
            </StateMessage>
          )
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Who</th>
                  <th>What</th>
                  <th>Record · field</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.id}>
                    <td className="nowrap">{when(entry.accessedAtIso)}</td>
                    <td className="cell-primary">{entry.userName ?? "a user no longer listed"}</td>
                    <td>
                      <span className={ACTION_CHIP[entry.action] ?? "chip"}>
                        {ACTION_LABEL[entry.action] ?? entry.action}
                      </span>
                      <div className="cell-meta">{entry.formType}</div>
                    </td>
                    <td>
                      {entry.action === "export" ? (
                        "whole form"
                      ) : (
                        <>
                          <span className="code">{entry.shortCode ?? entry.recordId?.slice(0, 8) ?? "—"}</span>{" "}
                          · {entry.fieldKey}
                        </>
                      )}
                    </td>
                    {/* Free text, shown as text: React escapes it. */}
                    <td className="wrap-text">{entry.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {nextCursor && (
        <div>
          <button className="btn" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Older entries"}
          </button>
        </div>
      )}
    </div>
  );
}

export default function AccessLogScreen({ online }) {
  return (
    <div className="page">
      <PageHeader
        title="Sensitive data access log"
        onlineOnly
        description="Every reveal of a sensitive answer and every unmasked export, newest first, with the reason given. Times are the server's, in the organisation's time zone. Needs a connection."
      />
      {online ? <AccessLogPanels /> : <StateMessage tone="offline" title={OFFLINE_MESSAGE} />}
    </div>
  );
}
