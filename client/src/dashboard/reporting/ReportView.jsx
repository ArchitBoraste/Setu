import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getDashboard } from "../dashboardService.js";
import { getAnalytics } from "./analyticsService.js";
import {
  CapturedPerAreaChart,
  CapturedPerDayChart,
  ReviewStatusChart,
  VisitsDueChart,
} from "./charts.jsx";
import { THEMES, areaChartHeight } from "./chartTheme.js";
import {
  areaLabel,
  cssString,
  rangeLabel,
  reportAreaRows,
  reportTitle,
  reviewRows,
  summaryFor,
} from "./reportRules.js";
import { zonedShort } from "../dashboardFormat.js";
import "./report.css";

// The printable report. "Download PDF" opens this and asks the browser to
// print it; the person saves it as PDF from the print dialog.
//
// WHY THE BROWSER PRINTS IT, rather than a PDF library on the server or here:
// pdfkit and pdfmake lay text out glyph by glyph without a shaping engine, so
// Devanagari comes out with its conjuncts broken apart and its matras in the
// wrong place — a village name a supervisor cannot read in their own script.
// The browser shapes text with HarfBuzz, on screen and in print alike, so
// what the report shows is what the PDF holds. (CLAUDE.md, Reporting.)
//
// Read fresh when opened, both the dashboard and the charts' numbers, so the
// "generated" time printed on every page is true of everything on them.
//
// Drawn through a portal straight into <body>, outside #root: the print
// stylesheet hides #root entirely, and with it every piece of app chrome.

const PAGE_STYLE_ID = "setu-report-page";
const OPEN_CLASS = "setu-report-open";

// A4 portrait, 12 mm side margins: 186 mm of width, about 700 CSS pixels.
// Charts are drawn at exactly these sizes, on screen and in print alike.
const FULL = { width: 690, height: 220 };
const HALF = { width: 335, height: 200 };

/**
 * The running header and footer of every printed page, through the page's
 * margin boxes (Chrome and Edge 131 and later). Written as a style element
 * because a margin box cannot read text from the page; the report's own title
 * block and closing note carry the same words for browsers without them.
 */
function pageStyle({ header, footer }) {
  const box = "font: 8pt system-ui, 'Segoe UI', Roboto, sans-serif; color: #555;";
  return `@page {
  size: A4 portrait;
  margin: 16mm 12mm 16mm 12mm;
  @top-left { content: "${cssString(header)}"; ${box} }
  @bottom-left { content: "${cssString(footer)}"; ${box} }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); ${box} }
}`;
}

function Tile({ value, label }) {
  return (
    <div className="report-tile">
      <b>{value ?? "—"}</b>
      {label}
    </div>
  );
}

