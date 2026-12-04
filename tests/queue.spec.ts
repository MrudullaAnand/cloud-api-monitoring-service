import { test, expect } from "@playwright/test";
import { InMemoryQueue } from "../src/core/queue.js";
import type { Job } from "../src/core/types.js";

function makeJob(n: number): Job {
  return { checkId: `c${n}`, userId: "alice", correlationId: `corr-${n}`, slot: "2026-11-25T10:00:00.000Z" };
}

test.describe("queue", () => {
  test("sendBatch rejects more than 10 jobs", async () => {
    const queue = new InMemoryQueue();
    const eleven = Array.from({ length: 11 }, (_, i) => makeJob(i));
    await expect(queue.sendBatch(eleven)).rejects.toThrow(/at most 10/);
  });

  test("receive returns at most 10 messages per call", async () => {
    const queue = new InMemoryQueue();
    await queue.sendBatch(Array.from({ length: 10 }, (_, i) => makeJob(i)));
    await queue.sendBatch(Array.from({ length: 5 }, (_, i) => makeJob(10 + i)));
    expect(await queue.receive(50)).toHaveLength(10);
    expect(await queue.receive()).toHaveLength(5);
  });

  test("a received message is hidden until its visibility timeout ends", async () => {
    let now = 0;
    const queue = new InMemoryQueue({ visibilityTimeoutMs: 1000, now: () => now });
    await queue.sendBatch([makeJob(1)]);
    expect(await queue.receive()).toHaveLength(1);
    expect(await queue.receive()).toHaveLength(0); // still hidden
    now = 1000;
    const again = await queue.receive();
    expect(again).toHaveLength(1);
    expect(again[0]!.receiveCount).toBe(2);
  });

  test("delete removes the message for good", async () => {
    let now = 0;
    const queue = new InMemoryQueue({ visibilityTimeoutMs: 1000, now: () => now });
    await queue.sendBatch([makeJob(1)]);
    const [message] = await queue.receive();
    await queue.delete(message!.receiptHandle);
    now = 5000;
    expect(await queue.receive()).toHaveLength(0);
    expect(await queue.depth()).toBe(0);
  });

  test("a message received more than 3 times goes to the dead-letter list", async () => {
    let now = 0;
    const queue = new InMemoryQueue({ visibilityTimeoutMs: 1000, maxReceiveCount: 3, now: () => now });
    await queue.sendBatch([makeJob(1)]);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await queue.receive()).toHaveLength(1); // received but never deleted
      now += 1000;
    }
    expect(await queue.receive()).toHaveLength(0); // 4th time: moved instead of delivered
    expect(queue.listDeadLetters()).toEqual([makeJob(1)]);
    expect(await queue.deadLetterCount()).toBe(1);
    expect(await queue.depth()).toBe(0);
  });
});
