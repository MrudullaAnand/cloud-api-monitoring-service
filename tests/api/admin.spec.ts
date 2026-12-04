import { test, expect } from "@playwright/test";
import { dispatch } from "../../src/core/dispatcher.js";
import { startFixtureServer, type FixtureServer } from "../../src/dev/fixture-server.js";
import { makeTestApi, VALID_CHECK } from "./helpers.js";

let server: FixtureServer;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server.close();
});

const ADMIN_ROUTES = [
  ["GET", "/admin/users"],
  ["PATCH", "/admin/users/alice"],
  ["GET", "/admin/health"],
  ["GET", "/admin/usage"],
] as const;

/** alice: one passing + one failing check; bob: one passing check. All on the fixture server. */
async function world() {
  const t = makeTestApi({ allowPrivate: true });
  const rules = [{ type: "status-equals", status: 200 }];
  await t.call("POST", "/checks", { as: "alice", body: { name: "Alice OK", url: `${server.baseUrl}/ok`, rules, intervalMinutes: 5 } });
  await t.call("POST", "/checks", { as: "alice", body: { name: "Alice secret API", url: `${server.baseUrl}/error?token=s3cret`, rules, intervalMinutes: 5 } });
  await t.call("POST", "/checks", { as: "bob", body: { name: "Bob OK", url: `${server.baseUrl}/ok`, rules, intervalMinutes: 5 } });
  return t;
}

test.describe("admin: who may call", () => {
  for (const [method, path] of ADMIN_ROUTES) {
    test(`${method} ${path}: 401 without claims, 403 for a user, works for admin`, async () => {
      const t = await world();
      const body = { disabled: false };
      expect((await t.call(method, path, { as: null, body })).status).toBe(401);
      const asUser = await t.call(method, path, { as: "alice", body });
      expect(asUser.status).toBe(403);
      expect(asUser.body).toEqual({ error: { code: "forbidden", message: "Admin access required" } });
      expect((await t.call(method, path, { as: "root", body })).status).toBe(200);
    });
  }
});

test.describe("GET /admin/users", () => {
  test("shows counts, flags and limits for every user", async () => {
    const t = await world();
    await t.runScheduler();
    const res = await t.call("GET", "/admin/users", { as: "root" });
    const alice = res.body.users.find((u: { userId: string }) => u.userId === "alice");
    expect(alice).toEqual({
      userId: "alice", email: "alice@example.com", disabled: false, checkCount: 2,
      runsThisMonth: 2, alertsThisMonth: 1, limits: { maxChecks: 10, maxRunsPerMonth: 20000 }, limitOverrides: {},
    });
  });
});

test.describe("an admin is not a back door", () => {
  test("no admin response contains check names, URLs or results", async () => {
    const t = await world();
    await t.runScheduler();
    for (const path of ["/admin/users", "/admin/health", "/admin/usage"]) {
      const res = await t.call("GET", path, { as: "root" });
      for (const secret of ["Alice secret API", "s3cret", server.baseUrl, "Expected status", "chk-"]) {
        expect(res.raw, `${path} leaks "${secret}"`).not.toContain(secret);
      }
    }
  });
});

