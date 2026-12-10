import { lazy, useEffect, useState } from "react";
import {
  getCachedUser,
  login,
  logout,
  removeAccountFromDevice,
} from "./auth/authService.js";
import UpdatePrompt from "./components/UpdatePrompt.jsx";
import LazyScreen from "./components/LazyScreen.jsx";
import CaptureScreen from "./records/CaptureScreen.jsx";
import RemoveAccountPanel from "./records/RemoveAccountPanel.jsx";
import { DATABASE_OUTDATED_EVENT } from "./db/index.js";
import { refreshForms } from "./sync/formSync.js";
import { registerInstall } from "./sync/deviceRegistration.js";

// Every screen drawn only for supervisors or admins is loaded when first drawn,
// so none of them is in the app shell every field worker downloads. Each
// import() is one chunk named after its file (DashboardScreen-*.js and so on),
// which the service worker leaves out of the precache and caches on first use
// instead, as it does the dashboard's charts (vite.config.js). Nothing else may
// import these screens or the modules only they use statically, or they land
// back in every worker's shell (client/test/lazyChunks.test.js checks).
const DashboardScreen = lazy(() => import("./dashboard/DashboardScreen.jsx"));
const ReviewQueueScreen = lazy(() => import("./reviews/ReviewQueueScreen.jsx"));
const DuplicateQueueScreen = lazy(() => import("./duplicates/DuplicateQueueScreen.jsx"));
const ConflictReviewScreen = lazy(() => import("./conflicts/ConflictReviewScreen.jsx"));
const AdminScreen = lazy(() => import("./admin/AdminScreen.jsx"));

// Temporary screen that proves the auth flow works. The real UI replaces it.

const styles = {
  page: { fontFamily: "system-ui", padding: "2rem", maxWidth: 420 },
  field: { display: "block", width: "100%", padding: "0.5rem", marginTop: 4 },
  label: { display: "block", marginBottom: "0.75rem" },
  error: { color: "crimson" },
  badge: (online) => ({
    display: "inline-block",
    padding: "0.15rem 0.6rem",
    borderRadius: 999,
    fontSize: 14,
    color: "#fff",
    background: online ? "seagreen" : "gray",
  }),
};

// Reflects the browser's "online"/"offline" events. This is only a display hint:
// the browser reports online whenever a network interface is up, even with no
// internet behind it, so authService never uses this to decide anything.
function useBrowserOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);

  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  return online;
}

