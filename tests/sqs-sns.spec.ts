// SqsQueue and SnsNotifier with a FAKE AWS client: it records every command and returns canned
// answers. These tests prove we send the right requests and read the answers correctly.
// Real SQS/SNS behaviour is only checked after deployment (scripts/smoke-phase4.ts).
import { test, expect } from "@playwright/test";
import type { SNSClient } from "@aws-sdk/client-sns";
import type { SQSClient } from "@aws-sdk/client-sqs";
import { emailSubject, SnsNotifier, snsNotifierFromEnv } from "../src/aws/sns-notifier.js";
import { parseJobMessage, SqsQueue, sqsQueueFromEnv } from "../src/aws/sqs-queue.js";
import type { Job } from "../src/core/types.js";

const QUEUE = "https://sqs.eu-north-1.amazonaws.com/123456789012/jobs";
const DLQ = "https://sqs.eu-north-1.amazonaws.com/123456789012/jobs-dlq";

interface Sent {
  name: string;
  input: Record<string, any>;
}

/** A stand-in for SQSClient/SNSClient: answer(name, input) decides the response. */
function fakeClient(answer: (name: string, input: Record<string, any>) => unknown = () => ({})) {
  const sent: Sent[] = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return answer(command.constructor.name, command.input);
    },
  };
  return { sent, sqs: client as unknown as SQSClient, sns: client as unknown as SNSClient };
}

const job = (n: number): Job => ({ checkId: `c${n}`, userId: "alice", correlationId: `corr-${n}`, dispatchId: "d1", slot: "2026-11-25T10:00:00.000Z" });

test.describe("SqsQueue", () => {
  test("sendBatch sends one SendMessageBatch with each job as JSON", async () => {
    const fake = fakeClient(() => ({ Successful: [], Failed: [] }));
    await new SqsQueue({ client: fake.sqs, queueUrl: QUEUE, deadLetterQueueUrl: DLQ }).sendBatch([job(1), job(2)]);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.name).toBe("SendMessageBatchCommand");
    expect(fake.sent[0]!.input["QueueUrl"]).toBe(QUEUE);
    expect(fake.sent[0]!.input["Entries"].map((e: any) => JSON.parse(e.MessageBody))).toEqual([job(1), job(2)]);
    expect(fake.sent[0]!.input["Entries"].map((e: any) => e.Id)).toEqual(["0", "1"]);
  });

  test("sendBatch: nothing to send means no call; more than 10 is refused", async () => {
    const fake = fakeClient();
    const queue = new SqsQueue({ client: fake.sqs, queueUrl: QUEUE, deadLetterQueueUrl: DLQ });
    await queue.sendBatch([]);
    expect(fake.sent).toHaveLength(0);
    await expect(queue.sendBatch(Array.from({ length: 11 }, (_, i) => job(i)))).rejects.toThrow(/at most 10/);
  });

  test("sendBatch throws when SQS rejects part of the batch (so the dispatcher does not move nextRunAt)", async () => {
    const fake = fakeClient(() => ({ Successful: [{ Id: "0" }], Failed: [{ Id: "1", Code: "InternalError", SenderFault: false }] }));
    const queue = new SqsQueue({ client: fake.sqs, queueUrl: QUEUE, deadLetterQueueUrl: DLQ });
    await expect(queue.sendBatch([job(1), job(2)])).rejects.toThrow("SQS rejected 1 of 2 jobs: InternalError");
  });

  test("depth adds waiting, in-flight and delayed messages of the main queue", async () => {
    const fake = fakeClient(() => ({
      Attributes: { ApproximateNumberOfMessages: "3", ApproximateNumberOfMessagesNotVisible: "2", ApproximateNumberOfMessagesDelayed: "1" },
    }));
    expect(await new SqsQueue({ client: fake.sqs, queueUrl: QUEUE, deadLetterQueueUrl: DLQ }).depth()).toBe(6);
    expect(fake.sent[0]).toMatchObject({ name: "GetQueueAttributesCommand", input: { QueueUrl: QUEUE } });
  });

  test("deadLetterCount reads the DEAD-LETTER queue", async () => {
    const fake = fakeClient(() => ({ Attributes: { ApproximateNumberOfMessages: "4" } }));
    expect(await new SqsQueue({ client: fake.sqs, queueUrl: QUEUE, deadLetterQueueUrl: DLQ }).deadLetterCount()).toBe(4);
    expect(fake.sent[0]!.input["QueueUrl"]).toBe(DLQ);
  });

  test("receive parses jobs and the receive count; delete sends the receipt handle", async () => {
    const fake = fakeClient((name) =>
      name === "ReceiveMessageCommand"
        ? { Messages: [{ ReceiptHandle: "rh-1", Body: JSON.stringify(job(1)), Attributes: { ApproximateReceiveCount: "2" } }] }
        : {},
    );
    const queue = new SqsQueue({ client: fake.sqs, queueUrl: QUEUE, deadLetterQueueUrl: DLQ });
    expect(await queue.receive()).toEqual([{ receiptHandle: "rh-1", job: job(1), receiveCount: 2 }]);
    await queue.delete("rh-1");
    expect(fake.sent[1]).toEqual({ name: "DeleteMessageCommand", input: { QueueUrl: QUEUE, ReceiptHandle: "rh-1" } });
  });

  test("parseJobMessage rejects broken JSON and wrong shapes", () => {
    expect(() => parseJobMessage("not json")).toThrow("not valid JSON");
    expect(() => parseJobMessage(JSON.stringify({ checkId: "c1" }))).toThrow();
    expect(parseJobMessage(JSON.stringify(job(1)))).toEqual(job(1));
  });

  test("sqsQueueFromEnv needs both queue URLs", () => {
    expect(() => sqsQueueFromEnv({ QUEUE_URL: QUEUE })).toThrow();
    expect(sqsQueueFromEnv({ QUEUE_URL: QUEUE, DEAD_LETTER_QUEUE_URL: DLQ })).toBeInstanceOf(SqsQueue);
  });
});

