import zlib from "node:zlib";
import { NETWORK_PROFILES } from "./config.js";
import { modeledSeconds } from "./transferModel.js";

// Turns a list of HTTP exchanges into the traffic numbers every experiment
// reports: request count, bytes each way (whole message and body alone), the
// split by endpoint, and the modeled time on each network profile.
//
// gzip sizes are a SECOND, modeled column: the Express server sends JSON
// uncompressed, and whether a deployment's reverse proxy compresses it is a
// configuration choice outside this repository. They are computed here, after
// the timed section, at zlib's default level (6), so compressing never adds to
// a measured duration.

function gzipSize(data) {
  if (data === undefined || data === null) return 0;
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  if (buffer.length === 0) return 0;
  return zlib.gzipSync(buffer).length;
}

/** Computes gzip sizes once and frees the bodies. Safe to call repeatedly. */
export function finalizeExchange(exchange) {
  if (!("_resBody" in exchange) && !("_reqBody" in exchange)) return exchange;
  exchange.reqBodyGzipBytes = gzipSize(exchange._reqBody);
  exchange.resBodyGzipBytes = gzipSize(exchange._resBody);
  delete exchange._reqBody;
  delete exchange._resBody;
  return exchange;
}

/** An exchange as it goes into raw JSON: no bodies, no private fields. */
export function publicExchange(exchange) {
  finalizeExchange(exchange);
  const out = {};
  for (const [key, value] of Object.entries(exchange)) {
    if (!key.startsWith("_")) out[key] = value;
  }
  return out;
}

export function traffic(exchanges) {
  const byRoute = {};
  const totals = {
    requests: 0,
    reqBytes: 0,
    resBytes: 0,
    reqBodyBytes: 0,
    resBodyBytes: 0,
    reqBodyGzipBytes: 0,
    resBodyGzipBytes: 0,
    failedRequests: 0,
  };
  for (const exchange of exchanges) {
    finalizeExchange(exchange);
    totals.requests += 1;
    totals.reqBytes += exchange.reqBytes;
    totals.resBytes += exchange.resBytes;
    totals.reqBodyBytes += exchange.reqBodyBytes;
    totals.resBodyBytes += exchange.resBodyBytes;
    totals.reqBodyGzipBytes += exchange.reqBodyGzipBytes ?? 0;
    totals.resBodyGzipBytes += exchange.resBodyGzipBytes ?? 0;
    if (exchange.status === null || exchange.status >= 400) totals.failedRequests += 1;

    const route = (byRoute[exchange.route] ??= { requests: 0, reqBytes: 0, resBytes: 0 });
    route.requests += 1;
    route.reqBytes += exchange.reqBytes;
    route.resBytes += exchange.resBytes;
  }

  totals.totalBytes = totals.reqBytes + totals.resBytes;
  // Header bytes are the whole message minus its body, both measured.
  totals.headerBytes = totals.totalBytes - totals.reqBodyBytes - totals.resBodyBytes;
  // As if a proxy gzipped every JSON body and left headers alone (modeled).
  totals.totalBytesGzipBodies =
    totals.headerBytes + totals.reqBodyGzipBytes + totals.resBodyGzipBytes;

  const modeled = {};
  for (const profile of NETWORK_PROFILES) {
    modeled[profile.id] = modeledSeconds(exchanges, profile);
  }
  return { ...totals, byRoute, modeledSeconds: modeled };
}

/** Exchanges of one or more phases, e.g. only "push". */
export function phase(exchanges, ...phases) {
  return exchanges.filter((exchange) => phases.includes(exchange.phase));
}

/** Fails a run loudly instead of recording a sync that did not complete. */
export function assertCleanSync(summary, label) {
  const problems = [];
  if (summary.unexpectedError) problems.push(summary.unexpectedError);
  if (summary.transportError) problems.push(`transport: ${summary.transportError}`);
  if (summary.needsOnlineSignIn) problems.push("needs online sign-in");
  if (summary.scopeChanged) problems.push("scope changed mid-sync");
  if (summary.rejected > 0) problems.push(`${summary.rejected} record(s) rejected`);
  if (summary.failed > 0) problems.push(`${summary.failed} record(s) failed on the server`);
  if (problems.length > 0) throw new Error(`${label}: sync did not complete cleanly: ${problems.join("; ")}`);
}
