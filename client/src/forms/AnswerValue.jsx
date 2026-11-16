import { formatValue } from "./formRules.js";
import { isLocationAnswer, mapLink } from "./location.js";

// One answer for reading, as formatValue words it — plus, for a location, a
// link to the point on OpenStreetMap.
//
// Not used inside buttons (the supervisor's merge picks): a link inside a
// button is two click targets in one, and the merge only needs the words.

/**
 * A plain external link. It does nothing until someone taps it, so a screen
 * full of records costs no network requests, and offline it simply cannot
 * open — which the tooltip says. noreferrer, so the map site is not told which
 * page of this app the coordinates came from.
 */
export function MapLink({ location }) {
  return (
    <a
      href={mapLink(location)}
      target="_blank"
      rel="noopener noreferrer"
      title="Opens OpenStreetMap in a new tab. Needs an internet connection."
    >
      Map ↗
    </a>
  );
}

/**
 * @param {object}      props
 * @param {object|null} props.field  the field's definition, or null when the
 *                                   record's version is not on this device
 * @param {*}           props.value
 */
export default function AnswerValue({ field, value }) {
  const text = formatValue(field, value);
  if (!isLocationAnswer(value)) return text;
  return (
    <>
      {text} <MapLink location={value} />
    </>
  );
}
