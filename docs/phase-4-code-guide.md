# Phase 4 code guide: timer, queue, runner, alerts, demo target

This guide is for someone who knows Playwright and TypeScript test automation but is new to the
cloud. It builds on the guides for [Phase 1](phase-1-code-guide.md), [Phase 2](phase-2-code-guide.md)
and [Phase 3](phase-3-code-guide.md).

---

## 1. What Phase 4 built, in plain words

After Phase 3 you could create checks on AWS, but nothing ran them. Phase 4 makes the system
**actually monitor**:

- **A timer** (an EventBridge rule) wakes the **dispatcher Lambda** every 5 minutes.
- The dispatcher finds the checks that are due and puts one **job** per check on an **SQS queue**.
  SQS is AWS's message queue: a waiting line of messages that survives crashes.
- The **runner Lambda** takes jobs from the queue, calls the URL, saves the **result** and, when a
  check fails, sends an **alert email** through **SNS**, AWS's notification service.
  The runner is the project's only **container image** (a Docker image stored in **ECR**, AWS's
  private Docker registry).
- A job that keeps failing for *system* reasons (for example DynamoDB is down) is moved to a
  **dead-letter queue** after 3 tries. That is a system problem, not a failed check: it creates no
  result and no alert, and `/admin/health` shows the count.
- **Our own demo target API**: a small Lambda with a public URL (`/ok`, `/slow`, `/fail`,
  `/flaky`, `/status`). The demo never depends on someone else's public API. You can make it fail on
  purpose without redeploying.

Four open items from the Phase 3 guide are now closed:

| Open item | Fix |
|---|---|
| DNS rebinding (from Phase 1) | The runner looks the host up **once**, checks that IP, and connects to **that same IP** (section 4, step 5) |
| Dispatcher's unconditional `putCheck` | `updateNextRunAt` only changes a check that still exists (conditional update) |
| Duplicate alerts / double counting | New worker order: run counted only by the delivery that saved the result; alert at most once per check + slot |
| Queue numbers always 0 in `/admin/health` | The API Lambda now reads the real SQS numbers |

**Two decisions that differ from the brief (please confirm):**

1. **Correlation ID.** The brief asked for "one correlation ID per dispatcher run". The existing
   tests and CLAUDE.md require **each job** to have its own `correlationId`. Both are now true:
   every job has its own `correlationId` **and** a `dispatchId` that is the same for all jobs of one
   dispatcher run. Search the logs by `correlationId` to follow one check run, or by `dispatchId`
   to see a whole 5-minute tick.
2. **The runner uses Node's HTTP client (undici), not Playwright's `request` API.** The DNS
   rebinding fix needs to tell the HTTP client "connect to this exact IP, but keep the host name for
   the Host header and the HTTPS certificate check". undici allows that (a custom `lookup`).
   Playwright's `APIRequestContext` has no such option, so with it the fix would be impossible.
   The image therefore has no Playwright and no browsers at all: just the AWS base image and one
   1.6 MB JavaScript file. Playwright stays the **test runner**.

---

## 2. File map

