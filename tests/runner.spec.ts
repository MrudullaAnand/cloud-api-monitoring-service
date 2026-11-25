import { test, expect } from "@playwright/test";
import { evaluateRules, getJsonField, runCheck } from "../src/core/runner.js";
import { startFixtureServer, type FixtureServer } from "../src/dev/fixture-server.js";
import type { Rule } from "../src/core/types.js";

let server: FixtureServer;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server.close();
});

// The fixture server is on 127.0.0.1, so tests must opt in to private addresses.
function run(path: string, rules: Rule[], extra: { timeoutMs?: number } = {}) {
  return runCheck({ url: server.baseUrl + path, method: "GET", rules }, { allowPrivate: true, ...extra });
}

test.describe("runner: each rule type against a real HTTP server", () => {
  test("status-equals passes on 200", async () => {
    const out = await run("/ok", [{ type: "status-equals", status: 200 }]);
    expect(out).toMatchObject({ passed: true, statusCode: 200, reason: null });
    expect(out.responseMs).toBeGreaterThanOrEqual(0);
  });

  test("status-equals fails on 500 with a plain reason", async () => {
    const out = await run("/error", [{ type: "status-equals", status: 200 }]);
    expect(out).toMatchObject({ passed: false, statusCode: 500, reason: "Expected status 200 but got 500" });
  });

  test("max-response-ms passes for a fast route", async () => {
    const out = await run("/ok", [{ type: "max-response-ms", ms: 2000 }]);
    expect(out.passed).toBe(true);
  });

  test("max-response-ms fails for a slow route", async () => {
    const out = await run("/slow?ms=300", [{ type: "max-response-ms", ms: 100 }]);
    expect(out.passed).toBe(false);
    expect(out.reason).toMatch(/^Response took \d+ ms, limit is 100 ms$/);
  });

  test("json-field-equals passes when the field matches", async () => {
    const out = await run("/json", [{ type: "json-field-equals", path: "status", value: "up" }]);
    expect(out.passed).toBe(true);
  });

  test("json-field-equals fails when the field differs", async () => {
    const out = await run("/json", [{ type: "json-field-equals", path: "status", value: "down" }]);
    expect(out.reason).toBe('Field "status" is "up", expected "down"');
  });

  test("body-contains passes and fails", async () => {
    expect((await run("/ok", [{ type: "body-contains", text: "ok" }])).passed).toBe(true);
    const out = await run("/ok", [{ type: "body-contains", text: "healthy" }]);
    expect(out.reason).toBe('Body does not contain "healthy"');
  });

  test("several failing rules are all reported", async () => {
    const out = await run("/error", [
      { type: "status-equals", status: 200 },
      { type: "body-contains", text: "fine" },
    ]);
    expect(out.reason).toBe('Expected status 200 but got 500; Body does not contain "fine"');
  });
});

test.describe("runner: limits and failures", () => {
  test("timeout gives a clear reason and no status", async () => {
    const out = await run("/slow?ms=2000", [{ type: "status-equals", status: 200 }], { timeoutMs: 200 });
    expect(out).toMatchObject({ passed: false, statusCode: null, responseMs: null });
    expect(out.reason).toBe("No complete response within 200 ms (timed out)");
  });

  test("oversize response (content-length) is rejected", async () => {
    const out = await run("/big", [{ type: "status-equals", status: 200 }]);
    expect(out.passed).toBe(false);
    expect(out.reason).toBe("Response is larger than the 1 MB limit");
  });

  test("oversize response (streamed, no content-length) is rejected", async () => {
    const out = await run("/big-stream", [{ type: "status-equals", status: 200 }]);
    expect(out.reason).toBe("Response is larger than the 1 MB limit");
  });

  test("connection refused is reported", async () => {
    const out = await runCheck(
      { url: "http://127.0.0.1:1/", method: "GET", rules: [{ type: "status-equals", status: 200 }] },
      { allowPrivate: true },
    );
    expect(out.reason).toMatch(/^Could not connect/);
  });
});

test.describe("runner: redirects and SSRF", () => {
  test("follows a safe redirect", async () => {
    const out = await run("/redirect-ok", [{ type: "body-contains", text: "ok" }]);
    expect(out).toMatchObject({ passed: true, statusCode: 200 });
  });

  test("blocks a redirect to the cloud metadata address", async () => {
    const out = await run("/redirect-private", [{ type: "status-equals", status: 200 }]);
    expect(out.passed).toBe(false);
    expect(out.reason).toContain("169.254.169.254");
    expect(out.reason).toContain("never allowed");
  });

  test("stops after 5 redirects", async () => {
    const out = await run("/redirect-loop", [{ type: "status-equals", status: 200 }]);
    expect(out.reason).toBe("Too many redirects (more than 5)");
  });

  test("blocks a private target when allowPrivate is off (production setting)", async () => {
    const out = await runCheck({ url: server.baseUrl + "/ok", method: "GET", rules: [{ type: "status-equals", status: 200 }] });
    expect(out.passed).toBe(false);
    expect(out.reason).toMatch(/^Blocked target/);
  });
});

test.describe("runner: pure rule helpers", () => {
  const facts = { statusCode: 200, responseMs: 50, body: '{"a":{"b":[{"c":true}]},"n":null}' };

  test("json path supports nesting and array indexes", () => {
    expect(getJsonField(JSON.parse(facts.body), "a.b.0.c")).toEqual({ exists: true, value: true });
    expect(getJsonField(JSON.parse(facts.body), "a.x")).toEqual({ exists: false });
  });

  test("json rule reports a missing field and a non-JSON body", () => {
    expect(evaluateRules([{ type: "json-field-equals", path: "zzz", value: 1 }], facts)).toEqual([
      'Field "zzz" is missing from the JSON body',
    ]);
    expect(evaluateRules([{ type: "json-field-equals", path: "a", value: 1 }], { ...facts, body: "<html>" })).toEqual([
      'Body is not valid JSON, so field "a" could not be checked',
    ]);
  });

  test("json rule can compare null and booleans", () => {
    expect(evaluateRules([{ type: "json-field-equals", path: "n", value: null }], facts)).toEqual([]);
    expect(evaluateRules([{ type: "json-field-equals", path: "a.b.0.c", value: true }], facts)).toEqual([]);
  });
});
