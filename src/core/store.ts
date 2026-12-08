// Data storage. The interface is shaped like the DynamoDB tables, so the in-memory version
// (tests, demo, dev server) and DynamoStore (src/aws/dynamo-store.ts, in AWS) are interchangeable.
//
//   checks     -> key: userId + checkId
//   results    -> key: userId#checkId + slot, TTL on expiresAt (30 days)
//   users      -> key: userId
//   usage      -> key: userId + month ("2026-11")
//   slots      -> key: checkId#slot (stops the same check being queued twice in one 5-minute slot)
//   heartbeats -> key: name (e.g. "dispatcher"), so the admin page can show "last run"
//
// Every check/result method takes userId, so one user can never read another user's data.
import type { Check, Result } from "./types.js";

export interface UserLimits {
  maxChecks: number;
  maxRunsPerMonth: number;
}

export const DEFAULT_LIMITS: UserLimits = { maxChecks: 10, maxRunsPerMonth: 20_000 };

export interface User {
  userId: string;
  email: string;
  disabled: boolean;
  /** Admin can raise or lower limits for one user; missing fields use DEFAULT_LIMITS. */
  limits?: Partial<UserLimits>;
  createdAt: string;
}

export type UsageField = "checks" | "runs" | "alerts";

export interface Usage {
  userId: string;
  month: string; // "YYYY-MM" in UTC
  checks: number; // checks created this month, minus checks deleted this month (never below 0)
  runs: number;
  alerts: number;
}

/** "The dispatcher ran at 10:05 and queued 6 jobs." Overwritten on every run. */
export interface Heartbeat {
  name: string;
  at: string;
  details: Record<string, string | number>;
}

export interface Store {
  putUser(user: User): Promise<void>;
  getUser(userId: string): Promise<User | undefined>;
  listUsers(): Promise<User[]>;

  /**
   * Saves a NEW check, but only while the user has fewer than `maxChecks` checks.
   * Returns false (and saves nothing) at the limit. Two requests at the same moment cannot both
   * slip under the limit. The user record must already exist.
   */
  createCheck(check: Check, maxChecks: number): Promise<boolean>;
  /** Saves (replaces) a check. Used for updates; new checks from the API go through createCheck. */
  putCheck(check: Check): Promise<void>;
  getCheck(userId: string, checkId: string): Promise<Check | undefined>;
  listChecks(userId: string): Promise<Check[]>;
  deleteCheck(userId: string, checkId: string): Promise<boolean>;
  /**
   * Moves one check's nextRunAt, but ONLY if the check still exists (it may have been deleted
   * while the dispatcher was running). Returns false, and creates nothing, if it is gone.
   */
  updateNextRunAt(userId: string, checkId: string, nextRunAt: string): Promise<boolean>;
  /** All checks (any user) with nextRunAt <= now. Used only by the dispatcher. */
  listDueChecks(now: Date): Promise<Check[]>;

  /** Returns true the first time a (check, slot) pair is claimed, false after that. */
  claimSlot(checkId: string, slot: string): Promise<boolean>;

  /** Saves a result. A second result for the same check + slot REPLACES the first one. */
  putResult(result: Result): Promise<void>;
  /** Saves a result only if this check + slot has none yet. Returns false if one was already there. */
  putResultIfAbsent(result: Result): Promise<boolean>;
  getResult(userId: string, checkId: string, slot: string): Promise<Result | undefined>;
  /**
   * "The alert for this result is being sent." True only for the FIRST caller, and only if the
   * result exists. The result key (userId + checkId + slot) is the alert's dedupe key.
   */
  claimAlert(userId: string, checkId: string, slot: string): Promise<boolean>;
  /** Undo claimAlert when sending failed, so a retry can send the alert. */
  releaseAlert(userId: string, checkId: string, slot: string): Promise<void>;
  /** Results for one check between from and to (inclusive), oldest first. Expired results are hidden. */
  listResults(userId: string, checkId: string, from: Date, to: Date): Promise<Result[]>;
  /** The newest `limit` results for one check, newest first. */
  listRecentResults(userId: string, checkId: string, limit: number): Promise<Result[]>;
  /** Totals across ALL users since `from`. Numbers only: used by the admin health page. */
  countResultsSince(from: Date): Promise<{ total: number; failed: number }>;

  getUsage(userId: string, month: string): Promise<Usage>;
  incrementUsage(userId: string, month: string, field: UsageField, by?: number): Promise<Usage>;

  recordHeartbeat(heartbeat: Heartbeat): Promise<void>;
  getHeartbeat(name: string): Promise<Heartbeat | undefined>;
}

/** The user's limits with defaults filled in. */
export function effectiveLimits(user: User): UserLimits {
  return { ...DEFAULT_LIMITS, ...user.limits };
}

/** "2026-11" for any time in November 2026 (UTC). */
export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

export class InMemoryStore implements Store {
  private users = new Map<string, User>();
  private checks = new Map<string, Check>(); // key "userId#checkId"
  private results = new Map<string, Result>(); // key "userId#checkId#slot"
  private usage = new Map<string, Usage>(); // key "userId#month"
  private slots = new Set<string>(); // key "checkId#slot"
  private alertClaims = new Set<string>(); // key "userId#checkId#slot"
  private heartbeats = new Map<string, Heartbeat>();
  private now: () => Date;

