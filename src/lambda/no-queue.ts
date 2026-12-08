// A Queue that does nothing useful: depth 0, sending fails loudly. The API Lambda used it in
// Phase 3, before SQS existed; since Phase 4 it uses SqsQueue. Kept for tests that need an API
// without any queue.
import type { Queue } from "../core/queue.js";

export class NotDeployedQueue implements Queue {
  async sendBatch(): Promise<void> {
    throw new Error("The job queue is not deployed yet (Phase 4)");
  }
  async receive(): Promise<never[]> {
    throw new Error("The job queue is not deployed yet (Phase 4)");
  }
  async delete(): Promise<void> {
    throw new Error("The job queue is not deployed yet (Phase 4)");
  }
  async depth() {
    return 0;
  }
  async deadLetterCount() {
    return 0;
  }
}
