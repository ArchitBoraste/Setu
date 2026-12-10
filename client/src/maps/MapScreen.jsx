import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, NetworkError, apiFetch } from "../lib/api.js";
import {
  GEOLOCATION_OPTIONS,
  describeGeolocationError,
  geolocationProblem,
  toLocationAnswer,
} from "../forms/location.js";
import {
  MARKER_STATUS_ORDER,
  MARKER_STYLES,
  buildMarkers,
  initialBounds,
} from "./markerRules.js";
import { PACK_STATE, formatBytes, packState, percentOf } from "./packRules.js";
import { readAreaDirectory, saveAreaDirectory } from "./packCache.js";
import { deletePack, downloadPack, listLocalPacks, readLocalPack, requestPersistence } from "./packStore.js";
import { ApiRangeSource, BlobSource } from "./packSources.js";
import {
  accuracyCircle,
  basemapLayer,
  blankGridLayer,
  boundsOf,
  createMap,
  householdMarker,
  layerGroup,
  myLocationLayers,
} from "./mapLayer.js";
import "./map.css";

// The households on a map, for every role. A lazy chunk (MapScreen-*.js and
// .css, with Leaflet and the Protomaps renderer), kept out of the precache and
// cached by the service worker the first time it opens: a worker must open
// it once online, and the screen says so.
//
// THE BASEMAP comes from an offline map pack: one PMTiles file per area that
// an admin builds and places on our server (CLAUDE.md, "QR cards and map
// packs"). Never from tile.openstreetmap.org or any third-party tile server:
// prefetching their tiles for offline use breaks their usage policies.
//   - pack on the phone          drawn from it, offline
//   - no pack, server reachable  drawn from the server's copy, a tile at a time
//   - neither                    a blank grid, with the households still in
//                                place, and a prompt to download the map
//
// THE MARKERS are worked out from the records the list already holds, opened
// in memory, on every render (markerRules.js), and live only in Leaflet's
// layers. Nothing about a household is written anywhere by this screen.

const styles = {
  section: { marginTop: "1rem" },
  map: { height: "60vh", minHeight: 320, width: "100%", border: "1px solid #ccc", borderRadius: 4 },
  muted: { color: "#666", fontSize: 14 },
  bar: { display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "center", margin: "0.5rem 0" },
  notice: (tone) => ({
    padding: "0.5rem 0.75rem",
    borderRadius: 4,
    fontSize: 14,
    border: `1px solid ${tone === "warn" ? "#b45309" : "#0f766e"}`,
    background: tone === "warn" ? "#fffbeb" : "#f0fdfa",
    color: "#111",
    margin: "0.5rem 0",
  }),
  legend: { display: "flex", flexWrap: "wrap", gap: "0.75rem", listStyle: "none", padding: 0, margin: "0.5rem 0" },
  legendItem: { display: "flex", alignItems: "center", gap: "0.35rem", fontSize: 14 },
};

function describeDownloadError(error) {
  if (error?.name === "AbortError") return "Download cancelled. Nothing was stored.";
  if (error?.name === "PackError") return error.message;
  if (error instanceof NetworkError) {
    return "The connection dropped before the map finished. Nothing was stored; downloads start again from the beginning.";
  }
  if (error instanceof ApiError && error.body?.reason === "no_pack") {
    return "No map has been placed for this area yet. Ask your admin.";
  }
  if (error instanceof ApiError) return `The server refused the download: ${error.message}`;
  return `The map could not be stored: ${error?.message ?? "unknown error"}`;
}

/**
 * @param {object}   props
 * @param {Array}    props.records    the user's visible, opened rows
 * @param {Array}    props.catalog
 * @param {object}   props.user
 * @param {Map}      props.sensitive  deviceSensitiveFields(catalog)
 * @param {string}   props.today
 * @param {Function} props.onOpen     (recordId) => opens it in the list
 */
