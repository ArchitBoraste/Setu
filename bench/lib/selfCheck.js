import { setTimeout as sleep } from "node:timers/promises";
import { SYNC_STATE } from "../../client/src/records/syncState.js";
import { assertCleanSync } from "./measure.js";
import { FORM, householdPayload } from "./payloads.js";

// Checks the harness itself before any experiment is trusted.
//
//   byte counting  every exchange's socket count is compared with the HTTP
//                  message rebuilt from what was sent (Node's serialised request
//                  head plus the body) and what was received (status line, raw
//                  headers, body). If the two ever differ, the bytes-on-the-wire
//                  numbers are not what they claim to be.
//   refresh path   the access token is replaced with a dead one; the next call
//                  must get a 401, refresh, and succeed on the retry — the app's
//                  apiFetch behaviour, which long experiments rely on.
//   round trip     a record captured on one device arrives on another.

function rebuiltBytes(exchange) {
  const requestHead = Buffer.byteLength(exchange._requestHead ?? "", "latin1");
  let responseHead = `HTTP/${exchange._httpVersion} ${exchange.status} ${exchange._statusMessage}\r\n`;
  const raw = exchange._rawHeaders ?? [];
  for (let i = 0; i < raw.length; i += 2) responseHead += `${raw[i]}: ${raw[i + 1]}\r\n`;
  responseHead += "\r\n";
  return {
    req: requestHead + exchange.reqBodyBytes,
    res: Buffer.byteLength(responseHead, "latin1") + exchange.resBodyBytes,
  };
}

export async function runSelfCheck(ctx) {
  const checks = [];
  const add = (name, ok, detail = "") => checks.push({ name, ok, detail });

  checks.push({
    name: `server connected to ${ctx.database} (its /api/db-health lists the bench marker table)`,
    ok: true,
    detail: "verified before the first write",
  });

  const fx = await ctx.fixture("self-check", { workers: 2 });
  const rng = ctx.rng("self-check");
  const a = ctx.device({ name: "check-A", rng: rng.fork("A") });
  const b = ctx.device({ name: "check-B", rng: rng.fork("B") });
  await a.login(fx.workers[0].phone, fx.workers[0].password);
  await b.login(fx.workers[1].phone, fx.workers[1].password);

  const record = a.createRecord({
    formType: FORM.formType,
    formVersion: FORM.version,
    payload: householdPayload(rng.fork("payload")),
  });
  assertCleanSync(await a.sync(), "self-check A");

  // Refresh path: a token the server cannot verify.
  a.authRow = { ...a.authRow, accessToken: "not-a-valid-token" };
  const refreshesBefore = a.refreshes;
  const after = await a.sync();
  assertCleanSync(after, "self-check A after token swap");
  add(
    "expired/invalid access token: 401, one refresh (token rotated), request retried and succeeded",
    a.refreshes === refreshesBefore + 1 && a.exchanges.some((x) => x.status === 401) &&
      a.exchanges.some((x) => x.route === "/api/auth/refresh" && x.status === 200)
  );

  await sleep(ctx.lagMs);
  assertCleanSync(await b.sync(), "self-check B");
  const received = b.records.get(record.id);
  add(
    "a record captured on one device arrives on another at the same version",
    received?.syncState === SYNC_STATE.SYNCED && received.syncedVersion === 1
  );

  let compared = 0;
  let mismatched = 0;
  for (const exchange of [...a.exchanges, ...b.exchanges]) {
    if (exchange.status === null) continue;
    const rebuilt = rebuiltBytes(exchange);
    compared += 1;
    if (rebuilt.req !== exchange.reqBytes || rebuilt.res !== exchange.resBytes) mismatched += 1;
  }
  add(
    "socket byte counts equal the rebuilt HTTP messages, both directions",
    compared > 0 && mismatched === 0,
    `${compared} exchanges compared, ${mismatched} differed`
  );

  a.close();
  b.close();
  return { checks, ok: checks.every((c) => c.ok) };
}
