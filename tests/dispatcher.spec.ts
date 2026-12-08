import { test, expect } from "@playwright/test";
import { dispatch, nextRunAfter, slotFor } from "../src/core/dispatcher.js";
import { createLogger } from "../src/core/logger.js";
import { InMemoryQueue } from "../src/core/queue.js";
import { InMemoryStore } from "../src/core/store.js";
import type { Job } from "../src/core/types.js";
import { makeCheck, makeUser } from "./helpers.js";

const NOW = new Date("2026-11-25T10:02:00.000Z"); // falls in the 10:00 slot

/** A queue that also remembers the size of every sendBatch call. */
class RecordingQueue extends InMemoryQueue {
  batchSizes: number[] = [];
  override async sendBatch(jobs: Job[]) {
    this.batchSizes.push(jobs.length);
    return super.sendBatch(jobs);
  }
}

async function setup() {
  const store = new InMemoryStore();
  const queue = new RecordingQueue();
  await store.putUser(makeUser({ userId: "alice" }));
  return { store, queue, deps: { store, queue } };
}

test.describe("dispatcher: time slots", () => {
  test("slotFor rounds down to the 5-minute slot", () => {
    expect(slotFor(new Date("2026-11-25T10:07:31.123Z"))).toBe("2026-11-25T10:05:00.000Z");
    expect(slotFor(new Date("2026-11-25T10:05:00.000Z"))).toBe("2026-11-25T10:05:00.000Z");
  });

  test("nextRunAfter adds the interval to the slot start", () => {
    expect(nextRunAfter("2026-11-25T10:00:00.000Z", 15)).toBe("2026-11-25T10:15:00.000Z");
  });
});

test.describe("dispatcher: which checks are queued", () => {
  test("queues only checks that are due", async () => {
    const { store, queue, deps } = await setup();
    await store.putCheck(makeCheck({ id: "due", nextRunAt: "2026-11-25T10:00:00.000Z" }));
    await store.putCheck(makeCheck({ id: "exactly-now", nextRunAt: NOW.toISOString() }));
    await store.putCheck(makeCheck({ id: "future", nextRunAt: "2026-11-25T10:05:00.000Z" }));

    const summary = await dispatch(NOW, deps);
    expect(summary.queued.map((j) => j.checkId).sort()).toEqual(["due", "exactly-now"]);
    expect(await queue.depth()).toBe(2);
  });

  test("skips paused checks", async () => {
    const { store, deps } = await setup();
    await store.putCheck(makeCheck({ id: "p", paused: true }));
    const summary = await dispatch(NOW, deps);
    expect(summary.queued).toHaveLength(0);
    expect(summary.skipped).toEqual([{ checkId: "p", userId: "alice", reason: "paused" }]);
  });

  test("skips checks whose owner is disabled or missing", async () => {
    const { store, deps } = await setup();
    await store.putUser(makeUser({ userId: "bob", disabled: true }));
    await store.putCheck(makeCheck({ id: "b1", userId: "bob" }));
    await store.putCheck(makeCheck({ id: "g1", userId: "ghost" }));
    const summary = await dispatch(NOW, deps);
    expect(summary.queued).toHaveLength(0);
    expect(summary.skipped.map((s) => s.reason).sort()).toEqual(["owner-disabled", "owner-missing"]);
  });

  test("skips checks whose owner is over the monthly run limit", async () => {
    const { store, deps } = await setup();
    await store.putUser(makeUser({ userId: "alice", limits: { maxRunsPerMonth: 5 } }));
    await store.incrementUsage("alice", "2026-11", "runs", 5);
    await store.putCheck(makeCheck());
    const summary = await dispatch(NOW, deps);
    expect(summary.skipped).toEqual([{ checkId: "check-1", userId: "alice", reason: "over-run-limit" }]);
  });

  test("runs planned in the same dispatch count toward the limit", async () => {
    const { store, deps } = await setup();
    await store.putUser(makeUser({ userId: "alice", limits: { maxRunsPerMonth: 2 } }));
    for (const id of ["a", "b", "c"]) await store.putCheck(makeCheck({ id }));
    const summary = await dispatch(NOW, deps);
    expect(summary.queued).toHaveLength(2);
    expect(summary.skipped.map((s) => s.reason)).toEqual(["over-run-limit"]);
  });
});

