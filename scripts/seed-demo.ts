// Creates the demo checks for one user, through the REAL API (so login, validation and the
// check limit all apply). Safe to run twice: a check whose name already exists is skipped.
//
//   BASE_URL  api_url output       TOKEN  ID token of the user (npx tsx scripts/get-token.ts ...)
//   DEMO_URL  demo_target_url output
//
//   npx tsx scripts/seed-demo.ts
import { pathToFileURL } from "node:url";

export const DEMO_CHECK_NAMES = {
  ok: "Demo: OK",
  slow: "Demo: slow (1.5 s, limit 3 s)",
  flaky: "Demo: flaky (about 30% fail)",
  failing: "Demo: always failing (alert demo)",
} as const;

/** The 4 demo checks. Failing ones run every 30 / 15 minutes to keep the number of emails down. */
export function demoChecks(demoUrl: string) {
  const base = demoUrl.replace(/\/+$/, "");
  return [
    {
      name: DEMO_CHECK_NAMES.ok,
      url: `${base}/ok`,
      rules: [
        { type: "status-equals", status: 200 },
        { type: "json-field-equals", path: "status", value: "ok" },
      ],
      intervalMinutes: 5,
    },
    {
      name: DEMO_CHECK_NAMES.slow,
      url: `${base}/slow?ms=1500`,
      rules: [
        { type: "status-equals", status: 200 },
        { type: "max-response-ms", ms: 3000 },
      ],
      intervalMinutes: 5,
    },
    { name: DEMO_CHECK_NAMES.flaky, url: `${base}/flaky`, rules: [{ type: "status-equals", status: 200 }], intervalMinutes: 15 },
    // Expects 200 from an endpoint that always answers 500: fails every run, so it shows alerts.
    { name: DEMO_CHECK_NAMES.failing, url: `${base}/fail`, rules: [{ type: "status-equals", status: 200 }], intervalMinutes: 30 },
  ];
}

export async function callApi(baseUrl: string, token: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Creates the missing demo checks. Returns name -> check id for all four. */
export async function seedDemoChecks(baseUrl: string, token: string, demoUrl: string): Promise<Record<string, string>> {
  const list = await callApi(baseUrl, token, "GET", "/checks");
  if (list.status !== 200) throw new Error(`GET /checks -> ${list.status} ${JSON.stringify(list.body)}`);
  const ids: Record<string, string> = {};
  for (const check of list.body.checks as { id: string; name: string }[]) ids[check.name] = check.id;

  for (const check of demoChecks(demoUrl)) {
    if (ids[check.name]) {
      console.log(`  skip    ${check.name} (already exists)`);
      continue;
    }
    const created = await callApi(baseUrl, token, "POST", "/checks", check);
    if (created.status !== 201) throw new Error(`POST /checks "${check.name}" -> ${created.status} ${JSON.stringify(created.body)}`);
    ids[check.name] = created.body.check.id;
    console.log(`  created ${check.name}`);
  }
  return ids;
}

export function requireEnv(...names: string[]): Record<string, string> {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length > 0) {
    console.error(`Missing environment variables: ${missing.join(", ")} (see docs/phase-4-code-guide.md, section 6).`);
    process.exit(1);
  }
  return Object.fromEntries(names.map((n) => [n, process.env[n]!]));
}

// Run only when started directly (npx tsx scripts/seed-demo.ts), not when imported by the smoke test.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = requireEnv("BASE_URL", "TOKEN", "DEMO_URL");
  console.log(`Seeding demo checks (target ${env["DEMO_URL"]}):`);
  await seedDemoChecks(env["BASE_URL"]!, env["TOKEN"]!, env["DEMO_URL"]!);
  console.log("Done. The first results appear after the next 5-minute tick.");
}
