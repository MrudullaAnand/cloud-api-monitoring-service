// Results, stats, templates and usage, with REAL runs against the local fixture server.
import { test, expect } from "@playwright/test";
import { startFixtureServer, type FixtureServer } from "../../src/dev/fixture-server.js";
import { makeTestApi } from "./helpers.js";

let server: FixtureServer;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server.close();
});

/** alice gets one passing check (chk-1 -> /ok) and one failing check (chk-2 -> /error). */
async function aliceWithTwoChecks() {
  const t = makeTestApi({ allowPrivate: true }); // the fixture server is on 127.0.0.1
  const rules = [{ type: "status-equals", status: 200 }];
  await t.call("POST", "/checks", { body: { name: "OK page", url: `${server.baseUrl}/ok`, rules, intervalMinutes: 5 } });
  await t.call("POST", "/checks", { body: { name: "Broken page", url: `${server.baseUrl}/error`, rules, intervalMinutes: 5 } });
  return t;
}

test.describe("GET /checks/{id}/results", () => {
  test("returns recent results, newest first, with the documented fields", async () => {
    const t = await aliceWithTwoChecks();
    await t.runScheduler();
    t.advanceMinutes(5);
    await t.runScheduler();

    const res = await t.call("GET", "/checks/chk-2/results");
    expect(res.status).toBe(200);
    expect(res.body.checkId).toBe("chk-2");
    expect(res.body.limit).toBe(50);
    expect(res.body.results).toHaveLength(2);
    expect(res.body.results[0].timestamp > res.body.results[1].timestamp).toBe(true);
    expect(Object.keys(res.body.results[0]).sort()).toEqual(
      ["checkId", "correlationId", "expiresAt", "passed", "reason", "responseMs", "slot", "statusCode", "timestamp", "userId"].sort(),
    );
    expect(res.body.results[0]).toMatchObject({ passed: false, statusCode: 500, reason: "Expected status 200 but got 500" });
  });

  test("limit: default 50, values above 200 are cut to 200, junk is 400", async () => {
    const t = await aliceWithTwoChecks();
    await t.runScheduler();
    expect((await t.call("GET", "/checks/chk-1/results", { query: { limit: "1" } })).body.results).toHaveLength(1);
    expect((await t.call("GET", "/checks/chk-1/results", { query: { limit: "5000" } })).body.limit).toBe(200);
    for (const limit of ["0", "-3", "abc", "1.5"]) {
      const res = await t.call("GET", "/checks/chk-1/results", { query: { limit } });
      expect(res.status, limit).toBe(400);
    }
  });
});

test.describe("GET /checks/{id}/stats", () => {
  test("returns computeStats output for the last 24 hours by default", async () => {
    const t = await aliceWithTwoChecks();
    await t.runScheduler();
    const res = await t.call("GET", "/checks/chk-1/stats");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      hours: 24, checkId: "chk-1", total: 1, passed: 1, failed: 0, uptimePercent: 100,
      from: "2026-12-03T10:02:00.000Z", to: "2026-12-04T10:02:00.000Z",
    });
    expect(res.body.series).toHaveLength(1);
    expect(typeof res.body.avgResponseMs).toBe("number");
  });

  test("hours must be 1..720", async () => {
    const t = await aliceWithTwoChecks();
    expect((await t.call("GET", "/checks/chk-1/stats", { query: { hours: "720" } })).status).toBe(200);
    expect((await t.call("GET", "/checks/chk-1/stats", { query: { hours: "721" } })).status).toBe(400);
    expect((await t.call("GET", "/checks/chk-1/stats", { query: { hours: "0" } })).status).toBe(400);
  });
});

test.describe("GET /checks with results", () => {
  test("each check shows its latest result and 24h uptime", async () => {
    const t = await aliceWithTwoChecks();
    await t.runScheduler();
    const res = await t.call("GET", "/checks");
    const byName = Object.fromEntries(res.body.checks.map((c: { name: string }) => [c.name, c]));
    expect(byName["OK page"]).toMatchObject({ uptimePercent24h: 100, latestResult: { passed: true, statusCode: 200, reason: null } });
    expect(byName["Broken page"]).toMatchObject({ uptimePercent24h: 0, latestResult: { passed: false, statusCode: 500 } });
  });
});

test.describe("paused checks are not dispatched", () => {
  test("a paused check is not run", async () => {
    const t = await aliceWithTwoChecks();
    await t.call("PATCH", "/checks/chk-2", { body: { paused: true } });
    await t.runScheduler();
    expect((await t.call("GET", "/checks/chk-1/results")).body.results).toHaveLength(1);
    expect((await t.call("GET", "/checks/chk-2/results")).body.results).toHaveLength(0);
    expect(t.notifier.sent).toHaveLength(0);
  });
});

test.describe("GET /templates and GET /me/usage", () => {
  test("templates lists the four ready-made checks", async () => {
    const t = makeTestApi();
    const res = await t.call("GET", "/templates");
    expect(res.status).toBe(200);
    expect(res.body.templates.map((x: { id: string }) => x.id)).toEqual(["health-check", "json-field-equals", "fast-response", "auth-endpoint"]);
  });

  test("usage shows my checks, runs, alerts and limits for this month", async () => {
    const t = await aliceWithTwoChecks();
    await t.runScheduler();
    const res = await t.call("GET", "/me/usage");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ month: "2026-12", checks: 2, runs: 2, alerts: 1, limits: { maxChecks: 10, maxRunsPerMonth: 20000 } });

    const bob = await t.call("GET", "/me/usage", { as: "bob" }); // bob sees only his own (empty) numbers
    expect(bob.body).toMatchObject({ checks: 0, runs: 0, alerts: 0 });
  });
});
