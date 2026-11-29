import { setTimeout as sleep } from "node:timers/promises";
import { MAX_PULL_LIMIT } from "../../server/sync/pullRules.js";
import { CLIENT_SYNC } from "../lib/clientConstants.js";
import { serverRecords } from "../lib/db.js";
import { assertCleanSync, traffic } from "../lib/measure.js";
import { FORM, householdPayload } from "../lib/payloads.js";
import { cell, metric, total } from "../lib/report.js";

// E5 SAME-MILLISECOND TIES.
//
// M records are pushed, then their updated_at is rewritten to ONE value, a few
// seconds in the past — the worst case for a cursor that pages on time alone,
// and a direct test of the (updated_at, id) keyset. A fresh device then pulls
// them all across pages of several sizes, including a page size chosen so that
// every page boundary falls inside the tied group.
//
// The rewrite is the one place the bench writes to records behind the server's
// back. It is a controlled fault: the push route stamps each record's own
// NOW(3), so a large exact tie cannot be produced reliably through the API, and
// a test that waits for one would measure luck.
//
// For contrast, a naive pager (simulated, for comparison only) walks the same
// window by sending the last row's updated_at as the next page's lower bound,
// without the id half of the keyset.

const SIZES = [25, 250, 2500];

export async function runE5(ctx) {
  const sizes = ctx.quick ? [25, 250] : SIZES;
  const pageSizes = [7, CLIENT_SYNC.PULL_PAGE_SIZE, MAX_PULL_LIMIT];
  const runs = [];

  for (const m of sizes) {
    for (let rep = 1; rep <= ctx.reps; rep += 1) {
      ctx.log(`E5 M=${m} rep ${rep}/${ctx.reps}`);
      const rng = ctx.rng("E5", `M=${m}`, `rep=${rep}`);
      const fx = await ctx.fixture(`E5 M${m} r${rep}`, { workers: 2 });
      const writer = ctx.device({ name: "writer", rng: rng.fork("writer") });
      await writer.login(fx.workers[0].phone, fx.workers[0].password);

      const payloadRng = rng.fork("payloads");
      for (let i = 0; i < m; i += 1) {
        writer.createRecord({ formType: FORM.formType, formVersion: FORM.version, payload: householdPayload(payloadRng) });
      }
      assertCleanSync(await writer.sync(), "E5 writer");
      writer.close();

      // One timestamp for every row, from the database's own clock.
      const [[{ tie }]] = await ctx.conn.query(
        `SELECT DATE_FORMAT(NOW(3) - INTERVAL 5 SECOND, '%Y-%m-%d %H:%i:%s.%f') AS tie`
      );
      await ctx.conn.query(`UPDATE records SET updated_at = ? WHERE organization_id = ?`, [tie, fx.organizationId]);
      const [[shape]] = await ctx.conn.query(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT updated_at) AS distinctTimes FROM records WHERE organization_id = ?`,
        [fx.organizationId]
      );
      if (shape.n !== m || shape.distinctTimes !== 1) {
        throw new Error(`E5: expected ${m} rows sharing one updated_at, found ${shape.n} rows, ${shape.distinctTimes} times`);
      }
      const truth = await serverRecords(ctx.conn, fx.organizationId);
      await sleep(ctx.lagMs);

      for (const pageSize of pageSizes) {
        const deliveries = new Map();
        const reader = ctx.device({
          name: `reader-${pageSize}`,
          rng: rng.fork(`reader-${pageSize}`),
          pullPageSize: pageSize,
          observer: {
            onPulledRow(device, remote) {
              deliveries.set(remote.id, (deliveries.get(remote.id) ?? 0) + 1);
            },
          },
        });
        await reader.login(fx.workers[1].phone, fx.workers[1].password);
        const summary = await reader.sync();
        assertCleanSync(summary, `E5 reader page=${pageSize}`);
        const delivered = [...deliveries.values()].reduce((a, b) => a + b, 0);
        const run = {
          m,
          rep,
          pager: "setu",
          pageSize,
          tie,
          pages: summary.pullPages,
          delivered,
          duplicates: delivered - deliveries.size,
          missed: [...truth.keys()].filter((id) => !deliveries.has(id)).length,
          requests: traffic(summary.exchanges).requests,
        };
        runs.push(run);
        ctx.writeRaw("E5", `M${m}-page${pageSize}-rep${rep}`, run);
        reader.close();
      }

      // The naive pager, at the app's page size.
      const naive = ctx.device({ name: "naive-pager", rng: rng.fork("naive") });
      await naive.login(fx.workers[1].phone, fx.workers[1].password);
      const naiveRun = await naivePaging(naive, truth, CLIENT_SYNC.PULL_PAGE_SIZE);
      naive.close();
      const run = { m, rep, pager: "naive", pageSize: CLIENT_SYNC.PULL_PAGE_SIZE, tie, ...naiveRun };
      runs.push(run);
      ctx.writeRaw("E5", `M${m}-naive-rep${rep}`, run);
    }
  }

  return report(runs, sizes, pageSizes);
}

/**
 * Pages by timestamp alone: next page = rows strictly after the last row's
 * updated_at. Uses the real endpoint; omits only afterUpdatedAt/afterId.
 */
async function naivePaging(device, truth, pageSize) {
  device.phase = "pull";
  const deliveries = new Map();
  let since = null;
  let until = null;
  let scope = null;
  let pages = 0;
  for (;;) {
    const params = new URLSearchParams();
    if (since) params.set("since", since);
    if (scope) params.set("scope", scope);
    if (until) params.set("until", until);
    params.set("limit", String(pageSize));
    const page = await device.apiFetch(`/api/sync/pull?${params.toString()}`);
    pages += 1;
    until ??= page.serverTime;
    scope ??= page.scope?.key ?? null;
    for (const row of page.records) deliveries.set(row.id, (deliveries.get(row.id) ?? 0) + 1);
    if (!page.hasMore || page.records.length === 0) break;
    since = page.records[page.records.length - 1].updatedAt;
    if (pages > 10_000) throw new Error("naive pager did not terminate");
  }
  device.phase = "idle";
  const delivered = [...deliveries.values()].reduce((a, b) => a + b, 0);
  return {
    pages,
    delivered,
    duplicates: delivered - deliveries.size,
    missed: [...truth.keys()].filter((id) => !deliveries.has(id)).length,
    requests: pages,
  };
}

function report(runs, sizes, pageSizes) {
  const metrics = [];
  const rows = [];
  let setuDup = 0;
  let setuMissed = 0;
  for (const m of sizes) {
    for (const pager of ["setu", "naive"]) {
      for (const pageSize of pager === "setu" ? pageSizes : [CLIENT_SYNC.PULL_PAGE_SIZE]) {
        const rs = runs.filter((r) => r.m === m && r.pager === pager && r.pageSize === pageSize);
        if (rs.length === 0) continue;
        const c = `M=${m},${pager},page=${pageSize}`;
        const v = (fn) => rs.map(fn);
        metrics.push(
          metric(c, "pages", "count", v((r) => r.pages)),
          metric(c, "rows_delivered", "count", v((r) => r.delivered)),
          metric(c, "duplicates", "count", v((r) => r.duplicates)),
          metric(c, "missed", "count", v((r) => r.missed)),
        );
        rows.push([
          m.toLocaleString("en-US"),
          pager === "setu" ? "Setu keyset (updated_at, id)" : "naive: updated_at only (simulated)",
          String(pageSize),
          cell(v((r) => r.pages), 0),
          cell(v((r) => r.delivered), 0),
          total(v((r) => r.duplicates)),
          total(v((r) => r.missed)),
        ]);
        if (pager === "setu") {
          setuDup += rs.reduce((a, r) => a + r.duplicates, 0);
          setuMissed += rs.reduce((a, r) => a + r.missed, 0);
        }
      }
    }
  }

  return {
    id: "E5",
    title: "Same-millisecond ties",
    method: [
      "A writer pushes M records through the API; then one parameterised UPDATE sets every one of them to the same updated_at (the database clock minus 5 s), and the bench verifies that exactly one distinct value remains. This is the only write the bench makes behind the server: it is a controlled fault, because the push route stamps each record separately and a large exact tie cannot be produced on demand through the API.",
      `A fresh device signed in as a second worker of the same area then runs a normal sync, once per page size: 7 (so that page boundaries fall inside the tied group again and again), ${CLIENT_SYNC.PULL_PAGE_SIZE} (the app's PULL_PAGE_SIZE) and ${MAX_PULL_LIMIT} (the server's maximum). Duplicates = deliveries − distinct records delivered; missed = records on the server never delivered.`,
      "For contrast, a naive pager (simulated, for comparison only) uses the same endpoint but sends the last row's updated_at as the next page's lower bound and omits the id half of the keyset.",
      "Duplicates and missed are totals over all repetitions.",
    ],
    tables: [
      {
        title: "E5 — pulling a group of rows that share one updated_at",
        columns: ["tied rows", "pager", "page size", "pages", "rows delivered", "duplicates (total)", "missed (total)"],
        rows,
      },
    ],
    metrics,
    checks: [
      { name: "duplicates delivered by the Setu keyset, all sizes and page sizes", expected: 0, observed: setuDup },
      { name: "rows missed by the Setu keyset, all sizes and page sizes", expected: 0, observed: setuMissed },
    ],
  };
}
