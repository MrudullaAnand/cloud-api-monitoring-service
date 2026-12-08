// The DynamoDB version of the Store. Same interface as InMemoryStore, so the API (and later the
// dispatcher and worker) do not know or care which one they are using.
//
// Tables (created by infra/dynamodb.tf; the test copy is in tests/dynamo-local.ts, keep them in sync):
//   users      PK userId                  (+ checkCount: how many checks the user has, for the limit)
//   checks     PK userId, SK id           (+ dueKey = "due", GSI "due-index": dueKey + nextRunAt)
//   results    PK pk = "userId#checkId", SK slot   (LSI "by-time": pk + timestamp; TTL expiresAt;
//                                                  + alertClaimedAt once the alert is being sent)
//   usage      PK userId, SK month
//   slots      PK checkId, SK slot        (TTL expiresAt: a claim is only needed for a day)
//   heartbeats PK name
//
// "Conditional write" = a write with a rule that DynamoDB checks and applies in one step on its
// server, e.g. "only add 1 if checkCount < 10". If the rule is false, nothing is written and the
// SDK throws ConditionalCheckFailedException. That is how we stay correct when two Lambdas run at once.
import { DynamoDBClient, type DynamoDBClientConfig } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
  type QueryCommandInput,
  type ScanCommandInput,
} from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { Heartbeat, Store, Usage, UsageField, User } from "../core/store.js";
import type { Check, Result } from "../core/types.js";

export interface DynamoTables {
  users: string;
  checks: string;
  results: string;
  usage: string;
  slots: string;
  heartbeats: string;
}

export const DUE_INDEX = "due-index";
export const RESULTS_BY_TIME_INDEX = "by-time";
const DUE_KEY = "due"; // every check has dueKey = "due", so one index query finds all due checks
const SLOT_CLAIM_SECONDS = 24 * 60 * 60;

type Item = Record<string, any>; // a raw DynamoDB item, before we turn it back into our types

/** Table names come from Lambda environment variables (set by Terraform). Missing -> crash at start-up. */
export function tablesFromEnv(env: Record<string, string | undefined>): DynamoTables {
  const name = z.string().min(3);
  const parsed = z
    .object({
      USERS_TABLE: name,
      CHECKS_TABLE: name,
      RESULTS_TABLE: name,
      USAGE_TABLE: name,
      SLOTS_TABLE: name,
      HEARTBEATS_TABLE: name,
    })
    .parse(env);
  return {
    users: parsed.USERS_TABLE,
    checks: parsed.CHECKS_TABLE,
    results: parsed.RESULTS_TABLE,
    usage: parsed.USAGE_TABLE,
    slots: parsed.SLOTS_TABLE,
    heartbeats: parsed.HEARTBEATS_TABLE,
  };
}

/** The "document" client converts plain JS objects to DynamoDB's typed format and back. */
export function createDocumentClient(config: DynamoDBClientConfig = {}): DynamoDBDocumentClient {
  return DynamoDBDocumentClient.from(new DynamoDBClient(config), {
    marshallOptions: { removeUndefinedValues: true },
  });
}

export class DynamoStore implements Store {
  private db: DynamoDBDocumentClient;
  private tables: DynamoTables;
  private now: () => Date;

  constructor(options: { client: DynamoDBDocumentClient; tables: DynamoTables; now?: () => Date }) {
    this.db = options.client;
    this.tables = options.tables;
    this.now = options.now ?? (() => new Date());
  }

  // ----- users -----

