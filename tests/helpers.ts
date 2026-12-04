// Small builders so each test only states the fields it cares about.
import type { User } from "../src/core/store.js";
import { resultExpiry, type Check, type Result } from "../src/core/types.js";

export function makeUser(overrides: Partial<User> = {}): User {
  return {
    userId: "alice",
    email: "alice@example.com",
    disabled: false,
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

export function makeCheck(overrides: Partial<Check> = {}): Check {
  return {
    id: "check-1",
    userId: "alice",
    name: "Homepage",
    url: "https://example.com/",
    method: "GET",
    rules: [{ type: "status-equals", status: 200 }],
    intervalMinutes: 5,
    nextRunAt: "2026-11-25T10:00:00.000Z",
    paused: false,
    createdAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

export function makeResult(overrides: Partial<Result> = {}): Result {
  const timestamp = overrides.timestamp ?? "2026-11-25T10:00:00.000Z";
  return {
    checkId: "check-1",
    userId: "alice",
    timestamp,
    slot: timestamp, // one result per slot; using the timestamp keeps test results distinct
    passed: true,
    statusCode: 200,
    responseMs: 100,
    reason: null,
    correlationId: "corr-1",
    expiresAt: resultExpiry(new Date(timestamp)),
    ...overrides,
  };
}
