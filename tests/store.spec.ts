// Store CONTRACT tests: the same tests run against every Store implementation.
// If InMemoryStore and DynamoStore both pass, the rest of the code can use either one.
import { test, expect } from "@playwright/test";
import { DEFAULT_LIMITS, effectiveLimits, InMemoryStore, monthKey, type Store } from "../src/core/store.js";
import { startLocalDynamo, createLocalDynamoStore } from "./dynamo-local.js";
import { makeCheck, makeResult, makeUser } from "./helpers.js";

const day = new Date("2026-11-25T12:00:00.000Z");
const wholeMonth = { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-11-30T23:59:59Z") };

type MakeStore = (options?: { now?: () => Date }) => Promise<Store>;

interface Implementation {
  name: string;
  /** Starts whatever the store needs (e.g. the local DynamoDB) and returns a factory. */
  start(): Promise<{ makeStore: MakeStore; stop(): Promise<void> }>;
}

const implementations: Implementation[] = [
  {
    name: "InMemoryStore",
    start: async () => ({ makeStore: async (options) => new InMemoryStore(options), stop: async () => {} }),
  },
  {
    name: "DynamoStore (local dynalite)",
    start: async () => {
      const dynamo = await startLocalDynamo();
      return { makeStore: (options) => createLocalDynamoStore(dynamo.endpoint, options), stop: () => dynamo.close() };
    },
  },
];

for (const impl of implementations) {
  test.describe(impl.name, () => {
    let makeStore: MakeStore;
    let stop: () => Promise<void>;
    test.beforeAll(async () => {
      ({ makeStore, stop } = await impl.start());
    });
    test.afterAll(async () => stop());

    test.describe("store: tenant isolation", () => {
      test("a user cannot read, list or delete another user's check", async () => {
        const store = await makeStore();
        await store.putCheck(makeCheck({ id: "c1", userId: "alice" }));
        await store.putCheck(makeCheck({ id: "c2", userId: "bob" }));

        expect(await store.getCheck("bob", "c1")).toBeUndefined();
        expect((await store.listChecks("bob")).map((c) => c.id)).toEqual(["c2"]);
        expect(await store.deleteCheck("bob", "c1")).toBe(false);
        expect(await store.getCheck("alice", "c1")).toBeDefined(); // still there
      });

      test("a user cannot read another user's results", async () => {
        const store = await makeStore({ now: () => day });
        await store.putResult(makeResult({ userId: "alice", checkId: "c1" }));
        expect(await store.listResults("bob", "c1", wholeMonth.from, wholeMonth.to)).toEqual([]);
        expect(await store.listResults("alice", "c1", wholeMonth.from, wholeMonth.to)).toHaveLength(1);
      });

      test("returned objects are copies, so changing them does not change the store", async () => {
        const store = await makeStore();
        await store.putCheck(makeCheck());
        const check = (await store.getCheck("alice", "check-1"))!;
        check.paused = true;
        expect((await store.getCheck("alice", "check-1"))!.paused).toBe(false);
      });

      test("stored objects come back exactly as saved (no extra key fields)", async () => {
        const store = await makeStore({ now: () => day });
        const check = makeCheck({ rules: [{ type: "json-field-equals", path: "a.b", value: null }] });
        const result = makeResult({ passed: false, statusCode: null, responseMs: null, reason: "timeout" });
        const user = makeUser({ limits: { maxChecks: 3 } });
        await store.putCheck(check);
        await store.putResult(result);
        await store.putUser(user);
        expect(await store.getCheck("alice", "check-1")).toEqual(check);
        expect(await store.getResult("alice", "check-1", result.slot)).toEqual(result);
        expect(await store.getUser("alice")).toEqual(user);
      });
    });

    test.describe("store: checks and slots", () => {
      test("listDueChecks returns only checks with nextRunAt <= now", async () => {
        const store = await makeStore();
        await store.putCheck(makeCheck({ id: "due", nextRunAt: "2026-11-25T10:00:00.000Z" }));
        await store.putCheck(makeCheck({ id: "later", nextRunAt: "2026-11-25T10:05:00.000Z" }));
        const due = await store.listDueChecks(new Date("2026-11-25T10:00:00.000Z"));
        expect(due.map((c) => c.id)).toEqual(["due"]);
      });

      test("listDueChecks finds due checks of every user", async () => {
        const store = await makeStore();
        await store.putCheck(makeCheck({ id: "a1", userId: "alice", nextRunAt: "2026-11-25T09:00:00.000Z" }));
        await store.putCheck(makeCheck({ id: "b1", userId: "bob", nextRunAt: "2026-11-25T09:30:00.000Z" }));
        const due = await store.listDueChecks(new Date("2026-11-25T10:00:00.000Z"));
        expect(due.map((c) => c.id).sort()).toEqual(["a1", "b1"]);
      });

      test("claimSlot succeeds once per check and slot", async () => {
        const store = await makeStore();
        expect(await store.claimSlot("c1", "2026-11-25T10:00:00.000Z")).toBe(true);
        expect(await store.claimSlot("c1", "2026-11-25T10:00:00.000Z")).toBe(false);
        expect(await store.claimSlot("c1", "2026-11-25T10:05:00.000Z")).toBe(true);
        expect(await store.claimSlot("c2", "2026-11-25T10:00:00.000Z")).toBe(true);
      });

      test("updateNextRunAt moves an existing check and never re-creates a deleted one", async () => {
        const store = await makeStore();
        await store.putCheck(makeCheck({ id: "c1" }));
        expect(await store.updateNextRunAt("alice", "c1", "2026-11-25T10:30:00.000Z")).toBe(true);
        expect((await store.getCheck("alice", "c1"))!.nextRunAt).toBe("2026-11-25T10:30:00.000Z");
        expect((await store.getCheck("alice", "c1"))!.name).toBe("Homepage"); // other fields untouched

        await store.deleteCheck("alice", "c1");
        expect(await store.updateNextRunAt("alice", "c1", "2026-11-25T10:35:00.000Z")).toBe(false);
        expect(await store.getCheck("alice", "c1")).toBeUndefined();
        expect(await store.updateNextRunAt("bob", "c1", "2026-11-25T10:35:00.000Z")).toBe(false); // other user's key
      });

      test("parallel claims of the same slot: exactly one wins", async () => {
        const store = await makeStore();
        const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimSlot("c1", "2026-11-25T10:00:00.000Z")));
        expect(claims.filter(Boolean)).toHaveLength(1);
      });
    });

    test.describe("store: createCheck enforces the check limit atomically", () => {
      test("saves until the limit, then returns false and saves nothing", async () => {
        const store = await makeStore();
        await store.putUser(makeUser());
        expect(await store.createCheck(makeCheck({ id: "c1" }), 2)).toBe(true);
        expect(await store.createCheck(makeCheck({ id: "c2" }), 2)).toBe(true);
        expect(await store.createCheck(makeCheck({ id: "c3" }), 2)).toBe(false);
        expect((await store.listChecks("alice")).map((c) => c.id).sort()).toEqual(["c1", "c2"]);
      });

      test("deleting a check frees a place", async () => {
        const store = await makeStore();
        await store.putUser(makeUser());
        await store.createCheck(makeCheck({ id: "c1" }), 1);
        expect(await store.createCheck(makeCheck({ id: "c2" }), 1)).toBe(false);
        expect(await store.deleteCheck("alice", "c1")).toBe(true);
        expect(await store.createCheck(makeCheck({ id: "c2" }), 1)).toBe(true);
      });

      test("the limit is per user", async () => {
        const store = await makeStore();
        await store.putUser(makeUser({ userId: "alice" }));
        await store.putUser(makeUser({ userId: "bob" }));
        expect(await store.createCheck(makeCheck({ id: "c1", userId: "alice" }), 1)).toBe(true);
        expect(await store.createCheck(makeCheck({ id: "c2", userId: "bob" }), 1)).toBe(true);
      });

      test("updating the user record (admin changes limits) does not reset the count", async () => {
        const store = await makeStore();
        await store.putUser(makeUser());
        await store.createCheck(makeCheck({ id: "c1" }), 1);
        await store.putUser(makeUser({ limits: { maxChecks: 1 }, disabled: false }));
        expect(await store.createCheck(makeCheck({ id: "c2" }), 1)).toBe(false);
      });

      test("a limit lowered below the current count blocks new checks", async () => {
        const store = await makeStore();
        await store.putUser(makeUser());
        for (const id of ["c1", "c2", "c3"]) await store.createCheck(makeCheck({ id }), 10);
        expect(await store.createCheck(makeCheck({ id: "c4" }), 2)).toBe(false);
      });

      test("15 parallel creates with a limit of 10: exactly 10 succeed", async () => {
        const store = await makeStore();
        await store.putUser(makeUser());
        const outcomes = await Promise.all(
          Array.from({ length: 15 }, (_, i) => store.createCheck(makeCheck({ id: `c${i}` }), 10)),
        );
        expect(outcomes.filter(Boolean)).toHaveLength(10);
        expect(await store.listChecks("alice")).toHaveLength(10);
      });

      test("an unknown user is an error, not a silent save", async () => {
        const store = await makeStore();
        await expect(store.createCheck(makeCheck({ userId: "ghost" }), 10)).rejects.toThrow("User ghost does not exist");
        expect(await store.listChecks("ghost")).toEqual([]);
      });
    });

    test.describe("store: results", () => {
      test("results expire after 30 days", async () => {
        let now = new Date("2026-11-01T00:00:00.000Z");
        const store = await makeStore({ now: () => now });
        await store.putResult(makeResult({ timestamp: "2026-11-01T00:00:00.000Z" }));
        const range = [new Date("2026-10-01"), new Date("2027-01-01")] as const;

        now = new Date("2026-11-30T23:59:00.000Z"); // day 29: still there
        expect(await store.listResults("alice", "check-1", ...range)).toHaveLength(1);
        now = new Date("2026-12-01T00:00:00.000Z"); // day 30: gone
        expect(await store.listResults("alice", "check-1", ...range)).toHaveLength(0);
        expect(await store.listRecentResults("alice", "check-1", 10)).toHaveLength(0);
        expect(await store.getResult("alice", "check-1", "2026-11-01T00:00:00.000Z")).toBeUndefined();
      });

      test("results are filtered by time window and sorted oldest first", async () => {
        const store = await makeStore({ now: () => day });
        await store.putResult(makeResult({ timestamp: "2026-11-25T10:10:00.000Z" }));
        await store.putResult(makeResult({ timestamp: "2026-11-25T10:00:00.000Z" }));
        await store.putResult(makeResult({ timestamp: "2026-11-24T10:00:00.000Z" }));
        const list = await store.listResults("alice", "check-1", new Date("2026-11-25T00:00:00Z"), day);
        expect(list.map((r) => r.timestamp)).toEqual(["2026-11-25T10:00:00.000Z", "2026-11-25T10:10:00.000Z"]);
      });
    });

    test.describe("store: results are keyed by check + slot", () => {
      test("a second result for the same slot replaces the first (no duplicates)", async () => {
        const store = await makeStore({ now: () => day });
        const slot = "2026-11-25T10:00:00.000Z";
        await store.putResult(makeResult({ slot, timestamp: "2026-11-25T10:01:00.000Z", passed: false }));
        await store.putResult(makeResult({ slot, timestamp: "2026-11-25T10:02:00.000Z", passed: true }));
        const all = await store.listResults("alice", "check-1", wholeMonth.from, wholeMonth.to);
        expect(all).toHaveLength(1);
        expect(all[0]!.passed).toBe(true);
        expect((await store.getResult("alice", "check-1", slot))!.timestamp).toBe("2026-11-25T10:02:00.000Z");
        expect(await store.getResult("bob", "check-1", slot)).toBeUndefined(); // tenant isolation
      });

      test("putResultIfAbsent: the first result for a slot wins", async () => {
        const store = await makeStore({ now: () => day });
        const slot = "2026-11-25T10:00:00.000Z";
        expect(await store.putResultIfAbsent(makeResult({ slot, correlationId: "first" }))).toBe(true);
        expect(await store.putResultIfAbsent(makeResult({ slot, correlationId: "second" }))).toBe(false);
        expect((await store.getResult("alice", "check-1", slot))!.correlationId).toBe("first");
      });

      test("putResultIfAbsent treats an expired result as absent", async () => {
        let now = day;
        const store = await makeStore({ now: () => now });
        const slot = "2026-11-25T10:00:00.000Z";
        await store.putResult(makeResult({ slot, correlationId: "old" }));
        now = new Date("2027-01-01T00:00:00.000Z");
        expect(await store.putResultIfAbsent(makeResult({ slot, correlationId: "new", expiresAt: 1_900_000_000 }))).toBe(true);
      });

      test("claimAlert: only the first claim wins; release lets a retry claim again", async () => {
        const store = await makeStore({ now: () => day });
        const slot = "2026-11-25T10:00:00.000Z";
        expect(await store.claimAlert("alice", "check-1", slot)).toBe(false); // no result yet
        await store.putResult(makeResult({ slot, passed: false }));
        expect(await store.claimAlert("alice", "check-1", slot)).toBe(true);
        expect(await store.claimAlert("alice", "check-1", slot)).toBe(false);
        expect(await store.claimAlert("bob", "check-1", slot)).toBe(false); // other user's key
        await store.releaseAlert("alice", "check-1", slot);
        expect(await store.claimAlert("alice", "check-1", slot)).toBe(true);
      });

      test("claimAlert: parallel claims, exactly one wins; the result itself is unchanged", async () => {
        const store = await makeStore({ now: () => day });
        const result = makeResult({ passed: false, reason: "boom" });
        await store.putResult(result);
        const claims = await Promise.all(Array.from({ length: 5 }, () => store.claimAlert("alice", "check-1", result.slot)));
        expect(claims.filter(Boolean)).toHaveLength(1);
        expect(await store.getResult("alice", "check-1", result.slot)).toEqual(result); // no alertClaimedAt leaking
      });

      test("releaseAlert on a missing result does nothing (and creates nothing)", async () => {
        const store = await makeStore({ now: () => day });
        await store.releaseAlert("alice", "check-1", "2026-11-25T10:00:00.000Z");
        expect(await store.getResult("alice", "check-1", "2026-11-25T10:00:00.000Z")).toBeUndefined();
      });

      test("listRecentResults returns the newest first, up to the limit", async () => {
        const store = await makeStore({ now: () => day });
        for (const t of ["10:00", "10:05", "10:10"]) await store.putResult(makeResult({ timestamp: `2026-11-25T${t}:00.000Z` }));
        const recent = await store.listRecentResults("alice", "check-1", 2);
        expect(recent.map((r) => r.timestamp.slice(11, 16))).toEqual(["10:10", "10:05"]);
      });

      test("countResultsSince counts all users' runs and failures (numbers only)", async () => {
        const store = await makeStore({ now: () => day });
        await store.putResult(makeResult({ userId: "alice", timestamp: "2026-11-25T10:00:00.000Z" }));
        await store.putResult(makeResult({ userId: "bob", timestamp: "2026-11-25T11:00:00.000Z", passed: false }));
        await store.putResult(makeResult({ userId: "bob", timestamp: "2026-11-20T11:00:00.000Z", passed: false })); // too old
        expect(await store.countResultsSince(new Date("2026-11-24T12:00:00.000Z"))).toEqual({ total: 2, failed: 1 });
      });

      test("heartbeats are stored and overwritten by name", async () => {
        const store = await makeStore();
        expect(await store.getHeartbeat("dispatcher")).toBeUndefined();
        await store.recordHeartbeat({ name: "dispatcher", at: "2026-11-25T10:00:00.000Z", details: { queued: 1 } });
        await store.recordHeartbeat({ name: "dispatcher", at: "2026-11-25T10:05:00.000Z", details: { queued: 2 } });
        expect(await store.getHeartbeat("dispatcher")).toEqual({ name: "dispatcher", at: "2026-11-25T10:05:00.000Z", details: { queued: 2 } });
      });
    });

    test.describe("store: usage and users", () => {
      test("usage starts at zero and counts per user per month", async () => {
        const store = await makeStore();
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

      test("usage counters never go below zero", async () => {
        const store = await makeStore();
        await store.incrementUsage("alice", "2026-11", "checks", -1);
        expect((await store.getUsage("alice", "2026-11")).checks).toBe(0);
        await store.incrementUsage("alice", "2026-11", "checks", 3);
        expect(await store.incrementUsage("alice", "2026-11", "checks", -5)).toMatchObject({ checks: 0 });
        await store.incrementUsage("alice", "2026-11", "checks", 3);
        expect(await store.incrementUsage("alice", "2026-11", "checks", -1)).toMatchObject({ checks: 2 });
      });

      test("users can be disabled and listed", async () => {
        const store = await makeStore();
        await store.putUser(makeUser({ userId: "alice" }));
        await store.putUser(makeUser({ userId: "bob", disabled: true }));
        expect((await store.getUser("bob"))!.disabled).toBe(true);
        expect((await store.listUsers()).map((u) => u.userId).sort()).toEqual(["alice", "bob"]);
      });

      test("saving a user without limits removes old limit overrides", async () => {
        const store = await makeStore();
        await store.putUser(makeUser({ limits: { maxChecks: 50 } }));
        await store.putUser(makeUser());
        expect((await store.getUser("alice"))!.limits).toBeUndefined();
      });
    });
  });
}

// These do not touch a store, so they run once.
test.describe("store: limits and months", () => {
  test("default limits are 10 checks and 20,000 runs; overrides win", () => {
    expect(DEFAULT_LIMITS).toEqual({ maxChecks: 10, maxRunsPerMonth: 20_000 });
    expect(effectiveLimits(makeUser())).toEqual(DEFAULT_LIMITS);
    expect(effectiveLimits(makeUser({ limits: { maxRunsPerMonth: 50 } }))).toEqual({ maxChecks: 10, maxRunsPerMonth: 50 });
  });

  test("monthKey uses UTC", () => {
    expect(monthKey(new Date("2026-11-30T23:59:59.000Z"))).toBe("2026-11");
    expect(monthKey(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12");
  });
});
