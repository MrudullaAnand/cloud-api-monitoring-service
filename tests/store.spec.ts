import { test, expect } from "@playwright/test";
import { DEFAULT_LIMITS, effectiveLimits, InMemoryStore, monthKey } from "../src/core/store.js";
import { makeCheck, makeResult, makeUser } from "./helpers.js";

const day = new Date("2026-11-25T12:00:00.000Z");
const wholeMonth = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T23:59:59Z") };

test.describe("store: tenant isolation", () => {
  test("a user cannot read, list or delete another user's check", async () => {
    const store = new InMemoryStore();
    await store.putCheck(makeCheck({ id: "c1", userId: "alice" }));
    await store.putCheck(makeCheck({ id: "c2", userId: "bob" }));

    expect(await store.getCheck("bob", "c1")).toBeUndefined();
    expect((await store.listChecks("bob")).map((c) => c.id)).toEqual(["c2"]);
    expect(await store.deleteCheck("bob", "c1")).toBe(false);
    expect(await store.getCheck("alice", "c1")).toBeDefined(); // still there
  });

  test("a user cannot read another user's results", async () => {
    const store = new InMemoryStore({ now: () => day });
    await store.putResult(makeResult({ userId: "alice", checkId: "c1" }));
    expect(await store.listResults("bob", "c1", wholeMonth.from, wholeMonth.to)).toEqual([]);
    expect(await store.listResults("alice", "c1", wholeMonth.from, wholeMonth.to)).toHaveLength(1);
  });

  test("returned objects are copies, so changing them does not change the store", async () => {
    const store = new InMemoryStore();
    await store.putCheck(makeCheck());
    const check = (await store.getCheck("alice", "check-1"))!;
    check.paused = true;
    expect((await store.getCheck("alice", "check-1"))!.paused).toBe(false);
  });
});

test.describe("store: checks and slots", () => {
  test("listDueChecks returns only checks with nextRunAt <= now", async () => {
    const store = new InMemoryStore();
    await store.putCheck(makeCheck({ id: "due", nextRunAt: "2026-11-25T10:00:00.000Z" }));
    await store.putCheck(makeCheck({ id: "later", nextRunAt: "2026-11-25T10:05:00.000Z" }));
    const due = await store.listDueChecks(new Date("2026-11-25T10:00:00.000Z"));
    expect(due.map((c) => c.id)).toEqual(["due"]);
  });

  test("claimSlot succeeds once per check and slot", async () => {
    const store = new InMemoryStore();
    expect(await store.claimSlot("c1", "2026-11-25T10:00:00.000Z")).toBe(true);
    expect(await store.claimSlot("c1", "2026-11-25T10:00:00.000Z")).toBe(false);
    expect(await store.claimSlot("c1", "2026-11-25T10:05:00.000Z")).toBe(true);
    expect(await store.claimSlot("c2", "2026-11-25T10:00:00.000Z")).toBe(true);
  });
});

test.describe("store: results", () => {
  test("results expire after 30 days", async () => {
    let now = new Date("2026-11-01T00:00:00.000Z");
    const store = new InMemoryStore({ now: () => now });
    await store.putResult(makeResult({ timestamp: "2026-11-01T00:00:00.000Z" }));
    const range = [new Date("2026-10-01"), new Date("2027-01-01")] as const;

    now = new Date("2026-11-30T23:59:00.000Z"); // day 29: still there
    expect(await store.listResults("alice", "check-1", ...range)).toHaveLength(1);
    now = new Date("2026-12-01T00:00:00.000Z"); // day 30: gone
    expect(await store.listResults("alice", "check-1", ...range)).toHaveLength(0);
  });

  test("results are filtered by time window and sorted oldest first", async () => {
    const store = new InMemoryStore({ now: () => day });
    await store.putResult(makeResult({ timestamp: "2026-11-25T10:10:00.000Z" }));
    await store.putResult(makeResult({ timestamp: "2026-11-25T10:00:00.000Z" }));
    await store.putResult(makeResult({ timestamp: "2026-11-24T10:00:00.000Z" }));
    const list = await store.listResults("alice", "check-1", new Date("2026-11-25T00:00:00Z"), day);
    expect(list.map((r) => r.timestamp)).toEqual(["2026-11-25T10:00:00.000Z", "2026-11-25T10:10:00.000Z"]);
  });
});

