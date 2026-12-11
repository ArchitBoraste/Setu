import { ApiError, NetworkError, NotAuthenticatedError } from "../lib/api.js";

// What the admin panels share: how a failed request is told to the admin. In a
// plain module rather than AdminScreen.jsx so the forms panel can use the same
// words without importing one component file from another. Their look is
// styles/console.css.

export const OFFLINE_MESSAGE = "Admin needs an internet connection.";

// What the admin is told when a request fails. The server's own sentence when
// it gave one — those are written for this screen (server/admin/adminRules.js,
// server/forms/formRules.js).
export function describe(error) {
  if (error instanceof NetworkError) {
    // Not "nothing was changed": a request that timed out may have landed. The
    // honest answer is to look again once there is a connection.
    return `${OFFLINE_MESSAGE} Could not reach the server — reload once you are connected to see whether the change was saved.`;
  }
  if (error instanceof NotAuthenticatedError) {
    return "This device has no session with the server. Sign out and sign in again while you have a connection.";
  }
  if (error instanceof ApiError && error.status === 403) {
    return "Only an admin can do this. If your role was changed, sign out and sign in again.";
  }
  return error.message;
}
