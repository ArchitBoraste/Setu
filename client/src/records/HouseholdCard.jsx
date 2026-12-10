import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { encodeQR } from "qr";
import { buildQrPayload } from "./qrPayload.js";
import "./householdCard.css";

// A household card to print and leave at the door: a QR code, the short code
// in large type, the area's name, and a blank line for the family to write
// their own name on. NOTHING ELSE FROM THE RECORD is printed: no name, no
// phone, no answers. The card is pinned up where anyone sees and photographs
// it, so it says only which record to open, and only a phone that holds the
// record can open it.
//
// Printed by the browser, like the dashboard's PDF report
// (dashboard/reporting/ReportView.jsx): a portal outside #root, a print
// stylesheet that hides the app, and window.print(). A6 is one card per sheet;
// A4 puts the same A6 card in the corner with cut marks.
//
// Its own lazy chunk (HouseholdCard-*.js and .css), with qr's encoder (about
// 6.5 KB gzipped), fetched after an online sign-in by warmFieldChunks() so a
// card can be printed offline.

const OPEN_CLASS = "setu-card-open";
const PAGE_STYLE_ID = "setu-card-page";

const CARD_PAPER = Object.freeze({
  A6: { id: "A6", label: "A6 card", page: "A6 portrait" },
  A4: { id: "A4", label: "A4 sheet (cut along the marks)", page: "A4 portrait" },
});

/**
 * The QR symbol as one SVG path, drawn from the encoder's module matrix.
 * React draws it as an element; no SVG markup string is ever parsed into
 * the page.
 */
function qrPath(matrix) {
  let d = "";
  matrix.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < row.length && row[x]) x += 1;
      d += `M${start} ${y}h${x - start}v1h${start - x}z`;
    }
  });
  return d;
}

// Four modules of white around the symbol, as the QR standard asks: a
// scanner finds the finder patterns by the quiet zone around them.
const QUIET_ZONE = 4;

function QrSymbol({ payload }) {
  const matrix = useMemo(() => encodeQR(payload, "raw", { ecc: "medium" }), [payload]);
  const size = matrix.length + QUIET_ZONE * 2;
  return (
    <svg
      className="setu-card-qr"
      viewBox={`${-QUIET_ZONE} ${-QUIET_ZONE} ${size} ${size}`}
      role="img"
      aria-label={`QR code ${payload}`}
      shapeRendering="crispEdges"
    >
      <rect x={-QUIET_ZONE} y={-QUIET_ZONE} width={size} height={size} fill="#ffffff" />
      <path d={qrPath(matrix)} fill="#000000" />
    </svg>
  );
}

/**
 * @param {object}      props
 * @param {string}      props.shortCode
 * @param {string|null} props.areaName  null prints a line to write it on
 * @param {Function}    props.onClose
 */
export default function HouseholdCard({ shortCode, areaName, onClose }) {
  const [paper, setPaper] = useState(CARD_PAPER.A6.id);
  const closeButton = useRef(null);
  const payload = buildQrPayload(shortCode);

  // While open: the class the print stylesheet keys on, Escape to close, focus
  // on the toolbar and back to the opener afterwards.
  useEffect(() => {
    const root = document.documentElement;
    const opener = document.activeElement;
    root.classList.add(OPEN_CLASS);
    closeButton.current?.focus();
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      root.classList.remove(OPEN_CLASS);
      window.removeEventListener("keydown", onKey);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [onClose]);

  // The page size is a property of @page, which a class cannot switch, so the
  // rule is written for the paper chosen. The title is what the browser
  // offers as a PDF's file name.
  useEffect(() => {
    const style = document.createElement("style");
    style.id = PAGE_STYLE_ID;
    style.textContent = `@media print { @page { size: ${CARD_PAPER[paper].page}; margin: 0; } }`;
    document.head.append(style);
    const previousTitle = document.title;
    document.title = `Setu household card ${shortCode}`;
    return () => {
      style.remove();
      document.title = previousTitle;
    };
  }, [paper, shortCode]);

  return createPortal(
    <div className="setu-card" role="dialog" aria-modal="true" aria-label="Household card">
      <div className="setu-card-toolbar">
        <button onClick={() => window.print()} disabled={!payload}>
          Print
        </button>
        <label>
          Paper{" "}
          <select value={paper} onChange={(event) => setPaper(event.target.value)}>
            {Object.values(CARD_PAPER).map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button ref={closeButton} onClick={onClose}>
          Close
        </button>
        <span>Only the code and the area are printed. Nothing the household told you is on the card.</span>
      </div>

      {payload ? (
        <div className={`setu-card-sheet setu-card-sheet-${paper}`}>
          <div className="setu-card-face">
            <p className="setu-card-brand">Setu household card</p>
            <QrSymbol payload={payload} />
            <p className="setu-card-code">{shortCode}</p>
            <p className="setu-card-line">
              <span>Area</span>
              {areaName ? <strong>{areaName}</strong> : <span className="setu-card-blank" />}
            </p>
            <p className="setu-card-line">
              <span>Family name</span>
              <span className="setu-card-blank" />
            </p>
            <p className="setu-card-note">Please keep this card and show it at each visit.</p>
          </div>
        </div>
      ) : (
        <p className="setu-card-sheet">This record has no code yet. Sync once, then print its card.</p>
      )}
    </div>,
    document.body
  );
}