test.describe("store: results are keyed by check + slot", () => {
  test("a second result for the same slot replaces the first (no duplicates)", async () => {
    const store = new InMemoryStore({ now: () => day });
    const slot = "2026-11-25T10:00:00.000Z";
    await store.putResult(makeResult({ slot, timestamp: "2026-11-25T10:01:00.000Z", passed: false }));
    await store.putResult(makeResult({ slot, timestamp: "2026-11-25T10:02:00.000Z", passed: true }));
    const all = await store.listResults("alice", "check-1", wholeMonth.from, wholeMonth.to);
    expect(all).toHaveLength(1);
    expect(all[0]!.passed).toBe(true);
    expect((await store.getResult("alice", "check-1", slot))!.timestamp).toBe("2026-11-25T10:02:00.000Z");
    expect(await store.getResult("bob", "check-1", slot)).toBeUndefined(); // tenant isolation
  });

  test("listRecentResults returns the newest first, up to the limit", async () => {
    const store = new InMemoryStore({ now: () => day });
    for (const t of ["10:00", "10:05", "10:10"]) await store.putResult(makeResult({ timestamp: `2026-11-25T${t}:00.000Z` }));
    const recent = await store.listRecentResults("alice", "check-1", 2);
    expect(recent.map((r) => r.timestamp.slice(11, 16))).toEqual(["10:10", "10:05"]);
  });

  test("countResultsSince counts all users' runs and failures (numbers only)", async () => {
    const store = new InMemoryStore({ now: () => day });
    await store.putResult(makeResult({ userId: "alice", timestamp: "2026-11-25T10:00:00.000Z" }));
    await store.putResult(makeResult({ userId: "bob", timestamp: "2026-11-25T11:00:00.000Z", passed: false }));
    await store.putResult(makeResult({ userId: "bob", timestamp: "2026-11-20T11:00:00.000Z", passed: false })); // too old
    expect(await store.countResultsSince(new Date("2026-11-24T12:00:00.000Z"))).toEqual({ total: 2, failed: 1 });
  });

  test("heartbeats are stored and overwritten by name", async () => {
    const store = new InMemoryStore();
    expect(await store.getHeartbeat("dispatcher")).toBeUndefined();
    await store.recordHeartbeat({ name: "dispatcher", at: "2026-11-25T10:00:00.000Z", details: { queued: 1 } });
    await store.recordHeartbeat({ name: "dispatcher", at: "2026-11-25T10:05:00.000Z", details: { queued: 2 } });
    expect((await store.getHeartbeat("dispatcher"))!.at).toBe("2026-11-25T10:05:00.000Z");
  });
});

test.describe("store: usage and limits", () => {
  test("usage starts at zero and counts per user per month", async () => {
    const store = new InMemoryStore();
    expect(await store.getUsage("alice", "2026-11")).toEqual({ userId: "alice", month: "2026-11", checks: 0, runs: 0, alerts: 0 });
    await store.incrementUsage("alice", "2026-11", "runs");
    await store.incrementUsage("alice", "2026-11", "runs");
    await store.incrementUsage("alice", "2026-11", "alerts");
    await store.incrementUsage("alice", "2026-12", "runs");
    await store.incrementUsage("bob", "2026-11", "checks", 3);

    expect(await store.getUsage("alice", "2026-11")).toMatchObject({ runs: 2, alerts: 1, checks: 0 });
    expect(await store.getUsage("alice", "2026-12")).toMatchObject({ runs: 1 });
    expect(await store.getUsage("bob", "2026-11")).toMatchObject({ checks: 3, runs: 0 });
  });

  test("default limits are 10 checks and 20,000 runs; overrides win", () => {
    expect(DEFAULT_LIMITS).toEqual({ maxChecks: 10, maxRunsPerMonth: 20_000 });
    expect(effectiveLimits(makeUser())).toEqual(DEFAULT_LIMITS);
    expect(effectiveLimits(makeUser({ limits: { maxRunsPerMonth: 50 } }))).toEqual({ maxChecks: 10, maxRunsPerMonth: 50 });
  });

  test("usage counters never go below zero", async () => {
    const store = new InMemoryStore();
    await store.incrementUsage("alice", "2026-11", "checks", -1);
    expect((await store.getUsage("alice", "2026-11")).checks).toBe(0);
  });

  test("monthKey uses UTC", () => {
    expect(monthKey(new Date("2026-11-30T23:59:59.000Z"))).toBe("2026-11");
    expect(monthKey(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12");
  });

  test("users can be disabled and listed", async () => {
    const store = new InMemoryStore();
    await store.putUser(makeUser({ userId: "alice" }));
    await store.putUser(makeUser({ userId: "bob", disabled: true }));
    expect((await store.getUser("bob"))!.disabled).toBe(true);
    expect((await store.listUsers()).map((u) => u.userId).sort()).toEqual(["alice", "bob"]);
  });
});
