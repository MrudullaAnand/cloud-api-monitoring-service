# Phase 1 code guide: the local core

This guide explains what Phase 1 built, how it works, and how it will move to AWS later.
You do not need any cloud background to read it.

---

## 1. What Phase 1 built, in plain words

The finished product will be a website where people register an API (a URL) and describe what a
healthy answer looks like, for example "status must be 200 and it must answer within 500 ms".
Every 5 minutes, the system calls those URLs, saves what happened, and emails the owner if
something is wrong.

Phase 1 builds **the brain of that system**, running entirely on your laptop with **no AWS at all**:

- the **rules** (what "healthy" means) and the checks that use them,
- a **runner** that calls a URL safely and decides pass or fail,
- a **dispatcher** that decides which checks are due right now and puts them in a queue,
- a **worker** that takes jobs from the queue, runs them, saves results and sends alerts,
- **stand-ins** for the cloud parts: an in-memory database, an in-memory queue and an in-memory
  "email sender". They behave like the real AWS services but keep everything in memory,
- **stats** (uptime %, response-time chart data) and ready-made **templates**,
- **logging** where every line carries a correlation ID, so you can follow one job from start to end.

Every cloud part sits behind a small **interface** (a contract that says "a Store can save a
check, load a check..."). Later we write a DynamoDB version of the same contract and plug it in.
The business logic never notices the difference.

There are 101 automated tests, and a demo script prints a readable report.

---

## 2. File by file

```
src/core/
  types.ts        shapes of the data + validation
  ssrf.ts         "is this URL safe to call?"
  runner.ts       call a URL and judge the response
  store.ts        database contract + in-memory version
  queue.ts        queue contract + in-memory SQS look-alike
  notifier.ts     alert contract + in-memory version
  dispatcher.ts   every 5 minutes: find due checks, queue jobs
  worker.ts       take one job: run, save, count, alert
  stats.ts        uptime % and response-time series
  templates.ts    four ready-made checks
  logger.ts       JSON log lines with correlation ID
src/dev/
  fixture-server.ts  tiny local web server used by tests and demo (never deployed)
scripts/demo.ts      the end-to-end demo
tests/*.spec.ts      the tests (Playwright test runner, no browser)
```

### `types.ts`: the shapes of our data
Uses **zod**, a library that both describes a data shape and checks real data against it.
- `RuleSchema`: one of four rule kinds:
  - `status-equals` (`{ status: 200 }`): the HTTP status must be exactly this.
  - `max-response-ms` (`{ ms: 500 }`): the answer must arrive within this many milliseconds.
  - `json-field-equals` (`{ path: "data.status", value: "up" }`): a field in the JSON body must equal a value.
  - `body-contains` (`{ text: "ok" }`): the body text must contain this.
- `CheckInputSchema`: what a user sends: name, url (http/https only), method (only GET),
  1–5 rules, interval of 5/10/15/30 minutes.
- `CheckSchema`: a stored check = input + `id`, `userId`, `nextRunAt`, `paused`, `createdAt`.
- `ResultSchema`: one run's outcome: `passed`, `statusCode`, `responseMs`, `reason`,
  `correlationId`, and `expiresAt` (30 days later, in **Unix seconds** because DynamoDB's
  auto-delete feature, "TTL", expects that format).
- `JobSchema`: the queue message: `checkId`, `userId`, `correlationId`, `slot`.
- `resultExpiry(date)`: computes "30 days later" in Unix seconds.

### `ssrf.ts`: is this URL safe to call?
**SSRF (Server-Side Request Forgery)** means a user makes *our server* call an address they
could not reach themselves. The classic target is `169.254.169.254`, the cloud metadata
service, which can hand out AWS credentials. Others are internal company addresses like `10.x.x.x`.
- `assertSafeTarget(url, allowPrivate)`:
  1. the URL must parse, use `http`/`https`, and contain no `user:password@`;
  2. look up the host name in DNS (a name can point to several IP addresses);
  3. **every** IP address must be public, otherwise throw `UnsafeTargetError`.
- Blocked: private (10/8, 172.16/12, 192.168/16), loopback (127/8, ::1), CGNAT (100.64/10),
  "this network" (0/8), multicast, reserved, IPv6 unique-local (fc00::/7, which includes AWS's
  IPv6 metadata `fd00:ec2::254`), NAT64, and IPv4 hidden inside IPv6 (`::ffff:127.0.0.1`).
  Tricks like `http://2130706433/` (127.0.0.1 written as one number) are also caught.
- **Link-local (169.254.0.0/16, fe80::/10) is blocked always**, even when `allowPrivate=true`.
  `allowPrivate` exists only so tests can reach our local fixture server on 127.0.0.1.
- `blockedReason(address, allowPrivate)`: the reason text, or `null` if allowed.

### `runner.ts`: call the URL and judge it
- `runCheck(check, options)` returns `{ passed, statusCode, responseMs, reason }`. It **never
  throws**; every problem becomes a failed outcome with a plain-language `reason`.
  - **Timeout** (default 10 s) covers the whole run: redirects and reading the body.
  - **Size limit** of 1 MB: we read the body piece by piece and stop the moment it gets too big,
    even if the server did not say how big it was.
  - **Redirects are followed by hand** (max 5). If we let `fetch` follow them automatically, a
    safe-looking URL could redirect to `169.254.169.254` and we would never check it. So each
    hop goes through `assertSafeTarget` again.
- `evaluateRules(rules, facts)` returns one sentence per failed rule, for example
  `Expected status 200 but got 500`, `Response took 812 ms, limit is 500 ms`,
  `Field "status" is "down", expected "up"`, `Body does not contain "ok"`.
- `getJsonField(json, "data.items.0.id")` follows a dot path into JSON.

### `store.ts`: the database contract
- `Store` interface: users, checks, results, usage counters and "slots".
- `InMemoryStore`: keeps everything in `Map`s, shaped like the future DynamoDB tables:

  | Table | Key | Notes |
  |---|---|---|
  | checks | userId + checkId | `listDueChecks(now)` for the dispatcher |
  | results | userId#checkId + timestamp | hidden after `expiresAt` (30 days) |
  | users | userId | `disabled`, optional `limits` override |
  | usage | userId + month (`2026-11`) | counters: `checks`, `runs`, `alerts` |
  | slots | checkId#slot | `claimSlot` returns true only the first time |

- **Tenant isolation**: every check/result method needs the `userId`. Asking for
  Alice's check with Bob's ID returns nothing.
- Returns **copies**, like a real database, so code cannot change stored data by accident.
- `DEFAULT_LIMITS` = 10 checks, 20,000 runs per month. `effectiveLimits(user)` applies overrides.
- `monthKey(date)` gives `"2026-11"` (UTC).

### `queue.ts`: the job queue (SQS look-alike)
- `Queue` interface: `sendBatch(jobs)` (max 10, like SQS), `receive()`, `delete(receiptHandle)`.
- `InMemoryQueue` copies the SQS behaviours that matter:
  - receiving a message **hides** it for a "visibility timeout" instead of removing it;
  - only `delete` removes it, so if a worker crashes, the job reappears and is retried;
  - after **3 receives without a delete**, the message moves to the **dead-letter list**
    (`listDeadLetters()`), so one broken job cannot loop forever.
- The clock can be replaced in tests (`now` option) to "fast-forward time".

### `notifier.ts`: alerts
- `Alert`: `to`, `userId`, `checkId`, `checkName`, `correlationId`, `subject`, `message`.
- `InMemoryNotifier` keeps sent alerts in `sent[]`. Later: Amazon SNS sends a real email.

### `dispatcher.ts`: every 5 minutes, queue the due checks
- `slotFor(now)`: rounds down to the 5-minute slot (10:07 becomes 10:05).
- `nextRunAfter(slot, interval)`: slot start + interval.
- `dispatch(now, deps)`:
  1. ask the store for checks with `nextRunAt <= now`;
  2. skip if **paused**, owner **missing** or **disabled**, or owner **over the monthly run
     limit** (runs already planned in this same dispatch count too);
  3. `claimSlot(checkId, slot)`: if the check was already queued in this slot, skip it;
  4. create a Job with a fresh **correlation ID** (a random UUID);
  5. send jobs in **batches of 10**;
  6. only then move `nextRunAt` to slot + interval.
  It returns a summary: `slot`, `queued` jobs, and `skipped` checks with reasons.

### `worker.ts`: process one job
- `processJob(message, deps)`:
  1. load the check and the owner; if the check was deleted/paused or the owner is gone/disabled,
     delete the job and stop (`skipped`);
  2. `runCheck`;
  3. save a `Result` (with correlation ID and 30-day expiry);
  4. add 1 to the owner's `runs` counter;
  5. if failed: publish an alert naming the **owner**, **check name** and **correlation ID**,
     and add 1 to `alerts`;
  6. **delete the job last**. If any earlier step throws, the job stays on the queue and is
     retried (`status: "error"`).
- `processAvailableJobs(deps)`: keeps receiving and processing until the queue is empty.
- `buildAlert(owner, check, result)`: the email subject and body.

### `stats.ts`: dashboard numbers
- `uptimePercent(results)`: passed / total × 100, 2 decimals; `null` when there are no runs.
- `responseTimeSeries(results)`: points sorted oldest first, ready for a line chart.
- `computeStats(results, checkId, from, to)`: total, passed, failed, uptime, average
  response time and the series, for one check in a time window.

### `templates.ts`: ready-made checks
| Template | Rules |
|---|---|
| Health check | status 200 **and** under 500 ms |
| JSON field equals value | status 200 **and** field = value (user gives field and value) |
| Fast response | under 1000 ms |
| Auth endpoint | status 401 (proves the endpoint rejects requests with no token) |

`buildCheckFromTemplate(id, { name, url, field?, value?, intervalMinutes? })` returns a
validated `CheckInput`.

### `logger.ts`: structured logs
- `createLogger(baseFields, write)` writes **one JSON object per line**:
  `{"time":..., "level":"info", "msg":"job done", "correlationId":"...", ...}`.
- `logger.child({ correlationId })` returns a logger that adds that ID to every line.
- Errors are turned into `{ name, message }` (plain `JSON.stringify(error)` gives `{}`).
- In AWS, Lambda sends these lines to CloudWatch Logs, where you can search
  `correlationId = "..."` and see the whole story of one job.

### `src/dev/fixture-server.ts`: local test server
Routes: `/ok`, `/slow?ms=N`, `/json`, `/error` (500), `/auth` (401 without a token), `/big`
and `/big-stream` (2 MB), `/redirect-ok`, `/redirect-private` (to 169.254.169.254),
`/redirect-loop`. Tests and the demo use it so they never depend on the internet.

---

## 3. Walk-through: one dispatch and worker run (the demo)

**Setup.** The demo starts the fixture server on `127.0.0.1` with a random port. It creates
two users and six checks, all due now:

| Owner | Check | URL | Rules | Interval |
|---|---|---|---|---|
| alice | Homepage | `/ok` | Health check: 200 + under 500 ms | 5 |
| alice | Version API | `/json` | 200 + field `status` = `"up"` | 5 |
| alice | **Orders API** | `/error` | Health check: 200 + under 500 ms | 5 |
| bob | Login guard | `/auth` | status 401 | 5 |
| bob | Reports API | `/slow?ms=300` | under 1000 ms | 15 |
| bob | Status text | `/ok` | 200 + body contains "ok" (hand-written) | 10 |

Each created check also adds 1 to that user's `checks` usage counter.

**Step 1: dispatch.** Say the time is 17:54. `slotFor` gives slot **17:50**.
- `listDueChecks` returns all 6 (their `nextRunAt` is "now").
- Nobody is paused or disabled, and both users have 0 of 20,000 runs used, so nothing is skipped.
- `claimSlot` succeeds for all 6 (first time in slot 17:50).
- 6 jobs are created, each with its own random correlation ID.
- 6 is not more than 10, so this is **one** `sendBatch` call.
- `nextRunAt` moves to 17:50 + interval: 17:55 for the 5-minute checks, 18:00 for
  "Status text", 18:05 for "Reports API".

**Step 2: worker.** `processAvailableJobs` receives the 6 messages and processes each one:
- Homepage: `/ok` gives 200 in a few ms. **PASS**.
- Version API: `/json` gives 200, `status` = `"up"`. **PASS**.
- Orders API: `/error` gives **500**. Rule "status 200" fails, so
  reason = `Expected status 200 but got 500`. **FAIL**. The worker saves the result, adds a run,
  publishes an alert to `alice@example.com` naming "Orders API" and the correlation ID, and
  adds an alert to the counter.
- Login guard: `/auth` with no token gives **401**, which is what we expect. **PASS**.
- Reports API: `/slow?ms=300` answers in about 310 ms, under 1000. **PASS**.
- Status text: `/ok` gives 200 and the body "ok". **PASS**.
- After each job is fully handled, it is deleted from the queue.

**Step 3: report.** The demo prints:
- per user, each check with PASS/FAIL, status, time, next run and the reason for failures;
- the **one** alert (to alice, about "Orders API", with the correlation ID);
- usage: alice `checks 3, runs 3, alerts 1`; bob `checks 3, runs 3, alerts 0`;
- the 4 log lines with the failing job's correlation ID: *job queued* (dispatcher),
  *job received*, *check failed, alert sent*, *job done* (worker). This is the "one ID through
  the whole system" idea;
- a bonus: calling `/redirect-private` shows the SSRF guard blocking the hop to 169.254.169.254;
- finally `Demo result: OK (exactly 1 failing check and 1 alert)`. If that is not true the
  script exits with code 1.

---

## 4. Which file becomes which AWS piece

| Phase 1 file | Later on AWS | How it changes |
|---|---|---|
| `types.ts` | Shared code in every Lambda | Same file; the API Lambda uses it to validate requests |
| `ssrf.ts` | Runner Lambda (and the API Lambda when a check is created) | Same file |
| `runner.ts` | **Runner Lambda** (the container image) | Same file |
| `worker.ts` | **Runner Lambda handler**, triggered by SQS | A thin handler calls `processJob`; "delete" becomes Lambda reporting success per message |
| `dispatcher.ts` | **Dispatcher Lambda**, woken by an **EventBridge** rule every 5 min | A thin handler calls `dispatch(new Date())` |
| `store.ts` | **DynamoDB** tables (checks, results with TTL, users, usage, slots) | New `DynamoStore` class with the same interface |
| `queue.ts` | **SQS** queue + **dead-letter queue** (maxReceiveCount 3) | New `SqsQueue` class; the DLQ is configured in Terraform |
| `notifier.ts` | **SNS** topic, email subscription | New `SnsNotifier` class |
| `stats.ts`, `templates.ts` | **API Lambda** behind **API Gateway** | Same files, exposed as endpoints |
| `logger.ts` | **CloudWatch Logs** (+ **X-Ray** traces in Phase 7) | Same file; Lambda captures stdout |
| User/admin, `disabled`, limits | **Cognito** groups `user` / `admin` | Admin pages will set `disabled` and limits |
| `fixture-server.ts`, `demo.ts` | Not deployed | Local only |

---

## 5. How to run everything

You need Node 22 or newer. From the project folder:

```bash
npm install          # first time only
npm run typecheck    # TypeScript compile check, no output means OK
npm test             # 101 tests, about 3 seconds
npm run demo         # the end-to-end demo described above
```

Useful extras:

```bash
npx playwright test tests/runner.spec.ts      # one test file
npx playwright test -g "dead-letter"          # tests whose name matches
npx playwright test --repeat-each=5           # hunt for flaky tests
```

No browsers are needed or installed. Playwright is used only as a test runner.

---

## 6. The tests and what each proves

| File | Tests | What it proves |
|---|---|---|
| `types.spec.ts` | 7 | Valid checks are accepted (method defaults to GET); 0 or 6 rules, wrong interval, non-http URL, POST and unknown rule types are rejected; expiry is exactly 30 days in Unix seconds. |
| `ssrf.spec.ts` | 26 | 16 blocked targets (loopback, all private ranges, CGNAT, metadata IPv4 and IPv6, link-local, IPv4-mapped IPv6, decimal and hex tricks, `localhost` via DNS); ftp/file/gopher/javascript protocols and credentials in URL are blocked; public IPv4/IPv6 are allowed; `allowPrivate` opens loopback but **never** metadata. |
| `runner.spec.ts` | 19 | Each rule type passes and fails against a real HTTP server, with the exact reason text; several failures are all reported; timeout gives no status and a clear reason; oversize is rejected with and without content-length; connection refused is reported; safe redirects are followed; redirect to metadata is blocked; redirect loops stop after 5; the production setting blocks private targets; JSON path handles nesting, arrays, null, booleans, missing fields and non-JSON. |
| `store.spec.ts` | 11 | **Tenant isolation** (no reading, listing or deleting another user's checks or results); copies protect stored data; due selection; slot claiming works once; results vanish after 30 days; time-window filter and sorting; usage counters per user per month; default limits and overrides; UTC month keys; disabled users. |
| `queue.spec.ts` | 5 | Max 10 per send and per receive; visibility timeout hides then re-shows a message; delete removes it for good; after 3 receives without delete it goes to the dead-letter list. |
| `logger-notifier.spec.ts` | 4 | One JSON object per line; child logger stamps the correlation ID on every line; errors keep their message; the notifier records alerts. |
| `dispatcher.spec.ts` | 12 | Slot rounding; next-run maths; only due checks are queued; paused, disabled-owner, missing-owner and over-limit checks are skipped; runs planned in the same dispatch count toward the limit; unique correlation IDs; `nextRunAt` moves by the interval; the same slot is never queued twice; 25 jobs are sent as 10 + 10 + 5; nothing due means nothing sent. |
| `worker.spec.ts` | 6 | Result saved with correlation ID and expiry; one run counted; no alert on pass; job deleted; on failure exactly one alert naming owner, check and correlation ID and the alert counter goes up; a job that keeps erroring is retried 3 times and then dead-lettered; a job for a deleted check is dropped, not retried; the queue is drained. |
| `stats-templates.spec.ts` | 11 | Uptime % (including 66.67 rounding and "no data" = null); series order keeps failed points; stats ignore other checks and results outside the window; the four templates produce the right rules; the JSON template needs a field; bad URLs and unknown templates are rejected. |

---

## 7. Design decisions and trade-offs

1. **Interfaces + in-memory versions first.** We can build and test all the logic for free and
   offline. The cost is a little extra code (the interfaces), and the in-memory versions only
   *imitate* AWS. Real-service details (throttling, eventual consistency) are tested in Phase 3+.
2. **Dispatcher and runner are separate, with a queue between them.** The dispatcher is fast
   (it only reads the database and sends messages). Slow URL calls happen in parallel in the runner,
   and retries plus the dead-letter queue come "for free" from SQS. Trade-off: more moving parts.
3. **At-least-once, not exactly-once.** SQS can deliver a message twice, and a worker can crash
   after saving a result but before deleting the job. Then the retry may save a second result or
   send a second alert. We reduce duplicates with the slot claim and "delete last", but do not
   fully remove them. A later fix: write results with key `checkId#slot` and a "only if not
   exists" condition.
4. **Slot claim + `nextRunAt` together.** `nextRunAt` alone is enough when one dispatcher runs at
   a time. The slot claim also protects against two dispatchers at once (EventBridge can deliver
   twice) and against a crash before `nextRunAt` was saved. Trade-off: one extra write per run.
5. **Next run counted from the slot, not from the old `nextRunAt`.** After downtime a check runs
   once and returns to schedule instead of firing many "catch-up" runs.
6. **Run limit checked at dispatch, runs counted at the worker.** Skipped or crashed jobs do not
   use quota, and planned runs are counted during dispatch so a burst cannot overshoot much.
7. **SSRF checked before every hop, and link-local blocked always.** Known gap: **DNS
   rebinding**. We resolve the name, check it, and then `fetch` resolves it again, so a malicious
   DNS server could answer differently the second time. The fix (connect to the exact IP we checked)
   is planned for the runner Lambda phase. Running the Lambda outside our VPC also limits the damage.
8. **The runner never throws.** Any problem becomes a failed result with a readable reason, so
   users see "Could not connect: ECONNREFUSED" instead of a crash. Only *infrastructure* errors
   (database down) make the worker retry.
9. **Response time includes redirects and downloading the body.** That is what a real client feels.
10. **Timestamps are ISO strings, except `expiresAt` in Unix seconds.** ISO strings sort correctly
    as text (good for DynamoDB sort keys). DynamoDB TTL requires seconds.
11. **Not done yet, on purpose:** the 10-checks-per-user limit is defined but enforced when
    checks are created, which happens in the Phase 2 API. `listDueChecks` scans every check.
    In DynamoDB that will need an index on `nextRunAt`, so we do not pay to read every check
    every 5 minutes.

---

## 8. Questions a jury might ask

**Q1. Why not just call the URLs inside the dispatcher?**
One slow API (10 s timeout) would block all the others, and a Lambda has a time limit. With a
queue, the dispatcher finishes in milliseconds, runners work in parallel, and failed jobs
are retried automatically and finally parked in a dead-letter queue.

**Q2. How do you stop users from attacking your own cloud account through a check URL?**
SSRF protection: only http/https, DNS is resolved and every IP must be public, redirects are
followed manually with each hop checked, and the metadata range is blocked always. 26 tests cover it.
Known gap: DNS rebinding, planned fix is to pin the checked IP.

**Q3. What happens if the runner crashes halfway through a job?**
The job is not deleted (we delete last). After the visibility timeout it reappears and is
retried. After 3 failed attempts it moves to the dead-letter queue for inspection. There is a
test for exactly this.

**Q4. Can the same check run twice in the same 5 minutes?**
The dispatcher won't queue it twice: the slot claim allows one job per check per slot, even with
two dispatchers. SQS itself is at-least-once, so a rare duplicate *run* is possible. That is an
accepted trade-off, with a known fix (results keyed by `checkId#slot`).

**Q5. How do you make sure one customer cannot see another's data?**
Every store method for checks and results requires the `userId`, and keys include it. Later the
`userId` comes from the Cognito login token, never from the request body. Tests prove that Bob
cannot read, list or delete Alice's data.

**Q6. How will you find out why a particular alert was sent?**
The alert contains the correlation ID. The same ID is in every log line from dispatcher and
worker and in the stored result. In CloudWatch Logs Insights you filter by that ID and see
the full story. The demo prints exactly these lines.

**Q7. How does this stay in the AWS free tier?**
Defaults of 10 checks and 20,000 runs per user per month; one timer every 5 minutes; messages
sent 10 per call; responses capped at 1 MB with a 10 s timeout; results auto-deleted after 30 days.
Phase 9 does the exact pricing.

**Q8. How did you test time-based behaviour without waiting 5 minutes or 30 days?**
The time is passed in (`dispatch(now)`), and the store and queue accept a fake clock. Tests
jump the clock forward to check visibility timeouts, 30-day expiry and slot logic instantly
and reliably. The whole suite passed 5 times in a row (505 runs) with no flaky tests.

---

## 9. What you should check yourself before moving on

1. Run `npm install`, `npm run typecheck`, `npm test` and `npm run demo` on your machine.
   Read the demo output and match it against section 3.
2. **Break something on purpose** (good SDET habit): change `facts.statusCode === rule.status`
   to `!==` in `runner.ts`, run `npm test`, see tests go red, then undo it.
3. In `scripts/demo.ts`, change the Orders API URL from `/error` to `/ok`. The demo should now
   say `UNEXPECTED` (0 failures) and exit with code 1. This shows the demo checks itself. Undo it.
4. Read `src/core/ssrf.ts` and the blocked list. Is there any range you want added?
5. Read section 7 and decide if you accept the at-least-once trade-off for now (fixable in Phase 4).
6. Check the git history: `git log --oneline`. There should be one small commit per module.
7. Make sure nothing secret is committed: `git ls-files` should show only code, docs and config.
8. Be able to explain, in your own words, Q1–Q8 above. They cover the main ideas of the design.
9. For Phase 2, think about: which API endpoints you want (users vs admin), and whether the
   10-check limit error message should say "upgrade" or "ask an admin".
