// Phase 4 smoke test for the DEPLOYED system: "do checks really run on the timer?"
//   1. the demo target answers on its public URL
//   2. seed the demo checks (skips existing ones)
//   3. wait for one timer cycle until the "Demo: OK" check has a result (up to WAIT_MINUTES, default 11)
//   4. /admin/health shows a dispatcher heartbeat and readable queue numbers
//
//   BASE_URL, TOKEN (normal user), ADMIN_TOKEN (admin), DEMO_URL; optional WAIT_MINUTES
//   npx tsx scripts/smoke-phase4.ts
//
// Tokens last 60 minutes, so get fresh ones before running (the wait can take 11 minutes).
import { callApi, DEMO_CHECK_NAMES, requireEnv, seedDemoChecks } from "./seed-demo.js";

const env = requireEnv("BASE_URL", "TOKEN", "ADMIN_TOKEN", "DEMO_URL");
const waitMinutes = Number(process.env["WAIT_MINUTES"] ?? 11);
let failures = 0;

function report(ok: boolean, label: string, detail = "") {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` (${detail})` : ""}`);
}

console.log("1. Demo target");
const status = await fetch(`${env["DEMO_URL"]!.replace(/\/+$/, "")}/status`);
const statusBody = (await status.json().catch(() => null)) as { mode?: string } | null;
report(status.status === 200, "GET /status on the Function URL", `status ${status.status}, mode ${statusBody?.mode}`);

console.log("\n2. Seed demo checks");
const ids = await seedDemoChecks(env["BASE_URL"]!, env["TOKEN"]!, env["DEMO_URL"]!);
const okId = ids[DEMO_CHECK_NAMES.ok]!;

console.log(`\n3. Waiting for the timer (up to ${waitMinutes} minutes, checking every 30 s)`);
const deadline = Date.now() + waitMinutes * 60_000;
let results: { passed: boolean; correlationId: string; timestamp: string }[] = [];
while (Date.now() < deadline) {
  const res = await callApi(env["BASE_URL"]!, env["TOKEN"]!, "GET", `/checks/${okId}/results?limit=5`);
  if (res.status === 401) {
    report(false, "token expired while waiting: get a new TOKEN and run again");
    break;
  }
  results = res.body?.results ?? [];
  if (results.length > 0) break;
  process.stdout.write(".");
  await new Promise((resolve) => setTimeout(resolve, 30_000));
}
console.log("");
report(results.length > 0, `"${DEMO_CHECK_NAMES.ok}" has a result`, results[0] ? `passed=${results[0].passed} at ${results[0].timestamp}` : "none yet");
report(Boolean(results[0]?.correlationId), "the result carries a correlation ID", results[0]?.correlationId ?? "");

console.log("\n4. Admin health");
const health = await callApi(env["BASE_URL"]!, env["ADMIN_TOKEN"]!, "GET", "/admin/health");
report(health.status === 200, "GET /admin/health", `status ${health.status}`);
report(health.body?.lastDispatcherRun !== null && health.body?.lastDispatcherRun !== undefined, "dispatcher heartbeat present", JSON.stringify(health.body?.lastDispatcherRun ?? null));
report(typeof health.body?.queueDepth === "number" && typeof health.body?.deadLetters === "number", "queue numbers readable", `queueDepth=${health.body?.queueDepth} deadLetters=${health.body?.deadLetters}`);
if (health.body?.deadLetters > 0) console.log("  NOTE  jobs are in the dead-letter queue: look at the runner logs (section 7 of the guide)");

console.log(failures === 0 ? "\nAll Phase 4 smoke checks passed." : `\n${failures} Phase 4 smoke check(s) FAILED.`);
console.log(`Search the logs for this run with: filter correlationId = "${results[0]?.correlationId ?? "<id>"}"`);
process.exitCode = failures === 0 ? 0 : 1;
