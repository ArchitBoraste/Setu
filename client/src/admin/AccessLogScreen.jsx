import { useCallback, useEffect, useState } from "react";
import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { listAccessLog, listUsersForFilter } from "./accessLogService.js";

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

const styles = {
  section: { marginTop: "2rem", borderTop: "1px solid #ddd", paddingTop: "1rem" },
  muted: { color: "#666", fontSize: 14 },
  row: { display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "end", margin: "0.5rem 0" },
  label: { display: "flex", flexDirection: "column", fontSize: 13 },
  table: { borderCollapse: "collapse", width: "100%", fontSize: 13 },
  th: { textAlign: "left", borderBottom: "1px solid #ccc", padding: "0.25rem 0.5rem" },
  td: { borderBottom: "1px solid #eee", padding: "0.25rem 0.5rem", verticalAlign: "top" },
  reason: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  code: { fontFamily: "monospace" },
  notice: {
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: "1px solid #b45309",
    background: "#fffbeb",
    color: "#111",
  },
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
    <>
      <form style={styles.row} onSubmit={apply}>
        <label style={styles.label}>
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
        <label style={styles.label}>
          From
          <input
            type="date"
            value={draft.from}
            onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            disabled={loading}
          />
        </label>
        <label style={styles.label}>
          To (inclusive)
          <input
            type="date"
            value={draft.to}
            onChange={(e) => setDraft({ ...draft, to: e.target.value })}
            disabled={loading}
          />
        </label>
        <button type="submit" disabled={loading}>
          {loading ? "Loading…" : "Apply"}
        </button>
      </form>

      {error && (
        <p role="alert" style={styles.notice}>
          {error}
        </p>
      )}

      {entries.length === 0 && !loading && !error ? (
        <p style={styles.muted}>Nothing in the log for these filters.</p>
      ) : (
        <table style={styles.table}>
          <thead>
            <tr>
              <th style={styles.th}>When</th>
              <th style={styles.th}>Who</th>
              <th style={styles.th}>What</th>
              <th style={styles.th}>Record · field</th>
              <th style={styles.th}>Reason</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td style={styles.td}>{when(entry.accessedAtIso)}</td>
                <td style={styles.td}>{entry.userName ?? "a user no longer listed"}</td>
                <td style={styles.td}>
                  {ACTION_LABEL[entry.action] ?? entry.action} · {entry.formType}
                </td>
                <td style={styles.td}>
                  {entry.action === "export" ? (
                    "whole form"
                  ) : (
                    <>
                      <span style={styles.code}>
                        {entry.shortCode ?? entry.recordId?.slice(0, 8) ?? "—"}
                      </span>{" "}
                      · {entry.fieldKey}
                    </>
                  )}
                </td>
                {/* Free text, shown as text: React escapes it. */}
                <td style={{ ...styles.td, ...styles.reason }}>{entry.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {nextCursor && (
        <p>
          <button onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Older entries"}
          </button>
        </p>
      )}
    </>
  );
}

export default function AccessLogScreen({ online }) {
  return (
    <div style={styles.section}>
      <h2>Sensitive data access log</h2>
      <p style={styles.muted}>
        Every reveal of a sensitive answer and every unmasked export, newest first, with the
        reason given. Times are the server&apos;s, in the organisation&apos;s time zone. Needs a
        connection.
      </p>
      {online ? <AccessLogPanels /> : <p style={styles.notice}>{OFFLINE_MESSAGE}</p>}
    </div>
  );
}
