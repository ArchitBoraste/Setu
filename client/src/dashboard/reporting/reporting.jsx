import { useCallback, useEffect, useState } from "react";
import {
  CapturedPerAreaChart,
  CapturedPerDayChart,
  ReviewStatusChart,
  VisitsDueChart,
} from "./charts.jsx";
import { THEMES } from "./chartTheme.js";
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
import { StateMessage } from "../../console/ConsoleUi.jsx";

// The dashboard's charts and its printable report: the ONE module the
// dashboard loads lazily (DashboardScreen.jsx). Everything that imports
// Chart.js is reached only through here, so it all lands in one chunk named
// reporting-*.js, which vite.config.js keeps out of the service worker's
// precache: a field worker never downloads it, and a supervisor downloads it
// the first time they open the dashboard online.
//
// Online-only, like the rest of the dashboard. It is mounted only inside
// DashboardPanels, which only exists while the browser reports a connection.

/** The same numbers as a chart, for anyone who would rather read them. */
function DataTable({ columns, rows }) {
  return (
    <details>
      <summary>Show as table</summary>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              {columns.map((column, i) => (
                <th key={column} className={i > 0 ? "num" : undefined}>
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row[0]}>
                {row.map((value, i) => (
                  <td key={i} className={i > 0 ? "num" : undefined}>
                    {value}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** One chart in a titled card, with its numbers as a table below it. */
function Figure({ title, sub, children, table }) {
  return (
    <figure className="card chart-card">
      <figcaption className="card__header">
        <div>
          <div className="card__title">{title}</div>
          {sub && <div className="card__subtitle">{sub}</div>}
        </div>
      </figcaption>
      <div className="card__body">
        {children}
        {table}
      </div>
    </figure>
  );
}

// The console is drawn light whatever the device's scheme (styles/console.css),
// so the charts are too.
const theme = THEMES.light;

function Charts({ data }) {
  const { captured, visitsDue } = data;
  return (
    <>
      <div className="kpi-grid">
        <div className="kpi kpi--accent">
          <span className="kpi__label">Captured in range</span>
          <span className="kpi__value">{captured.total}</span>
        </div>
        <div className="kpi kpi--conflict">
          <span className="kpi__label">Open conflicts now</span>
          <span className="kpi__value">{data.openConflicts}</span>
        </div>
      </div>

      <div className="chart-grid">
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
      </div>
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
    <section className="stack stack--lg" aria-label="Charts">
      <div className="card">
        <div className="card__header">
          <div>
            <h2 className="card__title">Activity</h2>
            <p className="card__subtitle">
              {loaded && !rangeError && !error
                ? `Captured ${rangeLabel(loaded.data.range.from, loaded.data.range.to)}, ${areaLabel(loaded.data.area)}. As of ${zonedShort(loaded.data.asOf)} (${loaded.data.timeZone}).`
                : "Records captured in a date range, by day, area and review status."}
            </p>
          </div>
          {/* One row above everything it filters, date range first. */}
          <div className="toolbar__group" role="group" aria-label="Chart filters">
            <label className="form-field form-field--inline">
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
            <label className="form-field form-field--inline">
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
            <button
              className="btn btn--primary"
              onClick={() => setReport({ from, to, areaValue })}
              disabled={rangeError !== null}
            >
              Download PDF
            </button>
          </div>
        </div>

        {(rangeError || error) && (
          <div className="card__body">
            {rangeError && (
              <p role="alert" className="notice notice--warn">
                {rangeError}
              </p>
            )}
            {error && (
              <p role="alert" className="notice notice--warn">
                {describeError(error)}
              </p>
            )}
          </div>
        )}
      </div>

      {loaded && !rangeError && !error && (
        // Refetch keeps the frame: the previous charts stay, dimmed, until
        // the new numbers arrive, so the page does not jump.
        <div className={loading ? "stack stack--lg is-refreshing" : "stack stack--lg"} aria-busy={loading}>
          <Charts data={loaded.data} />
        </div>
      )}
      {!loaded && loading && <StateMessage tone="loading" title="Loading charts…" />}

      {report && <ReportView request={report} describeError={describeError} onClose={closeReport} />}
    </section>
  );
}
