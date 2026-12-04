// Everything the handlers need, passed in from outside (like dispatch() and processJob() in Phase 1).
// Tests pass an InMemoryStore and a fake clock; Phase 3 will pass the DynamoDB/SQS versions.
import { randomUUID } from "node:crypto";
import { silentLogger, type Logger } from "../core/logger.js";
import type { Queue } from "../core/queue.js";
import type { Store } from "../core/store.js";

export interface ApiDeps {
  store: Store;
  queue: Queue;
  logger?: Logger;
  now?: () => Date;
  newId?: () => string;
  options?: {
    /** Tests only: allow check URLs on private addresses such as 127.0.0.1. Never true in AWS. */
    allowPrivateTargets?: boolean;
  };
}

/** ApiDeps with every default filled in. */
export interface Context {
  store: Store;
  queue: Queue;
  logger: Logger;
  now: () => Date;
  newId: () => string;
  allowPrivateTargets: boolean;
}

export function resolveDeps(deps: ApiDeps): Context {
  return {
    store: deps.store,
    queue: deps.queue,
    logger: deps.logger ?? silentLogger,
    now: deps.now ?? (() => new Date()),
    newId: deps.newId ?? randomUUID,
    allowPrivateTargets: deps.options?.allowPrivateTargets ?? false,
  };
}
