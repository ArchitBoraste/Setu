import { apiFetch } from "../../lib/api.js";
import { analyticsQuery } from "./reportRules.js";

// ONLINE-ONLY, like dashboardService.js and for the same reason: a chart is
// worth drawing only from the server's numbers now. Nothing here touches Dexie
// and nothing is queued. Imported only by the lazily loaded reporting chunk,
// which only ever mounts while the dashboard is online.

/** GET /api/dashboard/analytics for one range and area filter. */
export function getAnalytics({ from, to, areaValue }) {
  return apiFetch(`/api/dashboard/analytics?${analyticsQuery({ from, to, areaValue })}`);
}
