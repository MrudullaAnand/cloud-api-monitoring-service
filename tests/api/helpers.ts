// Calls the API function directly (no HTTP), with an in-memory store and a fake clock.
import { createApi } from "../../src/api/app.js";
import { dispatch } from "../../src/core/dispatcher.js";
import { InMemoryNotifier } from "../../src/core/notifier.js";
import { InMemoryQueue } from "../../src/core/queue.js";
import { InMemoryStore } from "../../src/core/store.js";
import { processAvailableJobs } from "../../src/core/worker.js";

/** Claims exactly as the Cognito authorizer will put them on the event. */
export const CLAIMS = {
  alice: { sub: "alice", email: "alice@example.com", "cognito:groups": "user" },
  bob: { sub: "bob", email: "bob@example.com", "cognito:groups": "user" },
  root: { sub: "root", email: "root@example.com", "cognito:groups": "admin" },
};

export type Who = keyof typeof CLAIMS | Record<string, unknown> | null;

/** A public IP written as a literal: passes the SSRF check without needing DNS or the internet. */
export const PUBLIC_URL = "https://93.184.215.14/health";

export const VALID_CHECK = {
  name: "Homepage",
  url: PUBLIC_URL,
  rules: [{ type: "status-equals", status: 200 }],
  intervalMinutes: 5,
};

export interface CallOptions {
  as?: Who;
  body?: unknown; // objects are JSON-encoded; strings are sent as-is
  query?: Record<string, string>;
}

export function makeTestApi(options: { allowPrivate?: boolean } = {}) {
  const clock = { now: new Date("2026-12-04T10:02:00.000Z") };
  const store = new InMemoryStore({ now: () => clock.now });
  const queue = new InMemoryQueue({ now: () => clock.now.getTime() });
  const notifier = new InMemoryNotifier();
  let nextId = 0;
  const api = createApi({
    store,
    queue,
    now: () => clock.now,
    newId: () => `chk-${++nextId}`,
    options: { allowPrivateTargets: options.allowPrivate ?? false },
  });

  async function call(method: string, path: string, opts: CallOptions = {}) {
    const who = opts.as === undefined ? "alice" : opts.as;
    const claims = typeof who === "string" ? CLAIMS[who] : who;
    const body = opts.body === undefined ? null : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    const res = await api({
      httpMethod: method,
      path,
      queryStringParameters: opts.query ?? null,
      body,
      requestContext: { requestId: "test-request", authorizer: claims ? { claims } : null },
    });
    // "any" keeps test assertions short; the shapes are checked by the assertions themselves.
    const parsed: any = res.body ? JSON.parse(res.body) : null;
    return { status: res.statusCode, headers: res.headers, raw: res.body, body: parsed };
  }

  /** One timer tick: dispatcher + worker, exactly like Phase 1. */
  async function runScheduler() {
    await dispatch(clock.now, { store, queue });
    return processAvailableJobs({ store, queue, notifier, now: () => clock.now, runOptions: { allowPrivate: true } });
  }

  function advanceMinutes(minutes: number) {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
  }

  return { api, store, queue, notifier, clock, call, runScheduler, advanceMinutes };
}