```
src/lambda/                       NEW (+ api.ts changed)
  dispatcher.ts      EventBridge -> dispatch() -> SQS. createDispatcherHandler(deps) for tests
  runner.ts          SQS event -> processJob() per message -> { batchItemFailures }
  demo-target.ts     the demo API (/ok /slow /fail /flaky /status); mode read from DynamoDB
  api.ts             CHANGED: uses SqsQueue (real queueDepth / deadLetters on /admin/health)
  no-queue.ts        no longer used by the API Lambda; kept for tests
src/aws/                          NEW
  sqs-queue.ts       SqsQueue implements Queue; parseJobMessage; sqsQueueFromEnv
  sns-notifier.ts    SnsNotifier implements Notifier; emailSubject() makes subjects SNS-safe
  dynamo-store.ts    CHANGED: updateNextRunAt, claimAlert, releaseAlert
src/core/                         CHANGED
  ssrf.ts            resolveSafeTarget(): look up once, check, return THE address to use
  runner.ts          connects through an undici Agent whose lookup only answers from the pins
  worker.ts          new order (section 4); alertOnce(); alertDedupeKey(); request id in the email
  dispatcher.ts      dispatchId per run; conditional updateNextRunAt; all lines carry dispatchId
  store.ts           + updateNextRunAt, claimAlert, releaseAlert (InMemoryStore too)
  notifier.ts        Alert has an optional dedupeKey
  types.ts           Job has an optional dispatchId
src/dev/fixture-server.ts         + /echo-host (shows the Host header that arrived)

docker/runner/Dockerfile          AWS Lambda Node 22 base image + dist/lambda-runner/
.dockerignore                     only dist/lambda-runner/ goes into the image

infra/                            NEW files (+ lambda.tf, variables.tf, outputs.tf changed)
  sqs.tf             jobs queue + dead-letter queue (3 receives), visibility = 6 x runner timeout
  sns.tf             alerts topic + email subscription (alert_email)
  ecr.tf             runner repository (immutable tags, keep last 3, scan on push), pull policy
  dispatcher.tf      dispatcher Lambda, 5-minute rule, its role
  runner.tf          runner Lambda (image) + SQS event source mapping (batch 1, max 5), its role
  demo_target.tf     demo Lambda + public Function URL, its role

scripts/                          NEW
  build-and-push-runner.ps1   YOU run it: ECR login, build, tag, push; prints runner_image_uri
  demo-target-mode.ts         set the demo target to "ok" or "failing"
  seed-demo.ts                creates the 4 demo checks through the API (skips existing names)
  smoke-phase4.ts             demo URL -> seed -> wait one cycle -> results -> health heartbeat
  build-lambda.ts             CHANGED: bundles api, dispatcher, runner, demo-target

tests/                            NEW: dns-pinning (11), worker-idempotency (10), sqs-sns (12),
                                  lambda-phase4 (11); store (+8), dispatcher (+3)
```

