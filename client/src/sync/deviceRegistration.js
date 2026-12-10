import { apiFetch } from "../lib/api.js";
import { getDeviceId } from "../lib/device.js";
import {
  adoptPrefix,
  assignOwedCodes,
  getShortCodePrefix,
} from "../records/shortCodeStore.js";

// Gets this install its short-code prefix from the server, and numbers any
// record that was waiting for one.
//
// Online by nature, and never on the capture path: capture saves a record
// with the next code if the install has a prefix, and with none if it does
// not; nothing waits for this. It is called at every online sign-in (App.jsx)
// and at the start of a sync when there is still no prefix (syncEngine.js),
// and again by a sync whose push was refused a code. The server answers the
// same prefix for the same install every time, so asking again is harmless.

const REGISTER_PATH = "/api/devices/register";

/**
 * @returns {Promise<string|null>} the prefix now stored, or null if the
 *          install changed while the request was out
 */
export async function registerInstall() {
  const deviceId = await getDeviceId();
  const { prefix } = await apiFetch(REGISTER_PATH, { method: "POST", body: { deviceId } });
  const kept = await adoptPrefix(deviceId, prefix);
  if (!kept) return null;
  await assignOwedCodes();
  return prefix;
}

/**
 * Before a push: make sure this install has a prefix and that every record
 * waiting for a code has one. A record goes to the server with a code or not
 * at all, because a code is read only from the push that inserts it.
 *
 * Throws what apiFetch throws when there is no prefix and the server cannot
 * be asked: the sync stops there, and nothing is pushed without its code.
 */
export async function ensureShortCodes() {
  if (!(await getShortCodePrefix())) {
    const prefix = await registerInstall();
    if (!prefix) throw new Error("This device changed while it was being registered. Sync again.");
    return;
  }
  await assignOwedCodes();
}
