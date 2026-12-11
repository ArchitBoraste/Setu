import { Component, Suspense, lazy, useCallback, useEffect, useState } from "react";
import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";
import { downloadRecords, downloadSensitiveRecords, getDashboard } from "./dashboardService.js";
import { ACCESS_REASON, checkAccessReason } from "../masking/maskRules.js";
import { barPercent, formatAge, zonedShort } from "./dashboardFormat.js";
import { Icon, PageHeader, StateMessage } from "../console/ConsoleUi.jsx";

// The charts, filters and printable report: Chart.js and everything drawn
// with it, loaded only when a supervisor's dashboard is on screen and online.
// One import() of one module, so it all lands in one chunk (reporting-*.js),
// which the service worker does not precache (see vite.config.js). This line
// is all the field worker's app shell carries of it.
const AnalyticsSection = lazy(() => import("./reporting/reporting.jsx"));

// The dashboard: counts, charts, tables and exports in console cards
// (styles/console.css). The Chart.js charts and the printable report live in
// ./reporting and are loaded lazily, so none of that library is in the bundle
// every field worker downloads.
//
// Drawn for supervisors and admins — a choice about what to RENDER. What keeps
// anyone else out is the server: /api/dashboard and /api/export check the role
// in the verified token and then ask the database whether the caller still
// holds it.

const OFFLINE_MESSAGE = "Dashboard needs an internet connection.";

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

function DashboardHeader({ actions }) {
  return (
    <PageHeader
      title="Dashboard"
      onlineOnly
      // Said up front, like Admin and Conflicts: one of the places in the app
      // that do not work offline.
      description="How field work stands across the organisation, read from the server, so this needs a connection."
      actions={actions}
    />
  );
}

function Kpi({ value, label, note, tone }) {
  return (
    <div className={tone ? `kpi kpi--${tone}` : "kpi"}>
      <span className="kpi__label">{label}</span>
      <span className="kpi__value">{value}</span>
      {note && <span className="kpi__note">{note}</span>}
    </div>
  );
}

function Totals({ data }) {
  const { totals, conflicts, duplicates, windowDays } = data;
  const oldest = formatAge(conflicts.oldestOpenAgeSeconds);
  return (
    <section className="kpi-grid" aria-label="Totals">
      <Kpi value={totals.households} label="Households" tone="accent" />
      <Kpi value={totals.createdLast7Days} label={`New in the last ${windowDays} days`} />
      <Kpi value={totals.changedLast7Days} label={`Changed in the last ${windowDays} days`} />
      <Kpi
        value={conflicts.open}
        label="Open conflicts"
        note={oldest ? `oldest waiting ${oldest}` : null}
        tone="conflict"
      />
      {/* Pairs waiting under Possible duplicates: the same count as that
          list's Open tab. Absent from a server older than duplicate checks. */}
      {duplicates && <Kpi value={duplicates.open} label="Possible duplicates" tone="duplicate" />}
      <Kpi value={totals.visits.overdue} label="Visits overdue" tone="rejected" />
      <Kpi value={totals.visits.today} label="Visits due today" tone="pending" />
      {/* Of the live records, by the review of their CURRENT version: a record
          edited since its last review is awaiting review again. */}
      {totals.reviews && (
        <>
          <Kpi value={totals.reviews.pending} label="Awaiting review" tone="pending" />
          <Kpi value={totals.reviews.rejected} label="Sent back for fixing" tone="rejected" />
          <Kpi value={totals.reviews.approved} label="Approved" tone="approved" />
        </>
      )}
    </section>
  );
}

// The bar's length is data, so it is the one inline style here.
function Bar({ value, max }) {
  return (
    <div className="bar-track" aria-hidden="true">
      <div className="bar bar--households" style={{ width: `${barPercent(value, max)}%` }} />
    </div>
  );
}

// Overdue, today and next 7 days end to end, scaled to the busiest area, so
// the bar's length says how much is due and its colours say how urgent.
function VisitsBar({ visits, max }) {
  return (
    <div className="bar-track" aria-hidden="true">
      {["overdue", "today", "next7Days"].map((group) => (
        <div key={group} className={`bar bar--${group}`} style={{ width: `${barPercent(visits[group], max)}%` }} />
      ))}
    </div>
  );
}

