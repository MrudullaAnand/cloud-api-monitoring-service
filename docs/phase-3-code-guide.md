# Phase 3 code guide: the first AWS slice

This guide is for someone who knows Playwright and TypeScript test automation but is new to the
cloud. It builds on [phase-1-code-guide.md](phase-1-code-guide.md) and
[phase-2-code-guide.md](phase-2-code-guide.md).

---

## 1. What Phase 3 built, in plain words

Phase 2 ran the API on your laptop with an in-memory "database" and a fake login header.
Phase 3 runs **the same API code on AWS**, with a **real login** and a **real database**:

- **Cognito** (AWS's login service) stores users and passwords and hands out signed tokens.
  It has two groups, `user` and `admin`.
- **API Gateway** (HTTP API) gives the API a public HTTPS address. It checks the token on
  every request *before* our code runs. A missing or bad token gets `401` and costs nothing.
- **One Lambda function** runs the Phase 2 API. A Lambda is a function that AWS starts when a
  request arrives. There is no server to manage, and you pay only while it runs.
- **DynamoDB** (AWS's key-value database) holds six tables shaped exactly like the in-memory store.
- **Terraform** describes all of it as code in `infra/`. `terraform apply` creates it,
  `terraform destroy` removes it.

Also new:

- **`DynamoStore`**: the DynamoDB version of the `Store` interface. It uses conditional writes
  (explained in section 3) so that two requests at the same moment cannot break the rules.
- **Two store methods**: `createCheck(check, maxChecks)` applies the 10-check limit atomically, so
  two parallel POSTs cannot both create check number 10. `putResultIfAbsent(result)` means
  "first result for a slot wins".
- **A Lambda adapter** that translates API Gateway's HTTP API events into the Phase 2 event shape,
  including the Cognito groups claim, which arrives as a string like `"[user admin]"`.
- **Store contract tests**: the same store tests now run against `InMemoryStore` *and*
  `DynamoStore` on a local DynamoDB emulator.
- **Scripts** to create test users, make an admin, get a token, and smoke-test the deployed API.

What is **not** deployed yet: the 5-minute timer, the queue, the runner and alert emails. Checks
can be created on AWS, but nothing runs them until Phase 4.

---

## 2. File map

```
infra/                          NEW: Terraform (all AWS resources)
  versions.tf      Terraform + provider versions (aws 6.x, archive 2.x)
  providers.tf     region, default tags (Project = project_name), local.name prefix
  variables.tf     region, project name, capacity, Lambda memory/timeout, CORS, throttling, Cognito flags
  dynamodb.tf      6 tables: users, checks (+ due-index), results (+ by-time, TTL), usage, slots (TTL), heartbeats
  cognito.tf       user pool (Lite tier), app client (no secret), groups user + admin
  lambda.tf        zip of dist/lambda-api, log group (14 days), Lambda, IAM role + least-privilege policy
  apigateway.tf    HTTP API, CORS, JWT authorizer, 13 routes, $default stage with throttling, invoke permission
  outputs.tf       api_url, user_pool_id, app_client_id, table_names, ...
  .terraform.lock.hcl  exact provider versions (committed, like package-lock.json)

src/aws/dynamo-store.ts         NEW: DynamoStore implements Store; tablesFromEnv; createDocumentClient
src/lambda/                     NEW
  http-api.ts      HTTP API (payload 2.0) event -> Phase 2 ApiEvent; claims adapter; createLambdaHandler
  api.ts           the Lambda entry point: createApi({ store: DynamoStore, queue: NotDeployedQueue })
  no-queue.ts      stand-in Queue until Phase 4 (depth 0; sending throws)
src/core/store.ts               CHANGED: + createCheck(check, maxChecks), + putResultIfAbsent(result)
src/core/worker.ts              CHANGED: saves the result with putResultIfAbsent
src/api/checks.ts               CHANGED: POST /checks uses store.createCheck for the limit

scripts/                        NEW
  build-lambda.ts      esbuild -> dist/lambda-api/index.mjs (one file, ~1 MB) + source map
  cognito.ts           shared helpers for the three Cognito scripts
  create-test-user.ts  user with a permanent password, in group "user"
  make-admin.ts        adds a user to group "admin"
  get-token.ts         signs in, prints the ID token
  smoke.ts             17 checks against the deployed API (BASE_URL + TOKEN [+ ADMIN_TOKEN])

tests/                          NEW / CHANGED
  store.spec.ts        now a CONTRACT: every test runs on InMemoryStore and DynamoStore (56 tests)
  dynamo-local.ts      starts dynalite (local DynamoDB) and creates the tables (copy of dynamodb.tf keys)
  dynalite.d.ts        TypeScript types for dynalite
  lambda.spec.ts       adapter, claims, DEV_AUTH ignored, handler on DynamoStore, real entry module (20 tests)
```

New npm scripts: `build:lambda`, `create-test-user`, `make-admin`, `get-token`, `smoke`.
New packages: `@aws-sdk/client-dynamodb` and `@aws-sdk/lib-dynamodb` (runtime);
`esbuild`, `dynalite` and `@aws-sdk/client-cognito-identity-provider` (dev only).

### `src/aws/dynamo-store.ts`
- Same methods as `InMemoryStore`, so the API code does not know which store it is using.
- Uses the **document client** from `lib-dynamodb`, which converts plain JS objects to DynamoDB's
  typed format (`{ "S": "abc" }`) and back.
- Extra key attributes (`pk` on results, `dueKey` on checks, `checkCount` on users) are added on
  write and removed on read, so callers get exactly the `Check`/`Result`/`User` they saved.
- `queryAll`/`scanAll` follow `LastEvaluatedKey`: DynamoDB returns at most 1 MB per call and says
  "there is more" with that key.
- Expired results are filtered on every read, because TTL deletes items only "eventually"
  (often within a day or two, but not guaranteed).

### `src/lambda/http-api.ts`
- Phase 2 handlers expect the REST API event shape (`httpMethod`, `path`,
  `authorizer.claims`). The HTTP API sends payload format 2.0 (`requestContext.http.method`,
  `rawPath`, `authorizer.jwt.claims`). `toApiEvent` translates; nothing in `src/api/` changed for it.
- `claimsFromJwt` copies the verified claims and turns `cognito:groups` into a plain array:
  `"[admin]"` becomes `["admin"]`, `"[user admin]"` becomes `["user", "admin"]`. Plain strings,
  comma lists and real arrays also work.
- Identity comes **only** from `authorizer.jwt.claims`. Headers such as `x-dev-user` are ignored,
  and `DEV_AUTH` is never read (the dev server is not even in the bundle).

### `src/lambda/api.ts`
- Runs once per Lambda container (a "cold start"): reads table names from environment variables
  (set by Terraform), builds the DynamoDB client and the routes, and reuses them for later
  requests. A missing table variable crashes the cold start with a clear zod error.
- If `DEV_AUTH` is set on the Lambda anyway, it logs a warning that it is ignored.

---

## 3. How the pieces connect

```
 Browser / curl / smoke.ts
        |  1. sign in (email + password)                 +-----------------+
        +----------------------------------------------->|  Cognito        |
        |  <------------- ID token (JWT, 1 hour) --------|  user pool      |
        |                                                 |  groups: user,  |
        |  2. HTTPS request + "Authorization: Bearer <token>"   admin       |
        v                                                 +-----------------+
 +------------------------------+     public keys (JWKS)          ^
 | API Gateway (HTTP API)       |---------------------------------+
 |  - CORS answers              |   3. JWT authorizer: signature, expiry,
 |  - throttling 10 rps/20 burst|      issuer, audience (our app client)
 |  - 13 routes, all need a JWT |   bad/missing token -> 401, Lambda not called
 +------------------------------+
        |  4. event (payload 2.0) with authorizer.jwt.claims
        v
 +------------------------------+        +---------------------------------------+
 | API Lambda (Node 22, arm64)  |  5.    | DynamoDB (PROVISIONED, 2 units each)  |
 |  http-api.ts  -> ApiEvent    |------->|  users, checks, results, usage,       |
 |  createApi (Phase 2 router)  |  IAM   |  slots, heartbeats                    |
 |  DynamoStore                 |  role  +---------------------------------------+
 +------------------------------+
        |  6. JSON log lines
        v
 CloudWatch Logs  /aws/lambda/cloud-api-monitoring-service-api  (kept 14 days)
```

**Three security layers, each doing one job:**

1. **API Gateway's JWT authorizer**: "is this a real, unexpired token from *our* user pool, made
   for *our* app client?" If not: `401`, and our code never runs.
2. **Our code (`auth.ts`)**: "which user is this, and are they in the right group? Is the account
   disabled?" (`403`), and tenant isolation (the identical `404`).
3. **The Lambda's IAM role**: even if our code had a bug, the Lambda can only call the DynamoDB
   actions listed in `lambda.tf`, only on these tables. It cannot read the slots table at all.

**Conditional writes (how the limit stays correct).** A conditional write is a write with a rule
attached, which DynamoDB checks and applies as one step on its side: "add 1 to `checkCount`
**only if** `checkCount < 10`". If the rule is false, nothing changes and the SDK throws
`ConditionalCheckFailedException`. Two Lambdas running the same request at the same moment cannot
both pass, because DynamoDB handles writes to one item one at a time. Used for:

| What | Rule | If the rule fails |
|---|---|---|
| `createCheck` (the 10-check limit) | user exists AND `checkCount < maxChecks` | return false, so the API answers 409 |
| saving the new check | `attribute_not_exists(id)` (never overwrite) | give the place back (counter -1) |
| `claimSlot` | `attribute_not_exists(checkId)` | return false ("already queued") |
| `putResultIfAbsent` | no result yet, or the old one has expired | return false (first result wins) |
| counters going down | value stays >= 0 | set to 0 / leave alone |

---

## 4. Request flow: from the browser to DynamoDB

Alice (group `user`) creates a check. Her ID token is valid.

1. **Browser → API Gateway**: `POST https://<id>.execute-api.eu-north-1.amazonaws.com/checks`
   with `Authorization: Bearer eyJ...` and a JSON body.
   (A browser on another site first sends an `OPTIONS` "CORS preflight". API Gateway answers it
   itself, using `cors_allowed_origins`.)
2. **JWT authorizer**: downloads (and caches) Cognito's public keys, checks the signature, `exp`,
   `iss` = our user pool, `aud` = our app client id. All good → continue. Otherwise → `401
   {"message":"Unauthorized"}`.
3. **Throttling**: over 10 requests per second on average (bursts up to 20) → `429`. This keeps
   one runaway script from using up the free tier or the account's Lambda limit of 10.
4. **Route match**: `POST /checks` is one of the 13 routes → the Lambda integration.
   An unknown path or wrong method → API Gateway's own `404 {"message":"Not Found"}`.
5. **Lambda event** (payload 2.0, shortened):
   ```json
   { "rawPath": "/checks", "body": "{...}", "requestContext": { "requestId": "abc=",
     "http": { "method": "POST" },
     "authorizer": { "jwt": { "claims": { "sub": "1a2b...", "email": "alice@example.com",
                                          "cognito:groups": "[user]" } } } } }
   ```
6. **`http-api.ts`** turns it into the Phase 2 `ApiEvent` with
   `requestContext.authorizer.claims = { sub, email, "cognito:groups": ["user"] }`.
7. **Phase 2 router and `checks.createCheck`**: `requireActiveUser` reads the claims (`userId` =
   `sub`), loads alice's record from the **users** table (`GetItem`), creating it on her first
   request (`UpdateItem`), and checks that she is not disabled. The body is validated with zod and
   the URL passes the SSRF check (the Lambda does the DNS lookup).
8. **`DynamoStore.createCheck`**: `UpdateItem` on users, `ADD checkCount 1` only if
   `checkCount < 10`. Then `PutItem` on **checks** (`userId` + `id`, plus `dueKey = "due"`).
   Then `UpdateItem ADD checks 1` on **usage** for `2026-12`.
9. **Response**: `201 {"check": {...}}` with an `x-request-id` header. The Lambda returns
   `{ statusCode, headers, body }`, which API Gateway sends back as the HTTP response.
10. **Logs**: one JSON line per request (`method`, `path`, `status`, `ms`, `requestId`) in
    CloudWatch. Search them with Logs Insights, e.g. `filter requestId = "abc="`.

Bob asking for alice's check (`GET /checks/<alice-id>`) makes the Lambda call `GetItem` with key
`userId = bob, id = <alice-id>`. That item does not exist, so bob gets the same `404 Check not found`
as for a made-up id.

---

## 5. Terraform walkthrough

Terraform reads every `.tf` file in `infra/` as one configuration. The order of files does not
matter; Terraform works out the order from the references (`aws_lambda_function.api` uses
`aws_iam_role.api.arn`, so the role is created first).

| File | What it creates | Worth knowing |
|---|---|---|
| `versions.tf` | nothing | Pins provider major versions; state stays local (no backend) |
| `providers.tf` | nothing | Region from `var.aws_region`; `default_tags` adds `Project` and `ManagedBy` to every taggable resource; credentials come from your default AWS CLI profile |
| `variables.tf` | nothing | Every setting has a safe default. `project_name` is validated (3-36 chars), which keeps every derived name inside AWS limits, so no short `cams` prefix was needed |
| `dynamodb.tf` | 6 tables | PROVISIONED, 2 read + 2 write units each (variables). `checks` has a **global** index `due-index` (`dueKey` + `nextRunAt`) for the Phase 4 dispatcher. `results` has a **local** index `by-time` (same `pk`, sorted by `timestamp`); local indexes can only be created with the table, so it is there from day one. TTL on `results.expiresAt` and `slots.expiresAt` |
| `cognito.tf` | pool, client, 2 groups | Email is the user name. Password: 12+ chars, upper, lower, digit. Self sign-up off (`allow_self_signup`). Client has **no secret** (browsers cannot keep one) and allows SRP (browser) + refresh + password flow (scripts). Tokens last 60 minutes |
| `lambda.tf` | zip, log group, Lambda, role, policy | Zips `dist/lambda-api/` (so **build first**). Node 22 on **arm64** (cheaper). 256 MB, 10 s. **No reserved concurrency** (the account quota is 10). The policy lists exact actions per table, see below |
| `apigateway.tf` | API, authorizer, integration, 13 routes, stage, permission | HTTP API (cheaper and simpler than REST API, and has a built-in JWT authorizer). `$default` stage = no `/prod` in the URL, auto-deploy. Throttling 10/20 |
| `outputs.tf` | nothing | Values you need afterwards: `api_url`, `user_pool_id`, `app_client_id`, `table_names`, ... |

**The Lambda's permissions (least privilege).** Worked out from which store methods the 13 routes call:

| Table | Actions | Why |
|---|---|---|
| users | GetItem, UpdateItem, Scan | load/auto-create user, `putUser`, `checkCount`; admin lists users |
| checks | GetItem, PutItem, DeleteItem, Query | get/create/update/delete one check; list one user's checks |
| results (+ `by-time` index) | Query, Scan | results list and stats; admin health totals |
| usage | GetItem, UpdateItem | `/me/usage`; counters |
| heartbeats | GetItem | admin health "last dispatcher run" |
| slots | none | only the Phase 4 dispatcher needs it |
| its own log group | CreateLogStream, PutLogEvents | log stream names are generated at run time, hence `<log-group-arn>:*`, the only pattern in the policy |

The **Lambda permission** (`aws_lambda_permission`) works the other way round: it lets API
Gateway call the Lambda, limited to this one API (`<api execution arn>/*/*` = any stage and route
of this API).

What `terraform plan` shows today: **32 to add, 0 to change, 0 to destroy**:
6 tables, 4 Cognito resources, 5 Lambda/IAM/log resources (role, policy, log group, function,
permission), and 17 API Gateway resources (API, authorizer, integration, stage, 13 routes).

---

## 6. How to deploy

You run these yourself. Claude never runs `apply` or `destroy`.

**Before the first deploy (once):**
- AWS CLI configured: `aws sts get-caller-identity` shows your CLI-only IAM user, and
  `aws configure get region` says `eu-north-1`.
- A **budget alarm** in the Billing console (e.g. $1 with an email), so a mistake cannot run up a bill.
- Terraform 1.6+ (`terraform version`). If `terraform` or `aws` is "not found", open a new terminal.
  winget adds them to PATH only for terminals started after the install.

**Deploy (PowerShell, from the project root):**

```powershell
npm ci                         # install exact package versions
npm run typecheck; npm test    # 264 tests, all green
npm run build:lambda           # -> dist/lambda-api/index.mjs (needed by terraform plan)

terraform -chdir=infra init    # first time, or after changing providers
terraform -chdir=infra plan -out tfplan    # read the plan: 32 to add, 0 to change, 0 to destroy
terraform -chdir=infra apply tfplan        # creates everything (about 1-2 minutes)
```

(`-out tfplan` saves the exact plan you read, so `apply` does exactly that. The `tfplan` file is
git-ignored.)

**Create users and get tokens:**

```powershell
$env:USER_POOL_ID  = terraform -chdir=infra output -raw user_pool_id
$env:APP_CLIENT_ID = terraform -chdir=infra output -raw app_client_id
$env:BASE_URL      = terraform -chdir=infra output -raw api_url

npx tsx scripts/create-test-user.ts --email alice@example.com     # prints a generated password once
npx tsx scripts/create-test-user.ts --email root@example.com
npx tsx scripts/make-admin.ts --email root@example.com

$env:TOKEN       = npx tsx scripts/get-token.ts --email alice@example.com --password '<alice password>'
$env:ADMIN_TOKEN = npx tsx scripts/get-token.ts --email root@example.com  --password '<root password>'
```

Note: in PowerShell, `npm run <script> -- --flag` does NOT pass the flags on, so the scripts
are started with `npx tsx scripts/<file>.ts --flag` instead.

bash version of the variables: `export USER_POOL_ID=$(terraform -chdir=infra output -raw user_pool_id)`
and so on.

Why the **ID token**? It contains `email` and `cognito:groups`, which the API needs. The access
token does not contain `email`. Tokens expire after 60 minutes; run `get-token` again. After
`make-admin`, get a **new** token: groups are written into the token at sign-in.

**Try one request by hand:**

```powershell
curl.exe -s -H "Authorization: Bearer $env:TOKEN" "$env:BASE_URL/me/usage"
```

**Redeploy after a code change:** `npm run build:lambda`, then `plan` + `apply` again. The zip's hash
changes, so Terraform uploads only the new code (`1 to change`).

**Remove everything** (when the course is over, or to start clean):
`terraform -chdir=infra destroy`. It deletes the tables **with their data** and the user pool
**with its users**.

---

## 7. How to test

| What | Command | Needs AWS? |
|---|---|---|
| Type check | `npm run typecheck` | no |
| All tests (264) | `npm test` | no |
| API tests only (95) | `npm run test:api` | no |
| Store contract + Lambda tests | `npx playwright test tests/store.spec.ts tests/lambda.spec.ts` | no |
| Smoke test of the deployed API | `npm run smoke` (with `BASE_URL`, `TOKEN`, optional `ADMIN_TOKEN`) | yes |

**Local DynamoDB: dynalite.** `tests/dynamo-local.ts` starts **dynalite**, a DynamoDB emulator
written in JavaScript. It installs with npm and runs inside the test process: no Java, no Docker,
no AWS account. It speaks the real DynamoDB HTTP API, so `DynamoStore` uses the normal AWS SDK,
pointed at `http://127.0.0.1:<port>`. Every test gets new tables with random names.
dynalite has no transactions (`TransactWriteItems`), so `DynamoStore` does not use them. The
limit is enforced with single-item conditional writes, which dynalite supports.

**What the new tests prove:**

| File | Tests | What it proves |
|---|---|---|
| `store.spec.ts` | 56 | Each of 27 contract tests passes on **both** stores (+2 store-free tests): tenant isolation, copies, saved objects come back unchanged (no `pk`/`dueKey`/`checkCount` leaking), due checks across users, slot claims (**5 parallel claims → exactly 1 wins**), the check limit (per user; deleting frees a place; an admin `putUser` does not reset the count; a lowered limit blocks; **15 parallel creates with limit 10 → exactly 10**; unknown user is an error), 30-day expiry hides results from all three read methods, first result wins, counters never below 0, removing limit overrides. |
| `lambda.spec.ts` | 20 | Groups claim in 7 shapes (`"[admin]"`, `"[user admin]"`, `"user"`, `"user,admin"`, array, `"[]"`, missing); `[user admin]` is an admin, `[user]` is not; no authorizer means 401; method/path/query/headers/request id copied; base64 body decoded; create + read through the handler; admin 200 vs 403; identical 404 across users; **`DEV_AUTH=true` + `x-dev-user: root:admin` without a token → 401**; on DynamoStore: **the 11th check gets the exact 409**, and **14 parallel POSTs → exactly 10 × 201 and 4 × 409**; the **real entry module** `src/lambda/api.ts` reads table names from environment variables and writes to the local tables. |

All 204 Phase 1 + 2 tests still pass. The 16 old store tests are now part of the contract and run
twice. Three of them gained extra assertions (heartbeat compared in full, expiry checked on all
three read methods, counters going down from a positive value).

I also checked two things once by hand, outside the test suite: the **built bundle**
(`dist/lambda-api/index.mjs`) answered 5 routes correctly against local DynamoDB, and
`scripts/smoke.ts` passed all 17 checks against a local stand-in for API Gateway.

**Smoke test** (`scripts/smoke.ts`), after deploying:
401 without a token and with a broken token (the authorizer works); templates; usage; create a
check; list; get; pause; results; stats; a cloud-metadata URL is refused (`400`); delete; `404`
after delete; the three admin routes with `ADMIN_TOKEN`; `403` on an admin route with the normal
token. It deletes the check it created. Exit code 0 = all passed. `TOKEN` must belong to a
**non-admin** user.

---

## 8. Cost and free-tier notes

The design avoids anything with a fixed hourly price: **no VPC, no NAT gateway, no load balancer,
no provisioned concurrency, no reserved concurrency**. Prices change, so check the AWS pricing
pages for eu-north-1. The usage below is course-sized: a handful of users and a few thousand requests.

| Service | What we use | Free allowance (always free unless noted) | Expected cost |
|---|---|---|---|
| DynamoDB | 6 tables + 1 global index, 2 read + 2 write units each = **14 + 14**; a few MB | 25 read + 25 write units and 25 GB per account (provisioned mode) | $0 |
| Lambda | 256 MB arm64, ~50-200 ms per request | 1 million requests + 400,000 GB-seconds per month | $0 |
| API Gateway HTTP API | a few thousand requests | No always-free tier on the new Free plan: about $1 per million requests, paid from your credits | ~$0.00 |
| Cognito (Lite) | a few test users | 10,000 monthly active users | $0 |
| CloudWatch Logs | small JSON lines, kept 14 days | 5 GB ingested per month | $0 |
| Data transfer | small JSON responses | 100 GB out per month | $0 |

Things to keep in mind:
- **Capacity units are per account.** Other projects' DynamoDB tables in the same account count
  toward the 25. Phase 4 needs no new tables. Changing `table_*_capacity` to 4 would use 28 and
  start costing money.
- **Provisioned capacity means throttling, not surprise bills.** If you go over 2 units per second
  for long, DynamoDB rejects requests (the API answers 500 and the log shows
  `ProvisionedThroughputExceededException`). Short bursts are absorbed by "burst capacity".
- **Scans** (admin users/health) read whole tables. Fine with little data, but they use read
  units (see section 9).
- **Transactions were not used**: they would cost twice the write units, and the local emulator
  cannot run them.
- Throttling at API Gateway (10 rps, burst 20) caps the worst case for a runaway script.

---

## 9. Known limits, and what comes in Phase 4

**Known limits (deliberate for now):**

1. **Emulator, not DynamoDB.** The contract tests run on dynalite. It does not delete expired items
   (TTL), does not throttle, and does not enforce capacity. The real tables are first exercised
   by `npm run smoke` after you deploy. IAM permissions are also only proven by the smoke test: a
   missing action would show up there as a 500 with `AccessDeniedException` in the logs.
2. **The check counter is two writes.** "Reserve a place" and "save the check" are separate
   conditional writes. If saving fails, the place is given back. If the Lambda is killed exactly
   in between, the counter stays one too high. That is the safe direction: the user hits the limit
   one check early, and an admin can raise the limit. A transaction would close the gap (at double
   the cost, and dynalite cannot test it).
3. **`putCheck` is an unconditional overwrite.** If a PATCH and a DELETE of the same check race,
   the PATCH could write the check back after it was deleted (without counting it). Very unlikely
   from one user's browser. **Phase 4** must not repeat this for the dispatcher's `nextRunAt`
   update: it should use a conditional update ("only if the check still exists").
4. **Small behaviour change in POST /checks.** The URL safety check now runs *before* the limit
   check (the limit check has to be the final write). A user at the limit who sends an unsafe URL
   now gets `400 unsafe_url` instead of `409`. The 11th *valid* check still gets the exact `409`.
5. **Two kinds of error bodies.** Errors from our code are `{ error: { code, message } }`. Errors
   that API Gateway produces itself are `{"message": "..."}`: `401` (bad/missing token), `404`
   (unknown route, which also covers wrong methods; our `405` no longer appears), `429`
   (throttled). The Phase 5 web pages must handle both.
6. **Admin pages use scans** (`listUsers`, `countResultsSince`). They are fine at course scale.
   With 30 days of results from many checks, the health page's scan of the results table will get
   slow and use many read units. Phase 7 moves those numbers to CloudWatch metrics.
7. **Queue numbers are 0.** `/admin/health` shows `queueDepth: 0`, `deadLetters: 0` and
   `lastDispatcherRun: null` until Phase 4 deploys the queue and dispatcher.
8. **Local Terraform state.** `infra/terraform.tfstate` lives only on your laptop (git-ignored).
   Lose it and Terraform forgets the resources (you would delete them by hand in the console).
   A remote S3 backend is the usual fix in teams. Not needed for a single-person course project.
9. **Password sign-in flow is enabled** for the scripts (`allow_password_auth`). The password
   travels over TLS to Cognito. Browsers in Phase 5 should use SRP. Set the variable to `false`
   if you do not need the scripts.
10. **No tracing or alarms yet.** X-Ray, metrics, dashboards and alarms are Phase 7. API Gateway
    access logs are off (they would cost log storage, and the Lambda already logs every request).
11. **Still open from Phase 1:** DNS rebinding (pin the checked IP in the runner) → Phase 4 runner.

**Phase 4: timer, queue, runner, alerts.** Not started. It will add:
- an **EventBridge** rule that wakes a **dispatcher Lambda** every 5 minutes; it uses the
  `due-index` and `claimSlot` that already exist;
- an **SQS queue** with a **dead-letter queue** (max 3 receives) and an `SqsQueue` class that
  implements the same `Queue` interface (replacing `NotDeployedQueue`, so `/admin/health` shows
  real numbers);
- the **runner Lambda** (the only container image) that runs `processJob` (already using
  `putResultIfAbsent`);
- **SNS** email alerts behind the `Notifier` interface;
- one **correlation ID** carried through dispatcher → queue → runner → alert;
- a separate least-privilege IAM role per Lambda.
