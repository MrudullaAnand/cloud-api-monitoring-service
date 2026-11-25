import { test, expect } from "@playwright/test";
import { createLogger } from "../src/core/logger.js";
import { InMemoryNotifier } from "../src/core/notifier.js";

test.describe("logger", () => {
  test("writes one JSON object per line with level, message and fields", () => {
    const lines: string[] = [];
    createLogger({ service: "test" }, (l) => lines.push(l)).info("hello", { checkId: "c1" });
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({ level: "info", msg: "hello", service: "test", checkId: "c1" });
    expect(typeof entry.time).toBe("string");
  });

  test("child logger adds the correlation ID to every line", () => {
    const lines: string[] = [];
    const log = createLogger({}, (l) => lines.push(l)).child({ correlationId: "corr-42" });
    log.info("one");
    log.warn("two");
    expect(lines.map((l) => JSON.parse(l).correlationId)).toEqual(["corr-42", "corr-42"]);
  });

  test("errors are logged with their message instead of {}", () => {
    const lines: string[] = [];
    createLogger({}, (l) => lines.push(l)).error("boom", { error: new Error("disk full") });
    expect(JSON.parse(lines[0]!).error).toEqual({ name: "Error", message: "disk full" });
  });
});

test.describe("notifier", () => {
  test("in-memory notifier records published alerts", async () => {
    const notifier = new InMemoryNotifier();
    await notifier.publish({
      to: "a@example.com", userId: "alice", checkId: "c1", checkName: "Homepage",
      correlationId: "corr-1", subject: "s", message: "m",
    });
    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]!.correlationId).toBe("corr-1");
  });
});
