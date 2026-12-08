// Worker idempotency: SQS may deliver the same job twice, and a Lambda can crash between any
// two steps. These tests prove: one result, the run counted once, the alert sent at most once,
// and a failed alert send is retried (not lost).
import { test, expect } from "@playwright/test";
import { InMemoryNotifier, type Alert } from "../src/core/notifier.js";
import { InMemoryQueue } from "../src/core/queue.js";
import { InMemoryStore } from "../src/core/store.js";
import type { Job } from "../src/core/types.js";
import { alertDedupeKey, processAvailableJobs, processJob } from "../src/core/worker.js";
import { startFixtureServer, type FixtureServer } from "../src/dev/fixture-server.js";
import { makeCheck, makeUser } from "./helpers.js";

let server: FixtureServer;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => server.close());

const NOW = new Date("2026-11-25T10:02:00.000Z");
const JOB: Job = { checkId: "check-1", userId: "alice", correlationId: "corr-1", dispatchId: "disp-1", slot: "2026-11-25T10:00:00.000Z" };
const DAY = { from: new Date("2026-11-25T00:00:00Z"), to: new Date("2026-11-26T00:00:00Z") };

/** Notifier that fails the first `failures` sends. */
class FlakyNotifier extends InMemoryNotifier {
  constructor(private failures: number) {
    super();
  }
  override async publish(alert: Alert) {
    if (this.failures-- > 0) throw new Error("SNS unavailable");
    return super.publish(alert);
  }
}

/** Store whose method `name` throws once (a "crash" at that step). */
function crashOnce<K extends keyof InMemoryStore>(store: InMemoryStore, name: K) {
  const original = (store[name] as (...args: unknown[]) => Promise<unknown>).bind(store);
  let crashed = false;
  (store as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
    if (!crashed) {
      crashed = true;
      throw new Error(`crash in ${String(name)}`);
    }
    return original(...args);
  };
}

async function setup(path = "/error", options: { notifier?: InMemoryNotifier } = {}) {
  let clock = 0;
  const store = new InMemoryStore({ now: () => NOW });
  const queue = new InMemoryQueue({ visibilityTimeoutMs: 1000, now: () => clock });
  const notifier = options.notifier ?? new InMemoryNotifier();
  await store.putUser(makeUser());
  await store.putCheck(makeCheck({ url: server.baseUrl + path }));
  await queue.sendBatch([JOB]);
  const deps = { store, queue, notifier, now: () => NOW, runOptions: { allowPrivate: true } };
  return { store, queue, notifier, deps, advance: (ms = 1000) => (clock += ms) };
}

/** Receive and process until the queue is empty, moving the clock past each visibility timeout. */
async function drainWithRetries(t: Awaited<ReturnType<typeof setup>>) {
  const outcomes = [];
  for (let i = 0; i < 6 && (await t.queue.depth()) > 0; i++) {
    outcomes.push(...(await processAvailableJobs(t.deps)));
    t.advance();
  }
  return outcomes;
}

async function totals(t: Awaited<ReturnType<typeof setup>>) {
  return {
    results: (await t.store.listResults("alice", "check-1", DAY.from, DAY.to)).length,
    usage: await t.store.getUsage("alice", "2026-11"),
    alerts: t.notifier.sent.length,
  };
}

test.describe("worker: the same job delivered twice", () => {
  test("at the same moment: one result, one run, one alert", async () => {
    const t = await setup();
    await t.queue.sendBatch([JOB]);
    const messages = await t.queue.receive();
    expect(messages).toHaveLength(2);
    const outcomes = await Promise.all(messages.map((m) => processJob(m, t.deps)));

    expect(outcomes.map((o) => o.status).sort()).toEqual(["failed", "skipped"]);
    expect(await totals(t)).toMatchObject({ results: 1, usage: { runs: 1, alerts: 1 }, alerts: 1 });
  });

  test("passing check delivered twice: one result, one run, no alert", async () => {
    const t = await setup("/ok");
    await t.queue.sendBatch([JOB]);
    await processAvailableJobs(t.deps);
    expect(await totals(t)).toMatchObject({ results: 1, usage: { runs: 1, alerts: 0 }, alerts: 0 });
  });
});

