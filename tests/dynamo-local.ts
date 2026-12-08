// A local DynamoDB for tests: "dynalite", a DynamoDB emulator written in JavaScript that runs inside
// the test process (no Java, no Docker, no AWS account). It speaks the real DynamoDB HTTP API, so
// DynamoStore talks to it with the normal AWS SDK, just pointed at http://127.0.0.1:<port>.
//
// Limits: it is an emulator, not DynamoDB. It does not delete expired items (TTL) and does not
// throttle. The real tables are checked by scripts/smoke.ts after deployment.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { CreateTableCommand, DynamoDBClient, ScanCommand, type CreateTableCommandInput } from "@aws-sdk/client-dynamodb";
import dynalite from "dynalite";
import { createDocumentClient, DUE_INDEX, DynamoStore, RESULTS_BY_TIME_INDEX, type DynamoTables } from "../src/aws/dynamo-store.js";

export interface LocalDynamo {
  endpoint: string;
  close(): Promise<void>;
}

export async function startLocalDynamo(): Promise<LocalDynamo> {
  // 0 ms: tables become ACTIVE immediately instead of after a simulated delay.
  const server = dynalite({ createTableMs: 0, deleteTableMs: 0, updateTableMs: 0 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const clientConfig = (endpoint: string) => ({
  endpoint,
  region: "eu-north-1",
  credentials: { accessKeyId: "local", secretAccessKey: "local" }, // dynalite accepts anything
});

/** Creates brand-new, empty tables with random names, so every test starts clean. */
export async function createLocalTables(endpoint: string): Promise<DynamoTables> {
  const prefix = `t${randomUUID().slice(0, 8)}`;
  const tables: DynamoTables = {
    users: `${prefix}-users`,
    checks: `${prefix}-checks`,
    results: `${prefix}-results`,
    usage: `${prefix}-usage`,
    slots: `${prefix}-slots`,
    heartbeats: `${prefix}-heartbeats`,
  };
  const raw = new DynamoDBClient(clientConfig(endpoint));
  for (const definition of tableDefinitions(tables)) await raw.send(new CreateTableCommand(definition));
  raw.destroy();
  return tables;
}

/** A DynamoStore on new, empty local tables. */
export async function createLocalDynamoStore(endpoint: string, options: { now?: () => Date } = {}): Promise<DynamoStore> {
  const tables = await createLocalTables(endpoint);
  return new DynamoStore({ client: createDocumentClient(clientConfig(endpoint)), tables, now: options.now });
}

/** How many items a local table holds (tests only). */
export async function countItems(endpoint: string, tableName: string): Promise<number> {
  const raw = new DynamoDBClient(clientConfig(endpoint));
  const { Count = 0 } = await raw.send(new ScanCommand({ TableName: tableName, Select: "COUNT" }));
  raw.destroy();
  return Count;
}

// ---- The same keys and indexes as infra/dynamodb.tf. Change both together. ----

const capacity = { ReadCapacityUnits: 1, WriteCapacityUnits: 1 };
const S = "S" as const;

function tableDefinitions(t: DynamoTables): CreateTableCommandInput[] {
  return [
    {
      TableName: t.users,
      AttributeDefinitions: [{ AttributeName: "userId", AttributeType: S }],
      KeySchema: [{ AttributeName: "userId", KeyType: "HASH" }],
      ProvisionedThroughput: capacity,
    },
    {
      TableName: t.checks,
      AttributeDefinitions: [
        { AttributeName: "userId", AttributeType: S },
        { AttributeName: "id", AttributeType: S },
        { AttributeName: "dueKey", AttributeType: S },
        { AttributeName: "nextRunAt", AttributeType: S },
      ],
      KeySchema: [
        { AttributeName: "userId", KeyType: "HASH" },
        { AttributeName: "id", KeyType: "RANGE" },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: DUE_INDEX,
          KeySchema: [
            { AttributeName: "dueKey", KeyType: "HASH" },
            { AttributeName: "nextRunAt", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
          ProvisionedThroughput: capacity,
        },
      ],
      ProvisionedThroughput: capacity,
    },
    {
      TableName: t.results,
      AttributeDefinitions: [
        { AttributeName: "pk", AttributeType: S },
        { AttributeName: "slot", AttributeType: S },
        { AttributeName: "timestamp", AttributeType: S },
      ],
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "slot", KeyType: "RANGE" },
      ],
      LocalSecondaryIndexes: [
        {
          IndexName: RESULTS_BY_TIME_INDEX,
          KeySchema: [
            { AttributeName: "pk", KeyType: "HASH" },
            { AttributeName: "timestamp", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
        },
      ],
      ProvisionedThroughput: capacity,
    },
    {
      TableName: t.usage,
      AttributeDefinitions: [
        { AttributeName: "userId", AttributeType: S },
        { AttributeName: "month", AttributeType: S },
      ],
      KeySchema: [
        { AttributeName: "userId", KeyType: "HASH" },
        { AttributeName: "month", KeyType: "RANGE" },
      ],
      ProvisionedThroughput: capacity,
    },
    {
      TableName: t.slots,
      AttributeDefinitions: [
        { AttributeName: "checkId", AttributeType: S },
        { AttributeName: "slot", AttributeType: S },
      ],
      KeySchema: [
        { AttributeName: "checkId", KeyType: "HASH" },
        { AttributeName: "slot", KeyType: "RANGE" },
      ],
      ProvisionedThroughput: capacity,
    },
    {
      TableName: t.heartbeats,
      AttributeDefinitions: [{ AttributeName: "name", AttributeType: S }],
      KeySchema: [{ AttributeName: "name", KeyType: "HASH" }],
      ProvisionedThroughput: capacity,
    },
  ];
}