function LoginForm({ onSubmit, busy }) {
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    await onSubmit(phone, password);
    setPassword("");
  }

  return (
    <form onSubmit={handleSubmit}>
      <label style={styles.label}>
        Phone
        <input
          style={styles.field}
          type="tel"
          // A digits-only keypad on phones. Stored numbers carry no "+",
          // so nothing a worker needs is missing from it.
          inputMode="numeric"
          // "username", not "tel". The phone number is this app's sign-in
          // name, and "tel" asks the browser for the DEVICE OWNER's number:
          // on a shared phone it offers one person's number to everyone who
          // signs in, and a tap signs the next worker in as someone else.
          // "username" pairs with the password field for password managers.
          autoComplete="username"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
        />
      </label>
      <label style={styles.label}>
        Password
        <input
          style={styles.field}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

// One React bundle serves field workers, supervisors and admins, so the role
// decides what is DRAWN and nothing more. Every route the conflict screen calls
// re-checks the role from the verified JWT: a field worker who reached this
// component anyway would see an empty list and be refused on every action.
const CAN_REVIEW_CONFLICTS = new Set(["supervisor", "admin"]);

// The same rule for the admin section: drawn for the role cached at sign-in,
// enforced by /api/admin against the token and the database on every request.
const CAN_ADMINISTER = new Set(["admin"]);

// And for the dashboard and CSV export, enforced by /api/dashboard and
// /api/export the same way.
const CAN_SEE_DASHBOARD = new Set(["supervisor", "admin"]);

// And for record reviews, enforced by /api/reviews and /api/records/:id/review.
// A field worker is told about decisions by sync, never shown this queue.
const CAN_REVIEW_RECORDS = new Set(["supervisor", "admin"]);

// And for possible duplicates, enforced by /api/duplicates. A field worker
// meets duplicates only as the advisory prompt when saving a new record.
const CAN_DECIDE_DUPLICATES = new Set(["supervisor", "admin"]);

function SignedIn({ user, mode, online, onSignOut, onRemove, busy }) {
  return (
    <div>
      <p>
        Signed in as <strong>{user.fullName}</strong> ({user.role})
        <br />
        Phone {user.phone} · via {mode}
      </p>
      {/* Sign out stands alone. It is the safe, ordinary action — it deletes
          tokens and leaves every record on the phone — and it used to sit one
          button's width from the one that destroys them. Removing an account is
          now a separate section below the records it would delete, so the two
          can no longer be confused for variants of the same thing. */}
      <button onClick={onSignOut} disabled={busy}>
        Sign out
      </button>

      <CaptureScreen />

      {CAN_SEE_DASHBOARD.has(user.role) && (
        <LazyScreen title="Dashboard">
          <DashboardScreen online={online} />
        </LazyScreen>
      )}

      {CAN_REVIEW_RECORDS.has(user.role) && (
        <LazyScreen title="Reviews">
          <ReviewQueueScreen online={online} />
        </LazyScreen>
      )}

      {CAN_DECIDE_DUPLICATES.has(user.role) && (
        <LazyScreen title="Possible duplicates">
          <DuplicateQueueScreen online={online} />
        </LazyScreen>
      )}

      {CAN_REVIEW_CONFLICTS.has(user.role) && (
        <LazyScreen title="Conflicts">
          <ConflictReviewScreen />
        </LazyScreen>
      )}

      {CAN_ADMINISTER.has(user.role) && (
        <LazyScreen title="Admin">
          <AdminScreen currentUserId={user.userId} online={online} />
        </LazyScreen>
      )}

      <RemoveAccountPanel onRemove={onRemove} busy={busy} />
    </div>
  );
}

// The database was closed so another tab running newer code could upgrade the
// schema (see db/index.js). Every query fails until this tab reloads, so say so
// instead of letting the screen fill with read errors.
function DatabaseOutdatedBanner() {
  const [outdated, setOutdated] = useState(false);

  useEffect(() => {
    const onOutdated = () => setOutdated(true);
    window.addEventListener(DATABASE_OUTDATED_EVENT, onOutdated);
    return () => window.removeEventListener(DATABASE_OUTDATED_EVENT, onOutdated);
  }, []);

  if (!outdated) return null;

  return (
    <p style={{ background: "#b45309", color: "#fff", padding: "0.5rem 0.75rem" }}>
      Setu was updated in another tab.{" "}
      <button onClick={() => window.location.reload()}>Reload</button>
    </p>
  );
}

export default function App() {
  const online = useBrowserOnline();
  const [restoring, setRestoring] = useState(true);
  const [session, setSession] = useState(null); // { user, mode } | null
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;

    getCachedUser()
      .then((user) => {
        if (!cancelled && user) setSession({ user, mode: "restored session" });
      })
      .catch((err) => {
        if (!cancelled) setError(`Could not read local session: ${err.message}`);
      })
      .finally(() => {
        if (!cancelled) setRestoring(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Runs an auth action with the busy flag set and the error shown on failure.
  async function run(action) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const handleLogin = (phone, password) =>
    run(async () => {
      const result = await login(phone, password);
      setSession(result);
      // An online sign-in is a moment the server is reachable, so the forms
      // come down now rather than at the first sync. Not awaited: signing in
      // must not wait on it, and capture already works with whatever forms the
      // phone holds (or the built-in one).
      if (result.mode === "online") {
        void refreshForms().catch(() => {});
        // And this install's short-code prefix, so what is captured from now
        // on is numbered on the spot, offline. The same prefix every time;
        // a failure here only means the next sync asks instead.
        void registerInstall().catch(() => {});
      }
    });

  const handleSignOut = () =>
    run(async () => {
      await logout();
      setSession(null);
    });

  // No window.confirm here any more. RemoveAccountPanel owns the confirmation,
  // because only it can count what is about to be destroyed — and a browser
  // dialog cannot show a number, cannot be worded by us, and is dismissed with a
  // single reflex click.
  const handleRemove = () =>
    run(async () => {
      await removeAccountFromDevice();
      setSession(null);
    });

  return (
    <div style={styles.page}>
      <h1>Setu</h1>
      <p>
        <span style={styles.badge(online)}>{online ? "Online" : "Offline"}</span>
      </p>

      <DatabaseOutdatedBanner />

      {error && <p style={styles.error}>{error}</p>}

      {restoring ? (
        <p>Loading…</p>
      ) : session ? (
        <SignedIn
          user={session.user}
          mode={session.mode}
          online={online}
          onSignOut={handleSignOut}
          onRemove={handleRemove}
          busy={busy}
        />
      ) : (
        <LoginForm onSubmit={handleLogin} busy={busy} />
      )}

      <UpdatePrompt />
    </div>
  );
}
