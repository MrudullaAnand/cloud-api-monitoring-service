// A fake API Gateway + fake Cognito for the browser tests, built on Playwright's page.route.
// The real web app runs unchanged (built by Vite, served by `vite preview`); only its network
// calls are answered here. Nothing talks to AWS.
//
// Cognito: the app uses SRP, so the fake answers InitiateAuth with a PASSWORD_VERIFIER challenge
// and accepts (or refuses, see signInAccepted) the client's proof. It does not check the maths:
// that is Cognito's job and is covered by the optional real end-to-end test.
import type { Page, Request, Route } from "@playwright/test";

export const CONFIG = {
  api_url: "https://test-api.execute-api.eu-north-1.amazonaws.com",
  user_pool_id: "eu-north-1_TestPool1",
  app_client_id: "testclient1234567890abcdef",
  aws_region: "eu-north-1",
};
const COGNITO_URL = "https://cognito-idp.eu-north-1.amazonaws.com/";

export interface MockUser {
  sub: string;
  email: string;
  groups: string[];
}
export const ALICE: MockUser = { sub: "11111111-aaaa-4bbb-8ccc-000000000001", email: "alice@example.com", groups: ["user"] };
export const ROOT: MockUser = { sub: "22222222-aaaa-4bbb-8ccc-000000000002", email: "root@example.com", groups: ["admin"] };

export function fakeJwt(user: MockUser, use: "id" | "access", expiresInSeconds = 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = {
    sub: user.sub,
    email: user.email,
    "cognito:groups": user.groups,
    token_use: use,
    iat: now - 10,
    exp: now + expiresInSeconds,
    aud: CONFIG.app_client_id,
    origin_jti: "fake-origin-jti", // real Cognito adds this when token revocation is on
  };
  return `${encode({ alg: "RS256", kid: "test" })}.${encode(payload)}.fake-signature`;
}

export interface MockRequest {
  method: string;
  path: string; // e.g. "/checks/abc?limit=50"
  authorization: string | undefined;
  body: unknown;
}

interface Override {
  method: string;
  path: string | RegExp;
  status: number;
  body: unknown;
  once: boolean;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,content-type,x-amz-target,x-amz-user-agent,cache-control",
  "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
};

export class MockBackend {
  user: MockUser = ALICE;
  signInAccepted = true;
  refreshAccepted = true;
  newPasswordRequired = false;

  checks: Record<string, unknown>[] = [];
  results: Record<string, Record<string, unknown>[]> = {};
  templates = [
    { id: "health-check", title: "Health check", description: "Status is 200 and the response arrives in under 500 ms.", needsJsonField: false },
    { id: "json-field-equals", title: "JSON field equals value", description: "Status is 200 and a JSON field has the expected value.", needsJsonField: true },
  ];
  usage = { month: "2026-12", checks: 2, runs: 340, alerts: 3, limits: { maxChecks: 10, maxRunsPerMonth: 20000 } };
  adminUsers: Record<string, unknown>[] = [
    { userId: ALICE.sub, email: ALICE.email, disabled: false, checkCount: 2, runsThisMonth: 340, alertsThisMonth: 3, limits: { maxChecks: 10, maxRunsPerMonth: 20000 }, limitOverrides: {} },
    { userId: ROOT.sub, email: ROOT.email, disabled: false, checkCount: 0, runsThisMonth: 0, alertsThisMonth: 0, limits: { maxChecks: 10, maxRunsPerMonth: 20000 }, limitOverrides: {} },
  ];
  health = {
    users: 2, checks: 2, runsLast24h: 288, failuresLast24h: 12, failureRatePercent: 4.17, queueDepth: 0, deadLetters: 0,
    lastDispatcherRun: { at: new Date(Date.now() - 2 * 60_000).toISOString(), queued: 2, dispatchId: "dsp-123" },
  };

  /** Every API request the page made (not Cognito), in order. */
  readonly requests: MockRequest[] = [];
  /** Every Cognito call: the X-Amz-Target name and the raw body. */
  readonly cognitoCalls: { target: string; body: string }[] = [];
  private readonly overrides: Override[] = [];
  private nextId = 1;

  /** The next matching API request gets this answer instead of the normal one. */
  respondOnce(method: string, path: string | RegExp, status: number, body: unknown): void {
    this.overrides.push({ method, path, status, body, once: true });
  }

  respondAlways(method: string, path: string | RegExp, status: number, body: unknown): void {
    this.overrides.push({ method, path, status, body, once: false });
  }

  addCheck(fields: Record<string, unknown> = {}): Record<string, unknown> {
    const check = {
      id: `chk${this.nextId++}`,
      userId: this.user.sub,
      name: "Orders API",
      url: "https://api.example.com/orders/health",
      method: "GET",
      rules: [{ type: "status-equals", status: 200 }],
      intervalMinutes: 5,
      nextRunAt: new Date(Date.now() + 3 * 60_000).toISOString(),
      paused: false,
      createdAt: new Date().toISOString(),
      latestResult: null,
      uptimePercent24h: null,
      ...fields,
    };
    this.checks.push(check);
    return check;
  }

