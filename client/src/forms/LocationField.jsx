import { useEffect, useRef, useState } from "react";
import { MapLink } from "./AnswerValue.jsx";
import {
  GEOLOCATION_OPTIONS,
  checkLocation,
  describeGeolocationError,
  deviceTimeLabel,
  formatLocation,
  geolocationProblem,
  isLocationAnswer,
  isRough,
  toLocationAnswer,
} from "./location.js";

// The control for a location question: a button that asks the phone for one
// GPS fix. The rules — what a fix is stored as, which errors mean what — are
// in location.js; this file only talks to the browser and draws the answer.
//
// No network is involved anywhere here. The fix comes from the phone's
// receiver, and the map link beside it is only a link.

const styles = {
  box: {
    display: "block",
    padding: "0.4rem 0.5rem",
    marginTop: 2,
    border: "1px solid #ccc",
    borderRadius: 4,
    fontSize: 14,
  },
  invalid: { borderColor: "crimson" },
  muted: { display: "block", color: "#666", fontSize: 13 },
  warn: { display: "block", color: "#92400e", fontSize: 13 },
  problem: { display: "block", color: "crimson", fontSize: 13, marginTop: 2 },
  buttons: { display: "flex", gap: "0.5rem", flexWrap: "wrap", marginTop: "0.35rem" },
};

/**
 * @param {object}       props
 * @param {object|""}    props.value     the captured answer, or "" for none
 * @param {Function}     props.onChange  (answer | "") => void
 * @param {boolean}      [props.disabled]
 * @param {boolean}      [props.invalid]
 */
export default function LocationField({ value, onChange, disabled = false, invalid = false }) {
  // { waiting, message }: whether a request is in flight, and what the last
  // attempt went wrong with.
  const [status, setStatus] = useState({ waiting: false, message: null });

  // The request whose answer this field is waiting for, as a token. A fix can
  // take twenty seconds, and in that time the worker may cancel, open another
  // record or leave the screen; the browser still calls back, and an answer
  // to a request nobody is waiting for must land nowhere. Only the token that
  // is current when the callback runs may write.
  const pending = useRef(null);

  // The latest onChange, read when the fix arrives rather than when the button
  // was pressed. The parent's onChange closes over the values on screen at
  // that moment, so calling the one from the click would put back everything
  // the worker typed into other questions while waiting for the satellites.
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  // Unmounting orphans any request in flight (see `pending`).
  useEffect(
    () => () => {
      pending.current = null;
    },
    []
  );

  const captured = value !== "" && value !== null && value !== undefined ? value : null;

  const capture = () => {
    const problem = geolocationProblem({
      isSecureContext: window.isSecureContext,
      geolocation: navigator.geolocation,
    });
    if (problem) {
      setStatus({ waiting: false, message: problem });
      return;
    }

    const token = {};
    pending.current = token;
    setStatus({ waiting: true, message: null });

    // A new attempt that fails leaves the earlier answer in place, and says so:
    // "could not get a location" next to a location on screen would otherwise
    // read as though that one had been thrown away.
    const kept = captured ? " The location captured earlier is kept." : "";

    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (pending.current !== token) return;
        pending.current = null;
        const answer = toLocationAnswer(position);
        // The fix is checked before it becomes the answer, so a reading the
        // server would refuse (a 150 km "fix" from an IP lookup) is turned away
        // here, with the reason, instead of at the next sync.
        const bad = checkLocation(answer);
        if (bad) {
          setStatus({ waiting: false, message: bad + kept });
          return;
        }
        setStatus({ waiting: false, message: null });
        onChangeRef.current(answer);
      },
      (error) => {
        if (pending.current !== token) return;
        pending.current = null;
        setStatus({ waiting: false, message: describeGeolocationError(error) + kept });
      },
      GEOLOCATION_OPTIONS
    );
  };

  // Needed because the timeout only starts once permission is granted: a
  // permission prompt the worker never answers would leave the button
  // "finding" for ever.
  const cancel = () => {
    pending.current = null;
    setStatus({ waiting: false, message: null });
  };

  const clear = () => {
    setStatus({ waiting: false, message: null });
    onChange("");
  };

  const when = captured ? deviceTimeLabel(captured.capturedAt) : null;

  return (
    <span style={{ ...styles.box, ...(invalid ? styles.invalid : {}) }}>
      {captured ? (
        <>
          <strong>{formatLocation(captured)}</strong>{" "}
          {isLocationAnswer(captured) && <MapLink location={captured} />}
          {when && <span style={styles.muted}>Captured {when}, by this phone&apos;s clock</span>}
          {isRough(captured) && (
            <span style={styles.warn}>
              A rough fix. Capture again outdoors, away from buildings, for a better one.
            </span>
          )}
        </>
      ) : (
        <span style={styles.muted}>Not captured yet.</span>
      )}

      <span style={styles.buttons}>
        <button type="button" onClick={capture} disabled={disabled || status.waiting}>
          {status.waiting ? "Finding location…" : captured ? "Capture again" : "Capture location"}
        </button>
        {status.waiting && (
          <button type="button" onClick={cancel}>
            Cancel
          </button>
        )}
        {captured && !status.waiting && (
          <button type="button" onClick={clear} disabled={disabled}>
            Clear
          </button>
        )}
      </span>

      {status.waiting && (
        <span role="status" style={styles.muted}>
          Waiting for the GPS — up to {GEOLOCATION_OPTIONS.timeout / 1000} seconds. If the
          browser asks, allow location.
        </span>
      )}
      {status.message && (
        <span role="alert" style={styles.problem}>
          {status.message}
        </span>
      )}
    </span>
  );
}
