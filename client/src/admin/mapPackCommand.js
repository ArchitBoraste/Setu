// The PowerShell command an admin runs to build an area's offline map pack,
// shown on the area's card in the admin panel with the area's own id and box
// filled in. The script and why it is built this way: scripts/build-map-pack.ps1
// and CLAUDE.md, "QR cards and map packs".
//
// Pure: client/test/mapPackCommand.test.js.

export const BBOX_FIELDS = Object.freeze([
  { key: "west", label: "West (longitude)" },
  { key: "south", label: "South (latitude)" },
  { key: "east", label: "East (longitude)" },
  { key: "north", label: "North (latitude)" },
]);

/** The box as the form's four text fields. */
export function bboxToForm(bbox) {
  return Object.fromEntries(BBOX_FIELDS.map(({ key }) => [key, bbox ? String(bbox[key]) : ""]));
}

/**
 * The form's four fields as the API's box: numbers, or null when all four are
 * empty (clearing the box). Anything else is sent as typed and the server's
 * rules (server/maps/mapRules.js) say what is wrong with it.
 */
export function formToBbox(form) {
  const texts = BBOX_FIELDS.map(({ key }) => String(form[key] ?? "").trim());
  if (texts.every((text) => text === "")) return null;
  return Object.fromEntries(
    BBOX_FIELDS.map(({ key }, i) => [key, texts[i] === "" || Number.isNaN(Number(texts[i])) ? texts[i] : Number(texts[i])])
  );
}

/** The command, run from the repository's root folder, or null with no box. */
export function mapPackCommand(area) {
  const box = area?.bbox;
  if (!box) return null;
  return (
    "powershell -ExecutionPolicy Bypass -File scripts\\build-map-pack.ps1" +
    ` -AreaId ${area.id} -West ${box.west} -South ${box.south} -East ${box.east} -North ${box.north}`
  );
}
