# api-monitor: project context

Masters Cloud Computing course project. The owner is a test engineer (SDET) who is new to cloud.
Keep code simple and readable and explain things in plain language. Build in phases: do only the
phase you are asked for, then stop and wait.

## Goal
An API testing and monitoring service on AWS (serverless). A user registers an API URL and rules
for what a healthy response looks like (status code, a JSON field value, a response-time limit).
Every 5 minutes the system runs the checks that are due, stores the results, and sends an alert
email when a check fails. There are two interfaces: user and admin.
No AI/LLM features anywhere. Everything must be free-tier friendly.

## Planned AWS design (built from Phase 3 on)
- Cognito login with `user` and `admin` groups
- API Gateway + API Lambda
- DynamoDB tables: checks, results (TTL 30 days), users, usage, dispatch slots
- One EventBridge timer every 5 minutes that wakes the dispatcher Lambda
- SQS queue with a dead-letter queue (max 3 receives)
- Runner Lambda (the only container image)
- SNS email alerts
- CloudWatch logs/metrics and X-Ray tracing
- Terraform for all infrastructure
- Every job carries one correlation ID through dispatcher, queue, runner and alert.

## Code rules
- Node 22, TypeScript (strict, ESM, `NodeNext` imports with `.js` extensions), zod for validation.
- `@playwright/test` is the test runner (plain Node tests and API tests; no browsers installed).
- `tsx` runs scripts. Commands: `npm run typecheck`, `npm test`, `npm run test:api`, `npm run demo`,
  `npm run dev` (needs `DEV_AUTH=true`), `npm run test:web` (browser tests), `npm run web:dev|web:build|web:preview`.
- API handlers (`src/api/`) take an API Gateway proxy event and return `{ statusCode, headers, body }`;
  no web framework. Deps are injected via `createApi(deps)`.
- Core logic lives in `src/core/` behind small interfaces (Store, Queue, Notifier) so in-memory
  versions can be swapped for DynamoDB, SQS and SNS later without touching business logic.
- Small, typed functions; no clever abstractions; short comments only where the reason is not obvious.
- No secrets in the repo. Small git commits.
- After each module: run typecheck and its tests.
- Every phase ends with a plain-language guide in `docs/phase-N-code-guide.md`.

## Phases
1. Local core (no AWS)
2. Local API and tests
3. First AWS slice
4. Timer, queue, runner, alerts
5. Web pages
6. Features
7. Monitoring
8. Load test
9. Pricing and README

## Progress log
- **Phase 1 (done, 2026-11-25): local core, no AWS.**
  - `src/core/`: types, ssrf, runner, store, queue, notifier, dispatcher, worker, stats, templates, logger.
  - `src/dev/fixture-server.ts` (local test server), `scripts/demo.ts`, 101 tests in `tests/`.
  - Guide: `docs/phase-1-code-guide.md` (file-by-file, walk-through, AWS mapping, trade-offs).
  - Decisions to remember:
    - `allowPrivate=true` is for tests/demo only; link-local (169.254/16, fe80::/10) is ALWAYS blocked.
    - `dispatch(now, deps)` and `processJob(message, deps)` take dependencies as arguments.
    - The worker deletes the job LAST; errors leave it on the queue (retry, then DLQ after 3 receives).
    - nextRunAt = slot start + interval; `claimSlot(checkId, slot)` prevents double queueing.
    - `expiresAt` is Unix seconds (DynamoDB TTL); other timestamps are ISO strings.
  - Open items for later phases: DNS-rebinding fix (pin the checked IP) in the runner phase;
    a DynamoDB index for due checks instead of a scan (Phase 3/4).
