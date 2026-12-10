import { apiFetch } from "../lib/api.js";

// Online-only, admins only: who saw which household's sensitive answers, and
// why. Read from the server every time; nothing is kept on the device.
//
// Its own small file rather than a function in adminService.js. The access-log
// screen is a lazy chunk of its own, and importing adminService.js from two
// lazy screens would split it into a shared chunk named after the module,
// which then lands in every worker's precache.

const ACCESS_LOG_PATH = "/api/admin/access-log";

/**
 * One page, newest first.
 *
 * @param {object}  options
 * @param {string=} options.userId  only this user's entries
 * @param {string=} options.from    "YYYY-MM-DD", in the organisation's zone
 * @param {string=} options.to      "YYYY-MM-DD", inclusive
 * @param {object=} options.before  { beforeAt, beforeId } from a previous page
 * @returns {Promise<{ entries: Array<object>, nextCursor: object|null }>}
 */
export function listAccessLog({ userId, from, to, before = null, limit = 50 } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (userId) params.set("userId", userId);
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  if (before) {
    params.set("beforeAt", before.beforeAt);
    params.set("beforeId", before.beforeId);
  }
  return apiFetch(`${ACCESS_LOG_PATH}?${params.toString()}`);
}

/** The organisation's users, for the filter. */
export function listUsersForFilter() {
  return apiFetch("/api/admin/users");
}