/** A table in a card: a heading, an optional line under it, and the rows. */
function TableCard({ title, subtitle, children }) {
  return (
    <section className="card">
      <div className="card__header">
        <div>
          <h2 className="card__title">{title}</h2>
          {subtitle && <p className="card__subtitle">{subtitle}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

function AreasTable({ areas }) {
  const maxHouseholds = Math.max(0, ...areas.map((a) => a.households));
  const dueSoon = (a) => a.visits.overdue + a.visits.today + a.visits.next7Days;
  const maxDue = Math.max(0, ...areas.map(dueSoon));

  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Area</th>
            <th className="num">Households</th>
            <th className="num">Changed (7 d)</th>
            <th className="num">Open conflicts</th>
            <th className="num">Awaiting review</th>
            <th className="num">Sent back</th>
            {/* The dot matches the bar segment; the word says which it is. */}
            <th className="num">
              <span className="legend-dot bar--overdue" aria-hidden="true" />
              Overdue
            </th>
            <th className="num">
              <span className="legend-dot bar--today" aria-hidden="true" />
              Today
            </th>
            <th className="num">
              <span className="legend-dot bar--next7Days" aria-hidden="true" />
              Next 7 days
            </th>
          </tr>
        </thead>
        <tbody>
          {areas.map((area) => (
            <tr key={area.areaId ?? "none"}>
              <td className="cell-primary">{area.areaId === null ? <em>{area.name}</em> : area.name}</td>
              <td className="num">
                {area.households}
                <Bar value={area.households} max={maxHouseholds} />
              </td>
              <td className="num">{area.changedLast7Days}</td>
              <td className="num">{area.openConflicts}</td>
              <td className="num">{area.reviews?.pending ?? "—"}</td>
              <td className="num">{area.reviews?.rejected ?? "—"}</td>
              <td className="num">{area.visits.overdue}</td>
              <td className="num">{area.visits.today}</td>
              <td className="num">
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
  if (workers.length === 0) return <StateMessage title="No field workers yet." />;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Field worker</th>
            <th>Area</th>
            <th className="num">Records</th>
            <th>Last change</th>
            <th>Last sign-in</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {workers.map((worker) => (
            <tr key={worker.id} className={worker.isActive ? undefined : "is-inactive"}>
              <td className="cell-primary">{worker.fullName}</td>
              <td>{worker.areaName ?? <em>none</em>}</td>
              <td className="num">{worker.recordsCreated}</td>
              <td className="nowrap">{zonedShort(worker.lastChangeAt) ?? "—"}</td>
              <td className="nowrap">{zonedShort(worker.lastLoginAt) ?? "never"}</td>
              <td>
                <span className={worker.isActive ? "chip chip--approved" : "chip"}>
                  {worker.isActive ? "Active" : "Inactive"}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FormUsageTable({ formUsage }) {
  if (formUsage.length === 0) return <StateMessage title="No records yet." />;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Form</th>
            <th className="num">Version</th>
            <th className="num">Records</th>
            <th className="num">Deleted</th>
          </tr>
        </thead>
        <tbody>
          {formUsage.map((row) => (
            <tr key={`${row.formType}#${row.formVersion}`}>
              <td className="cell-primary">{row.title ?? row.formType}</td>
              <td className="num">{row.formVersion}</td>
              <td className="num">{row.records}</td>
              <td className="num">{row.deletedRecords}</td>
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

  if (forms.length === 0) return <StateMessage title="No published forms to export." />;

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

  const reasonProblem = checkAccessReason(reason) !== null;

  return (
    <div className="card__body">
      <div className="toolbar">
        <div className="toolbar__group">
          {forms.length > 1 && (
            <label className="form-field">
              Form
              <select value={formType} onChange={(e) => setFormType(e.target.value)} disabled={busy}>
                {forms.map((form) => (
                  <option key={form.formType} value={form.formType}>
                    {form.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={includeDeleted}
              onChange={(e) => setIncludeDeleted(e.target.checked)}
              disabled={busy}
            />
            Include deleted records
          </label>
        </div>
        <div className="toolbar__group">
          <button className="btn btn--primary" onClick={() => handleDownload("csv")} disabled={busy || !formType}>
            {busy ? "Downloading…" : "Download CSV"}
          </button>
          <button className="btn" onClick={() => handleDownload("xlsx")} disabled={busy || !formType}>
            Download Excel
          </button>
        </div>
      </div>
      <p className="muted">
        Every version of {forms.find((f) => f.formType === formType)?.title ?? "the form"}, one
        column per question; the Excel file adds a Summary sheet. Answers marked sensitive are
        masked, and their column headers say &ldquo;(masked)&rdquo;. Records whose household
        withdrew consent are never included. Either file holds households&rsquo; answers: keep
        it where only the people who need it can open it.
      </p>
      {/* Drawn for admins only; /api/export/sensitive refuses everyone else
          against the token and the database, whatever is drawn here. */}
      {isAdmin && (
        <div className="confirm">
          <h3 className="confirm__title">Export with sensitive fields (admins)</h3>
          <label className="form-field">
            Reason
            <span className="form-field__hint">
              {ACCESS_REASON.min}–{ACCESS_REASON.max} characters, kept in the access log
            </span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} disabled={busy} />
          </label>
          <div className="form-actions">
            <button
              className="btn btn--danger"
              onClick={() => handleSensitiveDownload("csv")}
              disabled={busy || !formType || reasonProblem}
            >
              Sensitive CSV
            </button>
            <button
              className="btn btn--danger"
              onClick={() => handleSensitiveDownload("xlsx")}
              disabled={busy || !formType || reasonProblem}
            >
              Sensitive Excel
            </button>
          </div>
        </div>
      )}
      {notice && (
        <p role={notice.tone === "warn" ? "alert" : "status"} className={`notice notice--${notice.tone}`}>
          {notice.text}
        </p>
      )}
    </div>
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
      <p role="alert" className="notice notice--warn">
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
    <DashboardHeader
      actions={
        <>
          {data && (
            <span className="muted">
              As of <strong>{zonedShort(data.asOf)}</strong> ({data.timeZone})
            </span>
          )}
          <button className="btn" onClick={reload} disabled={loading}>
            <Icon name="refresh" className="btn__icon" />
            {loading && data ? "Refreshing…" : "Refresh"}
          </button>
        </>
      }
    />
  );

  if (loadError) {
    return (
      <>
        {header}
        <StateMessage tone="error" title="The dashboard could not be loaded.">
          {describe(loadError)}
        </StateMessage>
      </>
    );
  }
  if (!data) {
    return (
      <>
        {header}
        <StateMessage tone="loading" title="Loading the dashboard…" />
      </>
    );
  }

  return (
    <>
      {header}
      <Totals data={data} />

      <ChartsBoundary>
        <Suspense fallback={<StateMessage tone="loading" title="Loading charts…" />}>
          <AnalyticsSection dashboard={data} describeError={describe} />
        </Suspense>
      </ChartsBoundary>

      <TableCard
        title="Areas"
        subtitle={`Visits are counted by each record's own form version, as phones list them, with today taken as ${data.today} in ${data.timeZone}.`}
      >
        <AreasTable areas={data.areas} />
      </TableCard>

      <div className="split">
        <TableCard title="Field workers">
          <WorkersTable workers={data.workers} />
        </TableCard>
        <TableCard title="Form usage">
          <FormUsageTable formUsage={data.formUsage} />
        </TableCard>
      </div>

      <TableCard title="Export" subtitle="Records of one form as a CSV or Excel file.">
        <ExportPanel forms={data.forms} isAdmin={isAdmin} />
      </TableCard>
    </>
  );
}

export default function DashboardScreen({ online, isAdmin = false }) {
  return (
    <div className="page">
      {/* navigator.onLine is trusted only in this direction: "offline" means no
          network interface at all. "Online" proves nothing, which is why the
          panels also say so when a request cannot reach the server. */}
      {online ? (
        <DashboardPanels isAdmin={isAdmin} />
      ) : (
        <>
          <DashboardHeader />
          <StateMessage tone="offline" title={OFFLINE_MESSAGE}>
            The numbers come back as soon as this device is online again.
          </StateMessage>
        </>
      )}
    </div>
  );
}