- **Phase 2 (done, 2026-12-04): local API with roles and tenant isolation, still no AWS.**
  - `src/api/`: http (event/response, ApiError), auth (claims -> Caller), router, context (deps),
    app (`createApi(deps)` = whole API as one function), checks, me, admin, server (dev only).
  - 13 routes (see `docs/phase-2-code-guide.md` section 5); curl examples in `docs/api-examples.md`
    (verified by `scripts/curl-examples.sh`). 204 tests total, 95 in `tests/api/` (`npm run test:api`).
  - `npm run dev` needs `DEV_AUTH=true` (exactly); fake login header `x-dev-user: alice:user` /
    `root:admin`; listens on 127.0.0.1; runs dispatcher + worker every minute.
  - Decisions to remember:
    - Identity ONLY from `requestContext.authorizer.claims` (sub, email, cognito:groups). No `#` in sub.
    - Isolation: `loadOwnCheck` -> identical `404 check_not_found` for missing/other user's/malformed ids.
    - Admin routes expose counts, flags and limits only, never check names/URLs/results.
    - Error shape `{ error: { code, message } }`; unexpected errors -> generic 500 + log with requestId.
    - Bodies validated with `.strict()` zod schemas (unknown fields like userId -> 400).
    - Results keyed by userId#checkId#slot (Result has `slot`); worker skips a job whose result exists;
      worker order: run -> count -> alert -> save result (done marker) -> delete job
      (trade-off: rare duplicate alert rather than a missed alert).
    - Disabled account -> 403 on every route; user record auto-created on first request.
    - Queue interface has `depth()` and `deadLetterCount()`; dispatcher writes a "dispatcher" heartbeat.
  - Open items: limit-check race (two parallel POSTs) -> DynamoDB conditional counter (Phase 3);
    concurrent duplicate jobs -> conditional put on result (Phase 4); CORS headers (Phase 5);
    admin health/list use scans (fine for course scale, revisit Phase 7).
- **Phase 3 (code done, 2026-12-08; not yet applied by the owner): first AWS slice.**
  - `infra/` Terraform (aws provider 6.x): 6 DynamoDB tables (PROVISIONED 2/2), Cognito (Lite,
    no-secret client, groups user/admin), HTTP API + JWT authorizer + 13 routes, API Lambda
    (Node 22 arm64, esbuild bundle from `npm run build:lambda`). `terraform plan`: 32 to add.
  - `src/aws/dynamo-store.ts`, `src/lambda/{api,http-api,no-queue}.ts`, scripts
    (create-test-user, make-admin, get-token, smoke, build-lambda). 264 tests.
  - Guide: `docs/phase-3-code-guide.md`.
  - Decisions to remember:
    - NEVER run `terraform apply`/`destroy`; the owner does. init/validate/fmt/plan are fine.
    - Region eu-north-1 (Free plan lock). Lambda concurrency quota is 10: no reserved concurrency.
    - Store has `createCheck(check, maxChecks)` (atomic limit via `checkCount` on the users item,
      conditional UpdateItem, then conditional Put; compensating -1 on failure) and
      `putResultIfAbsent` (worker uses it). No DynamoDB transactions (dynalite cannot run them).
    - Store contract tests run on InMemoryStore and DynamoStore via dynalite (`tests/dynamo-local.ts`
      holds a copy of the table keys: keep it in sync with `infra/dynamodb.tf`).
    - Lambda identity only from `requestContext.authorizer.jwt.claims`; groups arrive as "[user admin]".
      Use the ID token (has email + groups). DEV_AUTH is never read in Lambda.
    - checks GSI `due-index` (dueKey="due" + nextRunAt) for the dispatcher; results LSI `by-time`.
  - Open items: admin scans -> CloudWatch metrics (Phase 7); API Gateway's own errors are
    `{message}` (Phase 5 UI). (The conditional nextRunAt item was closed in Phase 4.)
