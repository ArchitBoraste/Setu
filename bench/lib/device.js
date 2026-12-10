import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { SYNC_STATE } from "../../client/src/records/syncState.js";
import {
  EDIT_BLOCK,
  belongsToPushQueue,
  canSeeRecord,
  editBlockReason,
} from "../../client/src/records/scope.js";
import {
  PULL_ACTION,
  RESOLUTION_ACTION,
  classifyPulledRow,
  classifyResolution,
  pulledMetadataPatch,
  readCursor,
  windowStart,
} from "../../client/src/sync/pullRules.js";
import { samePayload } from "../../client/src/lib/payload.js";
import { toServerTimeString } from "../../client/src/lib/time.js";
import { REFRESH_DECISION, decideTokenRefresh } from "../../client/src/lib/tokenRefresh.js";
import { CLIENT_SYNC } from "./clientConstants.js";
import { NetworkError, createTransport } from "./http.js";

// A simulated phone running Setu.
//
// It speaks the real HTTP protocol to the real server, and it makes the app's
// decisions with the app's own code: classifyPulledRow, classifyResolution,
// readCursor and windowStart (sync/pullRules.js), canSeeRecord,
// belongsToPushQueue and editBlockReason (records/scope.js), samePayload,
// toServerTimeString and decideTokenRefresh — imported, not copied.
//
// What it does NOT reuse is the glue those decisions sit in: syncEngine.js,
// recordService.js and api.js, because they open Dexie (IndexedDB) and dispatch
// window events, neither of which exists in Node. That glue is mirrored below,
// function for function, with each mirror named after the original so a reader
// can check one against the other. The differences, all deliberate:
//
//   storage      a Map instead of IndexedDB. A Dexie transaction becomes a
//                block of code with no `await` in it, which is atomic in
//                JavaScript for the same reason: nothing else runs until it ends.
//   randomness   ids and backoff jitter come from a seeded stream (lib/rng.js),
//                not crypto.randomUUID() and Math.random(), so a run can be
//                repeated exactly.
//   clock        Date.now() + clockOffsetMs, so E4 can skew a device's clock.
//                The app reads its clock in the same places; a skew affects
//                exactly what it would affect on a phone.
//   cursorMode   "server" is the app. "deviceClock" is the strawman E4 compares
//                against and nothing else: it stores the device's clock (less
//                deviceClockLagMs) as the cursor instead of the server's
//                serverTime.
//   legacy locks releaseLegacyDeletionLocks() is omitted: its flag is set only by
//                a Dexie upgrade of rows written by old builds, which a simulated
//                device never has.
//   forms        the forms response is stored but not used to capture: payloads
//                are built against household_survey v1 (lib/payloads.js), which
//                is what the server publishes in every bench organisation.

export class NotAuthenticatedError extends Error {
  constructor(message = "Not signed in to the server") {
    super(message);
    this.name = "NotAuthenticatedError";
  }
}

