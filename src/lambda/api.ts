// Entry point of the API Lambda (bundled by scripts/build-lambda.ts into dist/lambda-api/index.mjs).
//
// Everything outside `handler` runs once per Lambda container ("cold start") and is then reused
// for every request that container serves: the DynamoDB client, the routes, the logger.
import { createApi } from "../api/app.js";
import { createDocumentClient, DynamoStore, tablesFromEnv } from "../aws/dynamo-store.js";
import { sqsQueueFromEnv } from "../aws/sqs-queue.js";
import { createLogger } from "../core/logger.js";
import { createLambdaHandler, type HttpApiEvent } from "./http-api.js";

const logger = createLogger({ service: "api" });

// The dev server's fake login is never part of this bundle, and nothing here reads DEV_AUTH.
// If someone sets it on the Lambda anyway, say clearly that it does nothing.
if (process.env["DEV_AUTH"] !== undefined) {
  logger.warn("DEV_AUTH is set but ignored in Lambda: identity comes only from the Cognito token");
}

const store = new DynamoStore({ client: createDocumentClient(), tables: tablesFromEnv(process.env) });
// The API only READS queue numbers (depth, dead letters) for /admin/health; it never sends jobs.
const api = createApi({ store, queue: sqsQueueFromEnv(process.env), logger });
const lambdaHandler = createLambdaHandler(api);

export const handler = (event: HttpApiEvent) => lambdaHandler(event);
