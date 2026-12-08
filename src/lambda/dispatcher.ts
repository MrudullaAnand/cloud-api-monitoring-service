// Entry point of the dispatcher Lambda. EventBridge calls it every 5 minutes (infra/dispatcher.tf).
// It finds due checks and puts one job per check on the SQS queue. All the logic is dispatch()
// from Phase 1; this file only connects it to DynamoDB, SQS and the logger.
import { createDocumentClient, DynamoStore, tablesFromEnv } from "../aws/dynamo-store.js";
import { sqsQueueFromEnv } from "../aws/sqs-queue.js";
import { dispatch, type DispatcherDeps } from "../core/dispatcher.js";
import { createLogger } from "../core/logger.js";

export interface DispatcherResult {
  dispatchId: string;
  slot: string;
  queued: number;
  skipped: number;
}

/** The handler with its dependencies passed in, so tests can use in-memory versions. */
export function createDispatcherHandler(deps: DispatcherDeps & { now?: () => Date }) {
  return async (): Promise<DispatcherResult> => {
    const summary = await dispatch((deps.now ?? (() => new Date()))(), deps);
    // Returned value shows up in the Lambda console's "test" output; the details are in the logs.
    return { dispatchId: summary.dispatchId, slot: summary.slot, queued: summary.queued.length, skipped: summary.skipped.length };
  };
}

// Built on the first call (not at import), so tests can import this file without AWS settings.
let fromEnv: (() => Promise<DispatcherResult>) | undefined;

export async function handler(): Promise<DispatcherResult> {
  fromEnv ??= createDispatcherHandler({
    store: new DynamoStore({ client: createDocumentClient(), tables: tablesFromEnv(process.env) }),
    queue: sqsQueueFromEnv(process.env),
    logger: createLogger({ service: "dispatcher" }),
  });
  return fromEnv();
}
