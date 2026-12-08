// The Phase 4 Lambdas: dispatcher, runner (SQS event in, batchItemFailures out) and demo target,
// plus ONE test that follows a correlation ID through every hop:
// dispatcher -> job message -> runner log lines -> result record -> alert email.
import { test, expect } from "@playwright/test";
import type { SNSClient } from "@aws-sdk/client-sns";
import { SnsNotifier } from "../src/aws/sns-notifier.js";
import { createLogger } from "../src/core/logger.js";
import { InMemoryNotifier } from "../src/core/notifier.js";
import { InMemoryQueue } from "../src/core/queue.js";
import { InMemoryStore } from "../src/core/store.js";
import type { Job } from "../src/core/types.js";
import { createDemoTargetHandler, MAX_SLOW_MS, type DemoMode } from "../src/lambda/demo-target.js";
import { createDispatcherHandler } from "../src/lambda/dispatcher.js";
import { createRunnerHandler, type SqsEvent } from "../src/lambda/runner.js";
import { startFixtureServer, type FixtureServer } from "../src/dev/fixture-server.js";
import { makeCheck, makeUser } from "./helpers.js";

let server: FixtureServer;
test.beforeAll(async () => {
  server = await startFixtureServer();
});
test.afterAll(async () => server.close());

const NOW = new Date("2026-11-25T10:02:00.000Z");
const JOB: Job = { checkId: "check-1", userId: "alice", correlationId: "corr-1", dispatchId: "disp-1", slot: "2026-11-25T10:00:00.000Z" };

function sqsEvent(...bodies: string[]): SqsEvent {
  return {
    Records: bodies.map((body, i) => ({ messageId: `msg-${i + 1}`, receiptHandle: `rh-${i + 1}`, body, attributes: { ApproximateReceiveCount: "1" } })),
  };
}

function captureLogs() {
  const lines: Record<string, unknown>[] = [];
  return { lines, logger: createLogger({}, (line) => lines.push(JSON.parse(line))) };
}

async function storeWithCheck(path: string) {
  const store = new InMemoryStore({ now: () => NOW });
  await store.putUser(makeUser());
  await store.putCheck(makeCheck({ url: server.baseUrl + path, nextRunAt: "2026-11-25T10:00:00.000Z" }));
  return store;
}

test.describe("runner handler: SQS event in, batchItemFailures out", () => {
  test("a processed job (passed or failed CHECK) is not a failure: the message is deleted", async () => {
    const store = await storeWithCheck("/error");
    const notifier = new InMemoryNotifier();
    const handler = createRunnerHandler({ store, notifier, logger: captureLogs().logger, now: () => NOW, runOptions: { allowPrivate: true } });
    expect(await handler(sqsEvent(JSON.stringify(JOB)), { awsRequestId: "req-1" })).toEqual({ batchItemFailures: [] });
    expect(notifier.sent).toHaveLength(1);
    expect(notifier.sent[0]!.message).toContain("Request ID: req-1");
  });

  test("a SYSTEM error reports that one message, so SQS retries it", async () => {
    const store = await storeWithCheck("/ok");
    store.getCheck = async () => {
      throw new Error("DynamoDB unavailable");
    };
    const handler = createRunnerHandler({ store, notifier: new InMemoryNotifier(), logger: captureLogs().logger, runOptions: { allowPrivate: true } });
    expect(await handler(sqsEvent(JSON.stringify(JOB)))).toEqual({ batchItemFailures: [{ itemIdentifier: "msg-1" }] });
  });

  test("a broken message is reported as failed (it ends in the DLQ), with no result and no alert", async () => {
    const store = await storeWithCheck("/error");
    const notifier = new InMemoryNotifier();
    const logs = captureLogs();
    const handler = createRunnerHandler({ store, notifier, logger: logs.logger, runOptions: { allowPrivate: true } });
    const response = await handler(sqsEvent("{not json", JSON.stringify({ checkId: "x" })));
    expect(response.batchItemFailures.map((f) => f.itemIdentifier)).toEqual(["msg-1", "msg-2"]);
    expect(notifier.sent).toHaveLength(0);
    expect(logs.lines.filter((l) => l["msg"] === "invalid job message")).toHaveLength(2);
  });

  test("in a batch, only the failing message is reported", async () => {
    const store = await storeWithCheck("/ok");
    const handler = createRunnerHandler({ store, notifier: new InMemoryNotifier(), logger: captureLogs().logger, now: () => NOW, runOptions: { allowPrivate: true } });
    const response = await handler(sqsEvent(JSON.stringify(JOB), "garbage"));
    expect(response).toEqual({ batchItemFailures: [{ itemIdentifier: "msg-2" }] });
  });

  test("the same message delivered twice: one result, one alert", async () => {
    const store = await storeWithCheck("/error");
    const notifier = new InMemoryNotifier();
    const handler = createRunnerHandler({ store, notifier, logger: captureLogs().logger, now: () => NOW, runOptions: { allowPrivate: true } });
    await handler(sqsEvent(JSON.stringify(JOB)));
    await handler(sqsEvent(JSON.stringify(JOB)));
    expect(notifier.sent).toHaveLength(1);
    expect(await store.getUsage("alice", "2026-11")).toMatchObject({ runs: 1, alerts: 1 });
  });
});