export default function MapScreen({ records, catalog, user, sensitive, today, onOpen }) {
  const container = useRef(null);
  const mapRef = useRef(null);
  const baseRef = useRef(null);
  const markersRef = useRef(null);
  const meRef = useRef(null);
  const fittedFor = useRef(null);

  // The server's answer per area, or undefined when it could not be asked.
  const [remote, setRemote] = useState(undefined);
  const [directory, setDirectory] = useState([]);
  const [local, setLocal] = useState(() => new Map());
  const [areaId, setAreaId] = useState(user?.areaId ?? null);
  const [download, setDownload] = useState(null); // { received, total, controller }
  const [message, setMessage] = useState(null); // { tone, text }
  const [persisted, setPersisted] = useState(null);
  const [showSensitive, setShowSensitive] = useState(false);
  const [locating, setLocating] = useState(false);

  const refreshLocal = useCallback(async () => setLocal(await listLocalPacks()), []);

  // What the phone knows first, then what the server says, if it answers.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [stored, packs] = await Promise.all([readAreaDirectory(user.organizationId), listLocalPacks()]);
      if (cancelled) return;
      setDirectory(stored);
      setLocal(packs);
      try {
        const answer = await apiFetch("/api/maps");
        if (cancelled) return;
        const areas = answer?.areas ?? [];
        setRemote(new Map(areas.map((area) => [area.areaId, area])));
        setDirectory(areas.map(({ areaId: id, areaName, bbox }) => ({ areaId: id, areaName, bbox })));
        void saveAreaDirectory({ organizationId: user.organizationId, areas }).catch(() => {});
      } catch {
        // Offline, or the server did not answer: the phone's own copies.
        if (!cancelled) setRemote(undefined);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user.organizationId]);

  // The area shown: the worker's own, else the first one there is.
  const areas = directory;
  const selectedId = areas.some((area) => area.areaId === areaId) ? areaId : (areas[0]?.areaId ?? null);
  const selected = areas.find((area) => area.areaId === selectedId) ?? null;
  const remoteArea = remote === undefined ? undefined : (remote.get(selectedId) ?? null);
  const localMeta = selectedId ? (local.get(selectedId) ?? null) : null;
  const state = packState(localMeta, remoteArea);
  const offered = remoteArea?.pack ?? null;
  const otherPacks = [...local.values()].filter((meta) => !areas.some((area) => area.areaId === meta.areaId));

  const { markers, counts } = useMemo(
    () => buildMarkers({ records, catalog, user, today, sensitive, showSensitive }),
    [records, catalog, user, today, sensitive, showSensitive]
  );

  // The map itself, once.
  useEffect(() => {
    const map = createMap(container.current);
    mapRef.current = map;
    markersRef.current = layerGroup().addTo(map);
    meRef.current = layerGroup().addTo(map);
    map.setView([20.5, 78.9], 5);
    return () => {
      map.remove();
      mapRef.current = null;
      baseRef.current = null;
    };
  }, []);

  // The basemap: the phone's pack, else the server's, else a blank grid.
  const baseKey = `${selectedId}|${localMeta?.version ?? ""}|${offered ? offered.version : ""}|${remote === undefined}`;
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const map = mapRef.current;
      if (!map) return;
      let layer;
      const stored = selectedId && localMeta ? await readLocalPack(selectedId).catch(() => null) : null;
      if (cancelled) return;
      if (stored) {
        layer = basemapLayer(new BlobSource(stored.blob, `setu-pack:${selectedId}:${stored.meta.version}`), {
          maxDataZoom: stored.meta.maxZoom ?? undefined,
        });
      } else if (selectedId && offered) {
        layer = basemapLayer(new ApiRangeSource(selectedId), { maxDataZoom: offered.maxZoom ?? undefined });
      } else {
        layer = blankGridLayer();
      }
      if (baseRef.current) map.removeLayer(baseRef.current);
      baseRef.current = layer.addTo(map);
      layer.bringToBack?.();
    })();
    return () => {
      cancelled = true;
    };
    // baseKey stands for everything the layer depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseKey]);

  // The markers, rebuilt from memory whenever the records change.
  useEffect(() => {
    const group = markersRef.current;
    if (!group) return;
    group.clearLayers();
    for (const marker of markers) {
      if (marker.showAccuracy) accuracyCircle(marker).addTo(group);
      householdMarker(marker, onOpen).addTo(group);
    }
  }, [markers, onOpen]);

  // Where the map opens: once per area, on the households if there are any.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const key = `${selectedId}|${markers.length > 0}`;
    if (fittedFor.current === key) return;
    const bounds = initialBounds({
      markers,
      bbox: selected?.bbox ?? localMeta?.bbox ?? null,
      packBounds: localMeta?.bounds ?? offered?.bounds ?? null,
    });
    if (!bounds) return;
    fittedFor.current = key;
    map.fitBounds(boundsOf(bounds), { padding: [24, 24], maxZoom: 17 });
  }, [markers, selectedId, selected, localMeta, offered]);

  async function handleDownload() {
    if (!remoteArea?.pack) return;
    const controller = new AbortController();
    setMessage(null);
    setDownload({ received: 0, total: remoteArea.pack.bytes, controller });
    try {
      setPersisted(await requestPersistence());
      await downloadPack({
        area: remoteArea,
        signal: controller.signal,
        onProgress: ({ received, total }) => setDownload({ received, total, controller }),
      });
      await refreshLocal();
      setMessage({ tone: "ok", text: `The map of ${remoteArea.areaName} is on this phone and works offline.` });
    } catch (error) {
      await refreshLocal();
      setMessage({ tone: "warn", text: describeDownloadError(error) });
    } finally {
      setDownload(null);
    }
  }

  async function handleDelete(id, name) {
    await deletePack(id);
    await refreshLocal();
    setMessage({ tone: "ok", text: `The map of ${name ?? "that area"} was deleted from this phone.` });
  }

  function handleLocate() {
    const problem = geolocationProblem({ isSecureContext: window.isSecureContext, geolocation: navigator.geolocation });
    if (problem) return setMessage({ tone: "warn", text: problem });
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        // Drawn and forgotten: the person's position is never stored.
        const here = toLocationAnswer(position);
        const group = meRef.current;
        group?.clearLayers();
        for (const layer of myLocationLayers(here)) layer.addTo(group);
        mapRef.current?.setView([here.lat, here.lng], Math.max(mapRef.current.getZoom(), 16));
      },
      (error) => {
        setLocating(false);
        setMessage({ tone: "warn", text: describeGeolocationError(error).replace("Capture location", "My location") });
      },
      GEOLOCATION_OPTIONS
    );
  }

  const progress = download ? percentOf(download.received, download.total) : null;

  return (
    <div style={styles.section}>
      <p style={styles.muted}>
        This screen was downloaded the first time it opened online and now opens offline too. The map
        itself is a separate download per area.
      </p>

      {areas.length > 1 && (
        <label style={styles.bar}>
          Area{" "}
          <select value={selectedId ?? ""} onChange={(event) => setAreaId(event.target.value)}>
            {areas.map((area) => (
              <option key={area.areaId} value={area.areaId}>
                {area.areaName}
              </option>
            ))}
          </select>
        </label>
      )}

      <PackPanel
        state={state}
        area={selected}
        offered={offered}
        localMeta={localMeta}
        download={download}
        progress={progress}
        persisted={persisted}
        onDownload={handleDownload}
        onCancel={() => download?.controller.abort()}
        onDelete={() => handleDelete(selectedId, selected?.areaName)}
      />

      {message && (
        <p role="status" style={styles.notice(message.tone)}>
          {message.text}
        </p>
      )}

      <div style={styles.bar}>
        <button type="button" onClick={handleLocate} disabled={locating}>
          {locating ? "Finding you…" : "My location"}
        </button>
        {counts.hiddenOnDevice > 0 || showSensitive ? (
          <button type="button" onClick={() => setShowSensitive((shown) => !shown)} aria-pressed={showSensitive}>
            {showSensitive ? "Hide sensitive locations" : `Show sensitive locations (${counts.hiddenOnDevice})`}
          </button>
        ) : null}
      </div>

      <div ref={container} style={styles.map} role="region" aria-label="Map of households" />

      <ul style={styles.legend} aria-label="Legend">
        {MARKER_STATUS_ORDER.map((status) => (
          <li key={status} style={styles.legendItem}>
            <span className="setu-map-marker setu-map-marker-legend" style={{ background: MARKER_STYLES[status].color }}>
              {MARKER_STYLES[status].symbol}
            </span>
            {MARKER_STYLES[status].label}
          </li>
        ))}
        <li style={styles.legendItem}>
          <span className="setu-map-accuracy-legend" aria-hidden="true" /> Circle: the location is rough, the house
          is somewhere inside
        </li>
      </ul>

      <p style={styles.muted}>
        {counts.shown} {counts.shown === 1 ? "household" : "households"} on the map.
        {counts.noLocation > 0 && ` ${counts.noLocation} without a location.`}
        {counts.maskedByServer > 0 &&
          ` ${counts.maskedByServer} ${counts.maskedByServer === 1 ? "has" : "have"} a hidden location and ${
            counts.maskedByServer === 1 ? "is" : "are"
          } not shown; reveal it on the record if you need it.`}
      </p>

      {otherPacks.length > 0 && (
        <div>
          <p style={styles.muted}>Maps on this phone for areas you no longer work in:</p>
          <ul>
            {otherPacks.map((meta) => (
              <li key={meta.areaId}>
                {meta.areaName ?? "an area"} ({formatBytes(meta.bytes)}){" "}
                <button type="button" onClick={() => handleDelete(meta.areaId, meta.areaName)}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function PackPanel({ state, area, offered, localMeta, download, progress, persisted, onDownload, onCancel, onDelete }) {
  const name = area?.areaName ?? "this area";

  if (!area) {
    return (
      <p style={styles.notice("warn")}>
        No area to map yet. Open this screen once while online, so the phone learns which areas you work in.
        Households with a location still show below, on a blank grid.
      </p>
    );
  }

  if (download) {
    return (
      <div style={styles.bar}>
        <label>
          Downloading the map of {name}: {progress === null ? formatBytes(download.received) : `${progress}%`}{" "}
          <progress max={100} value={progress ?? undefined} />
        </label>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    );
  }

  const deleteButton = localMeta && (
    <button type="button" onClick={onDelete}>
      Delete map from this phone ({formatBytes(localMeta.bytes)})
    </button>
  );

  switch (state) {
    case PACK_STATE.NOT_DOWNLOADED:
      return (
        <div style={styles.notice("warn")}>
          <p style={{ margin: "0 0 0.5rem" }}>
            No map of {name} on this phone. Without one, households show on a blank grid when offline.
          </p>
          <button type="button" onClick={onDownload}>
            Download map for {name} ({formatBytes(offered.bytes)})
          </button>
        </div>
      );
    case PACK_STATE.UPDATE_AVAILABLE:
      return (
        <div style={styles.bar}>
          <span>A newer map of {name} is available.</span>
          <button type="button" onClick={onDownload}>
            Update map ({formatBytes(offered.bytes)})
          </button>
          {deleteButton}
        </div>
      );
    case PACK_STATE.CURRENT:
      return (
        <div style={styles.bar}>
          <span>
            The map of {name} is on this phone ({formatBytes(localMeta.bytes)}) and up to date.
            {persisted === false && " The phone may clear it if it runs short of space."}
          </span>
          {deleteButton}
        </div>
      );
    case PACK_STATE.DOWNLOADED_UNCHECKED:
      return (
        <div style={styles.bar}>
          <span>
            Showing the map of {name} stored on this phone. Offline, so whether there is a newer one is
            checked next time.
          </span>
          {deleteButton}
        </div>
      );
    case PACK_STATE.WITHDRAWN:
      return (
        <div style={styles.bar}>
          <span>Showing the map of {name} stored on this phone; the server no longer offers it.</span>
          {deleteButton}
        </div>
      );
    case PACK_STATE.UNAVAILABLE:
      return (
        <p style={styles.notice("warn")}>
          No map has been made for {name} yet, so households show on a blank grid. Ask your admin to build
          one.
        </p>
      );
    default:
      return (
        <p style={styles.notice("warn")}>
          Offline, and no map of {name} on this phone. Households show on a blank grid. Connect to download
          the map.
        </p>
      );
  }
}
