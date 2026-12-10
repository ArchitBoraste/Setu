import { Component, Suspense, lazy, useCallback, useEffect, useState } from "react";
import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { downloadRecords, downloadSensitiveRecords, getDashboard } from "./dashboardService.js";
import { ACCESS_REASON, checkAccessReason } from "../masking/maskRules.js";
import { barPercent, formatAge, zonedShort } from "./dashboardFormat.js";

// The charts, filters and printable report: Chart.js and everything drawn
// with it, loaded only when a supervisor's dashboard is on screen and online.
// One import() of one module, so it all lands in one chunk (reporting-*.js),
// which the service worker does not precache (see vite.config.js). This line
// is all the field worker's app shell carries of it.
const AnalyticsSection = lazy(() => import("./reporting/reporting.jsx"));

// Temporary dashboard screen, matching the rest of the app: minimal inline
// styling, plain tables and CSS bars. The Chart.js charts and the printable
// report live in ./reporting and are loaded lazily, so none of that library is
// in the bundle every field worker downloads. A teammate builds the real UI
// later.
//
// Drawn for supervisors and admins — a choice about what to RENDER. What keeps
// anyone else out is the server: /api/dashboard and /api/export check the role
// in the verified token and then ask the database whether the caller still
// holds it.

const OFFLINE_MESSAGE = "Dashboard needs an internet connection.";

const styles = {
  section: { marginTop: "2rem", borderTop: "1px solid #ddd", paddingTop: "1rem" },
  muted: { color: "#666", fontSize: 14 },
  row: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", margin: "0.5rem 0" },
  notice: (tone) => ({
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: `1px solid ${tone === "warn" ? "#b45309" : "#15803d"}`,
    background: tone === "warn" ? "#fffbeb" : "#f0fdf4",
    color: "#111",
  }),
  tiles: { display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: "0.5rem", margin: "0.75rem 0" },
  tile: { border: "1px solid var(--border, #ddd)", borderRadius: 4, padding: "0.5rem 0.75rem" },
  tileValue: { fontSize: 24, fontWeight: 600, color: "var(--text-h, #111)", lineHeight: 1.2 },
  tileLabel: { fontSize: 13 },
  // Tables scroll sideways inside their own box: the page is phone-width, and
  // a wide table must not drag the whole screen with it.
  scroll: { overflowX: "auto", margin: "0.25rem 0 1rem" },
  table: { borderCollapse: "collapse", fontSize: 13, width: "100%" },
  th: {
    textAlign: "left",
    padding: "0.3rem 0.5rem",
    borderBottom: "1px solid var(--border, #ddd)",
    whiteSpace: "nowrap",
    fontWeight: 600,
  },
  // Left-aligned explicitly: the app's root centres text, which reads fine in
  // a paragraph and makes a column of names impossible to scan.
  td: {
    textAlign: "left",
    padding: "0.3rem 0.5rem",
    borderBottom: "1px solid var(--border, #eee)",
    whiteSpace: "nowrap",
  },
  num: { textAlign: "right", fontVariantNumeric: "tabular-nums" },
  barTrack: { height: 6, background: "rgba(127,127,127,0.15)", borderRadius: 3, marginTop: 3, minWidth: 60 },
  bar: (percent, colour) => ({
    width: `${percent}%`,
    height: "100%",
    background: colour,
    borderRadius: 3,
  }),
  stack: { display: "flex", height: 6, borderRadius: 3, overflow: "hidden", marginTop: 3, minWidth: 60, background: "rgba(127,127,127,0.15)" },
};

// Explicit colours, readable on either colour scheme.
const COLOUR = {
  households: "#0f766e",
  overdue: "#b91c1c",
  today: "#d97706",
  next7Days: "#2563eb",
};

function describe(error) {
  if (error instanceof NetworkError) return `${OFFLINE_MESSAGE} ${error.message}.`;
  if (error instanceof NotAuthenticatedError) {
    return "This device has no session with the server. Sign out and sign in again while you have a connection.";
  }
  if (error instanceof ApiError && error.status === 403) {
    return "Only supervisors and admins can see this. If your role was changed, sign out and sign in again.";
  }
  return error.message;
}

function Tile({ value, label, note }) {
  return (
    <div style={styles.tile}>
      <div style={styles.tileValue}>{value}</div>
      <div style={styles.tileLabel}>{label}</div>
      {note && <div style={styles.muted}>{note}</div>}
    </div>
  );
}