New packages: `undici` 7 (the runner's HTTP client; version 8 needs Node 22.19+),
`@aws-sdk/client-sqs`, `@aws-sdk/client-sns`.

---

## 3. How the pieces connect

```
                         every 5 min
 EventBridge rule ─────────────────────────┐
 (schedule_enabled)                        v
                              +-------------------------+   Query due-index, PutItem slot,
                              |  dispatcher Lambda      |-- UpdateItem nextRunAt (conditional),
                              |  (zip, arm64)           |   PutItem heartbeat ---------------+
                              +-------------------------+                                    |
                                          | SendMessageBatch (10 per call)                   |
                                          | job = {checkId, userId, slot,                    |
                                          |        correlationId, dispatchId}                v
                              +-------------------------+                      +------------------------+
                              |  SQS jobs queue         |-- 3 failed tries --> |  DynamoDB (6 tables)    |
                              |  visibility 180 s       |   dead-letter queue  |  users checks results   |
                              +-------------------------+   (system failures)  |  usage slots heartbeats |
                                          | event source mapping                +------------------------+
                                          | (Lambda service polls; batch 1;          ^           ^
                                          |  at most 5 runners at once)              |           |
                                          v                                          |           |
 ECR image ───────────────>  +-------------------------+  GetItem check/user,        |           |
 (docker/runner)             |  runner Lambda          |  PutItem result IF ABSENT,  |           |
                             |  (container, x86_64)    |--UpdateItem usage/alert ----+           |
                             +-------------------------+                                         |
                                |            |                                                   |
           HTTPS to the PINNED IP            | sns:Publish (failed runs, once)                   |
                                |            v                                                   |
                                v      +-------------+   email    +-------------+                |
 +------------------------------+      | SNS topic   |----------->| alert_email |                |
 | demo target Lambda           |      +-------------+            +-------------+                |
 | public Function URL          |-- GetItem "demo-target-mode" (heartbeats table) -------------+
 +------------------------------+

 Browser / scripts ──> API Gateway ──> API Lambda ──> DynamoDB
                                             └──> SQS GetQueueAttributes (queue + DLQ numbers)
```

**Each Lambda has its own IAM role** with only what it needs (exact actions, exact ARNs; the only
pattern is `<log group ARN>:*` for log streams):

| Lambda | DynamoDB | Other |
|---|---|---|
| api | as Phase 3 | `sqs:GetQueueAttributes` on queue + DLQ |
| dispatcher | `Query` on `checks/index/due-index`; `UpdateItem` checks; `GetItem` users, usage; `PutItem` slots, heartbeats | `sqs:SendMessage` on the queue |
| runner | `GetItem` checks, users; `GetItem`/`PutItem`/`UpdateItem` results; `UpdateItem` usage | `sns:Publish` on the topic; `sqs:ReceiveMessage`/`DeleteMessage`/`GetQueueAttributes` on the queue (used by the event source mapping) |
| demo-target | `GetItem` heartbeats | none |

**Lambda concurrency budget (account quota: 10).** No Lambda has reserved concurrency. The runner
is limited by the event source mapping's `maximum_concurrency` (variable, default 5, allowed 2-5).
Worst case: 5 runners + 5 demo-target calls (each runner job calls the demo target) + API +
dispatcher = 12. With the 4 demo checks it stays far below that. If a demo check ever fails with
`Expected status 200 but got 429`, Lambda was throttled: lower `runner_max_concurrency` to 3.

---

## 4. Execution flow: from the timer to the alert email

Say it is 10:05:12 and alice has the check "Demo: OK" (every 5 minutes) and the demo target is in
"failing" mode.

1. **EventBridge** fires the rule `rate(5 minutes)` and invokes the dispatcher.
2. **Dispatcher** (`dispatch()`): `slot = 10:05:00`, `dispatchId = d-77...`. It queries
   `due-index` for `nextRunAt <= now`, loads each owner and their usage once, skips paused/disabled/
   over-limit checks, and claims the slot (`claimSlot`: conditional put, so a duplicate timer event
   cannot queue a check twice). It gives each job its own `correlationId = c-42...`, sends the
   jobs in batches of 10, then moves `nextRunAt` to 10:10 **only if the check still exists**. Last,
   it writes the `dispatcher` heartbeat. Every log line has `dispatchId`; job lines also have
   `correlationId`.
3. **SQS** stores the message. Its body is the job JSON.
4. **Event source mapping** (run by the Lambda service, not our code) receives it and invokes the
   runner with `{ Records: [ { messageId, body, attributes: { ApproximateReceiveCount } } ] }`.
   While the runner works, the message is invisible to other readers for 180 s (6 × the 30 s
   runner timeout).
5. **Runner** (`runner.ts` → `processJob`): parses the job (broken JSON → reported as failed → DLQ).
   Then:
   - a. loads the check, its owner, and any result already saved for this slot;
   - b. **runs the check with DNS pinning**: looks up the host once (say `abc.lambda-url...` →
     `13.48.x.x`), runs the SSRF check on that address, and connects through an undici `Agent`
     whose `lookup` returns *only* that checked address. The URL, the Host header and the TLS
     server name stay the host name, so the HTTPS certificate is still checked against the real
     name. Redirects repeat this for each hop;
   - c. saves the result with **`putResultIfAbsent`** (conditional put). Only if *this* delivery
     saved it, `runs` +1;
   - d. the check failed → **`claimAlert`** (conditional update on the result: set `alertClaimedAt`
     only if it is not set yet). Won → **`sns:Publish`**. Publish failed → **`releaseAlert`** and
     throw, so the job is retried. Published → `alerts` +1;
   - e. returns `{ batchItemFailures: [] }`. The Lambda service deletes the message.
6. **SNS** emails the subscriber (`alert_email`):
   ```
   Subject: [api-monitor] Check failed: Demo: OK
   Hello alice@example.com (user 1a2b...),
   Your check "Demo: OK" FAILED.
   URL: https://abc.lambda-url.eu-north-1.on.aws/ok
   Reason: Expected status 200 but got 500; Field "status" is "failing", expected "ok"
   Status code: 500
   Response time: 87 ms
   Time: 2026-12-10T10:05:13.402Z
   Correlation ID: c-42...
   Request ID: 5e0f...   (the runner Lambda's request id)
   ```
7. **Logs**: dispatcher, runner and worker lines for this job all carry `correlationId = c-42...`,
   and so do the saved result and the email. In CloudWatch Logs Insights, select the dispatcher
   and runner log groups and run `filter correlationId = "c-42..."`.

**Why this order? (the trade-off)** An email cannot be "un-sent", so no design gives
exactly-once alerts. We chose:

| Crash or duplicate at... | What happens |
|---|---|
| Two deliveries at the same moment | Both run the check. One `putResultIfAbsent` wins; the other uses the winner's result. One `claimAlert` wins: **one alert, one run counted** |
| Publish to SNS fails | Claim released, job retried: **the alert is not lost** |
| Crash after saving the result, before the alert | Retry finds the result (no new run, no new count), claims and sends: **alert sent once** |
| Crash after the alert, before the job is deleted | Retry finds the result and the claim: **no second alert** |
| Crash between counting usage and the next step | The count is never repeated; it can be **missed** (under-count rather than double-count) |
| Lambda killed exactly between `claimAlert` and `publish` | **That one alert is lost.** This is the price of "never twice". The window is a few milliseconds, and the next failing run (5 minutes later) alerts again |
| 3 system errors in a row | Message goes to the **DLQ**: no result, no alert, shown in `/admin/health` |

The Phase 1 alert rule is unchanged: every failed run alerts (there is no "only on state change").

---

## 5. Terraform walkthrough

`terraform plan` now shows **57 to add** for a fresh account without a runner image, or **59**
with `runner_image_uri` set (+ runner Lambda + event source mapping).

| File | Creates | Worth knowing |
|---|---|---|
| `sqs.tf` | jobs queue, DLQ, redrive-allow policy | `maxReceiveCount = 3`; visibility `6 × runner_timeout_seconds` = 180 s; jobs kept 1 day, DLQ 14 days; SQS-managed encryption (free) |
| `sns.tf` | topic, email subscription | The subscription is **pending until you click the confirmation link** |
| `ecr.tf` | repository, lifecycle policy, repository policy | `IMMUTABLE` tags (a tag never changes meaning); keep the last 3 images; basic scan on push; `force_delete` so `destroy` works; only our runner function may pull |
| `dispatcher.tf` | dispatcher Lambda, log group, role, rule, target, permission | `local.table_env` (all 6 table names) is shared with the runner. The rule is `ENABLED` only when `schedule_enabled` **and** the runner exists |
| `runner.tf` | log group, role; runner Lambda and mapping **only when `runner_image_uri` is set** | `package_type = "Image"`, `architectures = [var.runner_architecture]` (default `x86_64`, must match the image). Mapping: batch 1, `ReportBatchItemFailures`, `maximum_concurrency = var.runner_max_concurrency`, `enabled = var.schedule_enabled` |
| `demo_target.tf` | demo Lambda, Function URL (auth NONE), 2 permissions, role | AWS now wants **two** statements for a public URL: `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` limited to calls via the URL (`invoked_via_function_url = true`) |
| `lambda.tf` | (changed) | API Lambda gets `QUEUE_URL`, `DEAD_LETTER_QUEUE_URL` and read-only `sqs:GetQueueAttributes` |

**New variables:** `alert_email` (required, no default), `schedule_enabled` (true),
`runner_image_uri` (""), `runner_architecture` (`x86_64`), `runner_max_concurrency` (5, 2-5),
`runner_timeout_seconds` (30), `runner_memory_mb` (256). Put `alert_email` and
`runner_image_uri` in **`infra/terraform.tfvars`** (git-ignored), so every plan/apply uses them.
Otherwise an apply **without** `runner_image_uri` would delete the runner again.

**New outputs:** `queue_url`, `dead_letter_queue_url`, `alert_topic_arn`,
`runner_repository_url`, `runner_deployed`, `schedule_on`, `demo_target_url`.

**No new tables and no capacity change** (still 14 + 14 units). The alert claim is an attribute
on the result item, and the demo mode is one item in the heartbeats table.

---

## 6. How to deploy

You run all of this. Claude never runs `apply`, `destroy` or `docker push`.

> **PowerShell note:** `npm run <script> -- --flag` does **not** pass the flags on in PowerShell.
> Start scripts that take flags with `npx tsx scripts/<file>.ts --flag`.

**0. Prepare (once).** Docker Desktop is running. You are in the project root.

```powershell
npm ci
npm run typecheck; npm test          # 319 tests
npm run build:lambda                 # dist/lambda-api, -dispatcher, -runner, -demo-target
```

Create `infra/terraform.tfvars` (git-ignored) with your email:

```hcl
alert_email = "you@example.com"
```

**Step 1: create the ECR repository only** (the image needs somewhere to go):

```powershell
terraform -chdir=infra init
terraform -chdir=infra plan  -target="aws_ecr_repository.runner" -target="aws_ecr_lifecycle_policy.runner" -out tfplan
terraform -chdir=infra apply tfplan                 # 2 to add
```

(Terraform warns that `-target` is for exceptional cases; that is expected here.)

**Step 2: build and push the runner image:**

```powershell
.\scripts\build-and-push-runner.ps1
```

It logs Docker in to ECR, runs `npm run build:lambda`, builds for `linux/amd64` with
`--provenance=false` (Lambda rejects Docker's extra attestation manifest), pushes a tag like
`d328da8-20261210101500`, and prints a line. Add that line to `infra/terraform.tfvars`:

```hcl
alert_email      = "you@example.com"
runner_image_uri = "123456789012.dkr.ecr.eu-north-1.amazonaws.com/cloud-api-monitoring-service-runner:d328da8-20261210101500"
```

If PowerShell refuses to run the script ("running scripts is disabled"), allow it for this window only:
`Set-ExecutionPolicy -Scope Process Bypass`.

**Step 3: everything else:**

```powershell
terraform -chdir=infra plan -out tfplan            # read it: about 57 to add on a fresh account
terraform -chdir=infra apply tfplan
```

**Step 4: confirm the alert email.** AWS sends "AWS Notification - Subscription Confirmation" to
`alert_email`. **Click "Confirm subscription".** Until then no alert is delivered (SNS drops them).
Check the spam folder.

**Step 5: users, tokens, demo checks** (as in Phase 3, with `npx tsx`):

```powershell
$env:USER_POOL_ID  = terraform -chdir=infra output -raw user_pool_id
$env:APP_CLIENT_ID = terraform -chdir=infra output -raw app_client_id
$env:BASE_URL      = terraform -chdir=infra output -raw api_url
$env:DEMO_URL      = terraform -chdir=infra output -raw demo_target_url
$env:HEARTBEATS_TABLE = (terraform -chdir=infra output -json table_names | ConvertFrom-Json).heartbeats

npx tsx scripts/create-test-user.ts --email alice@example.com
npx tsx scripts/create-test-user.ts --email root@example.com
npx tsx scripts/make-admin.ts --email root@example.com
$env:TOKEN       = npx tsx scripts/get-token.ts --email alice@example.com --password '<alice password>'
$env:ADMIN_TOKEN = npx tsx scripts/get-token.ts --email root@example.com  --password '<root password>'

npx tsx scripts/seed-demo.ts           # 4 demo checks for alice
npx tsx scripts/smoke-phase4.ts        # waits up to 11 minutes for the first timer cycle
```

**Demo: make a check fail on purpose**, then fix it:

```powershell
npx tsx scripts/demo-target-mode.ts --mode failing   # /ok and /slow now answer 500
# wait up to 5 minutes: "Demo: OK" fails and an alert email arrives
npx tsx scripts/demo-target-mode.ts --mode ok
```

**Later code changes:**
- API, dispatcher or demo target: `npm run build:lambda`, then `plan` + `apply`.
- Runner: `.\scripts\build-and-push-runner.ps1`, put the new `runner_image_uri` in tfvars, then
  `plan` + `apply`.

**Save credits:** set `schedule_enabled = false` in tfvars and apply. The timer stops and the
runner stops polling SQS; no data is deleted. `terraform -chdir=infra destroy` removes everything,
including the ECR images.

---

## 7. How to test

| What | Command | Needs AWS? |
|---|---|---|
| Type check | `npm run typecheck` | no |
| All tests (**319**) | `npm test` | no |
| Only the Phase 4 tests | `npx playwright test tests/dns-pinning.spec.ts tests/worker-idempotency.spec.ts tests/sqs-sns.spec.ts tests/lambda-phase4.spec.ts` | no |
| Runner image builds | `docker build --platform linux/amd64 --provenance=false -f docker/runner/Dockerfile -t cams-runner:local .` (after `npm run build:lambda`) | no |
| Phase 3 smoke (API) | `npx tsx scripts/smoke.ts` | yes |
| Phase 4 smoke (timer → results → health) | `npx tsx scripts/smoke-phase4.ts` | yes |

**What the 55 new tests prove** (264 → 319; all old tests still pass unchanged):

| File | Tests | Proves |
|---|---|---|
| `dns-pinning.spec.ts` | 11 | The checked address is returned; one private answer blocks the host; metadata is always blocked; IP literals are not looked up. A host name that **only our fake DNS knows** is reached, with the original **Host header**, so the connection used our pin. A rebinding DNS (good answer first, `169.254.169.254` after) is asked **only once**. Redirect hops are re-checked. The lookup replacement answers both forms Node asks for, and refuses unchecked hosts |
| `worker-idempotency.spec.ts` | 10 | Two deliveries at the same moment → 1 result, 1 run, 1 alert. Crash points: SNS fails once → retried, alert sent once; crash after saving before alerting → alert still sent once; crash after alert before delete → no second alert; crash while counting → never double. 3 system errors → DLQ, no result, no alert; SNS down for good → result kept, claim released. Dedupe key `user#check#slot`; email has correlation and request ID; the next slot alerts again |
| `sqs-sns.spec.ts` | 12 | With a fake AWS client: batch JSON and ids; empty/oversized batches; **partial batch failure throws**; depth adds 3 numbers; DLQ count reads the DLQ; receive/delete; message parsing; env config. SNS: topic, subject, message and routing attributes; errors reach the worker; subjects become ASCII, one line, < 100 chars |
| `lambda-phase4.spec.ts` | 11 | Runner: a processed failed **check** is not a batch failure; a **system** error is; broken messages are; only the failing message of a batch is reported; duplicate message → 1 alert. Dispatcher handler summary + heartbeat. **One correlation ID through every hop**: dispatcher log → job → every runner log line → result → SNS message (body and attribute). Demo target: modes, `/slow` cap and bad input, `/fail`, `/flaky` threshold, `/status`, 404 |
| `store.spec.ts` | +8 | (×2 stores) `updateNextRunAt` never re-creates a deleted check; `claimAlert` once, release lets a retry claim, 5 parallel claims → 1 winner, no `alertClaimedAt` leaking; release on a missing result creates nothing |
| `dispatcher.spec.ts` | +3 | One `dispatchId` on all jobs with distinct correlation IDs; a check deleted during the run stays deleted; every dispatcher log line has the `dispatchId` |

**Checked by hand (outside the test suite):**
- **`docker build`** of the runner image succeeded: `linux/amd64`, about 600 MB uncompressed
  (almost all of it the AWS base image), `/var/task` holds only `index.mjs` + source map.
- **The image ran in the Lambda Runtime Interface Emulator** (included in AWS base images):
  invoked with a broken SQS message, it loaded its settings from environment variables and returned
  `{"batchItemFailures":[{"itemIdentifier":"m1"}]}` with a JSON log line.
- **`seed-demo.ts` (run twice) and `smoke-phase4.ts`** passed against a local stand-in of the
  system: the API on an in-memory store, the demo target on a local port, and a 3-second "timer".
- **`build-and-push-runner.ps1`** was only syntax-checked (it pushes to AWS, so it was not run).

**Debugging on AWS:**
- No results after 10 minutes? Check `terraform -chdir=infra output schedule_on` (must be
  `true`), the dispatcher's log group, then the runner's.
- `deadLetters > 0` on `/admin/health`: look for `"level":"error"` in
  `/aws/lambda/cloud-api-monitoring-service-runner`. To see the parked messages:
  `aws sqs receive-message --queue-url (terraform -chdir=infra output -raw dead_letter_queue_url) --max-number-of-messages 10`.
- No email: is the subscription confirmed? (SNS console → Topics → alerts → Subscriptions.)

---

## 8. Cost and free-tier notes

Still nothing with a fixed hourly price: no VPC, NAT gateway, load balancer, provisioned or
reserved concurrency. Prices and allowances below are from AWS's public pricing pages as I know
them. **Check them for your account.** The Free plan (credits) and the older 12-month free tier
differ, and I could not see your account.

| Service | Use with the 4 demo checks | Allowance | Expected |
|---|---|---|---|
| Lambda (4 functions) | dispatcher 8,640 + runner ~22,000 + demo target ~22,000 invocations/month, mostly < 1 s at 128-256 MB | 1 M requests + 400,000 GB-s per month (always free) | $0 |
| EventBridge scheduled rule | 8,640 events/month | Scheduled rules on the default bus: no charge | $0 |
| SQS | ~45,000 sends/receives/deletes **plus the event source mapping's long polling**, which runs even when the queue is empty (roughly several hundred thousand requests/month with the default pollers) | 1 M requests/month (always free) | $0, but **the polling is the biggest item**; `schedule_enabled = false` pauses it |
| SNS | publishes + email deliveries per failed run (the 4 demo checks produce about 75-80 failures/day: ~48 from "always failing" every 30 min, ~29 from "flaky" every 15 min, so ~2,300/month) | 1 M publishes; **1,000 email deliveries/month** free; then about $2 per 100,000 emails | a few cents at most. **Pause the two failing demo checks** when you don't need them, mainly so your inbox stays usable |
| DynamoDB | no new tables; ~5 writes per run | 25 + 25 units already used at 14 + 14 | $0. Bursts beyond 2 writes/s per table are absorbed by burst capacity |
| ECR | up to 3 images of ~150-200 MB compressed each (estimate) | 500 MB/month for private repositories (12-month free tier; **unclear on the Free plan**) | at most a few cents ($0.10/GB-month) |
| CloudWatch Logs | 4 log groups, 14-day retention | 5 GB ingestion/month | $0 |
| Function URL | the demo target | no extra charge beyond Lambda | $0 |
| Data transfer | Lambda → Function URL in the same region; small JSON | 100 GB/month out | $0 |

**Could not verify** (no access to your account or bill): the exact Free plan treatment of ECR
storage, SNS email deliveries and SQS requests; the real number of SQS polling requests; whether the
Free plan in eu-north-1 allows every service used here (container-image Lambdas, ECR, public
Function URLs, SNS email). After the first day, check **Billing → Free tier** and
**Cost Explorer** filtered by the tag `Project = cloud-api-monitoring-service`.

---

## 9. Known limits, and what comes in Phase 5

**Known limits:**

1. **Not run on real AWS.** SQS, SNS, ECR, the event source mapping, the Function URL permissions
   and the IAM policies are verified by `terraform validate/plan`, unit tests with fake clients, and
   local stand-ins only. `smoke-phase4.ts` is the first real check. A missing permission shows up as
   `AccessDeniedException` in a log group and, for the runner, as dead letters.
2. **All alerts go to ONE inbox** (`alert_email`), not to each check owner. SNS email subscriptions
   are per topic, and every subscription needs a click to confirm. The owner's address is in the
   email body, and the message carries `userId`/`checkId` attributes so a later phase could route
   per user (SNS filter policies or Amazon SES).
3. **At-most-once alerts** can lose one alert if the Lambda dies between claiming and sending
   (section 4). Usage counters can under-count after a crash; they never double-count.
4. **Runner architecture.** The image is built for `linux/amd64` and the function is `x86_64`
   (`runner_architecture`). They must match. `arm64` would be ~20% cheaper per second but needs
   `-Architecture arm64` on the push script **and** `runner_architecture = "arm64"`. Building arm64
   on an x86 PC uses emulation; I have not tested that.
5. **Concurrency.** The account limit of 10 is shared. 5 runners each calling the demo target can
   use 10 at once (section 3). Throttled calls would show as failed checks (`got 429`).
6. **SQS polling never sleeps** while `schedule_enabled = true`, even with an empty queue (section 8).
7. **The first run after `apply` can take up to 5 minutes** (next timer tick), plus a cold start of
   the container (a few seconds).
8. **`-target` in step 1** is a one-time workaround for the image chicken-and-egg problem.
   Afterwards, always plan and apply the whole configuration.
9. **DLQ messages are not replayed automatically.** You can move them back with the SQS console's
    "Start DLQ redrive". A redriven job that still has a saved result will not alert twice.
10. Still open from Phase 3: admin pages use scans (Phase 7); API Gateway's own errors are
    `{ "message": ... }` (Phase 5 UI must handle both shapes).

**Phase 5: web pages.** Not started. Planned: a small browser front end for users (sign in
with Cognito SRP, list and create checks, see results and uptime) and for admins (accounts, limits,
health). It will set `cors_allowed_origins` to the real site, use the `app_client_id` output, and
handle both error shapes.
