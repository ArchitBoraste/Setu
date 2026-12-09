import { useCallback, useEffect, useState } from "react";
import {
  CapturedPerAreaChart,
  CapturedPerDayChart,
  ReviewStatusChart,
  VisitsDueChart,
} from "./charts.jsx";
import { useChartTheme } from "./chartTheme.js";
import ReportView from "./ReportView.jsx";
import { getAnalytics } from "./analyticsService.js";
import {
  ALL_AREAS_VALUE,
  DEFAULT_PRESET,
  RANGE_PRESETS,
  REVIEW_BARS,
  VISIT_BARS,
  areaLabel,
  areaValueOf,
  checkRange,
  longDay,
  presetRange,
  rangeLabel,
} from "./reportRules.js";
import { zonedShort } from "../dashboardFormat.js";

// The dashboard's charts and its printable report: the ONE module the
// dashboard loads lazily (DashboardScreen.jsx). Everything that imports
// Chart.js is reached only through here, so it all lands in one chunk named
// reporting-*.js, which vite.config.js keeps out of the service worker's
// precache: a field worker never downloads it, and a supervisor downloads it
// the first time they open the dashboard online.
//
// Online-only, like the rest of the dashboard. It is mounted only inside
// DashboardPanels, which only exists while the browser reports a connection.

