// The API Lambda: the HTTP API (payload 2.0) adapter, the claims adapter, and the real entry
// module (src/lambda/api.ts) running against the local DynamoDB.
import { test, expect } from "@playwright/test";
import { createApi } from "../src/api/app.js";
import { readCaller } from "../src/api/auth.js";
import { InMemoryQueue } from "../src/core/queue.js";
import { InMemoryStore, type Store } from "../src/core/store.js";
import { claimsFromJwt, createLambdaHandler, toApiEvent, type HttpApiEvent } from "../src/lambda/http-api.js";
import { NotDeployedQueue } from "../src/lambda/no-queue.js";
import { PUBLIC_URL, VALID_CHECK } from "./api/helpers.js";
import { countItems, createLocalDynamoStore, createLocalTables, startLocalDynamo, type LocalDynamo } from "./dynamo-local.js";

const ALICE = { sub: "alice-sub-1", email: "alice@example.com", "cognito:groups": "[user]" };
const ROOT = { sub: "root-sub-1", email: "root@example.com", "cognito:groups": "[user admin]" };

/** An event shaped like the ones API Gateway HTTP API sends (payload format 2.0). */
function httpEvent(
  method: string,
  rawPath: string,
  options: { claims?: Record<string, unknown> | null; body?: unknown; query?: Record<string, string>; headers?: Record<string, string>; base64?: boolean } = {},
): HttpApiEvent {
  const text = options.body === undefined ? undefined : JSON.stringify(options.body);
  const claims = options.claims === undefined ? ALICE : options.claims;
  return {
    rawPath,
    headers: { "content-type": "application/json", ...options.headers },
    queryStringParameters: options.query,
    body: text !== undefined && options.base64 ? Buffer.from(text).toString("base64") : text,
    isBase64Encoded: options.base64 ?? false,
    requestContext: {
      requestId: "req-123",
      http: { method },
      ...(claims ? { authorizer: { jwt: { claims } } } : {}),
    },
  };
}

test.describe("claims adapter: Cognito groups in every shape", () => {
  const cases: [string, unknown, string[]][] = [
    ["one group in brackets", "[admin]", ["admin"]],
    ["two groups in brackets", "[user admin]", ["user", "admin"]],
    ["plain string", "user", ["user"]],
    ["comma separated", "user,admin", ["user", "admin"]],
    ["real array", ["user", "admin"], ["user", "admin"]],
    ["empty brackets", "[]", []],
    ["missing", undefined, []],
  ];
  for (const [name, raw, expected] of cases) {
    test(`${name}: ${JSON.stringify(raw)} -> ${JSON.stringify(expected)}`, () => {
      const claims = claimsFromJwt(httpEvent("GET", "/checks", { claims: { sub: "u1", email: "u1@example.com", "cognito:groups": raw } }));
      expect(claims!["cognito:groups"]).toEqual(expected);
    });
  }

  test("[user admin] becomes an admin caller; [user] does not", () => {
    expect(readCaller(toApiEvent(httpEvent("GET", "/x", { claims: ROOT })))).toEqual({
      userId: "root-sub-1",
      email: "root@example.com",
      groups: ["user", "admin"],
      isAdmin: true,
    });
    expect(readCaller(toApiEvent(httpEvent("GET", "/x", { claims: ALICE }))).isAdmin).toBe(false);
  });

  test("no authorizer block means no claims (the API then answers 401)", () => {
    expect(claimsFromJwt(httpEvent("GET", "/checks", { claims: null }))).toBeNull();
    expect(toApiEvent(httpEvent("GET", "/checks", { claims: null })).requestContext!.authorizer).toBeNull();
  });
});

test.describe("event adapter: payload 2.0 -> Phase 2 event", () => {
  test("method, path, query, headers and request id are copied", () => {
    const event = toApiEvent(httpEvent("PATCH", "/checks/abc", { query: { limit: "5" }, headers: { "x-test": "1" }, body: { paused: true } }));
    expect(event).toMatchObject({
      httpMethod: "PATCH",
      path: "/checks/abc",
      queryStringParameters: { limit: "5" },
      body: '{"paused":true}',
      requestContext: { requestId: "req-123" },
    });
    expect(event.headers!["x-test"]).toBe("1");
  });

  test("a base64-encoded body is decoded", () => {
    expect(toApiEvent(httpEvent("POST", "/checks", { body: { name: "é" }, base64: true })).body).toBe('{"name":"é"}');
  });

  test("no body and no query become null", () => {
    const event = toApiEvent(httpEvent("GET", "/checks"));
    expect(event.body).toBeNull();
    expect(event.queryStringParameters).toBeNull();
  });
});