  /** `now` can be replaced in tests to control time (e.g. to test 30-day expiry). */
  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  // ----- users -----
  async putUser(user: User) {
    this.users.set(user.userId, copy(user));
  }
  async getUser(userId: string) {
    return copyOrUndefined(this.users.get(userId));
  }
  async listUsers() {
    return [...this.users.values()].map(copy);
  }

  // ----- checks -----
  async createCheck(check: Check, maxChecks: number) {
    // No "await" before the write, so nothing can run in between: the count and the save are one step.
    if (!this.users.has(check.userId)) throw new Error(`User ${check.userId} does not exist`);
    const key = `${check.userId}#${check.id}`;
    if (this.checks.has(key)) throw new Error(`Check ${check.id} already exists`);
    const count = [...this.checks.values()].filter((c) => c.userId === check.userId).length;
    if (count >= maxChecks) return false;
    this.checks.set(key, copy(check));
    return true;
  }
  async putCheck(check: Check) {
    this.checks.set(`${check.userId}#${check.id}`, copy(check));
  }
  async getCheck(userId: string, checkId: string) {
    return copyOrUndefined(this.checks.get(`${userId}#${checkId}`));
  }
  async listChecks(userId: string) {
    return [...this.checks.values()].filter((c) => c.userId === userId).map(copy);
  }
  async updateNextRunAt(userId: string, checkId: string, nextRunAt: string) {
    const check = this.checks.get(`${userId}#${checkId}`);
    if (!check) return false;
    check.nextRunAt = nextRunAt;
    return true;
  }
  async deleteCheck(userId: string, checkId: string) {
    return this.checks.delete(`${userId}#${checkId}`);
  }
  async listDueChecks(now: Date) {
    return [...this.checks.values()].filter((c) => Date.parse(c.nextRunAt) <= now.getTime()).map(copy);
  }

  // ----- dispatch slots -----
  async claimSlot(checkId: string, slot: string) {
    const key = `${checkId}#${slot}`;
    if (this.slots.has(key)) return false;
    this.slots.add(key);
    return true;
  }

  // ----- results -----
  async putResult(result: Result) {
    const key = `${result.userId}#${result.checkId}#${result.slot}`;
    this.results.set(key, copy(result));
    this.alertClaims.delete(key); // a replaced result is a new item (same as DynamoDB PutItem)
  }
  async putResultIfAbsent(result: Result) {
    const existing = this.results.get(`${result.userId}#${result.checkId}#${result.slot}`);
    if (existing && !this.isExpired(existing)) return false;
    await this.putResult(result);
    return true;
  }
  async claimAlert(userId: string, checkId: string, slot: string) {
    const key = `${userId}#${checkId}#${slot}`;
    if (!(await this.getResult(userId, checkId, slot)) || this.alertClaims.has(key)) return false;
    this.alertClaims.add(key);
    return true;
  }
  async releaseAlert(userId: string, checkId: string, slot: string) {
    this.alertClaims.delete(`${userId}#${checkId}#${slot}`);
  }
  async getResult(userId: string, checkId: string, slot: string) {
    const result = this.results.get(`${userId}#${checkId}#${slot}`);
    return result && !this.isExpired(result) ? copy(result) : undefined;
  }
  async listResults(userId: string, checkId: string, from: Date, to: Date) {
    return this.resultsOf(userId, checkId)
      .filter((r) => Date.parse(r.timestamp) >= from.getTime() && Date.parse(r.timestamp) <= to.getTime())
      .map(copy);
  }
  async listRecentResults(userId: string, checkId: string, limit: number) {
    return this.resultsOf(userId, checkId).reverse().slice(0, limit).map(copy);
  }
  async countResultsSince(from: Date) {
    const recent = this.liveResults().filter((r) => Date.parse(r.timestamp) >= from.getTime());
    return { total: recent.length, failed: recent.filter((r) => !r.passed).length };
  }

  /** One check's results that have not expired, oldest first. */
  private resultsOf(userId: string, checkId: string) {
    return this.liveResults()
      .filter((r) => r.userId === userId && r.checkId === checkId)
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }

  // DynamoDB TTL deletes expired items "eventually" (can take a while), so the real version
  // must also filter them out on read. We do the same here.
  private liveResults() {
    return [...this.results.values()].filter((r) => !this.isExpired(r));
  }
  private isExpired(result: Result) {
    return result.expiresAt <= Math.floor(this.now().getTime() / 1000);
  }

  // ----- usage counters -----
  async getUsage(userId: string, month: string) {
    return copy(this.usage.get(`${userId}#${month}`) ?? { userId, month, checks: 0, runs: 0, alerts: 0 });
  }
  async incrementUsage(userId: string, month: string, field: UsageField, by = 1) {
    const current = await this.getUsage(userId, month);
    current[field] = Math.max(0, current[field] + by); // a negative "by" never goes below 0
    this.usage.set(`${userId}#${month}`, current);
    return copy(current);
  }

  // ----- heartbeats -----
  async recordHeartbeat(heartbeat: Heartbeat) {
    this.heartbeats.set(heartbeat.name, copy(heartbeat));
  }
  async getHeartbeat(name: string) {
    return copyOrUndefined(this.heartbeats.get(name));
  }
}

// Return copies, like a real database does, so callers cannot change stored data by accident.
function copy<T>(value: T): T {
  return structuredClone(value);
}
function copyOrUndefined<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : copy(value);
}
