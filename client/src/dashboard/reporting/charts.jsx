import {
  BarElement,
  CategoryScale,
  Chart,
  Filler,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip,
} from "chart.js";
import { Bar, Line } from "react-chartjs-2";
import {
  REVIEW_BARS,
  VISIT_BARS,
  barsSummary,
  labelledDayIndices,
  longDay,
  perDaySummary,
  shortDay,
} from "./reportRules.js";
import { areaChartHeight } from "./chartTheme.js";

// The dashboard's four charts, on screen and at print size.
//
// This file, and everything that imports Chart.js, lives in the lazily loaded
// reporting chunk (see reporting.jsx and vite.config.js): a field worker's app
// shell never downloads it, and the service worker does not precache it.
//
// Only the pieces drawn here are registered, rather than "chart.js/auto",
// which would pull every chart type, scale and plugin into the chunk.
Chart.register(CategoryScale, LinearScale, BarElement, LineElement, PointElement, Filler, Tooltip);

// The app's own sans, so a Devanagari area name falls back to a system font
// that has the script (Nirmala UI on Windows, Noto on Android) exactly as the
// rest of the page does.
Chart.defaults.font.family = "system-ui, 'Segoe UI', Roboto, sans-serif";

// ---------------------------------------------------------------------------
// Value labels
// ---------------------------------------------------------------------------

// A number at each bar's tip (and at chosen points of a line), so the value is
// on the page, printed or not, without hovering. A dozen lines here rather
// than chartjs-plugin-datalabels, a dependency for one job. Off unless a
// chart's options turn it on.
const valueLabels = {
  id: "setuValueLabels",
  defaults: { enabled: false, color: "#191919", indices: null },
  afterDatasetsDraw(chart, _args, options) {
    if (!options.enabled) return;
    const { ctx } = chart;
    const horizontal = chart.options.indexAxis === "y";
    ctx.save();
    ctx.fillStyle = options.color;
    ctx.font = `600 12px ${Chart.defaults.font.family}`;
    chart.data.datasets.forEach((dataset, datasetIndex) => {
      const meta = chart.getDatasetMeta(datasetIndex);
      if (meta.hidden) return;
      meta.data.forEach((element, index) => {
        if (options.indices && !options.indices.includes(index)) return;
        const text = String(dataset.data[index]);
        if (horizontal) {
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(text, element.x + 6, element.y);
        } else {
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(text, element.x, element.y - 6);
        }
      });
    });
    ctx.restore();
  },
};
Chart.register(valueLabels);

// ---------------------------------------------------------------------------
// Shared options
// ---------------------------------------------------------------------------

/**
 * `print` charts have a fixed pixel size and twice the pixel density, so what
 * reaches the PDF is what the report view shows, sharp, and never re-laid-out
 * by the print engine's page width. Screen charts fill their box.
 */
function baseOptions(theme, { print, horizontal = false, labels = {} }) {
  const categoryAxis = {
    grid: { display: false },
    border: { color: theme.axis },
    ticks: { color: theme.inkMuted, maxRotation: 0, autoSkip: true, maxTicksLimit: horizontal ? undefined : 8 },
  };
  const valueAxis = {
    beginAtZero: true,
    // Room above the tallest bar for its label.
    grace: "12%",
    grid: { color: theme.grid },
    border: { display: false },
    ticks: { color: theme.inkMuted, precision: 0 },
  };
  return {
    responsive: !print,
    maintainAspectRatio: false,
    devicePixelRatio: print ? 2 : undefined,
    // Off everywhere: a print must not catch a bar half-grown, and a refetch
    // should swap numbers, not replay a sweep.
    animation: false,
    indexAxis: horizontal ? "y" : "x",
    color: theme.inkMuted,
    layout: { padding: { top: horizontal ? 4 : 18, right: horizontal ? 36 : 8 } },
    scales: horizontal ? { x: valueAxis, y: categoryAxis } : { x: categoryAxis, y: valueAxis },
    plugins: {
      // One series per chart: the title says what it is, so no legend box.
      legend: { display: false },
      tooltip: {
        enabled: !print,
        backgroundColor: theme.tooltipBackground,
        titleColor: theme.tooltipInk,
        bodyColor: theme.tooltipInk,
        // Hit the band, not only the mark: thin bars are hard to hover.
        intersect: false,
        mode: horizontal ? "y" : "index",
      },
      setuValueLabels: { enabled: true, color: theme.ink, ...labels },
    },
  };
}

// Mark specs: bars at most 24px thick, rounded at the data end and square on
// the baseline; lines 2px; markers 8px with a ring in the surface colour.
const BAR_MARKS = { maxBarThickness: 24, borderRadius: 4, borderSkipped: "start" };

