import { useEffect, useState } from "react";
import { photoUrl, unavailableText } from "./photoFetch.js";

// Thumbnails of a photo answer, each opening the full photo on top of the page.
//
// Each image is an object URL made from bytes read from this phone (sealed in
// IndexedDB, opened with the user's key) or fetched once from the server; it
// is revoked when the thumbnail goes, so no opened photo outlives its screen.

const styles = {
  row: { display: "flex", flexWrap: "wrap", gap: "0.4rem", margin: "0.3rem 0" },
  cell: { display: "flex", flexDirection: "column", alignItems: "center", gap: 2 },
  thumbButton: { padding: 0, border: "1px solid #ccc", background: "#f4f4f4", cursor: "zoom-in" },
  image: { display: "block", width: 88, height: 88, objectFit: "cover" },
  placeholder: {
    width: 88,
    height: 88,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    fontSize: 11,
    color: "#555",
    background: "#eee",
    border: "1px dashed #aaa",
    padding: 4,
    boxSizing: "border-box",
  },
  overlay: {
    position: "fixed",
    inset: 0,
    background: "rgba(0,0,0,0.85)",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1000,
    padding: "1rem",
  },
  full: { maxWidth: "100%", maxHeight: "85vh", objectFit: "contain" },
  overlayText: { color: "#fff", margin: "0.5rem" },
  small: { fontSize: 12, padding: "0 0.4rem" },
};

/** One file of one photo, loaded while mounted. */
function usePhoto({ id, variant, recordId, fieldKey, grant }) {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let alive = true;
    let url = null;
    photoUrl({ id, variant, recordId, fieldKey, grant })
      .then((result) => {
        if (!alive) {
          if (result.url) URL.revokeObjectURL(result.url);
          return;
        }
        url = result.url ?? null;
        setState(result.url ? { url: result.url } : { unavailable: result.unavailable });
      })
      .catch((error) => {
        console.error("[photos] could not be shown", id, error);
        if (alive) setState({ unavailable: "gone" });
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, variant, recordId, fieldKey, grant]);
  return state;
}

function FullPhoto({ id, recordId, fieldKey, grant, onClose }) {
  const photo = usePhoto({ id, variant: "full", recordId, fieldKey, grant });
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div role="dialog" aria-modal="true" aria-label="Photo" style={styles.overlay} onClick={onClose}>
      {photo.url && <img src={photo.url} alt="" style={styles.full} />}
      {photo.loading && <p style={styles.overlayText}>Loading…</p>}
      {photo.unavailable && <p style={styles.overlayText}>{unavailableText(photo.unavailable)}</p>}
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  );
}

function Thumb({ id, index, recordId, fieldKey, grant, onOpen }) {
  const photo = usePhoto({ id, variant: "thumb", recordId, fieldKey, grant });
  if (photo.url) {
    return (
      <button type="button" style={styles.thumbButton} onClick={() => onOpen(id)} aria-label={`Open photo ${index + 1}`}>
        <img src={photo.url} alt="" style={styles.image} />
      </button>
    );
  }
  return (
    <span style={styles.placeholder} role="img" aria-label={`Photo ${index + 1}`}>
      {photo.loading ? "…" : unavailableText(photo.unavailable)}
    </span>
  );
}

/**
 * @param {object}   props
 * @param {string[]} props.ids        photo ids, in order
 * @param {string}   props.recordId
 * @param {string}   props.fieldKey
 * @param {object}   [props.grants]   id -> reveal grant (a revealed sensitive photo)
 * @param {Function} [props.actions]  (id, index) => extra buttons under a thumbnail
 */
export default function PhotoThumbs({ ids, recordId, fieldKey, grants = null, actions = null }) {
  const [open, setOpen] = useState(null);
  if (!Array.isArray(ids) || ids.length === 0) return null;
  return (
    <span style={styles.row}>
      {ids.map((id, index) => (
        <span key={id} style={styles.cell}>
          <Thumb
            id={id}
            index={index}
            recordId={recordId}
            fieldKey={fieldKey}
            grant={grants?.[id]}
            onOpen={setOpen}
          />
          {actions?.(id, index)}
        </span>
      ))}
      {open && (
        <FullPhoto
          id={open}
          recordId={recordId}
          fieldKey={fieldKey}
          grant={grants?.[open]}
          onClose={() => setOpen(null)}
        />
      )}
    </span>
  );
}