export class ApiError extends Error {
  constructor(status, message, body = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export class RecordError extends Error {
  constructor(message) {
    super(message);
    this.name = "RecordError";
  }
}

class ScopeChangedError extends Error {
  constructor() {
    super("Your assignment changed while this sync was running.");
    this.name = "ScopeChangedError";
  }
}

const UPSTREAM_UNREACHABLE_STATUSES = new Set([502, 503, 504]);

export const PUSH_STATUS = {
  ACCEPTED: "accepted",
  CONFLICT: "conflict",
  REJECTED: "rejected",
  FAILED: "failed",
};

const cursorKey = (userId) => `syncCursor:${userId}`;
const lastSyncKey = (userId) => `serverSyncedAt:${userId}`;

function emptySummary() {
  return {
    attempted: 0,
    accepted: 0,
    editedInFlight: 0,
    conflicts: 0,
    rejected: 0,
    failed: 0,
    pulled: 0,
    applied: 0,
    received: 0,
    heldBack: 0,
    pullConflicts: 0,
    deletedOnServer: 0,
    skipped: 0,
    pullPages: 0,
    resolutionsApplied: 0,
    resolutionsNoticed: 0,
    resolutionsDelivered: 0,
    resolutionPages: 0,
    needsOnlineSignIn: false,
    transportError: null,
    unexpectedError: null,
    signedOut: false,
    scopeChanged: false,
  };
}

export class SimDevice {
  /**
   * @param {object} options
   * @param {string} options.name
   * @param {number} options.port
   * @param {object} options.rng            a stream from lib/rng.js
   * @param {number} [options.clockOffsetMs]
   * @param {"server"|"deviceClock"} [options.cursorMode]
   * @param {number} [options.pullPageSize]  defaults to the app's PULL_PAGE_SIZE
   * @param {object} [options.observer]     callbacks the experiments use to check invariants
   */
  constructor({
    name,
    port,
    rng,
    clockOffsetMs = 0,
    cursorMode = "server",
    deviceClockLagMs = 0,
    pullPageSize = CLIENT_SYNC.PULL_PAGE_SIZE,
    observer = null,
  }) {
    if (cursorMode !== "server" && cursorMode !== "deviceClock") {
      throw new Error(`unknown cursorMode ${cursorMode}`);
    }
    this.name = name;
    this.rng = rng;
    // One identity per install (lib/device.js getDeviceId).
    this.deviceId = rng.uuid();
    this.clockOffsetMs = clockOffsetMs;
    this.cursorMode = cursorMode;
    this.deviceClockLagMs = deviceClockLagMs;
    this.pullPageSize = pullPageSize;
    this.observer = observer;

    this.records = new Map();
    this.meta = new Map();
    this.authRow = null;
    this.forms = [];
    this.hooks = {};

    this.exchanges = [];
    this.phase = "idle";
    this.refreshes = 0;
    this.syncInFlight = null;
    this.refreshInFlight = null;

    this.transport = createTransport({
      host: "127.0.0.1",
      port,
      timeoutMs: CLIENT_SYNC.REQUEST_TIMEOUT_MS,
      onExchange: (exchange) => {
        exchange.device = this.name;
        exchange.phase = this.phase;
        this.exchanges.push(exchange);
      },
    });
  }

  /** The device's clock: the machine's, plus whatever skew the experiment set. */
  now() {
    return Date.now() + this.clockOffsetMs;
  }

  get user() {
    const row = this.authRow;
    if (!row?.sessionActive) return null;
    return {
      userId: row.userId,
      phone: row.phone,
      fullName: row.fullName,
      role: row.role,
      organizationId: row.organizationId,
      areaId: row.areaId,
      areaName: row.areaName,
    };
  }

  close() {
    this.transport.close();
  }

  // -------------------------------------------------------------------------
  // lib/api.js
  // -------------------------------------------------------------------------

  // send(): one round trip, every failure turned into a typed error.
  async send(path, { method = "GET", body, accessToken } = {}) {
    if (!path.startsWith("/api/")) {
      throw new Error(`apiFetch expects a relative /api/ path, got "${path}"`);
    }
    const headers = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

    const response = await this.transport.send({
      method,
      path,
      headers,
      bodyText: body === undefined ? undefined : JSON.stringify(body),
    });

    if (UPSTREAM_UNREACHABLE_STATUSES.has(response.status)) {
      throw new NetworkError(`Server unreachable (HTTP ${response.status})`);
    }

    let data = null;
    if (response.bodyText) {
      try {
        data = JSON.parse(response.bodyText);
      } catch {
        data = { error: response.bodyText };
      }
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ApiError(
        response.status,
        data?.error ?? `Request failed (HTTP ${response.status})`,
        data
      );
    }
    return data;
  }

  // requestNewTokens(): runs under the refresh lock in the app. One device here
  // is one tab, so the single-flight below is the whole of that lock.
  async requestNewTokens(startedWith) {
    const row = this.authRow;
    const decision = decideTokenRefresh(startedWith, row);
    if (decision === REFRESH_DECISION.SIGNED_OUT) throw new NotAuthenticatedError();
    if (decision === REFRESH_DECISION.ADOPT) return row.accessToken;

    const phase = this.phase;
    this.phase = "refresh";
    let tokens;
    try {
      tokens = await this.send(CLIENT_SYNC.REFRESH_PATH, {
        method: "POST",
        body: { refreshToken: row.refreshToken },
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        throw new NotAuthenticatedError("Session expired. Please sign in again.");
      }
      throw error;
    } finally {
      this.phase = phase;
    }

    const current = this.authRow;
    if (!current?.sessionActive || current.refreshToken !== row.refreshToken) {
      throw new NotAuthenticatedError();
    }
    this.authRow = {
      ...current,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    };
    this.refreshes += 1;
    return tokens.accessToken;
  }

  refreshAccessToken(startedWith) {
    this.refreshInFlight ??= this.requestNewTokens(startedWith).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  // apiFetch(): a 401 on an authenticated call refreshes once and retries once.
  async apiFetch(path, { method, body, auth = true } = {}) {
    if (!auth) return this.send(path, { method, body });

    const row = this.authRow;
    if (!row?.sessionActive || !row.accessToken) throw new NotAuthenticatedError();

    try {
      return await this.send(path, { method, body, accessToken: row.accessToken });
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw error;
      const accessToken = await this.refreshAccessToken(row);
      return this.send(path, { method, body, accessToken });
    }
  }

  // -------------------------------------------------------------------------
  // auth/authService.js — the online path only
  // -------------------------------------------------------------------------

  async login(phone, password) {
    const phase = this.phase;
    this.phase = "login";
    try {
      const { accessToken, refreshToken, profile } = await this.apiFetch("/api/auth/login", {
        method: "POST",
        body: { phone, password },
        auth: false,
      });
      // The offline hash is not kept: the simulated device never signs in
      // offline, and nothing it measures depends on it.
      this.authRow = {
        userId: profile.id,
        phone: profile.phone,
        fullName: profile.fullName,
        role: profile.role,
        organizationId: profile.organizationId,
        areaId: profile.areaId ?? null,
        areaName: profile.areaName ?? null,
        accessToken,
        refreshToken,
        sessionActive: true,
      };
      return this.user;
    } finally {
      this.phase = phase;
    }
  }

  // -------------------------------------------------------------------------
  // records/recordService.js
  // -------------------------------------------------------------------------

  requireUser() {
    const user = this.user;
    if (!user) throw new RecordError("Sign in before capturing records.");
    return user;
  }

  // stampLocalWrite()
  stampLocalWrite(row, changes, user) {
    return {
      ...row,
      ...changes,
      version: row.version + 1,
      localUpdatedAt: this.now(),
      lastEditedBy: user.userId,
      updatedByName: user.fullName,
      syncState: SYNC_STATE.PENDING,
      syncError: null,
    };
  }

  // updateVisibleRecord(): read, scope check, edit block, write — one block.
  updateVisibleRecord(id, changes) {
    const user = this.requireUser();
    const row = this.records.get(id);
    if (!canSeeRecord(row, user)) throw new RecordError("Record not found.");
    const reason = editBlockReason(row, user);
    if (reason === EDIT_BLOCK.CONFLICT) throw new RecordError("conflict: read-only until resolved");
    if (reason === EDIT_BLOCK.OTHER_EDITOR) throw new RecordError("another user's unsent change");
    const updated = this.stampLocalWrite(row, changes, user);
    this.records.set(id, updated);
    return updated;
  }

  // createRecord()
  createRecord({ formType, formVersion = 1, payload }) {
    const user = this.requireUser();
    const now = this.now();
    const row = {
      id: this.rng.uuid(),
      organizationId: user.organizationId,
      createdBy: user.userId,
      createdByName: user.fullName,
      updatedByName: user.fullName,
      lastEditedBy: user.userId,
      areaId: user.areaId ?? null,
      deviceId: this.deviceId,
      formType,
      formVersion,
      payload,
      version: 1,
      createdAt: now,
      localUpdatedAt: now,
      serverUpdatedAt: null,
      syncedVersion: null,
      serverConflict: null,
      resolvedNotice: null,
      deletedAt: null,
      syncState: SYNC_STATE.PENDING,
    };
    this.records.set(row.id, row);
    return row;
  }

  updateRecord(id, payload) {
    return this.updateVisibleRecord(id, { payload });
  }

  // softDeleteRecord(): the provisional tombstone date is the DEVICE clock in
  // the server's shape, replaced by the server's on the first accepted push.
  softDeleteRecord(id) {
    return this.updateVisibleRecord(id, { deletedAt: toServerTimeString(this.now()) });
  }

  /** Rows the signed-in user could open and edit right now: listRecords() minus the blocked ones. */
  editableRecords() {
    const user = this.user;
    if (!user) return [];
    const rows = [];
    for (const row of this.records.values()) {
      if (!canSeeRecord(row, user)) continue;
      if (row.deletedAt !== null) continue;
      if (editBlockReason(row, user) !== null) continue;
      rows.push(row);
    }
    return rows;
  }

  // -------------------------------------------------------------------------
  // sync/syncEngine.js
  // -------------------------------------------------------------------------

  // runSync(): single-flight. A second call joins the run in progress.
  sync() {
    this.syncInFlight ??= this.executeSync().finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  // executeSync(): forms, then push, then pull.
  async executeSync() {
    const summary = emptySummary();
    const user = this.user;
    const startedAt = performance.now();
    const firstExchange = this.exchanges.length;

    if (!user) {
      summary.signedOut = true;
      return summary;
    }

    // Used ONLY by the deviceClock strawman. Read at the start of the sync and
    // moved back by deviceClockLagMs (E4 passes the server's commit lag): the
    // most generous cursor a device-clock client could keep. With a correct
    // clock it lands at or below the edge of the window the server served, so
    // whatever it misses is the clock's doing, not the lag's.
    const deviceClockAtStart = toServerTimeString(this.now() - this.deviceClockLagMs);

    try {
      try {
        await this.refreshForms();
      } catch (error) {
        if (error instanceof NotAuthenticatedError) throw error;
        summary.formsError = error.message;
      }
      await this.pushPending(user, summary);
      await this.hooks.afterPush?.(summary);
      await this.pullChanges(user, summary, { deviceClockAtStart });
    } catch (error) {
      if (error instanceof NotAuthenticatedError) {
        summary.needsOnlineSignIn = true;
      } else if (error instanceof ScopeChangedError) {
        summary.scopeChanged = true;
      } else if (error instanceof NetworkError) {
        summary.transportError = error.message;
      } else {
        // The app folds these into transportError too. The bench keeps them
        // apart: in a measurement run an ApiError or a bug is a failed run,
        // not a datum, and the experiments refuse to record it as one.
        summary.transportError = error.message;
        summary.unexpectedError = `${error.name}: ${error.message}`;
      }
    } finally {
      this.phase = "idle";
    }

    summary.ms = performance.now() - startedAt;
    summary.exchanges = this.exchanges.slice(firstExchange);
    return summary;
  }

  // formSync.js refreshForms()
  async refreshForms() {
    this.phase = "forms";
    const { forms } = await this.apiFetch("/api/forms");
    this.forms = Array.isArray(forms) ? forms : [];
  }

  // collectPendingBatch(): the [lastEditedBy+syncState] index, which Dexie
  // walks in primary-key order within one key — hence the sort by id.
  collectPendingBatch(user, seen) {
    const pending = [...this.records.values()]
      .filter((row) => row.lastEditedBy === user.userId && row.syncState === SYNC_STATE.PENDING)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, CLIENT_SYNC.PUSH_BATCH_SIZE + seen.size);
    return pending
      .filter((row) => !seen.has(row.id) && belongsToPushQueue(row, user))
      .slice(0, CLIENT_SYNC.PUSH_BATCH_SIZE);
  }

  // toWire()
  toWire(row) {
    return {
      id: row.id,
      deviceId: this.deviceId,
      formType: row.formType,
      formVersion: row.formVersion,
      payload: row.payload,
      baseVersion: row.syncedVersion ?? null,
      deleted: row.deletedAt !== null,
    };
  }

  // backoffDelay(): full jitter.
  backoffDelay(attempt) {
    const ceiling = Math.min(
      CLIENT_SYNC.BASE_BACKOFF_MS * 2 ** (attempt - 1),
      CLIENT_SYNC.MAX_BACKOFF_MS
    );
    return Math.round(ceiling * (0.5 + this.rng.next() * 0.5));
  }

  // pushBatchWithRetry() and getWithRetry(): only a NetworkError is retried.
  async withTransportRetry(task) {
    let attempt = 0;
    for (;;) {
      try {
        return await task();
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        attempt += 1;
        if (attempt >= CLIENT_SYNC.MAX_PUSH_ATTEMPTS) throw error;
        await sleep(this.backoffDelay(attempt));
      }
    }
  }

  setRecord(id, next) {
    const previous = this.records.get(id);
    this.records.set(id, next);
    this.observer?.onLocalWrite?.(this, previous ?? null, next);
  }

  // applyResults(): one block, no awaits — one Dexie transaction in the app.
  applyResults(user, sentById, wireById, results, summary) {
    for (const result of results) {
      const sent = sentById.get(result.id);
      if (!sent) continue;
      this.observer?.onPushResult?.(this, wireById.get(result.id), result);

      const row = this.records.get(result.id);
      if (!row || row.lastEditedBy !== user.userId) continue;

      if (result.status === PUSH_STATUS.ACCEPTED) {
        const editedInFlight = row.version !== sent.version;
        if (editedInFlight) summary.editedInFlight += 1;
        this.setRecord(row.id, {
          ...row,
          syncedVersion: result.version,
          serverUpdatedAt: result.serverUpdatedAt,
          syncState: editedInFlight ? SYNC_STATE.PENDING : SYNC_STATE.SYNCED,
          syncError: null,
          ...(row.deletedAt !== null && typeof result.deletedAt === "string"
            ? { deletedAt: result.deletedAt }
            : {}),
          ...(result.areaId !== undefined ? { areaId: result.areaId } : {}),
        });
        summary.accepted += 1;
        continue;
      }

      if (result.status === PUSH_STATUS.CONFLICT) {
        const keepExisting =
          row.serverConflict != null && row.syncState !== SYNC_STATE.CONFLICT;
        this.setRecord(row.id, {
          ...row,
          syncState: SYNC_STATE.CONFLICT,
          ...(keepExisting ? {} : { serverConflict: result.server }),
          syncError: null,
        });
        summary.conflicts += 1;
        continue;
      }

      if (result.status === PUSH_STATUS.REJECTED) {
        this.setRecord(row.id, {
          ...row,
          syncState: SYNC_STATE.REJECTED,
          syncError: {
            reason: result.reason ?? "unknown",
            message: result.message ?? "The server refused this record.",
            at: this.now(),
          },
        });
        summary.rejected += 1;
        continue;
      }

      summary.failed += 1;
    }
  }

  // pushPending()
  async pushPending(user, summary) {
    this.phase = "push";
    const seen = new Set();
    for (;;) {
      const batch = this.collectPendingBatch(user, seen);
      if (batch.length === 0) return;

      const sentById = new Map(batch.map((row) => [row.id, row]));
      const wire = batch.map((row) => this.toWire(row));
      const wireById = new Map(wire.map((item) => [item.id, item]));
      summary.attempted += batch.length;

      const response = await this.withTransportRetry(() =>
        this.apiFetch(CLIENT_SYNC.PUSH_PATH, { method: "POST", body: { records: wire } })
      );
      this.applyResults(user, sentById, wireById, response.results ?? [], summary);
      for (const row of batch) seen.add(row.id);
    }
  }

  // windowParams()
  windowParams({ since, scope, until, limit }) {
    const params = new URLSearchParams();
    if (since) params.set("since", since);
    if (scope) params.set("scope", scope);
    if (until) params.set("until", until);
    params.set("limit", String(limit));
    return params;
  }

  // pullPageWithRetry(): sends this install's id so its own writes are left out.
  pullPage({ since, scope, until, after, limit }) {
    const params = this.windowParams({ since, scope, until, limit });
    params.set("deviceId", this.deviceId);
    if (after) {
      params.set("afterUpdatedAt", after.updatedAt);
      params.set("afterId", after.id);
    }
    return this.withTransportRetry(() =>
      this.apiFetch(`${CLIENT_SYNC.PULL_PATH}?${params.toString()}`)
    );
  }

  // resolutionPageWithRetry()
  resolutionPage({ since, scope, until, after, limit }) {
    const params = this.windowParams({ since, scope, until, limit });
    if (after) {
      params.set("afterResolvedAt", after.resolvedAt);
      params.set("afterId", after.id);
    }
    return this.withTransportRetry(() =>
      this.apiFetch(`${CLIENT_SYNC.RESOLUTIONS_PATH}?${params.toString()}`)
    );
  }

  // toLocalRow()
  toLocalRow(remote, organizationId, previous) {
    return {
      id: remote.id,
      organizationId,
      createdBy: remote.createdBy,
      createdByName: remote.createdByName ?? null,
      updatedByName: remote.updatedByName ?? null,
      lastEditedBy: remote.updatedBy ?? null,
      areaId: remote.areaId ?? null,
      deviceId: remote.deviceId,
      formType: remote.formType,
      formVersion: remote.formVersion,
      payload: remote.payload,
      // Always [] here: the bench's devices are field workers, whose pull is
      // never masked, so syncEngine's mask re-read (maskRefetchNeeded) never
      // fires and is not mirrored.
      maskedFields: Array.isArray(remote.maskedFields) ? remote.maskedFields : [],
      version: remote.version,
      createdAt: previous?.createdAt ?? this.now(),
      localUpdatedAt: this.now(),
      serverUpdatedAt: remote.updatedAt,
      syncedVersion: remote.version,
      serverConflict: null,
      resolvedNotice: previous?.resolvedNotice ?? null,
      deletedAt: remote.deletedAt,
      syncState: SYNC_STATE.SYNCED,
      syncError: null,
    };
  }

  // applyPulledPage(): one block, no awaits.
  applyPulledPage(user, records, summary) {
    for (const remote of records) {
      const local = this.records.get(remote.id);
      const { action } = classifyPulledRow(local ?? null, remote);
      summary.pulled += 1;
      this.observer?.onPulledRow?.(this, remote, action);

      if (action === PULL_ACTION.SKIP) {
        summary.skipped += 1;
        const patch = pulledMetadataPatch(local, remote);
        if (patch) this.setRecord(remote.id, { ...local, ...patch });
        continue;
      }
      if (action === PULL_ACTION.KEEP_LOCAL) {
        summary.heldBack += 1;
        continue;
      }
      if (action === PULL_ACTION.REFRESH_CONFLICT) {
        this.setRecord(remote.id, { ...local, serverConflict: remote });
        summary.pullConflicts += 1;
        continue;
      }
      if (action === PULL_ACTION.KEEP_LOCAL_DELETED) {
        this.setRecord(remote.id, { ...local, serverConflict: remote });
        summary.deletedOnServer += 1;
        continue;
      }
      this.setRecord(remote.id, this.toLocalRow(remote, user.organizationId, local));
      summary.applied += 1;
      if (!local) summary.received += 1;
    }
  }

  // heldAsDeleted()
  static heldAsDeleted(local) {
    if (!local) return false;
    if (local.serverConflict?.deletedAt != null) return true;
    return local.syncState === SYNC_STATE.SYNCED && local.deletedAt != null;
  }

  // toResolutionNotice()
  toResolutionNotice(user, resolution, discarded, local) {
    const superseded = resolution.superseded ?? null;
    const showSuperseded =
      superseded !== null &&
      !samePayload(superseded.payload, resolution.record.payload) &&
      !(discarded && samePayload(discarded.payload, superseded.payload));

    return {
      conflictId: resolution.conflictId,
      resolution: resolution.resolution,
      resolvedAt: resolution.resolvedAt,
      resolvedByName: resolution.resolvedByName ?? null,
      submittedByMe: resolution.submitted?.byId === user.userId,
      submittedDeleted: resolution.submitted?.deleted === true,
      restored:
        resolution.resolution === "kept_client" &&
        resolution.record?.deletedAt == null &&
        SimDevice.heldAsDeleted(local),
      discardedPayload: discarded ? discarded.payload : null,
      discardedVersion: discarded ? discarded.version : null,
      discardedFormVersion: discarded ? (discarded.formVersion ?? null) : null,
      supersededPayload: showSuperseded ? superseded.payload : null,
      supersededVersion: showSuperseded ? superseded.version : null,
      supersededFormVersion: showSuperseded ? (superseded.formVersion ?? null) : null,
      noticedAt: this.now(),
    };
  }

  // applyResolutions(): one block, no awaits.
  applyResolutions(user, resolutions, summary) {
    for (const resolution of resolutions) {
      summary.resolutionsDelivered += 1;
      const local = this.records.get(resolution.recordId);
      if (local && !canSeeRecord(local, user)) continue;

      const { action } = classifyResolution(local ?? null, resolution, this.deviceId);
      this.observer?.onResolution?.(this, resolution, action);
      if (action === RESOLUTION_ACTION.SKIP) continue;

      if (action === RESOLUTION_ACTION.NOTIFY) {
        this.setRecord(local.id, {
          ...local,
          resolvedNotice: this.toResolutionNotice(user, resolution, null, local),
        });
        summary.resolutionsNoticed += 1;
        continue;
      }

      const replaced = !samePayload(local.payload, resolution.record.payload);
      this.setRecord(local.id, {
        ...this.toLocalRow(resolution.record, user.organizationId, local),
        resolvedNotice: this.toResolutionNotice(user, resolution, replaced ? local : null, local),
      });
      summary.resolutionsApplied += 1;
    }
  }

  static servedKey(page) {
    return typeof page?.scope?.key === "string" ? page.scope.key : null;
  }

  // adoptServedArea()
  adoptServedArea(user, served) {
    const areaId = served.areaId ?? null;
    const areaName = served.areaName ?? null;
    if (areaId === user.areaId && areaName === user.areaName) return user;
    this.authRow = { ...this.authRow, areaId, areaName };
    return { ...user, areaId, areaName };
  }

  // pullResolutions()
  async pullResolutions(user, summary, { since, scope }) {
    this.phase = "resolutions";
    let until = null;
    let served = null;
    let current = user;
    let after = null;
    let pages = 0;

    for (;;) {
      const page = await this.resolutionPage({
        since,
        scope,
        until,
        after,
        limit: this.pullPageSize,
      });

      if (pages === 0) {
        until = page.serverTime ?? null;
        served = SimDevice.servedKey(page) ? page.scope : null;
        if (!until || !served) return { until: null, served: null, user };
        current = this.adoptServedArea(user, served);
      } else if (SimDevice.servedKey(page) !== served.key) {
        throw new ScopeChangedError();
      }

      this.applyResolutions(current, page.resolutions ?? [], summary);
      pages += 1;

      if (!page.hasMore || !page.nextCursor) break;
      after = page.nextCursor;
    }

    summary.resolutionPages = pages;
    return { until, served, user: current };
  }

  // pullRecords()
  async pullRecords(user, summary, { since, scope, until, servedScope }) {
    this.phase = "pull";
    let after = null;
    let pages = 0;

    for (;;) {
      const page = await this.pullPage({ since, scope, until, after, limit: this.pullPageSize });
      if (SimDevice.servedKey(page) !== servedScope) throw new ScopeChangedError();

      this.applyPulledPage(user, page.records ?? [], summary);
      pages += 1;
      this.observer?.onPullPage?.(this, page);

      if (!page.hasMore || !page.nextCursor) break;
      after = page.nextCursor;
    }

    summary.pullPages = pages;
  }

  // pullChanges(): resolutions, then records, and only then the cursor.
  async pullChanges(user, summary, { deviceClockAtStart }) {
    const cursor = readCursor(this.meta.get(cursorKey(user.userId)) ?? null);
    const request = { since: cursor?.until ?? null, scope: cursor?.scope ?? null };

    const { until, served, user: current } = await this.pullResolutions(user, summary, request);
    if (!until || !served) return;

    await this.pullRecords(current, summary, { ...request, until, servedScope: served.key });

    const since = windowStart(cursor, served.key);
    // The one line that differs between Setu and the E4 strawman.
    const next = this.cursorMode === "deviceClock" ? deviceClockAtStart : until;
    if (!since || next > since) {
      this.meta.set(cursorKey(user.userId), { until: next, scope: served.key });
    }
    this.meta.set(lastSyncKey(user.userId), until);
    summary.window = { since: since ?? null, until, stored: next, scope: served.key };
  }
}
