import { test, expect } from "@playwright/test";
import { InMemoryNotifier } from "../src/core/notifier.js";
import { InMemoryQueue } from "../src/core/queue.js";
import { InMemoryStore } from "../src/core/store.js";
import type { Job, Result } from "../src/core/types.js";
import { processAvailableJobs, processJob } from "../src/core/worker.js";
import { startFixtureServer, type FixtureServer } from "../src/dev/fixture-server.js";
import { makeCheck, makeUser } from "./helpers.js";

let server: FixtureServer;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => {
  await server.close();
});

const NOW = new Date("2026-11-25T10:02:00.000Z");
const JOB: Job = { checkId: "check-1", userId: "alice", correlationId: "corr-123", slot: "2026-11-25T10:00:00.000Z" };
const DAY = { from: new Date("2026-11-25T00:00:00Z"), to: new Date("2026-11-26T00:00:00Z") };

async function setup(path: string, store = new InMemoryStore({ now: () => NOW })) {
  let clock = 0;
  const queue = new InMemoryQueue({ visibilityTimeoutMs: 1000, now: () => clock });
  const notifier = new InMemoryNotifier();
  await store.putUser(makeUser());
  await store.putCheck(makeCheck({ url: server.baseUrl + path }));
  await queue.sendBatch([JOB]);
  const deps = { store, queue, notifier, now: () => NOW, runOptions: { allowPrivate: true } };
  return { store, queue, notifier, deps, advanceClock: (ms: number) => (clock += ms) };
}

test.describe("worker: passing check", () => {
  test("saves the result with correlation ID and 30-day expiry", async () => {
    const { store, queue, deps } = await setup("/ok");
    const [message] = await queue.receive();
    const outcome = await processJob(message!, deps);

    expect(outcome.status).toBe("passed");
    const results = await store.listResults("alice", "check-1", DAY.from, DAY.to);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      passed: true, statusCode: 200, reason: null, correlationId: "corr-123",
      timestamp: NOW.toISOString(), expiresAt: Date.parse("2026-12-25T10:02:00.000Z") / 1000,
    });
  });

  test("counts one run, no alert, and deletes the job", async () => {
    const { store, queue, notifier, deps, advanceClock } = await setup("/ok");
    await processJob((await queue.receive())[0]!, deps);
    expect(await store.getUsage("alice", "2026-11")).toMatchObject({ runs: 1, alerts: 0 });
    expect(notifier.sent).toHaveLength(0);
    advanceClock(5000);
    expect(await queue.depth()).toBe(0);
  });
});

test.describe("worker: failing check", () => {
  test("sends one alert naming owner, check and correlation ID, and counts it", async () => {
    const { store, queue, notifier, deps } = await setup("/error");
    const outcome = await processJob((await queue.receive())[0]!, deps);

    expect(outcome.status).toBe("failed");
    expect(notifier.sent).toHaveLength(1);
    const alert = notifier.sent[0]!;
    expect(alert).toMatchObject({ to: "alice@example.com", userId: "alice", checkName: "Homepage", correlationId: "corr-123" });
    expect(alert.message).toContain("alice@example.com");
    expect(alert.message).toContain('"Homepage"');
    expect(alert.message).toContain("Correlation ID: corr-123");
    expect(alert.message).toContain("Expected status 200 but got 500");
    expect(await store.getUsage("alice", "2026-11")).toMatchObject({ runs: 1, alerts: 1 });
    expect(await queue.depth()).toBe(0); // a failed CHECK is still a successful JOB
  });
});

test.describe("worker: retries and dead-letter", () => {
  class BrokenStore extends InMemoryStore {
    override async putResult(_result: Result): Promise<void> {
      throw new Error("database unavailable");
    }
  }

  test("a job that keeps erroring is retried, then dead-lettered after 3 receives", async () => {
    const { queue, notifier, deps, advanceClock } = await setup("/ok", new BrokenStore({ now: () => NOW }));

    for (let attempt = 1; attempt <= 3; attempt++) {
      const [message] = await queue.receive();
      expect(message!.receiveCount).toBe(attempt);
      const outcome = await processJob(message!, deps);
      expect(outcome).toEqual({ status: "error", error: "database unavailable" });
      advanceClock(1000); // visibility timeout passes, job becomes visible again
    }

    expect(await queue.receive()).toHaveLength(0);
    expect(queue.listDeadLetters()).toEqual([JOB]);
    expect(notifier.sent).toHaveLength(0);
  });
});

test.describe("worker: duplicate delivery of the same job", () => {
  test("a retried job leaves exactly one result, one run and one alert", async () => {
    const { store, queue, notifier, deps } = await setup("/error"); // failing check, so an alert is sent
    await queue.sendBatch([JOB]); // SQS delivered the same job twice

    const outcomes = await processAvailableJobs(deps);

    expect(outcomes.map((o) => o.status)).toEqual(["failed", "skipped"]);
    expect(await store.listResults("alice", "check-1", DAY.from, DAY.to)).toHaveLength(1);
    expect(await store.getUsage("alice", "2026-11")).toMatchObject({ runs: 1, alerts: 1 });
    expect(notifier.sent).toHaveLength(1);
    expect(await queue.depth()).toBe(0);
  });

  test("the saved result carries the job's slot", async () => {
    const { store, deps } = await setup("/ok");
    await processAvailableJobs(deps);
    expect((await store.getResult("alice", "check-1", JOB.slot))!.correlationId).toBe("corr-123");
  });
});

test.describe("worker: jobs that no longer make sense", () => {
  test("a job for a deleted check is skipped and removed (not retried)", async () => {
    const { store, queue, deps, advanceClock } = await setup("/ok");
    await store.deleteCheck("alice", "check-1");
    const outcome = await processJob((await queue.receive())[0]!, deps);
    expect(outcome).toEqual({ status: "skipped", reason: "check was deleted after it was queued" });
    advanceClock(5000);
    expect(await queue.depth()).toBe(0);
  });

  test("processAvailableJobs drains the queue", async () => {
    const { queue, deps } = await setup("/ok");
    await queue.sendBatch([{ ...JOB, correlationId: "corr-2", slot: "2026-11-25T10:05:00.000Z" }]);
    const outcomes = await processAvailableJobs(deps);
    expect(outcomes.map((o) => o.status)).toEqual(["passed", "passed"]);
  });
});
