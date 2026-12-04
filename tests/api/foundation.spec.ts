import { test, expect } from "@playwright/test";
import { z } from "zod";
import { parseGroups, readCaller, requireAdmin, requireUser } from "../../src/api/auth.js";
import { ApiError, json, parseBody, readIntQuery, type ApiEvent } from "../../src/api/http.js";
import { createRouter, matchPath } from "../../src/api/router.js";
import { createLogger, silentLogger } from "../../src/core/logger.js";

function event(overrides: Partial<ApiEvent> = {}): ApiEvent {
  return { httpMethod: "GET", path: "/x", body: null, ...overrides };
}
function withClaims(claims: Record<string, unknown> | undefined): ApiEvent {
  return event({ requestContext: { authorizer: claims ? { claims } : null } });
}
function apiErrorOf(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ApiError) return e;
  }
  throw new Error("expected an ApiError");
}

test.describe("auth: claims are the only source of identity", () => {
  const good = { sub: "alice", email: "alice@example.com", "cognito:groups": "user" };

  test("good claims give a caller", () => {
    expect(readCaller(withClaims(good))).toEqual({ userId: "alice", email: "alice@example.com", groups: ["user"], isAdmin: false });
  });

  for (const [label, claims] of [
    ["no authorizer at all", undefined],
    ["no sub", { email: "a@example.com" }],
    ["empty sub", { ...good, sub: "" }],
    ["sub with # (could confuse store keys)", { ...good, sub: "alice#x" }],
    ["sub is not a string", { ...good, sub: 42 }],
    ["missing email", { sub: "alice" }],
    ["bad email", { ...good, email: "not-an-email" }],
  ] as const) {
    test(`401 for ${label}`, () => {
      const err = apiErrorOf(() => readCaller(withClaims(claims as Record<string, unknown> | undefined)));
      expect([err.statusCode, err.code]).toEqual([401, "unauthorized"]);
    });
  }

  test("groups are read from array, comma and bracket formats", () => {
    expect(parseGroups(["admin", "user"])).toEqual(["admin", "user"]);
    expect(parseGroups("admin,user")).toEqual(["admin", "user"]);
    expect(parseGroups("[admin user]")).toEqual(["admin", "user"]);
    expect(parseGroups(undefined)).toEqual([]);
  });

  test("requireUser: 403 when the caller is in no known group", () => {
    const err = apiErrorOf(() => requireUser(withClaims({ ...good, "cognito:groups": "guests" })));
    expect(err.statusCode).toBe(403);
  });

  test("requireAdmin: 403 for a normal user, ok for an admin", () => {
    expect(apiErrorOf(() => requireAdmin(withClaims(good))).statusCode).toBe(403);
    expect(requireAdmin(withClaims({ ...good, "cognito:groups": "admin" })).isAdmin).toBe(true);
  });
});

test.describe("http helpers", () => {
  const schema = z.object({ name: z.string().min(1) }).strict();

  test("parseBody: broken JSON -> 400 invalid_json", () => {
    const err = apiErrorOf(() => parseBody(event({ body: "{oops" }), schema));
    expect([err.statusCode, err.code]).toEqual([400, "invalid_json"]);
  });

  test("parseBody: wrong shape -> 400 with the field name in the message", () => {
    const err = apiErrorOf(() => parseBody(event({ body: '{"name":""}' }), schema));
    expect(err.code).toBe("validation_error");
    expect(err.message).toMatch(/^name: /);
  });

  test("readIntQuery: default, clamp, and rejects junk", () => {
    const rules = { defaultValue: 50, min: 1, max: 200, clampToMax: true };
    expect(readIntQuery(event(), "limit", rules)).toBe(50);
    expect(readIntQuery(event({ queryStringParameters: { limit: "999" } }), "limit", rules)).toBe(200);
    expect(apiErrorOf(() => readIntQuery(event({ queryStringParameters: { limit: "abc" } }), "limit", rules)).statusCode).toBe(400);
    expect(apiErrorOf(() => readIntQuery(event({ queryStringParameters: { limit: "0" } }), "limit", rules)).statusCode).toBe(400);
  });
});

test.describe("router", () => {
  test("matchPath extracts placeholders and ignores trailing slashes", () => {
    expect(matchPath("/checks/{id}/results", "/checks/abc/results/")).toEqual({ id: "abc" });
    expect(matchPath("/checks/{id}", "/checks")).toBeNull();
    expect(matchPath("/checks/{id}", "/users/abc")).toBeNull();
  });

  test("unknown path -> 404, known path with wrong method -> 405, request id header always set", async () => {
    const router = createRouter([{ method: "GET", path: "/ping", handler: async () => json(200, { ok: true }) }], silentLogger);
    const notFound = await router(event({ path: "/nope" }));
    expect(notFound.statusCode).toBe(404);
    const wrongMethod = await router(event({ httpMethod: "DELETE", path: "/ping" }));
    expect(wrongMethod.statusCode).toBe(405);
    const ok = await router(event({ path: "/ping", requestContext: { requestId: "req-1" } }));
    expect(ok.headers["x-request-id"]).toBe("req-1");
  });

  test("an unexpected error -> generic 500 without the stack, and a log line with the request id", async () => {
    const lines: string[] = [];
    const router = createRouter(
      [{ method: "GET", path: "/boom", handler: async () => { throw new Error("secret database password is hunter2"); } }],
      createLogger({}, (l) => lines.push(l)),
    );
    const res = await router(event({ path: "/boom", requestContext: { requestId: "req-42" } }));

    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: "internal_error", message: "Something went wrong. Please quote request id req-42 if you report this." },
    });
    expect(res.body).not.toContain("hunter2");
    expect(res.body).not.toContain("at ");
    const errorLine = lines.map((l) => JSON.parse(l)).find((l) => l.level === "error");
    expect(errorLine).toMatchObject({ requestId: "req-42", error: { message: "secret database password is hunter2" } });
  });
});