function sizeProps(print, size) {
  return print ? { width: size.width, height: size.height } : {};
}

function ChartBox({ print, height, children }) {
  // A screen chart needs a sized box to be responsive into; a print chart
  // carries its own size.
  return print ? children : <div style={{ position: "relative", height }}>{children}</div>;
}

// ---------------------------------------------------------------------------
// The four charts
// ---------------------------------------------------------------------------

/** Records captured per day, one point per day of the range, zeros included. */
export function CapturedPerDayChart({ perDay, theme, print = false, size }) {
  const counts = perDay.map((day) => day.count);
  // A dot per day is readable up to about six weeks; past that the line
  // alone, with a dot on hover.
  const dots = perDay.length <= 45;
  const options = baseOptions(theme, { print, labels: { indices: labelledDayIndices(perDay) } });
  options.interaction = { mode: "index", intersect: false };
  options.plugins.tooltip.callbacks = {
    title: (items) => longDay(perDay[items[0].dataIndex].date),
    label: (item) => `${item.raw} captured`,
  };
  const data = {
    labels: perDay.map((day) => shortDay(day.date)),
    datasets: [
      {
        data: counts,
        borderColor: theme.series,
        // A 10% wash under the line, not a block.
        backgroundColor: `${theme.series}1a`,
        fill: "origin",
        borderWidth: 2,
        borderJoinStyle: "round",
        borderCapStyle: "round",
        pointRadius: dots ? 4 : 0,
        pointHoverRadius: 6,
        pointBackgroundColor: theme.series,
        pointBorderColor: theme.surface,
        pointBorderWidth: 2,
      },
    ],
  };
  return (
    <ChartBox print={print} height={220}>
      <Line
        data={data}
        options={options}
        role="img"
        aria-label={`Records captured per day. ${perDaySummary(perDay)}`}
        {...sizeProps(print, size)}
      />
    </ChartBox>
  );
}

/** Records captured per area, as ranked horizontal bars, one hue. */
export function CapturedPerAreaChart({ perArea, theme, print = false, size }) {
  const bars = rankAreas(perArea).map((area) => ({ label: area.name, value: area.count }));
  const options = baseOptions(theme, { print, horizontal: true });
  options.plugins.tooltip.callbacks = { label: (item) => `${item.raw} captured` };
  const data = {
    labels: bars.map((bar) => bar.label),
    datasets: [{ data: bars.map((bar) => bar.value), backgroundColor: theme.series, ...BAR_MARKS }],
  };
  return (
    <ChartBox print={print} height={areaChartHeight(bars.length)}>
      <Bar
        data={data}
        options={options}
        role="img"
        aria-label={barsSummary("Records captured per area", bars)}
        {...sizeProps(print, size)}
      />
    </ChartBox>
  );
}

/** Review status of the records captured in the range. A bar each, never a pie. */
export function ReviewStatusChart({ reviewStatus, theme, print = false, size }) {
  return (
    <StatusBars
      title="Review status of records captured"
      bars={REVIEW_BARS.map(({ key, label }) => ({ label, value: reviewStatus[key], colour: theme.review[key] }))}
      theme={theme}
      print={print}
      size={size}
    />
  );
}

/** Visits due now: overdue, today, next 7 days. */
export function VisitsDueChart({ visitsDue, theme, print = false, size }) {
  return (
    <StatusBars
      title="Visits due"
      bars={VISIT_BARS.map(({ key, label }) => ({ label, value: visitsDue[key], colour: theme.visits[key] }))}
      theme={theme}
      print={print}
      size={size}
    />
  );
}

function StatusBars({ title, bars, theme, print, size }) {
  const options = baseOptions(theme, { print });
  options.plugins.tooltip.callbacks = { label: (item) => `${item.label}: ${item.raw}` };
  const data = {
    labels: bars.map((bar) => bar.label),
    datasets: [
      {
        data: bars.map((bar) => bar.value),
        backgroundColor: bars.map((bar) => bar.colour),
        ...BAR_MARKS,
      },
    ],
  };
  return (
    <ChartBox print={print} height={200}>
      <Bar data={data} options={options} role="img" aria-label={barsSummary(title, bars)} {...sizeProps(print, size)} />
    </ChartBox>
  );
}

// Largest first, so the eye can rank villages; "No area" last whatever its
// count, because it is not a village to rank. Ties keep the server's name order.
function rankAreas(perArea) {
  const named = perArea.filter((area) => area.areaId !== null);
  const unfiled = perArea.filter((area) => area.areaId === null);
  return [...named].sort((a, b) => b.count - a.count).concat(unfiled);
}

