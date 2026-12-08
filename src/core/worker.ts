// The worker takes ONE job from the queue, runs the check, saves the result, counts usage
// and sends an alert if the check failed. Later this is the runner Lambda fed by SQS.
import { silentLogger, type Logger } from "./logger.js";
import type { Alert, Notifier } from "./notifier.js";
import type { Queue, QueueMessage } from "./queue.js";
import { runCheck, type RunOptions } from "./runner.js";
import { monthKey, type Store, type User } from "./store.js";
import { resultExpiry, type Check, type Result } from "./types.js";

export interface WorkerDeps {
  store: Store;
  queue: Queue;
  notifier: Notifier;
  logger?: Logger;
  runOptions?: RunOptions;
  now?: () => Date;
}

export type WorkerOutcome =
  | { status: "passed" | "failed"; result: Result }
  | { status: "skipped"; reason: string }
  | { status: "error"; error: string }; // job stays on the queue and will be retried

export async function processJob(message: QueueMessage, deps: WorkerDeps): Promise<WorkerOutcome> {
  const { job } = message;
  const { store, queue, notifier } = deps;
  const now = deps.now ?? (() => new Date());
  const log = (deps.logger ?? silentLogger).child({ correlationId: job.correlationId, checkId: job.checkId, userId: job.userId });

  try {
    log.info("job received", { receiveCount: message.receiveCount, slot: job.slot });

    // A result for this check + slot means an earlier delivery of this same job already finished
    // (SQS can deliver a message twice, or we crashed just before delete). Do not run, count or alert again.
    if (await store.getResult(job.userId, job.checkId, job.slot)) {
      await queue.delete(message.receiptHandle);
      log.info("duplicate job skipped, result already saved for this slot");
      return { status: "skipped", reason: "already processed for this slot" };
    }

    const check = await store.getCheck(job.userId, job.checkId);
    const owner = await store.getUser(job.userId);
    const skip = skipReason(check, owner);
    if (skip || !check || !owner) {
      // Nothing useful to retry, so remove the job instead of letting it reach the dead-letter queue.
      await queue.delete(message.receiptHandle);
      log.warn("job skipped", { reason: skip });
      return { status: "skipped", reason: skip ?? "unknown" };
    }

    const startedAt = now();
    const outcome = await runCheck(check, deps.runOptions);
    const result: Result = {
      checkId: check.id,
      userId: check.userId,
      timestamp: startedAt.toISOString(),
      slot: job.slot,
      ...outcome,
      correlationId: job.correlationId,
      expiresAt: resultExpiry(startedAt),
    };

    await store.incrementUsage(check.userId, monthKey(startedAt), "runs");
    if (!result.passed) {
      await notifier.publish(buildAlert(owner, check, result));
      await store.incrementUsage(check.userId, monthKey(startedAt), "alerts");
      log.warn("check failed, alert sent", { reason: result.reason, statusCode: result.statusCode });
    }

    // The saved result is the "done" marker that the duplicate check above looks for, so it is
    // written after the alert: a crash in between means a retry may alert twice, never zero times.
    // "If absent": when two deliveries of the same job ran at the same time, the first saved result wins.
    if (!(await store.putResultIfAbsent(result))) {
      log.warn("a parallel delivery already saved a result for this slot; keeping the first one");
    }

    // Delete LAST: if anything above throws, the job becomes visible again and is retried.
    await queue.delete(message.receiptHandle);
    log.info("job done", { passed: result.passed, statusCode: result.statusCode, responseMs: result.responseMs });
    return { status: result.passed ? "passed" : "failed", result };
  } catch (error) {
    log.error("job failed, leaving it on the queue for a retry", { error, receiveCount: message.receiveCount });
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Keeps receiving and processing until the queue has nothing visible. Used by the demo. */
export async function processAvailableJobs(deps: WorkerDeps): Promise<WorkerOutcome[]> {
  const outcomes: WorkerOutcome[] = [];
  while (true) {
    const messages = await deps.queue.receive();
    if (messages.length === 0) return outcomes;
    for (const message of messages) outcomes.push(await processJob(message, deps));
  }
}

function skipReason(check: Check | undefined, owner: User | undefined): string | null {
  if (!check) return "check was deleted after it was queued";
  if (check.paused) return "check was paused after it was queued";
  if (!owner) return "owner no longer exists";
  if (owner.disabled) return "owner was disabled after the check was queued";
  return null;
}

/** The alert names the owner, the check and the correlation ID (for support and log searches). */
export function buildAlert(owner: User, check: Check, result: Result): Alert {
  const lines = [
    `Hello ${owner.email} (user ${owner.userId}),`,
    ``,
    `Your check "${check.name}" FAILED.`,
    `URL: ${check.url}`,
    `Reason: ${result.reason}`,
    `Status code: ${result.statusCode ?? "no response"}`,
    `Response time: ${result.responseMs === null ? "n/a" : `${result.responseMs} ms`}`,
    `Time: ${result.timestamp}`,
    `Correlation ID: ${result.correlationId}`,
  ];
  return {
    to: owner.email,
    userId: owner.userId,
    checkId: check.id,
    checkName: check.name,
    correlationId: result.correlationId,
    subject: `[api-monitor] Check failed: ${check.name}`,
    message: lines.join("\n"),
  };
}