test.describe("SnsNotifier", () => {
  const alert = {
    to: "alice@example.com",
    userId: "alice",
    checkId: "c1",
    checkName: "Homepage",
    correlationId: "corr-9",
    subject: "[api-monitor] Check failed: Homepage",
    message: "Your check \"Homepage\" FAILED.\nCorrelation ID: corr-9",
  };

  test("publishes subject, message and routing attributes to the topic", async () => {
    const fake = fakeClient();
    await new SnsNotifier({ client: fake.sns, topicArn: "arn:aws:sns:eu-north-1:123456789012:alerts" }).publish(alert);
    expect(fake.sent).toEqual([
      {
        name: "PublishCommand",
        input: {
          TopicArn: "arn:aws:sns:eu-north-1:123456789012:alerts",
          Subject: "[api-monitor] Check failed: Homepage",
          Message: alert.message,
          MessageAttributes: {
            userId: { DataType: "String", StringValue: "alice" },
            checkId: { DataType: "String", StringValue: "c1" },
            correlationId: { DataType: "String", StringValue: "corr-9" },
          },
        },
      },
    ]);
  });

  test("an SNS error is thrown to the worker (which then releases the alert claim and retries)", async () => {
    const fake = fakeClient(() => {
      throw new Error("Throttling");
    });
    await expect(new SnsNotifier({ client: fake.sns, topicArn: "arn:x" }).publish(alert)).rejects.toThrow("Throttling");
  });

  test("email subjects are made SNS-safe: ASCII only, one line, under 100 characters", () => {
    expect(emailSubject("Check failed: Café ☕")).toBe("Check failed: Caf? ?");
    expect(emailSubject("a\nb")).toBe("a?b");
    const long = emailSubject("x".repeat(150));
    expect(long).toHaveLength(99);
    expect(long.endsWith("...")).toBe(true);
    expect(emailSubject("☕")).toBe("?");
  });

  test("snsNotifierFromEnv needs a topic ARN", () => {
    expect(() => snsNotifierFromEnv({})).toThrow();
    expect(snsNotifierFromEnv({ ALERT_TOPIC_ARN: "arn:aws:sns:eu-north-1:1:t" })).toBeInstanceOf(SnsNotifier);
  });
});
