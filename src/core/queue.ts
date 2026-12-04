// Job queue. The in-memory version copies how Amazon SQS behaves:
//  - receive() hides a message for a "visibility timeout" instead of removing it;
//  - only delete() removes it, so a crashed worker means the job is retried later;
//  - after maxReceiveCount receives without delete, the message moves to a dead-letter list
//    (in AWS: a separate dead-letter queue) so one broken job cannot retry forever.
import { randomUUID } from "node:crypto";
import type { Job } from "./types.js";

export const MAX_BATCH_SIZE = 10; // SQS allows at most 10 messages per batch call

export interface QueueMessage {
  /** Proof that you received this message; needed to delete it. Changes on every receive. */
  receiptHandle: string;
  job: Job;
  receiveCount: number;
}

export interface Queue {
  sendBatch(jobs: Job[]): Promise<void>;
  receive(maxMessages?: number): Promise<QueueMessage[]>;
  delete(receiptHandle: string): Promise<void>;
  /** Messages waiting or being worked on. SQS: ApproximateNumberOfMessages + ...NotVisible. */
  depth(): Promise<number>;
  /** Messages parked in the dead-letter queue. */
  deadLetterCount(): Promise<number>;
}

interface StoredMessage {
  job: Job;
  receiveCount: number;
  invisibleUntil: number; // ms timestamp
  receiptHandle: string | null;
}

export interface InMemoryQueueOptions {
  visibilityTimeoutMs?: number;
  maxReceiveCount?: number;
  now?: () => number; // ms; replace in tests to move time forward
}

export class InMemoryQueue implements Queue {
  private messages: StoredMessage[] = [];
  private deadLetters: Job[] = [];
  private visibilityTimeoutMs: number;
  private maxReceiveCount: number;
  private now: () => number;

  constructor(options: InMemoryQueueOptions = {}) {
    this.visibilityTimeoutMs = options.visibilityTimeoutMs ?? 30_000;
    this.maxReceiveCount = options.maxReceiveCount ?? 3;
    this.now = options.now ?? (() => Date.now());
  }

  async sendBatch(jobs: Job[]) {
    if (jobs.length === 0) return;
    if (jobs.length > MAX_BATCH_SIZE) {
      throw new Error(`sendBatch accepts at most ${MAX_BATCH_SIZE} jobs, got ${jobs.length}`);
    }
    for (const job of jobs) {
      this.messages.push({ job: structuredClone(job), receiveCount: 0, invisibleUntil: 0, receiptHandle: null });
    }
  }

  async receive(maxMessages = MAX_BATCH_SIZE) {
    const now = this.now();
    const received: QueueMessage[] = [];

    for (const message of [...this.messages]) {
      if (received.length >= Math.min(maxMessages, MAX_BATCH_SIZE)) break;
      if (message.invisibleUntil > now) continue; // someone else is working on it

      // Received too many times already -> give up and park it in the dead-letter list.
      if (message.receiveCount >= this.maxReceiveCount) {
        this.messages = this.messages.filter((m) => m !== message);
        this.deadLetters.push(message.job);
        continue;
      }

      message.receiveCount += 1;
      message.invisibleUntil = now + this.visibilityTimeoutMs;
      message.receiptHandle = randomUUID();
      received.push({ receiptHandle: message.receiptHandle, job: structuredClone(message.job), receiveCount: message.receiveCount });
    }
    return received;
  }

  async delete(receiptHandle: string) {
    this.messages = this.messages.filter((m) => m.receiptHandle !== receiptHandle);
  }

  async depth() {
    return this.messages.length;
  }

  async deadLetterCount() {
    return this.deadLetters.length;
  }

  /** In-memory only: the parked jobs themselves (in AWS you would look at the DLQ). */
  listDeadLetters(): Job[] {
    return structuredClone(this.deadLetters);
  }
}
