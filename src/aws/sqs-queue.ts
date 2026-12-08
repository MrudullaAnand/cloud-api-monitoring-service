// The Amazon SQS version of the Queue interface (same methods as InMemoryQueue).
//
// In AWS the runner Lambda does NOT call receive()/delete() itself: the "event source mapping"
// (a poller run by the Lambda service) receives messages, calls the runner, and deletes the ones
// that succeeded. The dispatcher uses sendBatch(); the API uses depth() and deadLetterCount().
// receive()/delete() are implemented anyway so the class is a complete Queue.
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  SQSClient,
  type QueueAttributeName,
} from "@aws-sdk/client-sqs";
import { z } from "zod";
import { MAX_BATCH_SIZE, type Queue, type QueueMessage } from "../core/queue.js";
import { JobSchema, type Job } from "../core/types.js";

/** Anything with the SDK's send() method: the real SQSClient, or a fake in tests. */
export type SqsSender = Pick<SQSClient, "send">;

export class SqsQueue implements Queue {
  private client: SqsSender;
  private queueUrl: string;
  private deadLetterQueueUrl: string;

  constructor(options: { client?: SqsSender; queueUrl: string; deadLetterQueueUrl: string }) {
    this.client = options.client ?? new SQSClient({});
    this.queueUrl = options.queueUrl;
    this.deadLetterQueueUrl = options.deadLetterQueueUrl;
  }

  async sendBatch(jobs: Job[]) {
    if (jobs.length === 0) return;
    if (jobs.length > MAX_BATCH_SIZE) throw new Error(`sendBatch accepts at most ${MAX_BATCH_SIZE} jobs, got ${jobs.length}`);
    const response = await this.client.send(
      new SendMessageBatchCommand({
        QueueUrl: this.queueUrl,
        Entries: jobs.map((job, i) => ({ Id: String(i), MessageBody: JSON.stringify(job) })),
      }),
    );
    // A batch call can succeed for some messages and fail for others; treat any failure as an error.
    const failed = response.Failed ?? [];
    if (failed.length > 0) {
      throw new Error(`SQS rejected ${failed.length} of ${jobs.length} jobs: ${failed.map((f) => f.Code).join(", ")}`);
    }
  }

  async receive(maxMessages = MAX_BATCH_SIZE): Promise<QueueMessage[]> {
    const response = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.queueUrl,
        MaxNumberOfMessages: Math.min(maxMessages, MAX_BATCH_SIZE),
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
      }),
    );
    return (response.Messages ?? []).map((message) => ({
      receiptHandle: message.ReceiptHandle ?? "",
      job: parseJobMessage(message.Body ?? ""),
      receiveCount: Number(message.Attributes?.ApproximateReceiveCount ?? 1),
    }));
  }

  async delete(receiptHandle: string) {
    await this.client.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receiptHandle }));
  }

  /** Waiting + being worked on + delayed. SQS numbers are "approximate" (they lag by seconds). */
  async depth() {
    return this.count(this.queueUrl, [
      "ApproximateNumberOfMessages",
      "ApproximateNumberOfMessagesNotVisible",
      "ApproximateNumberOfMessagesDelayed",
    ]);
  }

  async deadLetterCount() {
    return this.count(this.deadLetterQueueUrl, ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"]);
  }

  private async count(queueUrl: string, names: QueueAttributeName[]) {
    const { Attributes = {} } = await this.client.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: names }));
    return names.reduce((sum, name) => sum + Number(Attributes[name] ?? 0), 0);
  }
}

/** A queue message body -> a validated Job. A broken body throws (the message then ends up in the DLQ). */
export function parseJobMessage(body: string): Job {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new Error("Job message is not valid JSON");
  }
  return JobSchema.parse(raw);
}

/** Queue URLs come from environment variables set by Terraform. */
export function sqsQueueFromEnv(env: Record<string, string | undefined>, client?: SqsSender): SqsQueue {
  const parsed = z.object({ QUEUE_URL: z.url(), DEAD_LETTER_QUEUE_URL: z.url() }).parse(env);
  return new SqsQueue({ client, queueUrl: parsed.QUEUE_URL, deadLetterQueueUrl: parsed.DEAD_LETTER_QUEUE_URL });
}
