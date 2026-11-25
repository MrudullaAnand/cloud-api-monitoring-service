// End-to-end demo of the Phase 1 core with no AWS:
// 2 users x 3 checks -> one dispatch -> worker drains the queue -> summary.
// Run with: npm run demo
import { dispatch } from "../src/core/dispatcher.js";
import { createLogger } from "../src/core/logger.js";
import { InMemoryNotifier } from "../src/core/notifier.js";
import { InMemoryQueue } from "../src/core/queue.js";
import { runCheck } from "../src/core/runner.js";
import { InMemoryStore, monthKey } from "../src/core/store.js";
import { buildCheckFromTemplate } from "../src/core/templates.js";
import { CheckInputSchema, type Check, type CheckInput } from "../src/core/types.js";
import { processAvailableJobs } from "../src/core/worker.js";
import { startFixtureServer } from "../src/dev/fixture-server.js";

const server = await startFixtureServer();
const url = (path: string) => server.baseUrl + path;

const store = new InMemoryStore();
const queue = new InMemoryQueue();
const notifier = new InMemoryNotifier();
const logLines: string[] = [];
const logger = createLogger({ service: "demo" }, (line) => logLines.push(line)); // keep logs quiet, show some at the end
const now = new Date();

// The fixture server runs on 127.0.0.1, so the demo must allow private addresses.
// In production this stays false. Link-local (cloud metadata) is blocked either way.
const runOptions = { allowPrivate: true };

// ---------- 1. Users and their checks ----------
const users = [
  { userId: "alice", email: "alice@example.com" },
  { userId: "bob", email: "bob@example.com" },
];

const checksByUser: Record<string, CheckInput[]> = {
  alice: [
    buildCheckFromTemplate("health-check", { name: "Homepage", url: url("/ok") }),
    buildCheckFromTemplate("json-field-equals", { name: "Version API", url: url("/json"), field: "status", value: "up" }),
    buildCheckFromTemplate("health-check", { name: "Orders API", url: url("/error") }), // returns 500 -> FAILS
  ],
  bob: [
    buildCheckFromTemplate("auth-endpoint", { name: "Login guard", url: url("/auth") }),
    buildCheckFromTemplate("fast-response", { name: "Reports API", url: url("/slow?ms=300"), intervalMinutes: 15 }),
    // A hand-written check (no template), to show custom rules.
    CheckInputSchema.parse({
      name: "Status text",
      url: url("/ok"),
      rules: [{ type: "status-equals", status: 200 }, { type: "body-contains", text: "ok" }],
      intervalMinutes: 10,
    }),
  ],
};

for (const user of users) {
  await store.putUser({ ...user, disabled: false, createdAt: now.toISOString() });
  for (const [i, input] of checksByUser[user.userId]!.entries()) {
    const check: Check = {
      ...input,
      id: `${user.userId}-check-${i + 1}`,
      userId: user.userId,
      nextRunAt: now.toISOString(), // due right away
      paused: false,
      createdAt: now.toISOString(),
    };
    await store.putCheck(check);
    await store.incrementUsage(user.userId, monthKey(now), "checks");
  }
}

// ---------- 2. One dispatch (what the 5-minute timer will trigger) ----------
const summary = await dispatch(now, { store, queue, logger });

// ---------- 3. Worker drains the queue ----------
const outcomes = await processAvailableJobs({ store, queue, notifier, logger, runOptions });

// ---------- 4. Print a readable summary ----------
line("=");
console.log("API MONITOR - PHASE 1 LOCAL DEMO");
line("=");
console.log(`Fixture server : ${server.baseUrl}`);
console.log(`Time slot      : ${summary.slot}`);
console.log(`Jobs queued    : ${summary.queued.length} (skipped: ${summary.skipped.length})`);
console.log(`Jobs processed : ${outcomes.length}`);

let failedCount = 0;
for (const user of users) {
  console.log();
  console.log(`User: ${user.userId} <${user.email}>`);
  for (const check of await store.listChecks(user.userId)) {
    const [result] = await store.listResults(user.userId, check.id, new Date(0), new Date(Date.now() + 60_000));
    if (!result) continue;
    if (!result.passed) failedCount++;
    const verdict = result.passed ? "PASS" : "FAIL";
    const timing = result.responseMs === null ? "-" : `${result.responseMs} ms`;
    const next = check.nextRunAt.slice(11, 16);
    console.log(`  [${verdict}] ${pad(check.name, 12)} status ${pad(String(result.statusCode ?? "-"), 4)} ${pad(timing, 8)} next run ${next} UTC (every ${check.intervalMinutes} min)`);
    if (result.reason) console.log(`         reason: ${result.reason}`);
  }
}

console.log();
line("-");
console.log(`Alerts sent: ${notifier.sent.length}`);
for (const alert of notifier.sent) {
  console.log(`To: ${alert.to}`);
  console.log(`Subject: ${alert.subject}`);
  console.log(alert.message.replace(/^/gm, "  | "));
}

console.log();
line("-");
console.log(`Usage counters for ${monthKey(now)}:`);
for (const user of users) {
  const usage = await store.getUsage(user.userId, monthKey(now));
  console.log(`  ${pad(user.userId, 6)} checks created: ${usage.checks}   runs: ${usage.runs}   alerts: ${usage.alerts}`);
}

const failedAlert = notifier.sent[0];
if (failedAlert) {
  console.log();
  line("-");
  console.log(`Log lines for correlation ID ${failedAlert.correlationId}:`);
  for (const raw of logLines.filter((l) => l.includes(failedAlert.correlationId))) console.log(`  ${raw}`);
}

// ---------- 5. Bonus: the SSRF guard in action (not a stored check) ----------
console.log();
line("-");
const ssrf = await runCheck({ url: url("/redirect-private"), method: "GET", rules: [{ type: "status-equals", status: 200 }] }, runOptions);
console.log("SSRF guard: following a redirect to the cloud metadata address...");
console.log(`  blocked: ${!ssrf.passed}  reason: ${ssrf.reason}`);
line("=");

const ok = failedCount === 1 && notifier.sent.length === 1;
console.log(ok ? "Demo result: OK (exactly 1 failing check and 1 alert)" : "Demo result: UNEXPECTED (see above)");
await server.close();
if (!ok) process.exitCode = 1;

function line(char: string) {
  console.log(char.repeat(78));
}
function pad(text: string, width: number) {
  return text.padEnd(width);
}