  async install(page: Page): Promise<void> {
    await page.route("**/config.json", (route) => route.fulfill({ json: CONFIG }));
    await page.route(COGNITO_URL, (route) => this.cognito(route));
    await page.route(`${CONFIG.api_url}/**`, (route) => this.api(route));
  }

  /** Starts the page already signed in (tokens in sessionStorage, as after a real sign-in). */
  async seedSession(page: Page, options: { expired?: boolean } = {}): Promise<void> {
    const lifetime = options.expired ? -60 : 3600;
    await page.addInitScript(
      (seed) => {
        const storage = (globalThis as unknown as { sessionStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void } }).sessionStorage;
        if (storage.getItem("test-seeded")) return; // only on the first page load
        storage.setItem("test-seeded", "1");
        storage.setItem(`${seed.prefix}.LastAuthUser`, seed.username);
        storage.setItem(`${seed.prefix}.${seed.username}.idToken`, seed.idToken);
        storage.setItem(`${seed.prefix}.${seed.username}.accessToken`, seed.accessToken);
        storage.setItem(`${seed.prefix}.${seed.username}.refreshToken`, "fake-refresh-token");
        storage.setItem(`${seed.prefix}.${seed.username}.clockDrift`, "0");
      },
      {
        prefix: `CognitoIdentityServiceProvider.${CONFIG.app_client_id}`,
        username: this.user.sub,
        idToken: fakeJwt(this.user, "id", lifetime),
        accessToken: fakeJwt(this.user, "access", lifetime),
      },
    );
  }

  // ---------- Cognito ----------

  private async cognito(route: Route): Promise<void> {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const target = (request.headers()["x-amz-target"] ?? "").split(".").pop() ?? "";
    const raw = request.postData() ?? "";
    this.cognitoCalls.push({ target, body: raw });
    const body = JSON.parse(raw || "{}") as Record<string, any>;

    const tokens = (withRefresh: boolean) => ({
      AuthenticationResult: {
        IdToken: fakeJwt(this.user, "id"),
        AccessToken: fakeJwt(this.user, "access"),
        ...(withRefresh ? { RefreshToken: "fake-refresh-token" } : {}),
        ExpiresIn: 3600,
        TokenType: "Bearer",
      },
      ChallengeParameters: {},
    });
    const cognitoError = (type: string, message: string) =>
      route.fulfill({ status: 400, headers: { ...CORS, "content-type": "application/x-amz-json-1.1" }, body: JSON.stringify({ __type: type, message }) });
    const ok = (json: unknown) =>
      route.fulfill({ status: 200, headers: { ...CORS, "content-type": "application/x-amz-json-1.1" }, body: JSON.stringify(json) });

    if (target === "InitiateAuth" && body["AuthFlow"] === "USER_SRP_AUTH") {
      return ok({
        ChallengeName: "PASSWORD_VERIFIER",
        ChallengeParameters: {
          SALT: "a1b2c3d4e5f60718",
          SECRET_BLOCK: Buffer.from("fake secret block").toString("base64"),
          SRP_B: "abcdef0123456789".repeat(16),
          USERNAME: this.user.sub,
          USER_ID_FOR_SRP: this.user.sub,
        },
      });
    }
    if (target === "InitiateAuth" && body["AuthFlow"] === "REFRESH_TOKEN_AUTH") {
      return this.refreshAccepted ? ok(tokens(false)) : cognitoError("NotAuthorizedException", "Refresh Token has expired");
    }
    if (target === "RespondToAuthChallenge" && body["ChallengeName"] === "PASSWORD_VERIFIER") {
      if (!this.signInAccepted) return cognitoError("NotAuthorizedException", "Incorrect username or password.");
      if (this.newPasswordRequired) {
        return ok({
          ChallengeName: "NEW_PASSWORD_REQUIRED",
          Session: "fake-session",
          ChallengeParameters: { USER_ID_FOR_SRP: this.user.sub, userAttributes: JSON.stringify({ email: this.user.email }), requiredAttributes: "[]" },
        });
      }
      return ok(tokens(true));
    }
    if (target === "RespondToAuthChallenge" && body["ChallengeName"] === "NEW_PASSWORD_REQUIRED") return ok(tokens(true));
    if (target === "RevokeToken" || target === "GlobalSignOut") return ok({});
    return cognitoError("InvalidParameterException", `fake Cognito does not know ${target}`);
  }

  // ---------- API Gateway + our API ----------

  private async api(route: Route): Promise<void> {
    const request = route.request();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });

    const url = new URL(request.url());
    const path = url.pathname;
    const entry: MockRequest = { method: request.method(), path: path + url.search, authorization: request.headers()["authorization"], body: parseJson(request) };
    this.requests.push(entry);

    const send = (status: number, body: unknown) =>
      route.fulfill({
        status,
        headers: { ...CORS, "content-type": "application/json" },
        body: body === null || body === undefined ? "" : JSON.stringify(body),
      });

    // Like API Gateway's JWT authorizer: no/expired token -> its own {"message"} body.
    const caller = this.callerFrom(entry.authorization);
    if (!caller) return send(401, { message: "Unauthorized" });

    const override = this.overrides.find((o) => o.method === entry.method && (typeof o.path === "string" ? o.path === path : o.path.test(path)));
    if (override) {
      if (override.once) this.overrides.splice(this.overrides.indexOf(override), 1);
      return send(override.status, override.body);
    }

    const [response, status] = this.handle(entry.method, path, url, entry.body, caller);
    return send(status, response);
  }

  private callerFrom(header: string | undefined): MockUser | null {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
    try {
      const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as { exp: number; email: string; sub: string; "cognito:groups": string[] };
      if (payload.exp < Date.now() / 1000) return null;
      return { sub: payload.sub, email: payload.email, groups: payload["cognito:groups"] };
    } catch {
      return null;
    }
  }

  private handle(method: string, path: string, url: URL, body: any, caller: MockUser): [unknown, number] {
    const notFound: [unknown, number] = [{ error: { code: "check_not_found", message: "Check not found" } }, 404];
    const checkMatch = /^\/checks\/([^/]+)(\/results|\/stats)?$/.exec(path);
    const isAdminPath = path.startsWith("/admin/");
    if (isAdminPath && !caller.groups.includes("admin")) return [{ error: { code: "forbidden", message: "Admin access required" } }, 403];

    if (method === "GET" && path === "/checks") return [{ checks: this.checks }, 200];
    if (method === "POST" && path === "/checks") {
      const fields = body.templateId ? { name: body.name, url: body.url, intervalMinutes: body.intervalMinutes, rules: [{ type: "status-equals", status: 200 }] } : body;
      const { latestResult: _l, uptimePercent24h: _u, ...check } = this.addCheck(fields);
      return [{ check }, 201];
    }
    if (checkMatch) {
      const check = this.checks.find((c) => c["id"] === decodeURIComponent(checkMatch[1]!));
      if (!check) return notFound;
      if (method === "GET" && !checkMatch[2]) return [{ check }, 200];
      if (method === "PATCH") {
        Object.assign(check, body);
        return [{ check }, 200];
      }
      if (method === "DELETE") {
        this.checks = this.checks.filter((c) => c !== check);
        return [null, 204];
      }
      const results = this.results[String(check["id"])] ?? [];
      if (checkMatch[2] === "/results") return [{ checkId: check["id"], limit: Number(url.searchParams.get("limit") ?? 50), results }, 200];
      if (checkMatch[2] === "/stats") {
        const passed = results.filter((r) => r["passed"]).length;
        return [{
          hours: Number(url.searchParams.get("hours") ?? 24), checkId: check["id"], from: "", to: "", total: results.length, passed,
          failed: results.length - passed, uptimePercent: results.length ? Math.round((passed / results.length) * 10000) / 100 : null,
          avgResponseMs: results.length ? 120 : null,
          series: [...results].reverse().map((r) => ({ timestamp: r["timestamp"], responseMs: r["responseMs"], passed: r["passed"] })),
        }, 200];
      }
    }
    if (method === "GET" && path === "/templates") return [{ templates: this.templates }, 200];
    if (method === "GET" && path === "/me/usage") return [this.usage, 200];
    if (method === "GET" && path === "/admin/users") return [{ users: this.adminUsers }, 200];
    if (method === "GET" && path === "/admin/health") return [this.health, 200];
    const userMatch = /^\/admin\/users\/([^/]+)$/.exec(path);
    if (method === "PATCH" && userMatch) {
      const user = this.adminUsers.find((u) => u["userId"] === decodeURIComponent(userMatch[1]!));
      if (!user) return [{ error: { code: "user_not_found", message: "User not found" } }, 404];
      if (typeof body.disabled === "boolean") user["disabled"] = body.disabled;
      return [{ user }, 200];
    }
    return [{ message: "Not Found" }, 404]; // API Gateway's answer for an unknown route
  }
}

function parseJson(request: Request): unknown {
  const raw = request.postData();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** A result row as the API returns it. */
export function result(checkId: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    checkId,
    userId: ALICE.sub,
    timestamp: new Date(Date.now() - 5 * 60_000).toISOString(),
    slot: new Date(Date.now() - 5 * 60_000).toISOString(),
    passed: true,
    statusCode: 200,
    responseMs: 120,
    reason: null,
    correlationId: "corr-0001",
    expiresAt: 0,
    ...fields,
  };
}
