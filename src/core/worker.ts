// The worker takes ONE job from the queue, runs the check, saves the result, counts usage
// and sends an alert if the check failed. In AWS it runs inside the runner Lambda (src/lambda/runner.ts).
import { silentLogger, type Logger } from "./logger.js";
import type { Alert, Notifier } from "./notifier.js";
import type { Queue, QueueMessage } from "./queue.js";
import { runCheck, type RunOptions } from "./runner.js";
import { monthKey, type Store, type User } from "./store.js";
import { resultExpiry, type Check, type Job, type Result } from "./types.js";

export interface WorkerDeps {
  store: Store;
  queue: Queue;
  notifier: Notifier;
  logger?: Logger;
  runOptions?: RunOptions;
  now?: () => Date;
  /** The runner Lambda's request id, shown in the alert email so support can find the logs. */
  requestId?: string;
}

export type WorkerOutcome =
  | { status: "passed" | "failed"; result: Result }
  | { status: "skipped"; reason: string }
  | { status: "error"; error: string }; // job stays on the queue and will be retried

export async function processJob(message: QueueMessage, deps: WorkerDeps): Promise<WorkerOutcome> {
  const { job } = message;
  const { store, queue } = deps;
  const now = deps.now ?? (() => new Date());
  const log = (deps.logger ?? silentLogger).child({
    correlationId: job.correlationId,
    dispatchId: job.dispatchId,
    checkId: job.checkId,
    userId: job.userId,
  });

  // Order (see docs/phase-4-code-guide.md, section 4):
  //   run -> save result IF ABSENT -> count run (only if WE saved it) -> claim alert -> send -> count alert -> delete job
  // A second delivery of the same job finds the saved result and does not run or count again,
  // but it still sends the alert if the first delivery crashed before sending it.
  try {
    log.info("job received", { receiveCount: message.receiveCount, slot: job.slot });
    const check = await store.getCheck(job.userId, job.checkId);
    const owner = await store.getUser(job.userId);
    let result = await store.getResult(job.userId, job.checkId, job.slot);
    let status: WorkerOutcome["status"];

    if (result) {
      log.info("duplicate job: result already saved for this slot, not running again");
      status = "skipped";
    } else {
      const skip = skipReason(check, owner);
      if (skip || !check || !owner) {
        // Nothing useful to retry, so remove the job instead of letting it reach the dead-letter queue.
        await queue.delete(message.receiptHandle);
        log.warn("job skipped", { reason: skip });
        return { status: "skipped", reason: skip ?? "unknown" };
      }
      const saved = await runAndSave(check, job, deps, now, log);
      result = saved.result;
      status = saved.status;
    }

    if (!result.passed && check && owner && !owner.disabled) {
      await alertOnce(owner, check, result, deps, log);
    }

    // Delete LAST: if anything above throws, the job becomes visible again and is retried.
    await queue.delete(message.receiptHandle);
    if (status === "skipped") return { status, reason: "already processed for this slot" };
    log.info("job done", { passed: result.passed, statusCode: result.statusCode, responseMs: result.responseMs });
    return { status, result };
  } catch (error) {
    log.error("job failed, leaving it on the queue for a retry", { error, receiveCount: message.receiveCount });
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Runs the check and saves the result. Only the delivery that saves the result counts the run. */
async function runAndSave(check: Check, job: Job, deps: WorkerDeps, now: () => Date, log: Logger) {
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

  if (await deps.store.putResultIfAbsent(result)) {
    await deps.store.incrementUsage(check.userId, monthKey(startedAt), "runs");
    return { result, status: result.passed ? ("passed" as const) : ("failed" as const) };
  }
  // Two deliveries of the same job ran at the same time and the other one saved first:
  // its result is the official one, and it already counted the run.
  log.warn("a parallel delivery already saved a result for this slot; keeping the first one");
  const first = await deps.store.getResult(job.userId, job.checkId, job.slot);
  return { result: first ?? result, status: "skipped" as const };
}

/**
 * At most one alert per failed run: the claim (a conditional write keyed by userId#checkId#slot)
 * succeeds only once. If sending fails, the claim is released and the error makes the job retry,
 * so the alert is not lost. If the Lambda dies AFTER claiming but BEFORE sending, it is lost:
 * that is the price of "never twice" (see the guide).
 */
async function alertOnce(owner: User, check: Check, result: Result, deps: WorkerDeps, log: Logger) {
  const { store } = deps;
  if (!(await store.claimAlert(result.userId, result.checkId, result.slot))) {
    log.info("alert already sent for this run, not sending again");
    return;
  }
  try {
    await deps.notifier.publish(buildAlert(owner, check, result, deps.requestId));
  } catch (error) {
    await store.releaseAlert(result.userId, result.checkId, result.slot);
    throw error;
  }
  await store.incrementUsage(result.userId, monthKey(new Date(result.timestamp)), "alerts");
  log.warn("check failed, alert sent", { reason: result.reason, statusCode: result.statusCode, dedupeKey: alertDedupeKey(result) });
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
export function buildAlert(owner: User, check: Check, result: Result, requestId?: string): Alert {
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
  if (requestId) lines.push(`Request ID: ${requestId}`);
  return {
    to: owner.email,
    userId: owner.userId,
    checkId: check.id,
    checkName: check.name,
    correlationId: result.correlationId,
    dedupeKey: alertDedupeKey(result),
    subject: `[api-monitor] Check failed: ${check.name}`,
    message: lines.join("\n"),
  };
}

/** The same failed run (user + check + slot) always gives the same key. */
export function alertDedupeKey(result: Pick<Result, "userId" | "checkId" | "slot">): string {
  return `${result.userId}#${result.checkId}#${result.slot}`;
}
