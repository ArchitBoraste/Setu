import fs from "node:fs";
import path from "node:path";
import { PACK_FILE_EXTENSION, PMTILES_HEADER_BYTES, isAreaId, readPackHeader } from "./mapRules.js";

// Map packs on disk: <MAP_PACK_DIR>/<area id>.pmtiles, one file per area,
// placed there by an admin (scripts/build-map-pack.ps1). The server never
// writes one. A file name is built only from an id that passed isAreaId, so a
// request cannot name anything outside the folder.

export function createMapPackStore(root) {
  function fileOf(areaId) {
    if (!isAreaId(areaId)) throw new Error("not an area id");
    return path.join(root, `${areaId.toLowerCase()}${PACK_FILE_EXTENSION}`);
  }

  /**
   * The pack's size, mtime and header, or null when there is none (or it is
   * not a PMTiles v3 vector pack). Read fresh on every request: an admin
   * replaces the file while the server runs, and phones must see the new
   * version on their next check.
   */
  async function describe(areaId) {
    const file = fileOf(areaId);
    let handle;
    try {
      handle = await fs.promises.open(file, "r");
      const stat = await handle.stat();
      if (!stat.isFile()) return null;
      const buffer = Buffer.alloc(PMTILES_HEADER_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, PMTILES_HEADER_BYTES, 0);
      const header = readPackHeader(buffer.subarray(0, bytesRead));
      if (!header) {
        console.warn(`[maps] ${path.basename(file)} is not a PMTiles v3 vector pack; ignored`);
        return null;
      }
      return { size: stat.size, mtimeMs: stat.mtimeMs, header };
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    } finally {
      await handle?.close();
    }
  }

  /** A read stream over [start, end], end inclusive, as createReadStream takes it. */
  function open(areaId, { start, end } = {}) {
    return fs.createReadStream(fileOf(areaId), { start, end });
  }

  return { root, fileOf, describe, open };
}
