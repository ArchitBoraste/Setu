import { useSyncExternalStore } from "react";

// Colours and sizes the charts (charts.jsx) and the printed report share.
// Kept apart from the chart components so that file exports components only.

// Explicit for both schemes; nothing is left to Chart.js's defaults, which are
// grey text on transparent and vanish on the dark background.
//
// The mark colours were chosen with a colour-vision check, per scheme, against
// the app's own surfaces (#ffffff, #16171d): every pair within a chart stays
// apart under simulated protanopia and deuteranopia, and every bar also
// carries its value and its name on the axis, so no reading depends on colour.
// Text never wears a series colour: values and labels use the ink colours.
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
  dark: {
    surface: "#16171d",
    ink: "#efefef",
    inkMuted: "#9c9c9c",
    grid: "#303030",
    axis: "#474747",
    series: "#338ced",
    review: { approved: "#00a888", rejected: "#ec4647", pending: "#338ced" },
    visits: { overdue: "#dc3c3d", today: "#d28e05", next7Days: "#338ced" },
    tooltipBackground: "#efefef",
    tooltipInk: "#191919",
  },
});

const DARK_QUERY = "(prefers-color-scheme: dark)";

function subscribeToScheme(onChange) {
  const query = window.matchMedia(DARK_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** The theme for the scheme the page is drawn in now, following changes. */
export function useChartTheme() {
  const dark = useSyncExternalStore(
    subscribeToScheme,
    () => window.matchMedia(DARK_QUERY).matches,
    () => false
  );
  return dark ? THEMES.dark : THEMES.light;
}

/** Tall enough for every bar of the per-area chart at a readable spacing. */
export function areaChartHeight(count) {
  return Math.max(110, count * 30 + 40);
}
