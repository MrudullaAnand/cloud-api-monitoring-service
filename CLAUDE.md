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
- `tsx` runs scripts. Commands: `npm run typecheck`, `npm test`, `npm run demo`.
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
  - Open items for later phases: enforce the 10-check limit in the API (Phase 2); DNS-rebinding fix
    (pin the checked IP) and idempotent results keyed by checkId#slot (Phase 4); a DynamoDB index
    for due checks instead of a scan (Phase 3/4).
- Phase 2: not started.