test.describe("Lambda handler with the Phase 2 API", () => {
  function makeHandler(store: Store = new InMemoryStore()) {
    let n = 0;
    return createLambdaHandler(createApi({ store, queue: new InMemoryQueue(), newId: () => `chk-${++n}` }));
  }

  test("a signed-in user can create and read a check", async () => {
    const handler = makeHandler();
    const created = await handler(httpEvent("POST", "/checks", { body: VALID_CHECK }));
    expect(created.statusCode).toBe(201);
    const read = await handler(httpEvent("GET", "/checks/chk-1"));
    expect(JSON.parse(read.body).check).toMatchObject({ id: "chk-1", userId: "alice-sub-1", url: PUBLIC_URL });
    expect(read.headers["x-request-id"]).toBe("req-123");
  });

  test("admin routes: [user admin] gets 200, [user] gets 403", async () => {
    const handler = makeHandler();
    expect((await handler(httpEvent("GET", "/admin/health", { claims: ROOT }))).statusCode).toBe(200);
    expect((await handler(httpEvent("GET", "/admin/health", { claims: ALICE }))).statusCode).toBe(403);
  });

  test("tenant isolation: another user's check is the same 404 as a missing one", async () => {
    const handler = makeHandler();
    await handler(httpEvent("POST", "/checks", { body: VALID_CHECK }));
    const bob = { sub: "bob-sub-1", email: "bob@example.com", "cognito:groups": "[user]" };
    const other = await handler(httpEvent("GET", "/checks/chk-1", { claims: bob }));
    const missing = await handler(httpEvent("GET", "/checks/nope", { claims: bob }));
    expect(other.statusCode).toBe(404);
    expect(other.body).toBe(missing.body);
  });

  test("DEV_AUTH=true and an x-dev-user header do nothing: no token claims -> 401", async () => {
    const before = process.env["DEV_AUTH"];
    process.env["DEV_AUTH"] = "true";
    try {
      const res = await makeHandler()(httpEvent("GET", "/admin/health", { claims: null, headers: { "x-dev-user": "root:admin" } }));
      expect(res.statusCode).toBe(401);
    } finally {
      if (before === undefined) delete process.env["DEV_AUTH"];
      else process.env["DEV_AUTH"] = before;
    }
  });

  test("the queue is not deployed yet: health shows 0, sending fails loudly", async () => {
    const queue = new NotDeployedQueue();
    expect(await queue.depth()).toBe(0);
    await expect(queue.sendBatch()).rejects.toThrow(/Phase 4/);
  });
});

test.describe("Lambda handler with DynamoStore (local dynalite)", () => {
  let dynamo: LocalDynamo;
  test.beforeAll(async () => {
    dynamo = await startLocalDynamo();
  });
  test.afterAll(async () => dynamo.close());

  test("the 11th check gets 409 'Check limit reached'", async () => {
    let n = 0;
    const store = await createLocalDynamoStore(dynamo.endpoint);
    const handler = createLambdaHandler(createApi({ store, queue: new NotDeployedQueue(), newId: () => `chk-${++n}` }));
    for (let i = 0; i < 10; i++) expect((await handler(httpEvent("POST", "/checks", { body: VALID_CHECK }))).statusCode).toBe(201);
    const res = await handler(httpEvent("POST", "/checks", { body: VALID_CHECK }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: { code: "check_limit_reached", message: "Check limit reached (10). Ask an admin to raise it." } });
  });

  test("parallel POSTs cannot go over the limit", async () => {
    let n = 0;
    const store = await createLocalDynamoStore(dynamo.endpoint);
    const handler = createLambdaHandler(createApi({ store, queue: new NotDeployedQueue(), newId: () => `chk-${++n}` }));
    await handler(httpEvent("GET", "/me/usage")); // creates alice's user record first
    const responses = await Promise.all(Array.from({ length: 14 }, () => handler(httpEvent("POST", "/checks", { body: VALID_CHECK }))));
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(10);
    expect(responses.filter((r) => r.statusCode === 409)).toHaveLength(4);
  });

  test("the real entry module (src/lambda/api.ts) serves requests from environment config", async () => {
    // Create tables, then point the module at them the same way Terraform does: environment variables.
    const tables = await createLocalTables(dynamo.endpoint);
    const saved = { ...process.env };
    Object.assign(process.env, {
      AWS_REGION: "eu-north-1",
      AWS_ACCESS_KEY_ID: "local",
      AWS_SECRET_ACCESS_KEY: "local",
      AWS_ENDPOINT_URL_DYNAMODB: dynamo.endpoint, // the SDK sends DynamoDB calls here instead of AWS
      USERS_TABLE: tables.users,
      CHECKS_TABLE: tables.checks,
      RESULTS_TABLE: tables.results,
      USAGE_TABLE: tables.usage,
      SLOTS_TABLE: tables.slots,
      HEARTBEATS_TABLE: tables.heartbeats,
      QUEUE_URL: "https://sqs.eu-north-1.amazonaws.com/123456789012/jobs", // not called by these routes
      DEAD_LETTER_QUEUE_URL: "https://sqs.eu-north-1.amazonaws.com/123456789012/jobs-dlq",
      DEV_AUTH: "true",
    });
    try {
      const { handler } = await import("../src/lambda/api.js");
      expect((await handler(httpEvent("POST", "/checks", { body: VALID_CHECK }))).statusCode).toBe(201);
      const list = JSON.parse((await handler(httpEvent("GET", "/checks"))).body);
      expect(list.checks).toHaveLength(1);
      const checksInTable = await countItems(dynamo.endpoint, tables.checks);
      expect(checksInTable).toBe(1); // really written to the (local) DynamoDB table
      expect((await handler(httpEvent("GET", "/checks", { claims: null, headers: { "x-dev-user": "alice:user" } }))).statusCode).toBe(401);
    } finally {
      process.env = saved;
    }
  });
});
