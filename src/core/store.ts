// Data storage. The interface is shaped like the future DynamoDB tables so the in-memory
// version can be swapped for a DynamoDB version later without changing any callers.
//
//   checks   -> key: userId + checkId
//   results  -> key: userId#checkId + timestamp, TTL on expiresAt (30 days)
//   users    -> key: userId
//   usage    -> key: userId + month ("2026-11")
//   slots    -> key: checkId#slot (stops the same check being queued twice in one 5-minute slot)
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
  checks: number; // checks created this month
  runs: number;
  alerts: number;
}

export interface Store {
  putUser(user: User): Promise<void>;
  getUser(userId: string): Promise<User | undefined>;
  listUsers(): Promise<User[]>;

  putCheck(check: Check): Promise<void>;
  getCheck(userId: string, checkId: string): Promise<Check | undefined>;
  listChecks(userId: string): Promise<Check[]>;
  deleteCheck(userId: string, checkId: string): Promise<boolean>;
  /** All checks (any user) with nextRunAt <= now. Used only by the dispatcher. */
  listDueChecks(now: Date): Promise<Check[]>;

  /** Returns true the first time a (check, slot) pair is claimed, false after that. */
  claimSlot(checkId: string, slot: string): Promise<boolean>;

  putResult(result: Result): Promise<void>;
  /** Results for one check between from and to (inclusive), oldest first. Expired results are hidden. */
  listResults(userId: string, checkId: string, from: Date, to: Date): Promise<Result[]>;

  getUsage(userId: string, month: string): Promise<Usage>;
  incrementUsage(userId: string, month: string, field: UsageField, by?: number): Promise<Usage>;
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
  private results: Result[] = [];
  private usage = new Map<string, Usage>(); // key "userId#month"
  private slots = new Set<string>(); // key "checkId#slot"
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
  async putCheck(check: Check) {
    this.checks.set(`${check.userId}#${check.id}`, copy(check));
  }
  async getCheck(userId: string, checkId: string) {
    return copyOrUndefined(this.checks.get(`${userId}#${checkId}`));
  }
  async listChecks(userId: string) {
    return [...this.checks.values()].filter((c) => c.userId === userId).map(copy);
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
    this.results.push(copy(result));
  }
  async listResults(userId: string, checkId: string, from: Date, to: Date) {
    // DynamoDB TTL deletes expired items "eventually" (can take a while), so the real version
    // must also filter them out on read. We do the same here.
    const nowSeconds = Math.floor(this.now().getTime() / 1000);
    return this.results
      .filter((r) => r.userId === userId && r.checkId === checkId)
      .filter((r) => r.expiresAt > nowSeconds)
      .filter((r) => Date.parse(r.timestamp) >= from.getTime() && Date.parse(r.timestamp) <= to.getTime())
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
      .map(copy);
  }

  // ----- usage counters -----
  async getUsage(userId: string, month: string) {
    return copy(this.usage.get(`${userId}#${month}`) ?? { userId, month, checks: 0, runs: 0, alerts: 0 });
  }
  async incrementUsage(userId: string, month: string, field: UsageField, by = 1) {
    const current = await this.getUsage(userId, month);
    current[field] += by;
    this.usage.set(`${userId}#${month}`, current);
    return copy(current);
  }
}

// Return copies, like a real database does, so callers cannot change stored data by accident.
function copy<T>(value: T): T {
  return structuredClone(value);
}
function copyOrUndefined<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : copy(value);
}