test.describe("PATCH /admin/users/{id}", () => {
  test("disable and re-enable a user", async () => {
    const t = await world();
    const res = await t.call("PATCH", "/admin/users/bob", { as: "root", body: { disabled: true } });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ userId: "bob", disabled: true });
    expect((await t.call("GET", "/checks", { as: "bob" })).status).toBe(403);

    await t.call("PATCH", "/admin/users/bob", { as: "root", body: { disabled: false } });
    expect((await t.call("GET", "/checks", { as: "bob" })).status).toBe(200);
  });

  test("a disabled user's checks are not run", async () => {
    const t = await world();
    await t.call("PATCH", "/admin/users/alice", { as: "root", body: { disabled: true } });
    const outcomes = await t.runScheduler();
    expect(outcomes).toHaveLength(1); // only bob's check
    expect(t.notifier.sent).toHaveLength(0); // alice's failing check did not run
  });

  test("a limit override raises the check limit; null removes it", async () => {
    const t = makeTestApi();
    for (let i = 0; i < 10; i++) await t.call("POST", "/checks", { body: VALID_CHECK });
    expect((await t.call("POST", "/checks", { body: VALID_CHECK })).status).toBe(409);

    const res = await t.call("PATCH", "/admin/users/alice", { as: "root", body: { maxChecks: 12 } });
    expect(res.body.user).toMatchObject({ limits: { maxChecks: 12, maxRunsPerMonth: 20000 }, limitOverrides: { maxChecks: 12 } });
    expect((await t.call("POST", "/checks", { body: VALID_CHECK })).status).toBe(201);
    expect((await t.call("POST", "/checks", { body: VALID_CHECK })).status).toBe(201);
    const full = await t.call("POST", "/checks", { body: VALID_CHECK });
    expect(full.body.error.message).toBe("Check limit reached (12). Ask an admin to raise it.");

    const reset = await t.call("PATCH", "/admin/users/alice", { as: "root", body: { maxChecks: null } });
    expect(reset.body.user.limitOverrides).toEqual({});
  });

  test("a run limit override is used by the dispatcher", async () => {
    const t = await world();
    await t.call("PATCH", "/admin/users/alice", { as: "root", body: { maxRunsPerMonth: 1 } });
    await t.runScheduler();
    const usage = await t.call("GET", "/me/usage", { as: "alice" });
    expect(usage.body).toMatchObject({ runs: 1, limits: { maxRunsPerMonth: 1 } });
  });

  for (const body of [{ maxChecks: 0 }, { maxChecks: -1 }, { maxChecks: 1.5 }, { maxChecks: 101 }, { maxChecks: "10" },
    { maxRunsPerMonth: 100001 }, { disabled: "yes" }, { email: "x@example.com" }, {}]) {
    test(`invalid patch -> 400: ${JSON.stringify(body)}`, async () => {
      const t = await world();
      const res = await t.call("PATCH", "/admin/users/alice", { as: "root", body });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("validation_error");
    });
  }

  test("unknown user -> 404", async () => {
    const t = await world();
    const res = await t.call("PATCH", "/admin/users/nobody", { as: "root", body: { disabled: true } });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: "user_not_found", message: "User not found" } });
  });

  test("an admin cannot disable their own account", async () => {
    const t = await world();
    await t.call("GET", "/admin/users", { as: "root" }); // creates root's user record
    const res = await t.call("PATCH", "/admin/users/root", { as: "root", body: { disabled: true } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("cannot_disable_self");
  });
});

test.describe("GET /admin/health", () => {
  test("before any dispatch: zero runs and no dispatcher heartbeat", async () => {
    const t = await world();
    const res = await t.call("GET", "/admin/health", { as: "root" });
    expect(res.body).toMatchObject({ runsLast24h: 0, failureRatePercent: null, lastDispatcherRun: null, queueDepth: 0 });
  });

  test("numbers after one dispatch plus worker run", async () => {
    const t = await world();
    await t.runScheduler();
    const res = await t.call("GET", "/admin/health", { as: "root" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      users: 3, // alice, bob and root
      checks: 3,
      runsLast24h: 3,
      failuresLast24h: 1,
      failureRatePercent: 33.33,
      queueDepth: 0,
      deadLetters: 0,
      lastDispatcherRun: { at: "2026-12-04T10:02:00.000Z", slot: "2026-12-04T10:00:00.000Z", due: 3, queued: 3, skipped: 0 },
    });
  });

  test("queue depth shows jobs that were dispatched but not yet processed", async () => {
    const t = await world();
    await dispatch(t.clock.now, { store: t.store, queue: t.queue });
    expect((await t.call("GET", "/admin/health", { as: "root" })).body.queueDepth).toBe(3);
  });
});

test.describe("GET /admin/usage", () => {
  test("usage per user for the current month", async () => {
    const t = await world();
    await t.runScheduler();
    const res = await t.call("GET", "/admin/usage", { as: "root" });
    expect(res.body.month).toBe("2026-12");
    expect(res.body.users).toContainEqual({
      userId: "alice", checksAddedThisMonth: 2, runs: 2, alerts: 1, limits: { maxChecks: 10, maxRunsPerMonth: 20000 },
    });
    expect(res.body.users).toContainEqual(expect.objectContaining({ userId: "bob", runs: 1, alerts: 0 }));
  });
});
