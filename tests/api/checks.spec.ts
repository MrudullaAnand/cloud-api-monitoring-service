import { test, expect } from "@playwright/test";
import { makeTestApi, PUBLIC_URL, VALID_CHECK } from "./helpers.js";

test.describe("POST /checks: create", () => {
  test("happy path: 201, owned by the caller, due now, usage counted", async () => {
    const { call, store } = makeTestApi();
    const res = await call("POST", "/checks", { body: VALID_CHECK });

    expect(res.status).toBe(201);
    expect(res.body.check).toMatchObject({
      id: "chk-1", userId: "alice", name: "Homepage", url: PUBLIC_URL, method: "GET",
      paused: false, nextRunAt: "2026-12-04T10:02:00.000Z", createdAt: "2026-12-04T10:02:00.000Z",
    });
    expect(await store.getCheck("alice", "chk-1")).toBeDefined();
    expect((await store.getUsage("alice", "2026-12")).checks).toBe(1);
  });

  test("a userId in the body is rejected, never used", async () => {
    const { call, store } = makeTestApi();
    const res = await call("POST", "/checks", { body: { ...VALID_CHECK, userId: "bob" } });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("userId");
    expect(await store.listChecks("bob")).toEqual([]);
  });

  test("from a template", async () => {
    const { call } = makeTestApi();
    const res = await call("POST", "/checks", {
      body: { templateId: "json-field-equals", name: "Version", url: PUBLIC_URL, field: "status", value: "up", intervalMinutes: 15 },
    });
    expect(res.status).toBe(201);
    expect(res.body.check.intervalMinutes).toBe(15);
    expect(res.body.check.rules).toEqual([
      { type: "status-equals", status: 200 },
      { type: "json-field-equals", path: "status", value: "up" },
    ]);
  });

  test("template errors are 400: unknown id, missing field", async () => {
    const { call } = makeTestApi();
    const unknown = await call("POST", "/checks", { body: { templateId: "nope", name: "x", url: PUBLIC_URL } });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.message).toMatch(/^templateId: /);
    const missing = await call("POST", "/checks", { body: { templateId: "json-field-equals", name: "x", url: PUBLIC_URL } });
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toContain("needs a field path");
  });

  for (const [label, body, expected] of [
    ["broken JSON", "{not json", "Request body must be valid JSON"],
    ["no rules", { ...VALID_CHECK, rules: [] }, "rules:"],
    ["bad interval", { ...VALID_CHECK, intervalMinutes: 7 }, "intervalMinutes:"],
    ["bad rule", { ...VALID_CHECK, rules: [{ type: "status-equals", status: 9999 }] }, "rules.0.status:"],
    ["empty name", { ...VALID_CHECK, name: "  " }, "name:"],
    ["ftp URL", { ...VALID_CHECK, url: "ftp://example.com/file" }, "url:"],
  ] as const) {
    test(`invalid body -> 400: ${label}`, async () => {
      const { call } = makeTestApi();
      const res = await call("POST", "/checks", { body });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain(expected);
    });
  }

  for (const url of ["http://10.0.0.1/", "http://127.0.0.1:8080/", "http://169.254.169.254/latest/meta-data/", "http://localhost/"]) {
    test(`private address rejected at save time: ${url}`, async () => {
      const { call, store } = makeTestApi();
      const res = await call("POST", "/checks", { body: { ...VALID_CHECK, url } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("unsafe_url");
      expect(res.body.error.message).toMatch(/^Blocked target/);
      expect(await store.listChecks("alice")).toEqual([]);
    });
  }
});

test.describe("POST /checks: limit", () => {
  test("the 11th check gets 409 with the exact message", async () => {
    const { call } = makeTestApi();
    for (let i = 0; i < 10; i++) expect((await call("POST", "/checks", { body: VALID_CHECK })).status).toBe(201);
    const res = await call("POST", "/checks", { body: VALID_CHECK });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: { code: "check_limit_reached", message: "Check limit reached (10). Ask an admin to raise it." } });
  });

  test("deleting a check frees a slot", async () => {
    const { call } = makeTestApi();
    for (let i = 0; i < 10; i++) await call("POST", "/checks", { body: VALID_CHECK });
    expect((await call("DELETE", "/checks/chk-1")).status).toBe(204);
    expect((await call("POST", "/checks", { body: VALID_CHECK })).status).toBe(201);
  });
});

