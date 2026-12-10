import { useId, useRef, useState } from "react";
import PhotoThumbs from "./PhotoThumbs.jsx";
import { compressPhoto } from "./compress.js";
import { savePhoto } from "./photoStore.js";
import { MAX_PHOTOS_PER_FIELD, photoCountText } from "./photoRules.js";

// A photo question on the capture form. Offline, like all capture: the photo
// is compressed on the phone, sealed into IndexedDB, and its id added to the
// answer. Uploading is the sync's business (sync/photoUpload.js).
//
// "Take photo" opens the camera (capture="environment", the back camera);
// "Choose from gallery" opens the picker. Remove drops a photo from the
// answer; Retake replaces it in place. A photo dropped this way is deleted
// from the phone when the form is saved or cancelled (discardUnsavedPhotos),
// never before: until then Cancel still means "as it was".
//
// A photo that cannot be read or saved (full storage, a format the browser
// cannot decode) says so here and adds nothing; the rest of the form, and the
// record, are untouched.

const styles = {
  group: { display: "block", marginBottom: "0.75rem" },
  required: { color: "crimson" },
  buttons: { display: "flex", flexWrap: "wrap", gap: "0.4rem", marginTop: 4 },
  small: { fontSize: 12, padding: "0 0.4rem" },
  problem: { display: "block", color: "crimson", fontSize: 13, marginTop: 2 },
  hint: { display: "block", fontSize: 13, opacity: 0.75, marginTop: 2 },
};

/**
 * @param {object}   props
 * @param {object}   props.field     { key, label, required, maxCount }
 * @param {string}   [props.recordId] the record the form is for; none in the
 *                                    admin's preview, where nothing is taken
 * @param {string[]|""} props.value  photo ids taken, or "" for none
 * @param {Function} props.onChange  (nextValue) => void
 * @param {string}   [props.problem]
 * @param {boolean}  [props.disabled]
 */
export default function PhotoField({ field, recordId, value, onChange, problem, disabled }) {
  const labelId = useId();
  const camera = useRef(null);
  const gallery = useRef(null);
  // Where the next photo goes: null to add one, an index to replace it.
  const target = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const ids = Array.isArray(value) ? value : [];
  const most = Math.min(field.maxCount ?? 1, MAX_PHOTOS_PER_FIELD);
  const canAdd = ids.length < most;
  const off = disabled || busy || !recordId;

  function pick(input, index = null) {
    target.current = index;
    setError(null);
    input.current?.click();
  }

  async function handleFile(event) {
    const file = event.target.files?.[0];
    // The same file may be chosen twice in a row; clear so it fires again.
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const compressed = await compressPhoto(file);
      const id = await savePhoto({ recordId, fieldKey: field.key, compressed });
      const index = target.current;
      const next = index === null ? [...ids, id] : ids.map((existing, i) => (i === index ? id : existing));
      onChange(next.slice(0, most));
    } catch (err) {
      console.error("[photos] not saved", err);
      setError(err.message || "The photo could not be saved.");
    } finally {
      setBusy(false);
      target.current = null;
    }
  }

  function remove(index) {
    const next = ids.filter((_, i) => i !== index);
    onChange(next.length > 0 ? next : "");
  }

  return (
    <div role="group" aria-labelledby={labelId} style={styles.group}>
      <span id={labelId}>
        {field.label}
        {field.required && (
          <span style={styles.required} aria-label="required">
            {" "}
            *
          </span>
        )}
      </span>{" "}
      <span style={styles.hint}>
        {ids.length === 0 ? `Up to ${photoCountText(most)}.` : `${ids.length} of ${most} taken.`}
      </span>

      <PhotoThumbs
        ids={ids}
        recordId={recordId}
        fieldKey={field.key}
        actions={(_, index) => (
          <span>
            <button type="button" style={styles.small} disabled={off} onClick={() => pick(camera, index)}>
              Retake
            </button>
            <button
              type="button"
              style={styles.small}
              disabled={off}
              onClick={() => remove(index)}
              aria-label={`Remove photo ${index + 1}`}
            >
              Remove
            </button>
          </span>
        )}
      />

      {canAdd && (
        <span style={styles.buttons}>
          <button type="button" disabled={off} onClick={() => pick(camera)}>
            {busy ? "Saving photo…" : "Take photo"}
          </button>
          <button type="button" disabled={off} onClick={() => pick(gallery)}>
            Choose from gallery
          </button>
        </span>
      )}
      {!recordId && <span style={styles.hint}>Photos are taken on the capture screen.</span>}

      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={handleFile} />
      <input ref={gallery} type="file" accept="image/*" hidden onChange={handleFile} />

      {(error || problem) && (
        <span role="alert" style={styles.problem}>
          {error ?? problem}
        </span>
      )}
    </div>
  );
}