- **Phase 4 (code done, 2026-12-08; not yet applied by the owner): timer, queue, runner, alerts, demo target.**
  - Lambdas: `src/lambda/{dispatcher,runner,demo-target}.ts` (lazy env init; `create*Handler(deps)`
    for tests). `src/aws/{sqs-queue,sns-notifier}.ts`. Runner = container image
    (`docker/runner/Dockerfile`, Lambda Node 22 base + `dist/lambda-runner`), pushed by the OWNER with
    `scripts/build-and-push-runner.ps1`. Scripts: seed-demo, smoke-phase4, demo-target-mode. 319 tests.
  - Terraform: sqs.tf (DLQ, 3 receives, visibility 6x runner timeout), sns.tf (email `alert_email`,
    must be confirmed), ecr.tf (immutable, keep 3), dispatcher.tf (rate(5 minutes)), runner.tf
    (created only when `runner_image_uri` set; ESM batch 1, max concurrency var 2-5, enabled =
    schedule_enabled), demo_target.tf (Function URL NONE + 2 permissions). Plan: 57 / 59 to add.
    First deploy = 3 steps (-target ECR, push, full apply). Keep alert_email + runner_image_uri in
    git-ignored `infra/terraform.tfvars`.
  - Guide: `docs/phase-4-code-guide.md`.
  - Decisions to remember:
    - NEVER run terraform apply/destroy or docker push. docker build is fine.
    - Worker order: run -> putResultIfAbsent -> runs+1 only if saved -> claimAlert -> publish
      (releaseAlert + throw on failure) -> alerts+1 -> delete. Alerts at most once per
      userId#checkId#slot (`alertClaimedAt` attribute on the result item). DLQ = system failure.
    - Each job: own `correlationId` + shared `dispatchId` per dispatcher run (owner asked for one ID
      per run; per-job IDs kept because of existing tests/CLAUDE.md — owner to confirm).
    - Runner HTTP = undici (v7; v8 needs Node 22.19) with DNS pinning via Agent `connect.lookup`;
      NOT Playwright request (cannot pin IPs). `resolveSafeTarget` + `RunOptions.resolve` for tests.
    - Runner image/function architecture x86_64 by default (`runner_architecture`); build with
      `--platform linux/amd64 --provenance=false`.
    - In PowerShell `npm run X -- --flag` drops flags: document `npx tsx scripts/X.ts --flag`.
    - Each Lambda has its own role; only wildcard = `<log-group-arn>:*`.
  - Open items: all alerts go to one inbox (per-user routing via SNS filter policies or SES later);
    arm64 runner untested; nothing verified on real AWS yet (run smoke-phase4 after deploy).
- **Phase 5 (code done, 2026-12-08; not yet applied by the owner): web pages on S3 + CloudFront.**
  - `web/` (Vite 7 + plain TS, hash router): pages signin, dashboard, check-form (new/edit,
    templates), check-detail (stats + SVG chart), usage, admin-users, admin-health. Cognito SRP via
    `amazon-cognito-identity-js`, tokens in sessionStorage, one refresh + retry on 401.
    `errors.ts` normaliseError() handles `{error:{code,message}}` AND API Gateway's `{message}`.
    `dom.ts` h() is the only way to build HTML (text nodes; no innerHTML anywhere in web/src).
  - `infra/web.tf`: private bucket (OAC, SSE-S3, no versioning), CloudFront (redirect-to-https,
    http2and3, PriceClass_100, CachingOptimized, security headers policy), `config.json` written by
    Terraform. API CORS = CloudFront origin (+ localhost:5173 only if `allow_localhost_cors`).
    Outputs web_url, web_bucket_name, cloudfront_distribution_id. Plan from empty: 68 to add.
  - `scripts/deploy-web.ps1` (OWNER runs): build, sync with explicit Content-Type, assets 1 year,
    index.html no-cache + last, never touches config.json, invalidates / /index.html /config.json.
  - Tests: `npm test` 329 (Node); `npm run test:web` 42 browser tests + 1 skipped deployed E2E
    (`playwright.web.config.ts`, vite preview with the production CSP, fake API + fake Cognito
    via page.route in `tests/web/mock-backend.ts`). Needs `npx playwright install chromium`.
  - Guide: `docs/phase-5-code-guide.md`.
  - Decisions to remember:
    - NEVER apply/destroy, upload to S3 or invalidate CloudFront. No API route added or changed.
    - CSP connect-src uses `https://*.execute-api.<region>.amazonaws.com` (exact API address would
      be a Terraform cycle with CORS); CORS itself is exact. CSP is duplicated in web.tf and
      web/vite.config.ts; `tests/web-csp.spec.ts` keeps them identical.
    - Hash routing, so no CloudFront SPA fallback. `cors_allowed_origins` now = extra origins ([]).
    - Field errors in the form come from parsing "path: message; ..." of 400 validation_error.
    - CloudFront is listed for Free plan accounts (not Lambda@Edge, not flat-rate plans); creation
      itself not verified. Real SRP, real CORS and real CSP only proven by the E2E test.
  - Open items: per-user alert routing; forgot-password/sign-up in UI; admin scans (Phase 7);
    exact CSP needs a custom API domain or two-step apply.
