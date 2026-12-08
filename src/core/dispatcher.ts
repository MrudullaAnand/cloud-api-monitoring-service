// The dispatcher wakes up every 5 minutes (later: an EventBridge timer -> dispatcher Lambda),
// finds the checks that are due, and puts one job per check on the queue.
// It does NOT call any URLs itself; that is the worker's job.
import { randomUUID } from "node:crypto";
import { silentLogger, type Logger } from "./logger.js";
import { MAX_BATCH_SIZE, type Queue } from "./queue.js";
import { effectiveLimits, monthKey, type Store, type User } from "./store.js";
import type { Check, Job } from "./types.js";

export const SLOT_MINUTES = 5;

export interface DispatcherDeps {
  store: Store;
  queue: Queue;
  logger?: Logger;
  newId?: () => string; // replaceable in tests
}

export type SkipReason = "paused" | "owner-missing" | "owner-disabled" | "over-run-limit" | "already-queued-this-slot";

export interface DispatchSummary {
  /** One id for this whole run; every job carries it next to its own correlationId. */
  dispatchId: string;
  slot: string;
  queued: Job[];
  skipped: { checkId: string; userId: string; reason: SkipReason }[];
}

/** The start of the 5-minute slot that `now` falls into, e.g. 10:07:31 -> "...T10:05:00.000Z". */
export function slotFor(now: Date): string {
  const slotMs = SLOT_MINUTES * 60_000;
  return new Date(Math.floor(now.getTime() / slotMs) * slotMs).toISOString();
}

/**
 * Next run = start of this slot + the check's interval.
 * Counting from the slot (not from the old nextRunAt) means a check that was overdue for hours
 * runs once and then gets back on schedule, instead of running many times to "catch up".
 */
export function nextRunAfter(slot: string, intervalMinutes: number): string {
  return new Date(Date.parse(slot) + intervalMinutes * 60_000).toISOString();
}

export async function dispatch(now: Date, deps: DispatcherDeps): Promise<DispatchSummary> {
  const { store, queue } = deps;
  const logger = deps.logger ?? silentLogger;
  const newId = deps.newId ?? randomUUID;
  const slot = slotFor(now);
  const month = monthKey(now);
  const dispatchId = newId();
  const log = logger.child({ dispatchId }); // every line of this run can be found by dispatchId

  const summary: DispatchSummary = { dispatchId, slot, queued: [], skipped: [] };
  const toQueue: { check: Check; job: Job }[] = [];
  const owners = new Map<string, { user: User | undefined; runsUsed: number }>();

  const due = await store.listDueChecks(now);
  for (const check of due) {
    const owner = await loadOwner(check.userId, month, store, owners);
    const reason = skipReason(check, owner.user, owner.runsUsed);
    if (reason) {
      summary.skipped.push({ checkId: check.id, userId: check.userId, reason });
      continue;
    }
    // Protects against two dispatchers running at once (EventBridge may deliver a tick twice).
    if (!(await store.claimSlot(check.id, slot))) {
      summary.skipped.push({ checkId: check.id, userId: check.userId, reason: "already-queued-this-slot" });
      continue;
    }
    owner.runsUsed += 1; // count planned runs now, so 30 due checks cannot all slip under the limit
    toQueue.push({ check, job: { checkId: check.id, userId: check.userId, correlationId: newId(), dispatchId, slot } });
  }

  for (const batch of chunk(toQueue.map((q) => q.job), MAX_BATCH_SIZE)) {
    await queue.sendBatch(batch);
  }

  // Only after the jobs are safely on the queue do we move each check to its next run time.
  // Conditional update: if the user deleted the check meanwhile, it stays deleted.
  for (const { check, job } of toQueue) {
    const moved = await store.updateNextRunAt(check.userId, check.id, nextRunAfter(slot, check.intervalMinutes));
    const fields = { correlationId: job.correlationId, checkId: check.id, userId: check.userId, slot };
    if (moved) log.info("job queued", fields);
    else log.warn("job queued, but the check was deleted meanwhile; the runner will skip it", fields);
    summary.queued.push(job);
  }

  const counts = { slot, due: due.length, queued: summary.queued.length, skipped: summary.skipped.length };
  // Lets the admin health page show "last dispatcher run" (a silent timer is otherwise hard to notice).
  await store.recordHeartbeat({ name: "dispatcher", at: now.toISOString(), details: counts });
  log.info("dispatch finished", counts);
  return summary;
}

function skipReason(check: Check, user: User | undefined, runsUsed: number): SkipReason | null {
  if (check.paused) return "paused";
  if (!user) return "owner-missing";
  if (user.disabled) return "owner-disabled";
  if (runsUsed >= effectiveLimits(user).maxRunsPerMonth) return "over-run-limit";
  return null;
}

// Loads each owner and their usage once per dispatch, however many checks they have.
async function loadOwner(
  userId: string,
  month: string,
  store: Store,
  cache: Map<string, { user: User | undefined; runsUsed: number }>,
) {
  let owner = cache.get(userId);
  if (!owner) {
    const user = await store.getUser(userId);
    const usage = await store.getUsage(userId, month);
    owner = { user, runsUsed: usage.runs };
    cache.set(userId, owner);
  }
  return owner;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