test.describe("dispatcher handler", () => {
  test("queues due checks and returns a short summary", async () => {
    const store = await storeWithCheck("/ok");
    const queue = new InMemoryQueue();
    const result = await createDispatcherHandler({ store, queue, now: () => NOW })();
    expect(result).toMatchObject({ slot: "2026-11-25T10:00:00.000Z", queued: 1, skipped: 0 });
    expect(result.dispatchId).toBeTruthy();
    expect(await queue.depth()).toBe(1);
    expect((await store.getHeartbeat("dispatcher"))!.details).toMatchObject({ queued: 1 });
  });
});

test.describe("correlation ID: one ID through every hop", () => {
  test("dispatcher log -> job message -> runner logs -> result -> alert email", async () => {
    const store = await storeWithCheck("/error");
    const queue = new InMemoryQueue();
    const dispatcherLogs = captureLogs();
    const runnerLogs = captureLogs();
    const published: Record<string, any>[] = [];
    const sns = { send: async (command: { input: Record<string, any> }) => void published.push(command.input) } as unknown as SNSClient;

    // 1. dispatcher
    await createDispatcherHandler({ store, queue, logger: dispatcherLogs.logger, now: () => NOW })();
    const [message] = await queue.receive();
    const id = message!.job.correlationId;
    expect(dispatcherLogs.lines.find((l) => l["msg"] === "job queued")!["correlationId"]).toBe(id);

    // 2. the job message (what SQS carries) -> 3. runner
    const runner = createRunnerHandler({
      store,
      notifier: new SnsNotifier({ client: sns, topicArn: "arn:aws:sns:eu-north-1:1:alerts" }),
      logger: runnerLogs.logger,
      now: () => NOW,
      runOptions: { allowPrivate: true },
    });
    await runner({ Records: [{ messageId: "m1", receiptHandle: "rh", body: JSON.stringify(message!.job) }] }, { awsRequestId: "req-9" });

    expect(runnerLogs.lines.length).toBeGreaterThan(2);
    expect(runnerLogs.lines.every((l) => l["correlationId"] === id)).toBe(true); // EVERY runner line
    expect(runnerLogs.lines.every((l) => l["requestId"] === "req-9")).toBe(true);

    // 4. result record
    expect((await store.getResult("alice", "check-1", message!.job.slot))!.correlationId).toBe(id);

    // 5. alert email (SNS publish)
    expect(published).toHaveLength(1);
    expect(published[0]!["Message"]).toContain(`Correlation ID: ${id}`);
    expect(published[0]!["Message"]).toContain("Request ID: req-9");
    expect(published[0]!["MessageAttributes"]["correlationId"]["StringValue"]).toBe(id);
  });
});

test.describe("demo target", () => {
  function demo(mode: DemoMode = "ok", random = 0.5) {
    const slept: number[] = [];
    const handler = createDemoTargetHandler({
      readMode: async () => mode,
      random: () => random,
      sleep: async (ms) => void slept.push(ms),
    });
    const call = async (rawPath: string, query?: Record<string, string>) => {
      const res = await handler({ rawPath, queryStringParameters: query });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
    return { call, slept };
  }

  test("/ok is 200 in ok mode and 500 in failing mode", async () => {
    expect(await demo("ok").call("/ok")).toMatchObject({ status: 200, body: { status: "ok" } });
    expect(await demo("failing").call("/ok")).toMatchObject({ status: 500, body: { status: "failing" } });
  });

  test("/slow waits the asked time, capped at 5000 ms", async () => {
    const d = demo();
    expect(await d.call("/slow", { ms: "1500" })).toMatchObject({ status: 200, body: { sleptMs: 1500 } });
    await d.call("/slow", { ms: "999999" });
    await d.call("/slow", { ms: "-5" });
    await d.call("/slow", { ms: "abc" });
    expect(d.slept).toEqual([1500, MAX_SLOW_MS, 0, 1000]);
  });

  test("/fail is always 500; /flaky fails below the 30% line", async () => {
    expect((await demo("ok").call("/fail")).status).toBe(500);
    expect((await demo("ok", 0.29).call("/flaky")).status).toBe(500);
    expect((await demo("ok", 0.3).call("/flaky")).status).toBe(200);
  });

  test("/status reports the mode; unknown paths are 404; a trailing slash is fine", async () => {
    expect(await demo("failing").call("/status")).toMatchObject({ status: 200, body: { mode: "failing" } });
    expect((await demo().call("/nope")).status).toBe(404);
    expect((await demo().call("/ok/")).status).toBe(200);
  });
});
