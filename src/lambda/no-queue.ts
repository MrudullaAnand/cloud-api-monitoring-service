// Phase 3 has no SQS queue yet (that is Phase 4), but the API needs a Queue for one thing:
// the admin health page shows queue depth. Until the queue exists, both numbers are 0.
// Sending or receiving is a bug in Phase 3, so it fails loudly.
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
