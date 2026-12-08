// Our own demo API ("demo target"): something predictable for the checks to call, so the project
// never depends on someone else's public API. It is a Lambda with a public Function URL.
// It holds no secrets and no user data.
//
//   /ok          200 {"status":"ok"}              (500 when the mode is "failing")
//   /slow?ms=N   waits N ms (max 5000), then 200  (500 when the mode is "failing")
//   /fail        always 500
//   /flaky       500 about 30% of the time
//   /status      200 {"mode": "ok" | "failing"}
//
// The mode is one item in the heartbeats table (name "demo-target-mode"). Flip it with
// scripts/demo-target-mode.ts to make /ok fail on purpose, without redeploying.
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { createDocumentClient } from "../aws/dynamo-store.js";

export const DEMO_MODE_KEY = "demo-target-mode";
export const MAX_SLOW_MS = 5000;
export const FLAKY_FAILURE_RATE = 0.3;
export type DemoMode = "ok" | "failing";

/** The Function URL event (same "payload 2.0" shape as the HTTP API). */
export interface FunctionUrlEvent {
  rawPath: string;
  queryStringParameters?: Record<string, string | undefined>;
}

export interface DemoDeps {
  readMode: () => Promise<DemoMode>;
  random?: () => number; // replaceable in tests (flaky)
  sleep?: (ms: number) => Promise<void>; // replaceable in tests (slow)
}

const reply = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

export function createDemoTargetHandler(deps: DemoDeps) {
  const random = deps.random ?? Math.random;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return async (event: FunctionUrlEvent) => {
    const path = event.rawPath.replace(/\/+$/, "") || "/";
    const time = new Date().toISOString();
    switch (path) {
      case "/ok":
        return (await deps.readMode()) === "failing" ? reply(500, { status: "failing", time }) : reply(200, { status: "ok", time });
      case "/slow": {
        const asked = Number(event.queryStringParameters?.["ms"] ?? 1000);
        const ms = Number.isFinite(asked) ? Math.min(Math.max(Math.round(asked), 0), MAX_SLOW_MS) : 1000;
        if ((await deps.readMode()) === "failing") return reply(500, { status: "failing", time });
        await sleep(ms);
        return reply(200, { status: "ok", sleptMs: ms, time });
      }
      case "/fail":
        return reply(500, { status: "error", message: "This endpoint always fails (on purpose)", time });
      case "/flaky":
        return random() < FLAKY_FAILURE_RATE ? reply(500, { status: "flaky-failure", time }) : reply(200, { status: "ok", time });
      case "/status":
        return reply(200, { mode: await deps.readMode(), endpoints: ["/ok", "/slow?ms=N", "/fail", "/flaky", "/status"], time });
      default:
        return reply(404, { status: "not-found", path });
    }
  };
}

// ---------- reading and writing the mode (the item looks like a heartbeat: name, at, details) ----------

export async function readDemoMode(client: DynamoDBDocumentClient, tableName: string): Promise<DemoMode> {
  const { Item } = await client.send(new GetCommand({ TableName: tableName, Key: { name: DEMO_MODE_KEY } }));
  return Item?.["details"]?.["mode"] === "failing" ? "failing" : "ok"; // no item yet = "ok"
}

export async function writeDemoMode(client: DynamoDBDocumentClient, tableName: string, mode: DemoMode): Promise<void> {
  await client.send(
    new PutCommand({ TableName: tableName, Item: { name: DEMO_MODE_KEY, at: new Date().toISOString(), details: { mode } } }),
  );
}

let fromEnv: ReturnType<typeof createDemoTargetHandler> | undefined;

export async function handler(event: FunctionUrlEvent) {
  if (!fromEnv) {
    const table = z.string().min(3).parse(process.env["HEARTBEATS_TABLE"]);
    const client = createDocumentClient();
    fromEnv = createDemoTargetHandler({ readMode: () => readDemoMode(client, table) });
  }
  return fromEnv(event);
}
