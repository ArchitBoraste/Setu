import { useEffect, useState } from "react";
import { PUSH_STATE, PUSH_STATE_TEXT } from "./pushRules.js";
import { readPushState, turnOffNotifications, turnOnNotifications } from "./pushService.js";

// The notifications opt-in. Small enough to live in the shell. Nothing is
// asked of the browser until the button is pressed: the permission prompt
// appears only from that click, never on load.

export default function NotificationSettings({ userId, online }) {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    readPushState(userId)
      .then((next) => !cancelled && setState(next))
      .catch(() => !cancelled && setState(PUSH_STATE.OFF));
    return () => {
      cancelled = true;
    };
  }, [userId, online]);

  if (state === null) return null;

  const change = (action) => async () => {
    setBusy(true);
    setError(null);
    try {
      setState(await action(userId));
    } catch (err) {
      setError(`Could not change notifications: ${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Notifications" style={{ margin: "1rem 0" }}>
      <p style={{ margin: "0.25rem 0" }}>
        {PUSH_STATE_TEXT[state]}{" "}
        {state === PUSH_STATE.ON
          ? "They say only how many things are waiting, never a name or an answer."
          : null}
      </p>
      {state === PUSH_STATE.OFF && (
        <button type="button" onClick={change(turnOnNotifications)} disabled={busy || !online}>
          Turn on notifications
        </button>
      )}
      {state === PUSH_STATE.OFF && !online && <span> (needs a connection)</span>}
      {state === PUSH_STATE.ON && (
        <button type="button" onClick={change(turnOffNotifications)} disabled={busy}>
          Turn off notifications
        </button>
      )}
      {error && <p style={{ color: "crimson" }}>{error}</p>}
    </section>
  );
}
