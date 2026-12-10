import { EtagMismatch } from "pmtiles";
import { apiFetch } from "../lib/api.js";

// The two places pmtiles reads a pack from, as pmtiles Sources
// ({ getKey, getBytes(offset, length) → { data, etag } }).
//
// BlobSource: the pack stored on the phone (packStore.js). Offline. A Blob from
// Cache Storage is backed by the file on disk, so a slice reads only the bytes
// asked for: a 10 MB pack is never held in memory whole.
//
// ApiRangeSource: the server's copy, for drawing the area online before it is
// downloaded. One Range request per directory or tile, through apiFetch so the
// token refresh and the relative-/api-path rule hold. The service worker's
// /api route is NetworkOnly, so nothing read this way is kept.

export class BlobSource {
  constructor(blob, key) {
    this.blob = blob;
    this.key = key;
  }

  getKey() {
    return this.key;
  }

  async getBytes(offset, length) {
    const data = await this.blob.slice(offset, offset + length).arrayBuffer();
    return { data };
  }
}

export class ApiRangeSource {
  constructor(areaId, { fetchRange } = {}) {
    this.path = `/api/maps/${areaId}/pack`;
    this.fetchRange =
      fetchRange ?? ((path, headers) => apiFetch(path, { headers, responseType: "blob" }));
  }

  getKey() {
    return this.path;
  }

  async getBytes(offset, length, _signal, etag) {
    // No If-Range: with it, a replaced file would come back whole (megabytes
    // for one tile). The slice of the new file is compared instead, and
    // thrown away.
    const headers = { Range: `bytes=${offset}-${offset + length - 1}` };
    const { blob, headers: answered } = await this.fetchRange(this.path, headers);
    const answeredEtag = answered.get("ETag") ?? undefined;
    // An admin replaced the pack while this screen was drawing it. pmtiles
    // drops its cached header and directories on this error and reads the new
    // file from the start, rather than mixing two versions.
    if (etag && answeredEtag && answeredEtag !== etag) throw new EtagMismatch();
    const partial = answered.get("Content-Range") !== null;
    const data = partial
      ? await blob.arrayBuffer()
      : await blob.slice(offset, offset + length).arrayBuffer();
    return { data, etag: answeredEtag };
  }
}