test.describe("dispatcher: jobs and scheduling", () => {
  test("each job gets its own correlation ID and the slot", async () => {
    const { store, deps } = await setup();
    await store.putCheck(makeCheck({ id: "a" }));
    await store.putCheck(makeCheck({ id: "b" }));
    const summary = await dispatch(NOW, deps);
    const ids = summary.queued.map((j) => j.correlationId);
    expect(new Set(ids).size).toBe(2);
    expect(summary.queued.every((j) => j.slot === "2026-11-25T10:00:00.000Z")).toBe(true);
  });

  test("moves nextRunAt forward by the check's interval", async () => {
    const { store, deps } = await setup();
    await store.putCheck(makeCheck({ id: "ten", intervalMinutes: 10 }));
    await dispatch(NOW, deps);
    expect((await store.getCheck("alice", "ten"))!.nextRunAt).toBe("2026-11-25T10:10:00.000Z");
  });

  test("a second dispatch in the same slot does not queue the check again", async () => {
    const { store, queue, deps } = await setup();
    await store.putCheck(makeCheck());
    await dispatch(NOW, deps);

    // Simulate a crash before nextRunAt was saved: the check looks due again in the same slot.
    await store.putCheck(makeCheck({ nextRunAt: "2026-11-25T10:00:00.000Z" }));
    const second = await dispatch(new Date("2026-11-25T10:04:00.000Z"), deps);

    expect(second.queued).toHaveLength(0);
    expect(second.skipped[0]!.reason).toBe("already-queued-this-slot");
    expect(await queue.depth()).toBe(1);
  });

  test("sends jobs in batches of at most 10", async () => {
    const { store, queue, deps } = await setup();
    await store.putUser(makeUser({ userId: "alice", limits: { maxChecks: 100 } }));
    for (let i = 0; i < 25; i++) await store.putCheck(makeCheck({ id: `c${i}` }));
    const summary = await dispatch(NOW, deps);
    expect(summary.queued).toHaveLength(25);
    expect(queue.batchSizes).toEqual([10, 10, 5]);
  });

  test("records a heartbeat so admins can see the last run", async () => {
    const { store, deps } = await setup();
    await store.putCheck(makeCheck());
    await store.putCheck(makeCheck({ id: "p", paused: true }));
    await dispatch(NOW, deps);
    expect(await store.getHeartbeat("dispatcher")).toEqual({
      name: "dispatcher",
      at: NOW.toISOString(),
      details: { slot: "2026-11-25T10:00:00.000Z", due: 2, queued: 1, skipped: 1 },
    });
  });

  test("nothing due means nothing sent", async () => {
    const { queue, deps } = await setup();
    const summary = await dispatch(NOW, deps);
    expect(summary.queued).toEqual([]);
    expect(queue.batchSizes).toEqual([]);
  });
});

test.describe("dispatcher: Phase 4 additions", () => {
  test("one dispatchId per run, on every job, next to each job's own correlation ID", async () => {
    const { store, deps } = await setup();
    for (const id of ["a", "b", "c"]) await store.putCheck(makeCheck({ id }));
    const summary = await dispatch(NOW, deps);
    expect(new Set(summary.queued.map((j) => j.dispatchId))).toEqual(new Set([summary.dispatchId]));
    expect(new Set(summary.queued.map((j) => j.correlationId)).size).toBe(3);
    expect(summary.queued.map((j) => j.correlationId)).not.toContain(summary.dispatchId);
  });

  test("a check deleted during the run is not re-created when nextRunAt moves", async () => {
    const { store, queue } = await setup();
    await store.putCheck(makeCheck({ id: "gone" }));
    // The user deletes the check right after the dispatcher read the due list.
    const racing = Object.assign(Object.create(store), {
      listDueChecks: async (now: Date) => {
        const due = await store.listDueChecks(now);
        await store.deleteCheck("alice", "gone");
        return due;
      },
    });
    const summary = await dispatch(NOW, { store: racing, queue });
    expect(summary.queued).toHaveLength(1); // already on its way; the worker will skip it
    expect(await store.getCheck("alice", "gone")).toBeUndefined();
  });

  test("every log line of a run carries the dispatchId; job lines also the correlation ID", async () => {
    const { store, queue } = await setup();
    await store.putCheck(makeCheck());
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger({}, (line) => lines.push(JSON.parse(line)));
    const summary = await dispatch(NOW, { store, queue, logger });
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => l["dispatchId"] === summary.dispatchId)).toBe(true);
    expect(lines.find((l) => l["msg"] === "job queued")!["correlationId"]).toBe(summary.queued[0]!.correlationId);
  });
});
