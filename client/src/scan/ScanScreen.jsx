import { useEffect, useRef, useState } from "react";
import { parseQrPayload } from "../records/qrPayload.js";
import { SCAN_MESSAGES, SCAN_OUTCOME, hasNativeQrDetector } from "./scanRules.js";
import { CAMERA_MESSAGES, CAMERA_PROBLEM, cameraProblemOf } from "./cameraRules.js";

// Reads a household card's QR code with the camera. Offline: the camera and
// the decoder are both on the phone, and the code is looked up in the records
// the phone already holds (CaptureScreen.jsx, through scanRules.js).
//
// A lazy chunk (ScanScreen-*.js), fetched once after an online sign-in by
// warmFieldChunks() so it is there offline. The native BarcodeDetector is
// used where the browser has one; otherwise qr's decoder (qrDecoder.js).
//
// THE CAMERA IS OFF WHENEVER THIS SCREEN IS NOT SHOWING. Every track is
// stopped when a code is read, when the screen closes, when it unmounts (the
// app locking itself unmounts it), and when the page is hidden: a phone in a
// pocket must not keep its camera light on.

const styles = {
  overlay: {
    position: "fixed",
    inset: 0,
    zIndex: 1000,
    background: "rgba(0, 0, 0, 0.92)",
    color: "#fff",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    padding: "1rem",
    gap: "0.75rem",
    overflow: "auto",
  },
  frame: {
    position: "relative",
    width: "min(92vw, 420px)",
    aspectRatio: "1 / 1",
    background: "#111",
    borderRadius: 8,
    overflow: "hidden",
  },
  video: { width: "100%", height: "100%", objectFit: "cover" },
  target: {
    position: "absolute",
    inset: "15%",
    border: "3px solid #fff",
    borderRadius: 8,
    boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.35)",
    pointerEvents: "none",
  },
  message: { maxWidth: 420, textAlign: "center", margin: 0 },
  problem: {
    maxWidth: 420,
    background: "#fffbeb",
    color: "#111",
    border: "1px solid #b45309",
    borderRadius: 4,
    padding: "0.5rem 0.75rem",
  },
  buttons: { display: "flex", gap: "0.5rem", flexWrap: "wrap", justifyContent: "center" },
};

// A frame every 250 ms is plenty for a card held still, and keeps a low-end
// phone's CPU (and the fallback decoder) from running flat out.
const SCAN_INTERVAL_MS = 250;
// The fallback decoder works on a downscaled frame: a card fills the target,
// so 640 px across is more than enough modules per pixel.
const MAX_FRAME_EDGE = 640;

async function createDetector() {
  if (await hasNativeQrDetector()) {
    return new globalThis.BarcodeDetector({ formats: ["qr_code"] });
  }
  const { BarcodeDetector } = await import("./qrDecoder.js");
  return new BarcodeDetector({ formats: ["qr_code"] });
}

function stopStream(stream) {
  for (const track of stream?.getTracks?.() ?? []) track.stop();
}

/**
 * @param {object}   props
 * @param {Function} props.onCode         called once with a canonical short code
 * @param {Function} props.onClose
 * @param {Function} props.onTypeInstead  closes this and focuses the search box
 */
export default function ScanScreen({ onCode, onClose, onTypeInstead }) {
  const videoRef = useRef(null);
  const [status, setStatus] = useState("starting");
  const [problem, setProblem] = useState(null);
  const [notice, setNotice] = useState(null);

  // The latest callbacks, so the camera effect runs once per opening.
  const callbacks = useRef({ onCode, onClose });
  useEffect(() => {
    callbacks.current = { onCode, onClose };
  });

  useEffect(() => {
    let stream = null;
    let timer = null;
    let stopped = false;
    let lastInvalid = null;
    const canvas = document.createElement("canvas");

    const stop = () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
      stopStream(stream);
      stream = null;
      if (videoRef.current) videoRef.current.srcObject = null;
    };

    const onHidden = () => {
      if (document.visibilityState === "hidden") {
        stop();
        callbacks.current.onClose();
      }
    };
    document.addEventListener("visibilitychange", onHidden);

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setProblem(CAMERA_PROBLEM.UNSUPPORTED);
        return;
      }
      try {
        // Rear camera where there is one; any camera otherwise.
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
      } catch (error) {
        stop();
        setProblem(cameraProblemOf(error));
        return;
      }
      if (stopped) return stopStream(stream);

      let detector;
      try {
        detector = await createDetector();
      } catch {
        // Only the fallback decoder can fail to load: offline, on a phone that
        // never fetched it.
        stop();
        setProblem(CAMERA_PROBLEM.DECODER);
        return;
      }
      if (stopped) return stop();

      const video = videoRef.current;
      video.srcObject = stream;
      await video.play().catch(() => {});
      setStatus("scanning");

      const tick = async () => {
        if (stopped) return;
        try {
          if (video.readyState >= 2 && video.videoWidth > 0) {
            const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * scale);
            canvas.height = Math.round(video.videoHeight * scale);
            canvas.getContext("2d", { willReadFrequently: true }).drawImage(video, 0, 0, canvas.width, canvas.height);
            const found = await detector.detect(canvas);
            if (stopped) return;
            for (const { rawValue } of found ?? []) {
              const code = parseQrPayload(rawValue);
              if (code) {
                stop();
                callbacks.current.onCode(code);
                return;
              }
              // Said once per different QR, not on every frame it stays in view.
              if (rawValue !== lastInvalid) {
                lastInvalid = rawValue;
                setNotice(SCAN_MESSAGES[SCAN_OUTCOME.INVALID]);
              }
            }
          }
        } catch {
          // One unreadable frame is not a failure; the next one is tried.
        }
        timer = window.setTimeout(tick, SCAN_INTERVAL_MS);
      };
      tick();
    }

    start();
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      stop();
    };
  }, []);

  return (
    <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Scan a household card">
      <h2 style={{ margin: 0 }}>Scan a household card</h2>
      {problem ? (
        <p role="alert" style={styles.problem}>
          {CAMERA_MESSAGES[problem]}
        </p>
      ) : (
        <>
          <div style={styles.frame}>
            <video ref={videoRef} style={styles.video} muted playsInline aria-hidden="true" />
            <div style={styles.target} />
          </div>
          <p style={styles.message} aria-live="polite">
            {status === "starting" ? "Starting the camera…" : "Hold the card's QR code inside the square."}
          </p>
          {notice && (
            <p role="status" style={styles.problem}>
              {notice}
            </p>
          )}
        </>
      )}
      <div style={styles.buttons}>
        <button type="button" onClick={onTypeInstead}>
          Type the code instead
        </button>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