function Totals({ data }) {
  const { totals, conflicts, duplicates, windowDays } = data;
  const oldest = formatAge(conflicts.oldestOpenAgeSeconds);
  return (
    <div style={styles.tiles}>
      <Tile value={totals.households} label="Households" />
      <Tile value={totals.createdLast7Days} label={`New in the last ${windowDays} days`} />
      <Tile value={totals.changedLast7Days} label={`Changed in the last ${windowDays} days`} />
      <Tile
        value={conflicts.open}
        label="Open conflicts"
        note={oldest ? `oldest waiting ${oldest}` : null}
      />
      {/* Pairs waiting under Possible duplicates: the same count as that
          list's Open tab. Absent from a server older than duplicate checks. */}
      {duplicates && <Tile value={duplicates.open} label="Possible duplicates" />}
      <Tile value={totals.visits.overdue} label="Visits overdue" />
      <Tile value={totals.visits.today} label="Visits due today" />
      {/* Of the live records, by the review of their CURRENT version: a record
          edited since its last review is awaiting review again. */}
      {totals.reviews && (
        <>
          <Tile value={totals.reviews.pending} label="Awaiting review" />
          <Tile value={totals.reviews.rejected} label="Sent back for fixing" />
          <Tile value={totals.reviews.approved} label="Approved" />
        </>
      )}
    </div>
  );
}

function Bar({ value, max, colour }) {
  return (
    <div style={styles.barTrack} aria-hidden="true">
      <div style={styles.bar(barPercent(value, max), colour)} />
    </div>
  );
}

// Overdue, today and next 7 days end to end, scaled to the busiest area, so
// the bar's length says how much is due and its colours say how urgent.
function VisitsBar({ visits, max }) {
  return (
    <div style={styles.stack} aria-hidden="true">
      {["overdue", "today", "next7Days"].map((group) => (
        <div key={group} style={styles.bar(barPercent(visits[group], max), COLOUR[group])} />
      ))}
    </div>
  );
}