function ReportBody({ dashboard, analytics }) {
  const theme = THEMES.light; // paper is white whatever the screen's scheme
  const summary = summaryFor(dashboard, analytics.area);
  const areaRows = reportAreaRows(dashboard.areas, analytics.captured.perArea);
  const generated = `${zonedShort(analytics.asOf)} (${analytics.timeZone})`;
  const range = rangeLabel(analytics.range.from, analytics.range.to);
  const area = areaLabel(analytics.area);

  return (
    <article className="setu-report-sheet">
      <header className="report-title">
        <h1>Setu — field work report</h1>
        <p>
          <strong>{range}</strong> · {area}
        </p>
        <p className="report-meta">
          Generated {generated}. Records captured in the range are counted by the day they were first captured
          ({analytics.utcOffset}); everything marked “now” is as of the time generated.
        </p>
      </header>

      <section>
        <h2>Summary now — {area}</h2>
        {summary ? (
          <div className="report-tiles">
            <Tile value={summary.households} label="Households" />
            <Tile value={summary.createdLast7Days} label={`New, last ${dashboard.windowDays} days`} />
            <Tile value={summary.changedLast7Days} label={`Changed, last ${dashboard.windowDays} days`} />
            <Tile value={summary.openConflicts} label="Open conflicts" />
            <Tile value={analytics.captured.total} label="Captured in range" />
            <Tile value={summary.visits.overdue} label="Visits overdue" />
            <Tile value={summary.visits.today} label="Visits due today" />
            <Tile value={summary.reviews?.pending} label="Awaiting review" />
            <Tile value={summary.reviews?.rejected} label="Rejected" />
            <Tile value={summary.reviews?.approved} label="Approved" />
          </div>
        ) : (
          <p>Nothing is filed under this area now.</p>
        )}
      </section>

      <section>
        <h2>Charts</h2>
        <figure className="report-figure">
          <figcaption>Records captured per day</figcaption>
          <CapturedPerDayChart perDay={analytics.captured.perDay} theme={theme} print size={FULL} />
        </figure>
        <figure className="report-figure">
          <figcaption>Records captured per area</figcaption>
          <CapturedPerAreaChart
            perArea={analytics.captured.perArea}
            theme={theme}
            print
            size={{ width: FULL.width, height: areaChartHeight(analytics.captured.perArea.length) }}
          />
        </figure>
        <div className="report-pair">
          <figure className="report-figure">
            <figcaption>Review status of records captured</figcaption>
            <ReviewStatusChart reviewStatus={analytics.captured.reviewStatus} theme={theme} print size={HALF} />
          </figure>
          <figure className="report-figure">
            <figcaption>Visits due now</figcaption>
            <VisitsDueChart visitsDue={analytics.visitsDue} theme={theme} print size={HALF} />
          </figure>
        </div>
      </section>

      <section>
        <h2>Areas</h2>
        <table className="report-table">
          <thead>
            <tr>
              <th>Area</th>
              <th className="num">Captured in range</th>
              <th className="num">Households now</th>
              <th className="num">Awaiting review</th>
              <th className="num">Rejected</th>
              <th className="num">Approved</th>
              <th className="num">Open conflicts</th>
              <th className="num">Overdue</th>
              <th className="num">Today</th>
              <th className="num">Next 7 days</th>
            </tr>
          </thead>
          <tbody>
            {areaRows.map((row) => (
              <tr key={row.areaId ?? "none"}>
                <td>{row.areaId === null ? <em>{row.name}</em> : row.name}</td>
                <td className="num">{row.captured}</td>
                <td className="num">{row.now?.households ?? "—"}</td>
                <td className="num">{row.now?.reviews?.pending ?? "—"}</td>
                <td className="num">{row.now?.reviews?.rejected ?? "—"}</td>
                <td className="num">{row.now?.reviews?.approved ?? "—"}</td>
                <td className="num">{row.now?.openConflicts ?? "—"}</td>
                <td className="num">{row.now?.visits.overdue ?? "—"}</td>
                <td className="num">{row.now?.visits.today ?? "—"}</td>
                <td className="num">{row.now?.visits.next7Days ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h2>Review status of records captured in the range</h2>
        <table className="report-table report-table-narrow">
          <thead>
            <tr>
              <th>Status</th>
              <th className="num">Records</th>
              <th className="num">Share</th>
            </tr>
          </thead>
          <tbody>
            {reviewRows(analytics.captured.reviewStatus).map((row) => (
              <tr key={row.key}>
                <td>{row.label}</td>
                <td className="num">{row.count}</td>
                <td className="num">{row.percent}%</td>
              </tr>
            ))}
            <tr className="report-total">
              <td>Total</td>
              <td className="num">{analytics.captured.total}</td>
              <td className="num" />
            </tr>
          </tbody>
        </table>
        <p className="report-meta">
          The review of each record&rsquo;s current version: a record edited since its review is awaiting review
          again.
        </p>
      </section>

      <footer className="report-footer-note">
        Setu · generated {generated} · {range} · {area}. This report holds counts, not households&rsquo; answers,
        but area names and workload are still the organisation&rsquo;s data: share it only with the people who need
        it.
      </footer>
    </article>
  );
}

/**
 * @param {object} props
 * @param {{ from, to, areaValue }} props.request  the filters it was opened with
 * @param {(error: Error) => string} props.describeError
 * @param {() => void} props.onClose
 */
export default function ReportView({ request, describeError, onClose }) {
  const [state, setState] = useState({ status: "loading" });
  const closeButton = useRef(null);

  // State is set only from the promise callbacks, never in the effect body.
  useEffect(() => {
    let cancelled = false;
    Promise.all([getDashboard(), getAnalytics(request)])
      .then(([dashboard, analytics]) => {
        if (!cancelled) setState({ status: "ready", dashboard, analytics });
      })
      .catch((error) => {
        if (!cancelled) setState({ status: "error", error });
      });
    return () => {
      cancelled = true;
    };
  }, [request]);

  // While open: the class the print stylesheet keys on, no scrolling behind
  // the overlay, Escape to close, and focus on the toolbar. Focus goes back to
  // whatever opened the report, or a keyboard user is dropped at the top of
  // the page with the dashboard scrolled away.
  useEffect(() => {
    const root = document.documentElement;
    const opener = document.activeElement;
    root.classList.add(OPEN_CLASS);
    closeButton.current?.focus();
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      root.classList.remove(OPEN_CLASS);
      window.removeEventListener("keydown", onKey);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [onClose]);

  // Once the numbers are in: the running page header and footer, a document
  // title the browser will offer as the PDF's file name, and the print dialog.
  // Two frames first, so the charts (drawn without animation) are on the
  // canvas and laid out before the print engine looks at them.
  useEffect(() => {
    if (state.status !== "ready") return undefined;
    const { analytics } = state;
    const area = areaLabel(analytics.area);
    const range = rangeLabel(analytics.range.from, analytics.range.to);

    const style = document.createElement("style");
    style.id = PAGE_STYLE_ID;
    style.textContent = pageStyle({
      header: `Setu · Field work report · ${range} · ${area}`,
      footer: `Generated ${zonedShort(analytics.asOf)} (${analytics.timeZone})`,
    });
    document.head.append(style);

    const previousTitle = document.title;
    document.title = reportTitle(analytics.range.from, analytics.range.to, analytics.area);

    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => window.print());
    });
    return () => {
      cancelAnimationFrame(frame);
      style.remove();
      document.title = previousTitle;
    };
  }, [state]);

  return createPortal(
    <div className="setu-report" role="dialog" aria-modal="true" aria-label="Printable report">
      <div className="setu-report-toolbar">
        <button onClick={() => window.print()} disabled={state.status !== "ready"}>
          Print / Save as PDF
        </button>
        <button ref={closeButton} onClick={onClose}>
          Close
        </button>
        <span>
          {state.status === "loading" && "Preparing the report…"}
          {state.status === "ready" && "In the print dialog, choose “Save as PDF” as the printer."}
          {state.status === "error" && describeError(state.error)}
        </span>
      </div>
      {state.status === "ready" && <ReportBody dashboard={state.dashboard} analytics={state.analytics} />}
    </div>,
    document.body
  );
}
