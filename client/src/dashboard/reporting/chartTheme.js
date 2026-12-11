// Colours and sizes the charts (charts.jsx) and the printed report share.
// Kept apart from the chart components so that file exports components only.

// Light only: the charts are drawn in the supervisor console, which is light
// whatever the device's scheme (styles/console.css), and on paper. Nothing is
// left to Chart.js's defaults.
//
// The mark colours were chosen with a colour-vision check against the white
// surface: every pair within a chart stays apart under simulated protanopia
// and deuteranopia, and every bar also carries its value and its name on the
// axis, so no reading depends on colour. Text never wears a series colour:
// values and labels use the ink colours.
export const THEMES = Object.freeze({
  light: {
    surface: "#ffffff",
    ink: "#191919",
    inkMuted: "#666666",
    grid: "#e7e7e7",
    axis: "#c2c2c2",
    series: "#257de0",
    review: { approved: "#00b894", rejected: "#ec4647", pending: "#257de0" },
    visits: { overdue: "#ec4647", today: "#f2a600", next7Days: "#257de0" },
    tooltipBackground: "#191919",
    tooltipInk: "#ffffff",
  },
});

/** Tall enough for every bar of the per-area chart at a readable spacing. */
export function areaChartHeight(count) {
  return Math.max(110, count * 30 + 40);
}