test.describe("GET, PATCH, DELETE own checks", () => {
  test("GET /checks lists only my checks, with empty result info at first", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    await call("POST", "/checks", { as: "bob", body: VALID_CHECK });
    const res = await call("GET", "/checks");
    expect(res.status).toBe(200);
    expect(res.body.checks).toHaveLength(1);
    expect(res.body.checks[0]).toMatchObject({ id: "chk-1", latestResult: null, uptimePercent24h: null });
  });

  test("GET /checks/{id} returns my check", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    const res = await call("GET", "/checks/chk-1");
    expect(res.status).toBe(200);
    expect(res.body.check.name).toBe("Homepage");
  });

  test("PATCH changes name, rules, interval and paused", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    const res = await call("PATCH", "/checks/chk-1", {
      body: { name: "Renamed", intervalMinutes: 30, paused: true, rules: [{ type: "body-contains", text: "ok" }] },
    });
    expect(res.status).toBe(200);
    expect(res.body.check).toMatchObject({ name: "Renamed", intervalMinutes: 30, paused: true, rules: [{ type: "body-contains", text: "ok" }] });
    expect((await call("GET", "/checks/chk-1")).body.check.name).toBe("Renamed");
  });

  test("PATCH rejects unknown fields, empty bodies and bad values", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    for (const body of [{ userId: "bob" }, { nextRunAt: "2030-01-01T00:00:00.000Z" }, {}, { intervalMinutes: 7 }, { rules: [] }]) {
      const res = await call("PATCH", "/checks/chk-1", { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  test("PATCH re-checks a changed URL", async () => {
    const { call } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    const res = await call("PATCH", "/checks/chk-1", { body: { url: "http://192.168.0.1/admin" } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("unsafe_url");
    expect((await call("GET", "/checks/chk-1")).body.check.url).toBe(PUBLIC_URL); // unchanged
  });

  test("DELETE removes the check and lowers the checks counter", async () => {
    const { call, store } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    const res = await call("DELETE", "/checks/chk-1");
    expect([res.status, res.raw]).toEqual([204, ""]);
    expect((await call("GET", "/checks/chk-1")).status).toBe(404);
    expect((await store.getUsage("alice", "2026-12")).checks).toBe(0);
  });
});

test.describe("who may call", () => {
  test("no claims -> 401 on user routes", async () => {
    const { call } = makeTestApi();
    for (const [method, path] of [["GET", "/checks"], ["POST", "/checks"], ["GET", "/templates"], ["GET", "/me/usage"]]) {
      const res = await call(method!, path!, { as: null, body: VALID_CHECK });
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { code: "unauthorized", message: "Sign in required" } });
    }
  });

  test("bad claims -> 401", async () => {
    const { call } = makeTestApi();
    const res = await call("GET", "/checks", { as: { sub: "", email: "x@example.com", "cognito:groups": "user" } });
    expect(res.status).toBe(401);
  });

  test("a disabled user gets 403 on every user route", async () => {
    const { call, store } = makeTestApi();
    await call("POST", "/checks", { body: VALID_CHECK });
    const alice = (await store.getUser("alice"))!;
    await store.putUser({ ...alice, disabled: true });

    for (const [method, path] of [["GET", "/checks"], ["POST", "/checks"], ["GET", "/checks/chk-1"], ["DELETE", "/checks/chk-1"], ["GET", "/me/usage"]]) {
      const res = await call(method!, path!, { body: VALID_CHECK });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("account_disabled");
    }
    expect(await store.getCheck("alice", "chk-1")).toBeDefined(); // the DELETE did nothing
  });

  test("first request creates the user record from the claims", async () => {
    const { call, store } = makeTestApi();
    await call("GET", "/checks", { as: "bob" });
    expect(await store.getUser("bob")).toMatchObject({ userId: "bob", email: "bob@example.com", disabled: false });
  });
});