test.describe("worker: crash between steps, then SQS retries", () => {
  test("alert send fails once: the job is retried and the alert is sent exactly once", async () => {
    const t = await setup("/error", { notifier: new FlakyNotifier(1) });
    const outcomes = await drainWithRetries(t);

    expect(outcomes.map((o) => o.status)).toEqual(["error", "skipped"]);
    expect(await totals(t)).toMatchObject({ results: 1, usage: { runs: 1, alerts: 1 }, alerts: 1 });
  });

  test("crash after saving the result, before the alert: the retry sends the alert, run counted once", async () => {
    const t = await setup();
    crashOnce(t.store, "claimAlert");
    const outcomes = await drainWithRetries(t);

    expect(outcomes.map((o) => o.status)).toEqual(["error", "skipped"]);
    expect(await totals(t)).toMatchObject({ results: 1, usage: { runs: 1, alerts: 1 }, alerts: 1 });
  });

  test("crash after the alert, before deleting the job: the retry does NOT alert again", async () => {
    const t = await setup();
    const realDelete = t.queue.delete.bind(t.queue);
    let failDelete = true;
    t.queue.delete = async (handle: string) => {
      if (failDelete) {
        failDelete = false;
        throw new Error("crash before delete");
      }
      return realDelete(handle);
    };
    const outcomes = await drainWithRetries(t);

    expect(outcomes.map((o) => o.status)).toEqual(["error", "skipped"]);
    expect(await totals(t)).toMatchObject({ results: 1, usage: { runs: 1, alerts: 1 }, alerts: 1 });
  });

  test("crash while counting the run: never counted twice (it may be counted zero times)", async () => {
    const t = await setup("/ok");
    crashOnce(t.store, "incrementUsage");
    await drainWithRetries(t);
    const { results, usage } = await totals(t);
    expect(results).toBe(1);
    expect(usage.runs).toBe(0); // the documented trade-off: under-count rather than double-count
  });
});

test.describe("worker: dead-letter jobs are system failures, not check failures", () => {
  test("a job that errors 3 times goes to the DLQ with no result, no failure and no alert", async () => {
    const t = await setup("/error");
    t.store.getCheck = async () => {
      throw new Error("DynamoDB unavailable");
    };
    const outcomes = await drainWithRetries(t);

    expect(outcomes.map((o) => o.status)).toEqual(["error", "error", "error"]);
    expect(await t.queue.deadLetterCount()).toBe(1);
    expect(await totals(t)).toMatchObject({ results: 0, usage: { runs: 0, alerts: 0 }, alerts: 0 });
  });

  test("an alert service that is down for good: the result is kept, the alert is released, then DLQ", async () => {
    const t = await setup("/error", { notifier: new FlakyNotifier(99) });
    await drainWithRetries(t);
    expect(await t.queue.deadLetterCount()).toBe(1);
    expect(await totals(t)).toMatchObject({ results: 1, usage: { runs: 1, alerts: 0 }, alerts: 0 });
    // The claim was released, so a later manual redrive of the DLQ message could still alert.
    expect(await t.store.claimAlert("alice", "check-1", JOB.slot)).toBe(true);
  });
});

test.describe("worker: alert content and dedupe key", () => {
  test("the dedupe key is user#check#slot; the email has the correlation ID and request ID", async () => {
    const t = await setup();
    await processAvailableJobs({ ...t.deps, requestId: "lambda-req-7" });
    const alert = t.notifier.sent[0]!;
    expect(alert.dedupeKey).toBe("alice#check-1#2026-11-25T10:00:00.000Z");
    expect(alert.dedupeKey).toBe(alertDedupeKey(JOB));
    expect(alert.message).toContain("Correlation ID: corr-1");
    expect(alert.message).toContain("Request ID: lambda-req-7");
  });

  test("a failure in the NEXT slot is a new run and gets its own alert", async () => {
    const t = await setup();
    await t.queue.sendBatch([{ ...JOB, correlationId: "corr-2", slot: "2026-11-25T10:05:00.000Z" }]);
    await processAvailableJobs(t.deps);
    expect(t.notifier.sent.map((a) => a.correlationId)).toEqual(["corr-1", "corr-2"]);
  });
});
