import { Fragment } from "react";
import { differingFields } from "../lib/payload.js";
import { describeFields } from "../forms/formRules.js";
import AnswerValue from "../forms/AnswerValue.jsx";
import "./compareGrid.css";

// Two payloads side by side, with the fields that actually differ tinted.
//
// Lifted out of CaptureScreen.jsx because the same question — "what is
// different between these two?" — is now asked in four places: a worker's
// conflict view, a worker's resolution notice, a supervisor's replacement
// preview, and a supervisor's record of what a past decision replaced. Four
// slightly different answers to one question is how four answers start to
// disagree.
//
// Labels and value formatting come from the definitions of the form versions
// the two payloads were captured under, so a record from version 1 reads with
// version 1's labels, a yes/no reads "Yes", not "true", and a location reads as
// coordinates with a map link. A key neither definition declares (a version
// this device does not have) is shown by name.
//
// The tinting is not decoration. Nobody diffs twenty identical fields by eye,
// and a worker or supervisor who cannot find the disagreement will either
// assume a visit was lost or keep the wrong version.

/**
 * @param {object}   props
 * @param {string}   props.leftLabel
 * @param {string}   props.rightLabel
 * @param {object}   props.left          a payload
 * @param {object}   props.right         a payload
 * @param {Array}    [props.definitions] the definitions to label by, in order of
 *                                       preference (left's, then right's); nulls
 *                                       are allowed for a version not on this device
 * @param {Array}    [props.extraRows]   [label, leftCell, rightCell] rows, untinted
 * @param {Function} [props.renderCell]  (side, key, field, value) => a cell, or
 *                                       undefined for the plain answer; used to
 *                                       put a Reveal beside a masked answer
 * @param {Array}    [props.maskedKeys]  keys whose values are masks, not answers
 * @param {Array}    [props.maskedDiffers] which of those really differ, when the
 *                                       server said; two masks can look alike
 *                                       while the answers do not, so without
 *                                       this a masked row is tinted only when
 *                                       the masks themselves differ
 */
export default function CompareGrid({
  leftLabel,
  rightLabel,
  left,
  right,
  definitions = [],
  extraRows = [],
  renderCell = null,
  maskedKeys = [],
  maskedDiffers = null,
}) {
  const rows = describeFields([left, right], definitions);
  const differs = new Set(differingFields(left, right));
  if (maskedDiffers) {
    for (const key of maskedKeys) {
      if (maskedDiffers.includes(key)) differs.add(key);
      else differs.delete(key);
    }
  }
  const cell = (side, key, field, value) =>
    renderCell?.(side, key, field, value) ?? <AnswerValue field={field} value={value} />;

  return (
    <div className="compare-grid">
      <span className="compare-grid__head" />
      <span className="compare-grid__head">{leftLabel}</span>
      <span className="compare-grid__head">{rightLabel}</span>

      {rows.map(({ key, label, field }) => {
        const mark = differs.has(key) ? " is-different" : "";
        return (
          <Fragment key={key}>
            <span className={`compare-grid__label${mark}`}>{label}</span>
            <span className={`compare-grid__cell${mark}`}>{cell("left", key, field, left?.[key] ?? null)}</span>
            <span className={`compare-grid__cell${mark}`}>{cell("right", key, field, right?.[key] ?? null)}</span>
          </Fragment>
        );
      })}

      {extraRows.map(([label, a, b]) => (
        <Fragment key={label}>
          <span className="compare-grid__label">{label}</span>
          <span className="compare-grid__cell">{a}</span>
          <span className="compare-grid__cell">{b}</span>
        </Fragment>
      ))}
    </div>
  );
}
