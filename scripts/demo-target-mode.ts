// Flips the demo target between "ok" and "failing" without redeploying. In "failing" mode its
// /ok and /slow endpoints answer 500, so the "Demo: OK" check fails and an alert email goes out.
//
//   npx tsx scripts/demo-target-mode.ts --mode failing
//   npx tsx scripts/demo-target-mode.ts --mode ok
//   npx tsx scripts/demo-target-mode.ts               (just shows the current mode)
//
// Needs HEARTBEATS_TABLE (or --table). PowerShell:
//   $env:HEARTBEATS_TABLE = (terraform -chdir=infra output -json table_names | ConvertFrom-Json).heartbeats
// Uses your default AWS CLI profile (it writes one item to DynamoDB).
import { parseArgs } from "node:util";
import { createDocumentClient } from "../src/aws/dynamo-store.js";
import { readDemoMode, writeDemoMode } from "../src/lambda/demo-target.js";

const { values } = parseArgs({ options: { mode: { type: "string" }, table: { type: "string" } } });
const table = values.table ?? process.env["HEARTBEATS_TABLE"];
if (!table) {
  console.error("Set HEARTBEATS_TABLE or pass --table (see the comment at the top of this file).");
  process.exit(1);
}
if (values.mode !== undefined && values.mode !== "ok" && values.mode !== "failing") {
  console.error('--mode must be "ok" or "failing"');
  process.exit(1);
}

const client = createDocumentClient();
if (values.mode) {
  await writeDemoMode(client, table, values.mode);
  console.log(`Demo target mode set to "${values.mode}".`);
}
console.log(`Current mode: ${await readDemoMode(client, table)}`);
