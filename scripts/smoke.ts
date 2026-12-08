// Smoke test for the DEPLOYED API: "is it alive and wired up correctly?" in about 15 requests.
// It creates one check, reads it back in every way, then deletes it again.
//
//   BASE_URL   the api_url Terraform output, e.g. https://abc123.execute-api.eu-north-1.amazonaws.com
//   TOKEN      an ID token of a NORMAL user (not an admin)  (npx tsx scripts/get-token.ts ...)
//   ADMIN_TOKEN optional: an ID token of an admin  (then the admin routes are tested too)
//
//   npm run smoke
const baseUrl = (process.env["BASE_URL"] ?? "").replace(/\/+$/, "");
const token = process.env["TOKEN"];
const adminToken = process.env["ADMIN_TOKEN"];
if (!baseUrl || !token) {
  console.error("Set BASE_URL and TOKEN first (see docs/phase-3-code-guide.md, section 7).");
  process.exit(1);
}

let failures = 0;

async function call(method: string, path: string, options: { token?: string | null; body?: unknown } = {}) {
  const auth = options.token === undefined ? token : options.token;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

/** Prints one line per check, e.g. "  PASS  GET /checks -> 200". */
async function expectStatus(label: string, expected: number, request: Promise<{ status: number; body: any }>) {
  const res = await request;
  const ok = res.status === expected;
  if (!ok) failures++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label} -> ${res.status}${ok ? "" : ` (expected ${expected}) ${JSON.stringify(res.body)}`}`);
  return res;
}

console.log(`Smoke test against ${baseUrl}\n`);

console.log("Login is enforced by API Gateway:");
await expectStatus("GET /checks without a token", 401, call("GET", "/checks", { token: null }));
await expectStatus("GET /checks with a broken token", 401, call("GET", "/checks", { token: "not-a-jwt" }));

console.log("\nUser routes:");
await expectStatus("GET /templates", 200, call("GET", "/templates"));
await expectStatus("GET /me/usage", 200, call("GET", "/me/usage"));
const created = await expectStatus(
  "POST /checks",
  201,
  call("POST", "/checks", {
    body: { name: "Smoke test", url: "https://example.com/", rules: [{ type: "status-equals", status: 200 }], intervalMinutes: 30 },
  }),
);
const id: string | undefined = created.body?.check?.id;
if (id) {
  await expectStatus("GET /checks", 200, call("GET", "/checks"));
  await expectStatus(`GET /checks/{id}`, 200, call("GET", `/checks/${id}`));
  await expectStatus(`PATCH /checks/{id} (pause)`, 200, call("PATCH", `/checks/${id}`, { body: { paused: true } }));
  await expectStatus(`GET /checks/{id}/results`, 200, call("GET", `/checks/${id}/results`));
  await expectStatus(`GET /checks/{id}/stats`, 200, call("GET", `/checks/${id}/stats?hours=24`));
  await expectStatus("POST /checks with a private URL is refused", 400, call("POST", "/checks", {
    body: { name: "Bad", url: "http://169.254.169.254/latest/meta-data/", rules: [{ type: "status-equals", status: 200 }], intervalMinutes: 5 },
  }));
  await expectStatus(`DELETE /checks/{id}`, 204, call("DELETE", `/checks/${id}`));
  await expectStatus(`GET /checks/{id} after delete`, 404, call("GET", `/checks/${id}`));
} else {
  failures++;
  console.log("  SKIP  the remaining check routes: no check was created");
}

console.log("\nAdmin routes:");
if (adminToken) {
  await expectStatus("GET /admin/health", 200, call("GET", "/admin/health", { token: adminToken }));
  await expectStatus("GET /admin/users", 200, call("GET", "/admin/users", { token: adminToken }));
  await expectStatus("GET /admin/usage", 200, call("GET", "/admin/usage", { token: adminToken }));
} else {
  console.log("  (ADMIN_TOKEN not set: only checking that a normal user is refused)");
}
await expectStatus("GET /admin/health as a normal user", 403, call("GET", "/admin/health"));

console.log(failures === 0 ? "\nAll smoke checks passed." : `\n${failures} smoke check(s) FAILED.`);
process.exitCode = failures === 0 ? 0 : 1;
