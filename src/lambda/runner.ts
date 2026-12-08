// Entry point of the runner Lambda (the container image, see docker/runner/Dockerfile).
//
// The Lambda service polls the SQS queue for us (the "event source mapping") and calls this
// handler with a batch of messages (batch size 1 in Terraform). For each message we run the Phase 1
// worker (processJob). Messages we list in batchItemFailures stay on the queue and are retried;
// after 3 receives SQS moves them to the dead-letter queue. All others are deleted by the service.
import { createDocumentClient, DynamoStore, tablesFromEnv } from "../aws/dynamo-store.js";
import { snsNotifierFromEnv } from "../aws/sns-notifier.js";
import { parseJobMessage } from "../aws/sqs-queue.js";
import { createLogger, type Logger } from "../core/logger.js";
import type { Notifier } from "../core/notifier.js";
import type { Queue } from "../core/queue.js";
import type { RunOptions } from "../core/runner.js";
import type { Store } from "../core/store.js";
import { processJob } from "../core/worker.js";

/** The parts of an SQS event that we use. */
export interface SqsEvent {
  Records: {
    messageId: string;
    receiptHandle: string;
    body: string;
    attributes?: { ApproximateReceiveCount?: string };
  }[];
}

export interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

export interface RunnerDeps {
  store: Store;
  notifier: Notifier;
  logger: Logger;
  runOptions?: RunOptions;
  now?: () => Date;
}

// processJob deletes a finished job itself. Here the Lambda service does that (for every message
// not in batchItemFailures), so delete is a no-op and the other Queue methods are never used.
const queueManagedByLambda: Queue = {
  delete: async () => {},
  sendBatch: async () => {
    throw new Error("The runner does not send jobs");
  },
  receive: async () => {
    throw new Error("The Lambda service receives jobs for the runner");
  },
  depth: async () => 0,
  deadLetterCount: async () => 0,
};

export function createRunnerHandler(deps: RunnerDeps) {
  return async (event: SqsEvent, context?: { awsRequestId?: string }): Promise<SqsBatchResponse> => {
    const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
    const requestId = context?.awsRequestId;

    for (const record of event.Records) {
      let job;
      try {
        job = parseJobMessage(record.body);
      } catch (error) {
        // A broken message can never succeed. Reporting it as failed sends it to the DLQ after
        // 3 tries, where /admin/health shows it. It is a SYSTEM problem: no result, no alert.
        deps.logger.error("invalid job message", { messageId: record.messageId, requestId, error });
        batchItemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }

      const outcome = await processJob(
        { receiptHandle: record.receiptHandle, job, receiveCount: Number(record.attributes?.ApproximateReceiveCount ?? 1) },
        { ...deps, queue: queueManagedByLambda, requestId, logger: deps.logger.child({ requestId, messageId: record.messageId }) },
      );
      if (outcome.status === "error") batchItemFailures.push({ itemIdentifier: record.messageId });
    }
    return { batchItemFailures };
  };
}

let fromEnv: ReturnType<typeof createRunnerHandler> | undefined;

export async function handler(event: SqsEvent, context?: { awsRequestId?: string }): Promise<SqsBatchResponse> {
  fromEnv ??= createRunnerHandler({
    store: new DynamoStore({ client: createDocumentClient(), tables: tablesFromEnv(process.env) }),
    notifier: snsNotifierFromEnv(process.env),
    logger: createLogger({ service: "runner" }),
  });
  return fromEnv(event, context);
}