const styles = {
  row: { display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", margin: "0.5rem 0" },
  label: { fontSize: 14, display: "inline-flex", gap: "0.35rem", alignItems: "center" },
  muted: { color: "var(--text)", fontSize: 13, textAlign: "left" },
  warn: {
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: "1px solid #b45309",
    background: "#fffbeb",
    color: "#111",
    textAlign: "left",
  },
  figure: { margin: "1rem 0", textAlign: "left" },
  caption: { fontWeight: 600, color: "var(--text-h)", fontSize: 15, marginBottom: 4 },
  sub: { fontSize: 13, color: "var(--text)", marginBottom: 6 },
  tiles: { display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: "0.5rem", margin: "0.5rem 0" },
  tile: { border: "1px solid var(--border)", borderRadius: 4, padding: "0.5rem 0.75rem", textAlign: "left" },
  tileValue: { fontSize: 22, fontWeight: 600, color: "var(--text-h)", lineHeight: 1.2 },
  details: { fontSize: 13, marginTop: 4 },
  table: { borderCollapse: "collapse", fontSize: 13, width: "100%", marginTop: 4 },
  cell: { textAlign: "left", padding: "0.2rem 0.4rem", borderBottom: "1px solid var(--border)" },
  num: { textAlign: "right", fontVariantNumeric: "tabular-nums" },
};

/** The same numbers as a chart, for anyone who would rather read them. */
function DataTable({ columns, rows }) {
  return (
    <details style={styles.details}>
      <summary>Show as table</summary>
      <table style={styles.table}>
        <thead>
          <tr>
            {columns.map((column, i) => (
              <th key={column} style={{ ...styles.cell, ...(i > 0 ? styles.num : null) }}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row[0]}>
              {row.map((value, i) => (
                <td key={i} style={{ ...styles.cell, ...(i > 0 ? styles.num : null) }}>
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function Figure({ title, sub, children, table }) {
  return (
    <figure style={styles.figure}>
      <figcaption>
        <div style={styles.caption}>{title}</div>
        {sub && <div style={styles.sub}>{sub}</div>}
      </figcaption>
      {children}
      {table}
    </figure>
  );
}

function Charts({ data }) {
  const theme = useChartTheme();
  const { captured, visitsDue } = data;
  return (
    <>
      <div style={styles.tiles}>
        <div style={styles.tile}>
          <div style={styles.tileValue}>{captured.total}</div>
          <div style={{ fontSize: 13 }}>Captured in range</div>
        </div>
        <div style={styles.tile}>
          <div style={styles.tileValue}>{data.openConflicts}</div>
          <div style={{ fontSize: 13 }}>Open conflicts now</div>
        </div>
      </div>

      <Figure
        title="Records captured per day"
        sub={`Live records by the day they were first captured, ${data.utcOffset}.`}
        table={
          <DataTable
            columns={["Day", "Captured"]}
            rows={captured.perDay.map((day) => [longDay(day.date), day.count])}
          />
        }
      >
        <CapturedPerDayChart perDay={captured.perDay} theme={theme} />
      </Figure>

      <Figure
        title="Records captured per area"
        table={
          <DataTable
            columns={["Area", "Captured", "Approved", "Rejected", "Awaiting review"]}
            rows={captured.perArea.map((area) => [
              area.name,
              area.count,
              area.reviews.approved,
              area.reviews.rejected,
              area.reviews.pending,
            ])}
          />
        }
      >
        <CapturedPerAreaChart perArea={captured.perArea} theme={theme} />
      </Figure>

      <Figure
        title="Review status of records captured"
        sub="The review of each record's current version; edited since review counts as awaiting."
        table={
          <DataTable
            columns={["Status", "Records"]}
            rows={REVIEW_BARS.map(({ key, label }) => [label, captured.reviewStatus[key]])}
          />
        }
      >
        <ReviewStatusChart reviewStatus={captured.reviewStatus} theme={theme} />
      </Figure>

      <Figure
        title="Visits due now"
        sub={`Follow-up dates of live records, seen from ${longDay(data.today)}. Not limited to the date range.`}
        table={
          <DataTable columns={["When", "Visits"]} rows={VISIT_BARS.map(({ key, label }) => [label, visitsDue[key]])} />
        }
      >
        <VisitsDueChart visitsDue={visitsDue} theme={theme} />
      </Figure>
    </>
  );
}

/**
 * Filters, charts and the PDF button.
 *
 * @param {object} props
 * @param {object} props.dashboard  the dashboard's answer: today, areas, asOf
 * @param {(error: Error) => string} props.describeError  the dashboard's wording
 */
export default function AnalyticsSection({ dashboard, describeError }) {
  const today = dashboard.today;
  const [preset, setPreset] = useState(DEFAULT_PRESET);
  const [custom, setCustom] = useState(() => presetRange(DEFAULT_PRESET, today));
  const [areaChoice, setAreaChoice] = useState(ALL_AREAS_VALUE);
  const [loaded, setLoaded] = useState(null); // { key, data }
  const [failed, setFailed] = useState(null); // { key, error }
  const [report, setReport] = useState(null); // the filters a report was opened with
  // Stable, so the open report does not re-run its focus and key handling on
  // every render of this section.
  const closeReport = useCallback(() => setReport(null), []);

  const range = preset === "custom" ? custom : presetRange(preset, today);
  const rangeError = checkRange(range.from, range.to);

  const areaOptions = dashboard.areas.map((area) => ({ value: areaValueOf(area.areaId), label: area.name }));
  // A Refresh can drop an area from the list; a choice no longer offered falls
  // back to every area rather than charting one the select does not show.
  const areaValue = areaOptions.some((option) => option.value === areaChoice) ? areaChoice : ALL_AREAS_VALUE;

  // asOf is in the key so the dashboard's Refresh redraws the charts too.
  const key = rangeError ? null : `${range.from}|${range.to}|${areaValue}|${dashboard.asOf}`;
  const { from, to } = range;

  // State is set only from the promise callbacks, never in the effect body.
  useEffect(() => {
    if (key === null) return undefined;
    let cancelled = false;
    getAnalytics({ from, to, areaValue })
      .then((data) => {
        if (!cancelled) setLoaded({ key, data });
      })
      .catch((error) => {
        if (!cancelled) setFailed({ key, error });
      });
    return () => {
      cancelled = true;
    };
  }, [key, from, to, areaValue]);

  const error = failed?.key === key ? failed.error : null;
  const loading = key !== null && loaded?.key !== key && !error;

  function choosePreset(next) {
    // Custom starts from the dates on screen, so it is a tweak, not a reset.
    if (next === "custom" && preset !== "custom") setCustom(range);
    setPreset(next);
  }

  return (
    <>
      {/* One row above everything it filters, date range first. */}
      <div style={styles.row} role="group" aria-label="Chart filters">
        <label style={styles.label}>
          Dates
          <select value={preset} onChange={(e) => choosePreset(e.target.value)}>
            {RANGE_PRESETS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {preset === "custom" && (
          <>
            <input
              type="date"
              aria-label="From"
              value={custom.from}
              max={today}
              onChange={(e) => setCustom((current) => ({ ...current, from: e.target.value }))}
            />
            <input
              type="date"
              aria-label="To"
              value={custom.to}
              max={today}
              onChange={(e) => setCustom((current) => ({ ...current, to: e.target.value }))}
            />
          </>
        )}
        <label style={styles.label}>
          Area
          <select value={areaValue} onChange={(e) => setAreaChoice(e.target.value)}>
            <option value={ALL_AREAS_VALUE}>All areas</option>
            {areaOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button onClick={() => setReport({ from, to, areaValue })} disabled={rangeError !== null}>
          Download PDF
        </button>
      </div>

      {rangeError && (
        <p role="alert" style={styles.warn}>
          {rangeError}
        </p>
      )}
      {error && (
        <p role="alert" style={styles.warn}>
          {describeError(error)}
        </p>
      )}

      {loaded && !rangeError && !error && (
        <>
          <p style={styles.muted}>
            Captured {rangeLabel(loaded.data.range.from, loaded.data.range.to)}, {areaLabel(loaded.data.area)}. As of{" "}
            {zonedShort(loaded.data.asOf)} ({loaded.data.timeZone}).
          </p>
          {/* Refetch keeps the frame: the previous charts stay, dimmed, until
              the new numbers arrive, so the page does not jump. */}
          <div style={{ opacity: loading ? 0.5 : 1, transition: "opacity 120ms" }} aria-busy={loading}>
            <Charts data={loaded.data} />
          </div>
        </>
      )}
      {!loaded && loading && <p style={styles.muted}>Loading charts…</p>}

      {report && <ReportView request={report} describeError={describeError} onClose={closeReport} />}
    </>
  );
}
