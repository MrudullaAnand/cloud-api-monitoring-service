// Real HTTP: start the dev server and call it with Playwright's `request` fixture (no browser).
import { test, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { createApi } from "../../src/api/app.js";
import { devClaimsFromHeader, REFUSAL_MESSAGE, seededStore, startDevServer, type DevServer } from "../../src/api/server.js";
import { InMemoryQueue } from "../../src/core/queue.js";
import { PUBLIC_URL, VALID_CHECK } from "./helpers.js";

const as = (who: string) => ({ "x-dev-user": who });

test.describe("dev server over real HTTP", () => {
  let server: DevServer;

  test.beforeEach(async () => {
    const api = createApi({ store: await seededStore(), queue: new InMemoryQueue() });
    server = await startDevServer({ api, env: { DEV_AUTH: "true" }, port: 0 });
  });
  test.afterEach(async () => {
    await server.close();
  });

  test("no x-dev-user header -> 401 with the standard error shape and a request id", async ({ request }) => {
    const res = await request.get(`${server.url}/checks`);
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ error: { code: "unauthorized", message: "Sign in required" } });
    expect(res.headers()["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("malformed x-dev-user header -> 401", async ({ request }) => {
    for (const header of ["alice", "alice:user:extra", ":user", "ali#ce:user"]) {
      expect((await request.get(`${server.url}/checks`, { headers: as(header) })).status(), header).toBe(401);
    }
  });

  test("alice creates a check, bob gets 404, admin sees only counts", async ({ request }) => {
    const created = await request.post(`${server.url}/checks`, { headers: as("alice:user"), data: VALID_CHECK });
    expect(created.status()).toBe(201);
    const { check } = await created.json();
    expect(check).toMatchObject({ userId: "alice", url: PUBLIC_URL });

    const asBob = await request.get(`${server.url}/checks/${check.id}`, { headers: as("bob:user") });
    expect(asBob.status()).toBe(404);
    expect(await asBob.json()).toEqual({ error: { code: "check_not_found", message: "Check not found" } });

    const users = await request.get(`${server.url}/admin/users`, { headers: as("root:admin") });
    expect(users.status()).toBe(200);
    const text = await users.text();
    expect(text).toContain('"checkCount":1');
    expect(text).not.toContain(PUBLIC_URL);
  });

  test("user on an admin route -> 403", async ({ request }) => {
    const res = await request.get(`${server.url}/admin/health`, { headers: as("alice:user") });
    expect(res.status()).toBe(403);
  });

  test("query strings and path parameters arrive like API Gateway sends them", async ({ request }) => {
    const { check } = await (await request.post(`${server.url}/checks`, { headers: as("alice:user"), data: VALID_CHECK })).json();
    const res = await request.get(`${server.url}/checks/${check.id}/results?limit=5000`, { headers: as("alice:user") });
    expect(await res.json()).toEqual({ checkId: check.id, limit: 200, results: [] });
  });

  test("unknown route -> 404, wrong method -> 405", async ({ request }) => {
    expect((await request.get(`${server.url}/nope`, { headers: as("alice:user") })).status()).toBe(404);
    expect((await request.put(`${server.url}/checks`, { headers: as("alice:user"), data: {} })).status()).toBe(405);
  });

  test("a body over 1 MB -> 413", async ({ request }) => {
    const res = await request.post(`${server.url}/checks`, { headers: as("alice:user"), data: "x".repeat(1024 * 1024 + 1) });
    expect(res.status()).toBe(413);
  });
});

test.describe("dev server safety switch", () => {
  test("startDevServer refuses without DEV_AUTH=true", async () => {
    const api = createApi({ store: await seededStore(), queue: new InMemoryQueue() });
    for (const env of [{}, { DEV_AUTH: "false" }, { DEV_AUTH: "1" }, { DEV_AUTH: "TRUE" }]) {
      await expect(startDevServer({ api, env, port: 0 })).rejects.toThrow(REFUSAL_MESSAGE);
    }
  });

  test("devClaimsFromHeader builds Cognito-shaped claims", () => {
    expect(devClaimsFromHeader("root:admin")).toEqual({ sub: "root", email: "root@example.com", "cognito:groups": "admin" });
    expect(devClaimsFromHeader(undefined)).toBeNull();
  });

  test("`npm run dev` entry point exits with code 1 without DEV_AUTH", async () => {
    const { code, output } = await runDevEntry({ DEV_AUTH: undefined }, null);
    expect(code).toBe(1);
    expect(output).toContain("Refusing to start");
  });

  test("`npm run dev` entry point starts with DEV_AUTH=true and prints a warning", async ({ request }) => {
    let status = 0;
    const { output } = await runDevEntry({ DEV_AUTH: "true", PORT: "0" }, async (url) => {
      status = (await request.get(`${url}/templates`, { headers: as("alice:user") })).status();
    });
    expect(output).toContain("WARNING: DEV_AUTH=true");
    expect(status).toBe(200);
  });
});

/**
 * Starts `node --import tsx src/api/server.ts` (what `npm run dev` runs) and collects its output.
 * If onListening is given, it is called with the server URL once the server is up; then the process is stopped.
 */
function runDevEntry(
  envChanges: Record<string, string | undefined>,
  onListening: ((url: string) => Promise<void>) | null,
): Promise<{ code: number | null; output: string }> {
  const env = { ...process.env, ...envChanges };
  for (const [key, value] of Object.entries(envChanges)) if (value === undefined) delete env[key];

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/api/server.ts"], { env });
    let output = "";
    let started = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`dev server did not respond in time. Output: ${output}`));
    }, 10_000);

    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (!onListening || started || !match) return;
      started = true;
      onListening(match[1]!).then(() => child.kill(), (error) => { child.kill(); reject(error); });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