  // UpdateItem (not PutItem) so the checkCount attribute on the same item is left alone.
  async putUser(user: User) {
    const set = ["#email = :email", "#disabled = :disabled", "#createdAt = :createdAt"];
    const values: Item = { ":email": user.email, ":disabled": user.disabled, ":createdAt": user.createdAt };
    if (user.limits !== undefined) {
      set.push("#limits = :limits");
      values[":limits"] = user.limits;
    }
    await this.db.send(
      new UpdateCommand({
        TableName: this.tables.users,
        Key: { userId: user.userId },
        UpdateExpression: `SET ${set.join(", ")}${user.limits === undefined ? " REMOVE #limits" : ""}`,
        ExpressionAttributeNames: { "#email": "email", "#disabled": "disabled", "#createdAt": "createdAt", "#limits": "limits" },
        ExpressionAttributeValues: values,
      }),
    );
  }
  async getUser(userId: string) {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tables.users, Key: { userId } }));
    return Item ? toUser(Item) : undefined;
  }
  async listUsers() {
    return (await this.scanAll({ TableName: this.tables.users })).map(toUser);
  }

  // ----- checks -----

  async createCheck(check: Check, maxChecks: number) {
    // Step 1: reserve a place. DynamoDB adds 1 to checkCount ONLY IF it is below the limit,
    // checked and written in one step, so two parallel requests cannot both get the 10th place.
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tables.users,
          Key: { userId: check.userId },
          UpdateExpression: "ADD checkCount :one",
          ConditionExpression: "attribute_exists(userId) AND (attribute_not_exists(checkCount) OR checkCount < :max)",
          ExpressionAttributeValues: { ":one": 1, ":max": maxChecks },
        }),
      );
    } catch (error) {
      if (!isConditionFailed(error)) throw error;
      if (!(await this.getUser(check.userId))) throw new Error(`User ${check.userId} does not exist`);
      return false; // at the limit
    }

    // Step 2: save the check. If that fails, give the place back so the counter stays right.
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.tables.checks,
          Item: toCheckItem(check),
          ConditionExpression: "attribute_not_exists(id)", // never overwrite an existing check
        }),
      );
    } catch (error) {
      await this.changeCheckCount(check.userId, -1);
      throw error;
    }
    return true;
  }
  async putCheck(check: Check) {
    await this.db.send(new PutCommand({ TableName: this.tables.checks, Item: toCheckItem(check) }));
  }
  async getCheck(userId: string, checkId: string) {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tables.checks, Key: { userId, id: checkId } }));
    return Item ? toCheck(Item) : undefined;
  }
  async listChecks(userId: string) {
    const items = await this.queryAll({
      TableName: this.tables.checks,
      KeyConditionExpression: "userId = :u",
      ExpressionAttributeValues: { ":u": userId },
    });
    return items.map(toCheck);
  }
  async deleteCheck(userId: string, checkId: string) {
    const { Attributes } = await this.db.send(
      new DeleteCommand({ TableName: this.tables.checks, Key: { userId, id: checkId }, ReturnValues: "ALL_OLD" }),
    );
    if (!Attributes) return false; // nothing was there (or it belongs to someone else: different key)
    await this.changeCheckCount(userId, -1);
    return true;
  }
  async updateNextRunAt(userId: string, checkId: string, nextRunAt: string) {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tables.checks,
          Key: { userId, id: checkId },
          UpdateExpression: "SET nextRunAt = :next",
          ConditionExpression: "attribute_exists(id)", // never re-create a check deleted meanwhile
          ExpressionAttributeValues: { ":next": nextRunAt },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailed(error)) return false;
      throw error;
    }
  }
  async listDueChecks(now: Date) {
    // ISO timestamps sort correctly as text, so "nextRunAt <= now" works on strings.
    const items = await this.queryAll({
      TableName: this.tables.checks,
      IndexName: DUE_INDEX,
      KeyConditionExpression: "dueKey = :due AND nextRunAt <= :now",
      ExpressionAttributeValues: { ":due": DUE_KEY, ":now": now.toISOString() },
    });
    return items.map(toCheck);
  }

  /** Adds `by` to the user's checkCount, but never below 0. A missing user or counter is left alone. */
  private async changeCheckCount(userId: string, by: number) {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tables.users,
          Key: { userId },
          UpdateExpression: "ADD checkCount :by",
          ConditionExpression: "checkCount >= :min",
          ExpressionAttributeValues: { ":by": by, ":min": -by },
        }),
      );
    } catch (error) {
      if (!isConditionFailed(error)) throw error;
    }
  }

  // ----- dispatch slots -----

  async claimSlot(checkId: string, slot: string) {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.tables.slots,
          Item: { checkId, slot, expiresAt: Math.floor(Date.parse(slot) / 1000) + SLOT_CLAIM_SECONDS },
          ConditionExpression: "attribute_not_exists(checkId)", // only the first claim succeeds
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailed(error)) return false;
      throw error;
    }
  }

  // ----- results -----

  async putResult(result: Result) {
    await this.db.send(new PutCommand({ TableName: this.tables.results, Item: toResultItem(result) }));
  }
  async putResultIfAbsent(result: Result) {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.tables.results,
          Item: toResultItem(result),
          // An expired result that TTL has not deleted yet counts as absent (same as InMemoryStore).
          ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :nowSec",
          ExpressionAttributeValues: { ":nowSec": this.nowSeconds() },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailed(error)) return false;
      throw error;
    }
  }
  async claimAlert(userId: string, checkId: string, slot: string) {
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.tables.results,
          Key: { pk: resultPk(userId, checkId), slot },
          UpdateExpression: "SET alertClaimedAt = :now",
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(alertClaimedAt) AND expiresAt > :nowSec",
          ExpressionAttributeValues: { ":now": this.now().toISOString(), ":nowSec": this.nowSeconds() },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionFailed(error)) return false;
      throw error;
    }
  }
  async releaseAlert(userId: string, checkId: string, slot: string) {
    await this.db.send(
      new UpdateCommand({
        TableName: this.tables.results,
        Key: { pk: resultPk(userId, checkId), slot },
        UpdateExpression: "REMOVE alertClaimedAt",
        ConditionExpression: "attribute_exists(pk)", // do not create an empty item
      }),
    ).catch((error: unknown) => {
      if (!isConditionFailed(error)) throw error;
    });
  }
  async getResult(userId: string, checkId: string, slot: string) {
    const { Item } = await this.db.send(
      new GetCommand({ TableName: this.tables.results, Key: { pk: resultPk(userId, checkId), slot } }),
    );
    return Item && Item["expiresAt"] > this.nowSeconds() ? toResult(Item) : undefined;
  }
  async listResults(userId: string, checkId: string, from: Date, to: Date) {
    const items = await this.queryAll({
      TableName: this.tables.results,
      IndexName: RESULTS_BY_TIME_INDEX,
      KeyConditionExpression: "pk = :pk AND #ts BETWEEN :from AND :to",
      // TTL deletes expired items only "eventually" (can take days), so hide them ourselves.
      FilterExpression: "expiresAt > :nowSec",
      ExpressionAttributeNames: { "#ts": "timestamp" }, // "timestamp" is a DynamoDB reserved word
      ExpressionAttributeValues: {
        ":pk": resultPk(userId, checkId),
        ":from": from.toISOString(),
        ":to": to.toISOString(),
        ":nowSec": this.nowSeconds(),
      },
      ScanIndexForward: true, // oldest first
    });
    return items.map(toResult);
  }
  async listRecentResults(userId: string, checkId: string, limit: number) {
    // One page only, newest first. Limit is applied BEFORE the expiry filter, which is fine here:
    // if one of the newest N has expired, every older result has expired too.
    const { Items = [] } = await this.db.send(
      new QueryCommand({
        TableName: this.tables.results,
        IndexName: RESULTS_BY_TIME_INDEX,
        KeyConditionExpression: "pk = :pk",
        FilterExpression: "expiresAt > :nowSec",
        ExpressionAttributeValues: { ":pk": resultPk(userId, checkId), ":nowSec": this.nowSeconds() },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return Items.map(toResult);
  }
  async countResultsSince(from: Date) {
    // A Scan reads the whole table. Fine at course scale (admin page only); see the Phase 3 guide.
    const items = await this.scanAll({
      TableName: this.tables.results,
      FilterExpression: "#ts >= :from AND expiresAt > :nowSec",
      ProjectionExpression: "passed",
      ExpressionAttributeNames: { "#ts": "timestamp" },
      ExpressionAttributeValues: { ":from": from.toISOString(), ":nowSec": this.nowSeconds() },
    });
    return { total: items.length, failed: items.filter((item) => item["passed"] === false).length };
  }

  // ----- usage counters -----

  async getUsage(userId: string, month: string) {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tables.usage, Key: { userId, month } }));
    return toUsage(userId, month, Item);
  }
  async incrementUsage(userId: string, month: string, field: UsageField, by = 1) {
    const update = (expression: string, condition?: string) =>
      this.db.send(
        new UpdateCommand({
          TableName: this.tables.usage,
          Key: { userId, month },
          UpdateExpression: expression,
          ConditionExpression: condition,
          ExpressionAttributeNames: { "#f": field },
          ExpressionAttributeValues: condition ? { ":by": by, ":min": -by } : { ":by": by },
          ReturnValues: "ALL_NEW",
        }),
      );

    if (by >= 0) return toUsage(userId, month, (await update("ADD #f :by")).Attributes);
    // Going down: subtract only if the result stays >= 0; otherwise set the counter to 0.
    try {
      return toUsage(userId, month, (await update("ADD #f :by", "#f >= :min")).Attributes);
    } catch (error) {
      if (!isConditionFailed(error)) throw error;
      const { Attributes } = await this.db.send(
        new UpdateCommand({
          TableName: this.tables.usage,
          Key: { userId, month },
          UpdateExpression: "SET #f = :zero",
          ExpressionAttributeNames: { "#f": field },
          ExpressionAttributeValues: { ":zero": 0 },
          ReturnValues: "ALL_NEW",
        }),
      );
      return toUsage(userId, month, Attributes);
    }
  }

  // ----- heartbeats -----

  async recordHeartbeat(heartbeat: Heartbeat) {
    await this.db.send(new PutCommand({ TableName: this.tables.heartbeats, Item: heartbeat }));
  }
  async getHeartbeat(name: string) {
    const { Item } = await this.db.send(new GetCommand({ TableName: this.tables.heartbeats, Key: { name } }));
    return Item ? { name: Item["name"], at: Item["at"], details: Item["details"] ?? {} } : undefined;
  }

  // ----- helpers -----

  private nowSeconds() {
    return Math.floor(this.now().getTime() / 1000);
  }

  // DynamoDB returns at most 1 MB per call; LastEvaluatedKey says "there is more, ask again from here".
  private async queryAll(input: QueryCommandInput): Promise<Item[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const page = await this.db.send(new QueryCommand({ ...input, ExclusiveStartKey: start }));
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }
  private async scanAll(input: ScanCommandInput): Promise<Item[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const page = await this.db.send(new ScanCommand({ ...input, ExclusiveStartKey: start }));
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }
}

// ---------- item <-> type mapping (extra key attributes stay inside this file) ----------

function isConditionFailed(error: unknown): boolean {
  return error instanceof Error && error.name === "ConditionalCheckFailedException";
}

function resultPk(userId: string, checkId: string) {
  return `${userId}#${checkId}`;
}

function toUser(item: Item): User {
  const user: User = { userId: item["userId"], email: item["email"], disabled: item["disabled"], createdAt: item["createdAt"] };
  if (item["limits"] !== undefined) user.limits = item["limits"];
  return user;
}

function toCheckItem(check: Check): Item {
  return { ...check, dueKey: DUE_KEY };
}
function toCheck(item: Item): Check {
  const { dueKey: _dueKey, ...check } = item;
  return check as Check;
}

function toResultItem(result: Result): Item {
  return { ...result, pk: resultPk(result.userId, result.checkId) };
}
function toResult(item: Item): Result {
  const { pk: _pk, alertClaimedAt: _alertClaimedAt, ...result } = item;
  return result as Result;
}

function toUsage(userId: string, month: string, item: Item | undefined): Usage {
  return { userId, month, checks: item?.["checks"] ?? 0, runs: item?.["runs"] ?? 0, alerts: item?.["alerts"] ?? 0 };
}
