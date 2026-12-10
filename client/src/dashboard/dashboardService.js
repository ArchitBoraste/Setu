import { DOWNLOAD_TIMEOUT_MS, apiFetch } from "../lib/api.js";
import { filenameFromDisposition } from "./dashboardFormat.js";

// ONLINE-ONLY, ON PURPOSE — like conflicts/conflictService.js and
// admin/adminService.js, though for a gentler reason: nothing here decides
// anything, it reports. A count is worth showing only if it is the server's
// count now. Kept in IndexedDB it would become a number that looks current and
// is not, on a phone that cannot tell its supervisor so. So nothing here
// touches Dexie and nothing is queued; offline, the screen says it needs a
// connection.
//
// Not on any field worker's path: capture and sync never import this file.

const DASHBOARD_PATH = "/api/dashboard";
// The same rows and filters either way; see server/routes/export.js.
const EXPORT_PATHS = { csv: "/api/export/records.csv", xlsx: "/api/export/records.xlsx" };
// The admin's unmasked export: a POST, because it carries a reason the server
// logs before the first byte is sent (server/export/sensitiveExport.js).
const SENSITIVE_EXPORT_PATHS = {
  csv: "/api/export/sensitive/records.csv",
  xlsx: "/api/export/sensitive/records.xlsx",
};

// How long the browser keeps the downloaded file's object URL. Revoking it in
// the same tick as the click can cancel the save in some browsers; holding it
// a little while costs only the memory of one file.
const OBJECT_URL_TTL_MS = 30_000;

export function getDashboard() {
  return apiFetch(DASHBOARD_PATH);
}

/**
 * Downloads one form's records as CSV or Excel and hands the file to the
 * browser to save. Through apiFetch, not a link, so the request carries the
 * access token and is retried once after a refresh like every other call.
 *
 * @param {string} formType
 * @param {{ includeDeleted?: boolean, format?: "csv" | "xlsx" }} options
 * @returns {Promise<{ filename: string, bytes: number }>}
 */
export async function downloadRecords(formType, { includeDeleted = false, format = "csv" } = {}) {
  const path = EXPORT_PATHS[format];
  if (!path) throw new Error(`Unknown export format "${format}"`);
  const params = new URLSearchParams({ formType });
  if (includeDeleted) params.set("includeDeleted", "1");

  const { blob, headers } = await apiFetch(`${path}?${params}`, {
    responseType: "blob",
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });

  const filename = filenameFromDisposition(
    headers.get("Content-Disposition"),
    `setu-${formType}.${format}`
  );
  saveBlob(blob, filename);
  return { filename, bytes: blob.size };
}

/**
 * Admins only: the same file with sensitive answers in full. The server checks
 * the role in the token and the database, logs who, which form and why, and
 * only then answers. Not retried: each press is a new, logged export.
 *
 * @param {string} formType
 * @param {{ includeDeleted?: boolean, format?: "csv" | "xlsx", reason: string }} options
 */
export async function downloadSensitiveRecords(
  formType,
  { includeDeleted = false, format = "csv", reason } = {}
) {
  const path = SENSITIVE_EXPORT_PATHS[format];
  if (!path) throw new Error(`Unknown export format "${format}"`);
  const { blob, headers } = await apiFetch(path, {
    method: "POST",
    body: { formType, includeDeleted, reason },
    responseType: "blob",
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  const filename = filenameFromDisposition(
    headers.get("Content-Disposition"),
    `setu-${formType}-sensitive.${format}`
  );
  saveBlob(blob, filename);
  return { filename, bytes: blob.size };
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_TTL_MS);
}
