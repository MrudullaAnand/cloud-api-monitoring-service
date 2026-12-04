// LOCAL DEVELOPMENT SERVER ONLY. Never deployed.
//
// It turns a normal HTTP request into the same event that API Gateway will send to the Lambda,
// so the handlers run exactly as they will in AWS. The one fake part is LOGIN: instead of Cognito,
// the header "x-dev-user: alice:user" (or "root:admin") becomes the claims. Anyone can send that
// header, which is why the server refuses to start unless DEV_AUTH=true is set on purpose.
// In Phase 3, Cognito + the API Gateway authorizer replace this header completely.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { dispatch } from "../core/dispatcher.js";
import { createLogger } from "../core/logger.js";
import type { Notifier } from "../core/notifier.js";
import { InMemoryQueue } from "../core/queue.js";
import { InMemoryStore } from "../core/store.js";
import { processAvailableJobs } from "../core/worker.js";
import { createApi, type ApiHandler } from "./app.js";
import type { ApiEvent } from "./http.js";

export const DEV_USER_HEADER = "x-dev-user";
const MAX_BODY_BYTES = 1024 * 1024;

export const REFUSAL_MESSAGE =
  "Refusing to start: the dev server fakes logins with the x-dev-user header. " +
  "Set DEV_AUTH=true to confirm this is a local development machine.";

export class DevAuthRequiredError extends Error {}

/** "alice:user" -> claims shaped like Cognito's. Anything else -> null (the API then answers 401). */
export function devClaimsFromHeader(value: string | undefined): Record<string, unknown> | null {
  if (!value) return null;
  const [userId, groups, ...rest] = value.split(":");
  if (!userId || !groups || rest.length > 0) return null;
  return { sub: userId, email: `${userId}@example.com`, "cognito:groups": groups };
}

/** Builds the API Gateway proxy event from a Node request. */
export function toApiEvent(req: IncomingMessage, body: string): ApiEvent {
  const url = new URL(req.url ?? "/", "http://localhost");
  const query = Object.fromEntries(url.searchParams);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(",") : value;
  }
  const claims = devClaimsFromHeader(headers[DEV_USER_HEADER]);
  return {
    httpMethod: req.method ?? "GET",
    path: url.pathname,
    pathParameters: null, // our router reads the path itself, like it will behind a {proxy+} route
    queryStringParameters: Object.keys(query).length > 0 ? query : null,
    headers,
    body: body.length > 0 ? body : null,
    requestContext: { requestId: randomUUID(), authorizer: claims ? { claims } : null },
  };
}

export interface DevServer {
  url: string;
  close(): Promise<void>;
}

export async function startDevServer(options: {
  api: ApiHandler;
  env?: Record<string, string | undefined>;
  port?: number;
}): Promise<DevServer> {
  const env = options.env ?? process.env;
  if (env["DEV_AUTH"] !== "true") throw new DevAuthRequiredError(REFUSAL_MESSAGE);

  const server = createServer((req, res) => {
    handle(req, res, options.api).catch(() => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "internal_error", message: "Dev server error" } }));
    });
  });
  // 127.0.0.1 only: other machines on the network cannot reach the fake-login server.
  await new Promise<void>((resolve) => server.listen(options.port ?? 3000, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function handle(req: IncomingMessage, res: ServerResponse, api: ApiHandler) {
  const body = await readBody(req);
  if (body === null) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "body_too_large", message: "Request body is larger than 1 MB" } }));
    return;
  }
  const response = await api(toApiEvent(req, body));
  res.writeHead(response.statusCode, response.headers);
  res.end(response.body);
}

/** The body as text, or null if it is over 1 MB. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A store with demo accounts: alice and bob (users), root (admin). */
export async function seededStore(): Promise<InMemoryStore> {
  const store = new InMemoryStore();
  const createdAt = new Date().toISOString();
  for (const userId of ["alice", "bob", "root"]) {
    await store.putUser({ userId, email: `${userId}@example.com`, disabled: false, createdAt });
  }
  return store;
}

// ---------- npm run dev ----------

async function main() {
  if (process.env["DEV_AUTH"] !== "true") {
    console.error(REFUSAL_MESSAGE);
    console.error('  bash:       DEV_AUTH=true npm run dev');
    console.error('  PowerShell: $env:DEV_AUTH="true"; npm run dev');
    process.exitCode = 1;
    return;
  }

  const logger = createLogger({ service: "api-dev" });
  const store = await seededStore();
  const queue = new InMemoryQueue();
  const consoleNotifier: Notifier = {
    publish: async (alert) => console.log(`\n[ALERT -> ${alert.to}] ${alert.subject}\n${alert.message}\n`),
  };
  const api = createApi({ store, queue, logger });
  const server = await startDevServer({ api, port: Number(process.env["PORT"] ?? 3000) });

  console.warn("=".repeat(78));
  console.warn("WARNING: DEV_AUTH=true. Logins are FAKE: any request can pick a user with the");
  console.warn('header "x-dev-user: alice:user" or "x-dev-user: root:admin". Local use only.');
  console.warn("In Phase 3 this is replaced by Cognito. Demo users: alice, bob (user), root (admin).");
  console.warn("=".repeat(78));
  console.log(`listening on ${server.url}`);

  // Stand-in for the EventBridge timer: dispatcher + worker once a minute, so results appear locally.
  setInterval(() => {
    dispatch(new Date(), { store, queue, logger })
      .then(() => processAvailableJobs({ store, queue, notifier: consoleNotifier, logger }))
      .catch((error) => logger.error("scheduler tick failed", { error }));
  }, 60_000);
}

// Run main() only when this file is started directly (npm run dev), not when tests import it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