function AreasTable({ areas }) {
  const maxHouseholds = Math.max(0, ...areas.map((a) => a.households));
  const dueSoon = (a) => a.visits.overdue + a.visits.today + a.visits.next7Days;
  const maxDue = Math.max(0, ...areas.map(dueSoon));

  return (
    <div style={styles.scroll}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={styles.th}>Area</th>
            <th style={{ ...styles.th, ...styles.num }}>Households</th>
            <th style={{ ...styles.th, ...styles.num }}>Changed (7 d)</th>
            <th style={{ ...styles.th, ...styles.num }}>Open conflicts</th>
            <th style={{ ...styles.th, ...styles.num }}>Awaiting review</th>
            <th style={{ ...styles.th, ...styles.num }}>Sent back</th>
            <th style={{ ...styles.th, ...styles.num, color: COLOUR.overdue }}>Overdue</th>
            <th style={{ ...styles.th, ...styles.num, color: COLOUR.today }}>Today</th>
            <th style={{ ...styles.th, ...styles.num, color: COLOUR.next7Days }}>Next 7 days</th>
          </tr>
        </thead>
        <tbody>
          {areas.map((area) => (
            <tr key={area.areaId ?? "none"}>
              <td style={styles.td}>
                {area.areaId === null ? <em>{area.name}</em> : area.name}
              </td>
              <td style={{ ...styles.td, ...styles.num }}>
                {area.households}
                <Bar value={area.households} max={maxHouseholds} colour={COLOUR.households} />
              </td>
              <td style={{ ...styles.td, ...styles.num }}>{area.changedLast7Days}</td>
              <td style={{ ...styles.td, ...styles.num }}>{area.openConflicts}</td>
              <td style={{ ...styles.td, ...styles.num }}>{area.reviews?.pending ?? "—"}</td>
              <td style={{ ...styles.td, ...styles.num }}>{area.reviews?.rejected ?? "—"}</td>
              <td style={{ ...styles.td, ...styles.num }}>{area.visits.overdue}</td>
              <td style={{ ...styles.td, ...styles.num }}>{area.visits.today}</td>
              <td style={{ ...styles.td, ...styles.num }}>
                {area.visits.next7Days}
                <VisitsBar visits={area.visits} max={maxDue} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function WorkersTable({ workers }) {
  if (workers.length === 0) return <p style={styles.muted}>No field workers yet.</p>;
  return (
    <div style={styles.scroll}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={styles.th}>Field worker</th>
            <th style={styles.th}>Area</th>
            <th style={{ ...styles.th, ...styles.num }}>Records</th>
            <th style={styles.th}>Last change</th>
            <th style={styles.th}>Last sign-in</th>
            <th style={styles.th}>Active</th>
          </tr>
        </thead>
        <tbody>
          {workers.map((worker) => (
            <tr key={worker.id} style={worker.isActive ? undefined : { opacity: 0.6 }}>
              <td style={styles.td}>{worker.fullName}</td>
              <td style={styles.td}>{worker.areaName ?? <em>none</em>}</td>
              <td style={{ ...styles.td, ...styles.num }}>{worker.recordsCreated}</td>
              <td style={styles.td}>{zonedShort(worker.lastChangeAt) ?? "—"}</td>
              <td style={styles.td}>{zonedShort(worker.lastLoginAt) ?? "never"}</td>
              <td style={styles.td}>{worker.isActive ? "Yes" : "No"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FormUsageTable({ formUsage }) {
  if (formUsage.length === 0) return <p style={styles.muted}>No records yet.</p>;
  return (
    <div style={styles.scroll}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={styles.th}>Form</th>
            <th style={{ ...styles.th, ...styles.num }}>Version</th>
            <th style={{ ...styles.th, ...styles.num }}>Records</th>
            <th style={{ ...styles.th, ...styles.num }}>Deleted</th>
          </tr>
        </thead>
        <tbody>
          {formUsage.map((row) => (
            <tr key={`${row.formType}#${row.formVersion}`}>
              <td style={styles.td}>{row.title ?? row.formType}</td>
              <td style={{ ...styles.td, ...styles.num }}>{row.formVersion}</td>
              <td style={{ ...styles.td, ...styles.num }}>{row.records}</td>
              <td style={{ ...styles.td, ...styles.num }}>{row.deletedRecords}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ExportPanel({ forms, isAdmin }) {
  const [chosen, setFormType] = useState(forms[0]?.formType ?? "");
  const [includeDeleted, setIncludeDeleted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null); // { tone, text } | null
  // The admin's reason for an unmasked export, kept in the access log.
  const [reason, setReason] = useState("");

  if (forms.length === 0) return <p style={styles.muted}>No published forms to export.</p>;

  // A Refresh can bring a different list of forms; a choice that is no longer
  // in it falls back to the first rather than exporting a form not shown.
  const formType = forms.some((form) => form.formType === chosen) ? chosen : forms[0].formType;

  async function handleDownload(format) {
    setBusy(true);
    setNotice(null);
    try {
      const { filename, bytes } = await downloadRecords(formType, { includeDeleted, format });
      setNotice({ tone: "ok", text: `Saved ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB).` });
    } catch (error) {
      setNotice({ tone: "warn", text: describe(error) });
    } finally {
      setBusy(false);
    }
  }

  async function handleSensitiveDownload(format) {
    setBusy(true);
    setNotice(null);
    try {
      const { filename, bytes } = await downloadSensitiveRecords(formType, {
        includeDeleted,
        format,
        reason: reason.trim(),
      });
      setReason("");
      setNotice({
        tone: "ok",
        text: `Saved ${filename} (${Math.max(1, Math.round(bytes / 1024))} KB), with sensitive answers in full. This export is in the access log.`,
      });
    } catch (error) {
      setNotice({ tone: "warn", text: describe(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div style={styles.row}>
        {forms.length > 1 && (
          <select value={formType} onChange={(e) => setFormType(e.target.value)} disabled={busy}>
            {forms.map((form) => (
              <option key={form.formType} value={form.formType}>
                {form.title}
              </option>
            ))}
          </select>
        )}
        <label style={{ fontSize: 14 }}>
          <input
            type="checkbox"
            checked={includeDeleted}
            onChange={(e) => setIncludeDeleted(e.target.checked)}
            disabled={busy}
          />{" "}
          Include deleted records
        </label>
        <button onClick={() => handleDownload("csv")} disabled={busy || !formType}>
          {busy ? "Downloading…" : "Download CSV"}
        </button>
        <button onClick={() => handleDownload("xlsx")} disabled={busy || !formType}>
          Download Excel
        </button>
      </div>
      <p style={styles.muted}>
        Every version of {forms.find((f) => f.formType === formType)?.title ?? "the form"}, one
        column per question; the Excel file adds a Summary sheet. Answers marked sensitive are
        masked, and their column headers say &ldquo;(masked)&rdquo;. Records whose household
        withdrew consent are never included. Either file holds households&rsquo; answers: keep
        it where only the people who need it can open it.
      </p>
      {/* Drawn for admins only; /api/export/sensitive refuses everyone else
          against the token and the database, whatever is drawn here. */}
      {isAdmin && (
        <div style={styles.row}>
          <label style={{ fontSize: 14, flex: "1 1 18rem" }}>
            Export with sensitive fields — reason ({ACCESS_REASON.min}–{ACCESS_REASON.max}{" "}
            characters, kept in the access log){" "}
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={busy}
              style={{ width: "100%" }}
            />
          </label>
          <button
            onClick={() => handleSensitiveDownload("csv")}
            disabled={busy || !formType || checkAccessReason(reason) !== null}
          >
            Sensitive CSV
          </button>
          <button
            onClick={() => handleSensitiveDownload("xlsx")}
            disabled={busy || !formType || checkAccessReason(reason) !== null}
          >
            Sensitive Excel
          </button>
        </div>
      )}
      {notice && (
        <p role={notice.tone === "warn" ? "alert" : "status"} style={styles.notice(notice.tone)}>
          {notice.text}
        </p>
      )}
    </>
  );
}

/**
 * Catches a reporting chunk that could not be fetched (the connection dropped
 * between the dashboard and the chunk, or this tab runs an older build whose
 * chunk the server no longer has). The tables above keep working; only the
 * charts are missing, and the page says why.
 */
class ChartsBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error("Charts could not be loaded:", error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <p role="alert" style={styles.notice("warn")}>
        The charts could not be loaded. Check the connection, then{" "}
        <button onClick={() => window.location.reload()}>Reload</button>. If Setu has just been
        updated, reload from the update prompt.
      </p>
    );
  }
}

/**
 * Mounted only while the browser reports a connection, so going offline throws
 * the numbers away with it, and coming back starts from a fresh read. A count
 * from an hour ago drawn as if it were now is the one thing this screen must
 * not do.
 */
function DashboardPanels({ isAdmin }) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reloadToken, setReloadToken] = useState(0);
  const reload = useCallback(() => {
    setLoading(true);
    setReloadToken((token) => token + 1);
  }, []);

  // State is set only from the promise callbacks, never in the effect body.
  useEffect(() => {
    let cancelled = false;
    getDashboard()
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        // Cleared, not kept: numbers the server could not confirm just now
        // are not something to read decisions off.
        setData(null);
        setLoadError(error);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  const header = (
    <div style={styles.row}>
      <span style={styles.muted}>
        {data ? (
          <>
            As of <strong>{zonedShort(data.asOf)}</strong> ({data.timeZone})
          </>
        ) : loading ? (
          "Loading…"
        ) : null}
      </span>
      <button onClick={reload} disabled={loading}>
        {loading && data ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );

  if (loadError) {
    return (
      <>
        {header}
        <p style={styles.notice("warn")}>{describe(loadError)}</p>
      </>
    );
  }
  if (!data) return header;

  return (
    <>
      {header}
      <Totals data={data} />

      <h3>Charts</h3>
      <ChartsBoundary>
        <Suspense fallback={<p style={styles.muted}>Loading charts…</p>}>
          <AnalyticsSection dashboard={data} describeError={describe} />
        </Suspense>
      </ChartsBoundary>

      <h3>Areas</h3>
      <p style={styles.muted}>
        Visits are counted by each record&rsquo;s own form version, as phones list them, with
        today taken as {data.today} in {data.timeZone}.
      </p>
      <AreasTable areas={data.areas} />

      <h3>Field workers</h3>
      <WorkersTable workers={data.workers} />

      <h3>Form usage</h3>
      <FormUsageTable formUsage={data.formUsage} />

      <h3>Export</h3>
      <ExportPanel forms={data.forms} isAdmin={isAdmin} />
    </>
  );
}

export default function DashboardScreen({ online, isAdmin = false }) {
  return (
    <div style={styles.section}>
      <h2>Dashboard</h2>
      <p style={styles.muted}>
        {/* Said up front, like Admin and Conflicts: one of the places in the app
            that do not work offline. */}
        How field work stands across the organisation, read from the server, so this needs
        a connection.
      </p>
      {/* navigator.onLine is trusted only in this direction: "offline" means no
          network interface at all. "Online" proves nothing, which is why the
          panels also say so when a request cannot reach the server. */}
      {online ? (
        <DashboardPanels isAdmin={isAdmin} />
      ) : (
        <p style={styles.notice("warn")}>{OFFLINE_MESSAGE}</p>
      )}
    </div>
  );
}
