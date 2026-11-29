# Integration workflows

How an integration change goes from the user's click to Keycloak (and SDX), what happens when something fails,
and what the cron job does. For _why_ it is built this way, see
[ADR 0001](./adr/0001-async-integration-submission-saga.md).

- [The short version](#the-short-version)
- [Vocabulary](#vocabulary)
- [What starts a workflow](#what-starts-a-workflow)
- [The steps](#the-steps)
- [Life of a workflow, step by step](#life-of-a-workflow-step-by-step)
- [When a step fails](#when-a-step-fails)
- [The cron job](#the-cron-job)
- [Several pods](#several-pods)
- [Stopping a workflow](#stopping-a-workflow)
- [API accounts](#api-accounts)
- [Worked examples](#worked-examples)
- [Ops alerts](#ops-alerts)
- [Settings](#settings)
- [Troubleshooting](#troubleshooting)
- [Code map](#code-map)

## The short version

1. The user submits. In one database transaction, the API saves the integration, writes a **workflow** row with
   its list of **steps**, and writes a `requested` audit event. Then it returns HTTP 200 straight away.
2. The pod that took the request starts running the workflow in the background, one step at a time (plan, then
   each environment in Keycloak, then SDX if needed, then notifications, then finalize).
3. Every step's result is written to Postgres before the next one starts. If the pod dies, another pod carries on
   from the step that wasn't finished.
4. If a step fails because Keycloak or SDX is down, it is retried, first within seconds and then every 10 minutes,
   with no limit, until it works. If the request itself is wrong (a 400, a bug in our code), the workflow fails at
   once and the integration becomes `applyFailed` or `planFailed`.
5. The **cron job** calls `GET /api/processRequestQueue` every minute. That call picks up anything a pod didn't
   finish: retries that are due, workflows whose pod died, and workflows that were saved but never started.
6. The dashboard polls `GET /api/requests/[id]/progress` every 3 seconds and shows each step as it runs.

While a workflow is running, that integration refuses any other update, resubmit, restore or delete with
"Another update or deletion of this integration is in progress". Other integrations aren't affected.

## Vocabulary

| Term           | Meaning                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow       | One row in `request_workflows`: one submit, delete or restore of one integration.                                                                  |
| Step           | One row in `request_workflow_steps`: one unit of work in that workflow, such as `APPLY_TEST`.                                                      |
| Claim / lease  | `claimed_by` + `claimed_at` on the workflow. The worker holding it is the only one allowed to run it. A claim older than 120s counts as abandoned. |
| Heartbeat      | While a step runs, its worker renews `claimed_at` every 40s so nobody takes it over.                                                               |
| `run_after`    | The earliest time the workflow may run again. A retry pushes it into the future.                                                                   |
| Worker         | One Node process in an app pod (`hostname:pid`). Every app pod is a worker; there is no separate worker service.                                   |
| Tick           | One call from the cron job to `GET /api/processRequestQueue`.                                                                                      |
| Correlation id | The workflow's id for logs and audit (`operationId` on events). The UI shows it when a workflow fails, so support can find the logs.               |
| Dead letter    | A row in `request_workflow_failures`: a workflow that ended `FAILED` and needs a person.                                                           |

### Workflow states

```mermaid
stateDiagram-v2
  [*] --> PENDING: saved by the submission
  PENDING --> RUNNING: a worker claims it
  RUNNING --> RUNNING: a step completes, or fails and is retried later
  RUNNING --> COMPLETED: all steps done
  RUNNING --> FAILED: permanent error, or an admin stops it
  QUEUED --> PENDING: legacy only, promoted when the workflow ahead ends
  COMPLETED --> [*]
  FAILED --> [*]
  SUPERSEDED --> [*]: legacy only
```

`QUEUED` and `SUPERSEDED` are no longer created. Old rows in those states are still handled.

### Step states

`PENDING` → `RUNNING` → `COMPLETED`. A failed attempt sets `FAILED` (and stays retryable; the workflow is what
decides whether it is over). An optional step that gives up becomes `SKIPPED`.

### Integration status (`requests.status`)

| While                               | Status        |
| ----------------------------------- | ------------- |
| Saved, workflow not past `PLAN` yet | `submitted`   |
| `PLAN` done, applying               | `planned`     |
| `FINALIZE` done                     | `applied`     |
| Workflow failed at `PLAN`           | `planFailed`  |
| Workflow failed at any later step   | `applyFailed` |

`submitted` and `planned` mean "in flight": the integration refuses other changes. `planFailed` and
`applyFailed` accept a resubmit.

## What starts a workflow

| User action                                                  | Workflow type                | Waits for it?                                  |
| ------------------------------------------------------------ | ---------------------------- | ---------------------------------------------- |
| Submit a new integration                                     | `INTEGRATION_APPLY` (create) | No                                             |
| Submit an update                                             | `INTEGRATION_APPLY` (update) | No                                             |
| Resubmit a failed integration                                | `INTEGRATION_APPLY`          | No                                             |
| Delete an integration                                        | `INTEGRATION_DELETE`         | No                                             |
| Restore a deleted integration (admin)                        | `INTEGRATION_RESTORE`        | No                                             |
| Create / delete / restore a team or organization API account | any of the above             | Yes, up to 45s ([API accounts](#api-accounts)) |

Every one of them goes through the same two calls in [controllers/requests.ts](../app/controllers/requests.ts):

- `enqueueIntegrationWorkflow(integration, options, transaction)`: inside the caller's transaction, writes the
  workflow, its steps and the `requested` audit event. It refuses with `IntegrationBusyError` (HTTP 422) if a
  workflow for the integration is already active, which rolls back the whole transaction, including the user's
  change.
- `runIntegrationWorkflow(enqueued)`: after the transaction commits, starts the workflow. In production it kicks
  it off in the background and returns.

Nothing talks to Keycloak until the workflow is committed. If the pod dies between the commit and the kick-off,
the workflow sits in `PENDING` and the next cron tick starts it.

## The steps

The step list is built by `buildIntegrationWorkflowSteps` in
[workflow/steps/integration.ts](../app/workflow/steps/integration.ts) from the workflow's saved `payload` and
`context`. Because it is rebuilt from saved data, any pod can resume any workflow.

| Step            | When it is included               | What it does                                                                                                           | Retry safe because                                                              |
| --------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `PLAN`          | Always                            | Sets status `planned`, records the `request-plan` audit event                                                          | Writes the same values again                                                    |
| `APPLY_DEV`     | Env selected (delete: always)     | `keycloakClient('dev', payload)`: creates or updates the client, IdPs, scopes, mappers, roles; on delete, removes them | `keycloakClient` finds-or-creates, so a second run converges to the same result |
| `APPLY_TEST`    | Env selected (delete: always)     | Same for test                                                                                                          | Same                                                                            |
| `APPLY_PROD`    | Env selected (delete: always)     | Same for prod                                                                                                          | Same                                                                            |
| `RESTORE_ROLES` | Restore only                      | Re-creates the roles and role assignments the integration had                                                          | The "before" snapshot is saved on the step on the first attempt and reused      |
| `SDX_SUBMIT`    | The submission changes SDX access | Sends the access request (or revoke) to SDX, then syncs the matching client scopes in Keycloak                         | What SDX accepted is saved on the step, so a retry never POSTs again            |
| `NOTIFY`        | Always (**optional**)             | Sends the emails (restore email for restores)                                                                          | Optional: gives up after 5 attempts and is `SKIPPED`                            |
| `FINALIZE`      | Always                            | Records the success audit event and sets status `applied`, in one transaction, only if the workflow is still active    | Checks the workflow state under lock first                                      |

A delete sweeps all three environments even if the integration only had some, because removing something that
isn't there does nothing.

Example plan for an update to an integration with dev and prod, with SDX:

```text
PLAN → APPLY_DEV → APPLY_PROD → SDX_SUBMIT → NOTIFY → FINALIZE
```

Example plan for a restore of a dev+test integration:

```text
PLAN → APPLY_DEV → APPLY_TEST → RESTORE_ROLES → NOTIFY → FINALIZE
```

`NOTIFY` comes before `FINALIZE` on purpose: the integration only reads `applied`, and only accepts new
submissions, once there is nothing left to do.

## Life of a workflow, step by step

The engine is in [workflow/orchestrator.ts](../app/workflow/orchestrator.ts).

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant API as App pod (API route)
  participant DB as Postgres
  participant KC as Keycloak
  participant CR as Cron pod

  U->>API: PUT /api/requests?submit=true
  API->>DB: TX { lock request row, save it, INSERT workflow PENDING + steps, INSERT requested event }
  API-->>U: 200 (status = submitted)
  API-)API: runWorkflow(id) in the background
  API->>DB: claim (FOR UPDATE SKIP LOCKED), lease = now
  loop each unfinished step
    API->>DB: step RUNNING, attempts + 1
    API->>KC: step.execute()
    API->>DB: step COMPLETED + result
  end
  API->>DB: workflow COMPLETED, claim cleared
  U->>API: GET /api/requests/[id]/progress (every 3s)
  CR->>API: GET /api/processRequestQueue (every minute, picks up anything left over)
```

In more detail, `runWorkflow(id)`:

1. **Claims** the workflow with one SQL statement (see `claimQuery` in [workflow/store.ts](../app/workflow/store.ts)):
   pick a row in `PENDING`/`RUNNING` whose `run_after` has passed and whose claim is empty or older than 120s,
   lock it with `FOR UPDATE SKIP LOCKED`, and write this worker's id and the time into it. If another worker
   holds it, the claim returns nothing and this worker walks away.
2. Moves a `PENDING` workflow to `RUNNING`.
3. Loops over the steps. Before each step it:
   - stops and releases the claim if this pod has received SIGTERM ([Several pods](#several-pods));
   - re-reads the workflow state and walks away if it is no longer active (for example an admin stopped it);
   - finds the first step that isn't `COMPLETED` or `SKIPPED`. If none, the workflow is `COMPLETED`.
4. Runs the step:
   - marks it `RUNNING` and adds one to `attempts`;
   - runs `execute()` with a heartbeat renewing the lease every 40s and a 5-minute ceiling on the step;
   - on success marks it `COMPLETED` with its result; on error goes to [When a step fails](#when-a-step-fails).

Each external call inside a step also has its own 30s timeout (`EXTERNAL_REQUEST_TIMEOUT_MS`), so a Keycloak that
accepts the connection and never answers fails that call in 30s, not 5 minutes. Two calls are exempt because
each call creates a new record and a retry would make a second one: the SDX access-request POST and BCSC client
registration. They are still bounded by the 5-minute step ceiling.

## When a step fails

`handleStepFailure` in the orchestrator decides what happens, based on `isPermanentError` in
[workflow/types.ts](../app/workflow/types.ts).

```mermaid
flowchart TD
  E[step threw] --> P{permanent?}
  P -- yes, optional step --> SK[step SKIPPED, ops alert, workflow carries on]
  P -- yes, required step --> F[workflow FAILED<br/>status applyFailed / planFailed<br/>dead letter + ops alert]
  P -- no --> O{optional step and<br/>5th attempt?}
  O -- yes --> SK
  O -- no --> A{required step and<br/>5th attempt?}
  A -- yes --> AL[one ops alert: keeps retrying] --> R
  A -- no --> R[set run_after, release claim]
  R --> D{delay up to 60s?}
  D -- yes --> T[same pod retries on a timer]
  D -- no --> C[next cron tick after run_after picks it up]
```

### Permanent or retryable?

| Error                                                                   | Treated as  | Why                                                           |
| ----------------------------------------------------------------------- | ----------- | ------------------------------------------------------------- |
| No response, connection refused, `fetch failed`, timeout                | Retryable   | The dependency is down or slow                                |
| 5xx                                                                     | Retryable   | The dependency is broken for now                              |
| 401, 403                                                                | Retryable   | Credentials ops can rotate                                    |
| 408, 425, 429                                                           | Retryable   | Timeout or rate limit                                         |
| 409                                                                     | Retryable   | Two writers racing; the next attempt finds the other's result |
| Any other 4xx (400, 404, 422, …), anywhere in the error's `cause` chain | Permanent   | The same request gets the same answer                         |
| `TypeError` / `ReferenceError` (except `fetch failed`)                  | Permanent   | A bug in our code; only a deploy fixes it                     |
| `PermanentStepError` / `TransientStepError`                             | As declared | The step said so explicitly                                   |

### Retry timing

`backoffDelayMs` in [workflow/backoff.ts](../app/workflow/backoff.ts):

| After failed attempt | Next attempt in          | Who runs it             |
| -------------------- | ------------------------ | ----------------------- |
| 1                    | random 0–2s              | Same pod, timer         |
| 2                    | random 0–4s              | Same pod, timer         |
| 3                    | random 0–8s              | Same pod, timer         |
| 4                    | random 0–16s             | Same pod, timer         |
| 5                    | 10 min (+ one ops alert) | Cron tick, so 10–11 min |
| 6, 7, 8, …           | 10 min each              | Cron tick               |

The randomness (jitter) stops every workflow that failed during the same outage from hitting Keycloak at the
same moment when it comes back.

A required step has **no attempt limit** (`WORKFLOW_REQUIRED_STEP_ATTEMPT_LIMIT=0`). It keeps retrying every 10
minutes until Keycloak or SDX recovers, and then the workflow finishes on its own. Nobody needs to resubmit.
While it retries, the integration stays `planned` and refuses other changes. If it will never recover on its own,
an admin can [stop it](#stopping-a-workflow).

Steps that already completed are never re-run. A retry always starts at the step that failed.

### What a failed workflow leaves behind

When a workflow ends `FAILED`, in one transaction the workflow becomes `FAILED` and the integration
`applyFailed` (or `planFailed`). After that:

- a `failure` audit event for the operation;
- a row in `request_workflow_failures`;
- an ops alert to Rocket.Chat;
- the dashboard keeps the progress tab with the failed step, its error and the correlation id.

Work that already succeeded stays in Keycloak. There is no rollback. To retry, the owner resubmits once the cause
is fixed, and the new workflow starts from `PLAN` (completed environments converge quickly because nothing
changes).

## The cron job

### What it is

The cron is a separate one-replica Deployment (`helm/templates/deployment-cron.yaml`) running
[cron/src/main.ts](../cron/src/main.ts) with `node-cron`. It does no workflow work itself. Every minute it calls
the app:

```text
GET {APP_URL}/api/processRequestQueue
Authorization: {API_AUTH_SECRET}
```

That route ([pages/api/processRequestQueue.ts](../app/pages/api/processRequestQueue.ts)) runs `drainWorkflows()` on
whichever app pod the service routes it to. The work happens in the app pod.

### What a tick does

`drainWorkflows()` in the orchestrator, in order:

1. **Repairs stuck statuses.** Finds integrations still `submitted`/`planned` whose latest workflow has already
   ended `COMPLETED` or `FAILED` (and has no active workflow), and sets them to `applied`, `applyFailed` or
   `planFailed`. This only matters if something went wrong between ending a workflow and writing the status.
2. **Promotes leftover `QUEUED` workflows** whose workflow ahead has ended (legacy rows only).
3. **Claims and runs up to 25 workflows**, oldest `run_after` first. A workflow is claimable when it is
   `PENDING`/`RUNNING`, its `run_after` has passed, and nobody holds a fresh claim. That covers:
   - a retry that is due (every retry longer than 60s depends on this);
   - a workflow whose pod died mid-step (its claim is older than 120s);
   - a workflow that was saved but never started (its pod died right after the commit);
   - a workflow a shutting-down pod handed back.

It returns `{ success: true, processed: <n> }`.

### Why it is needed

The app pod that accepts a submission runs it straight away, and retries up to 60s apart on a timer in the same
process. Everything else needs the tick:

| Situation                                     | Without the cron                                  |
| --------------------------------------------- | ------------------------------------------------- |
| Keycloak down for 20 minutes (10-min retries) | Retries never run; integration stuck in `planned` |
| Pod crashes or is redeployed mid-workflow     | Workflow never resumes                            |
| Pod dies right after saving the workflow      | Workflow never starts                             |

So: **the pods do the work; the cron makes sure nothing is forgotten.**

### Cron alerting

[cron/src/recovery-tick.ts](../cron/src/recovery-tick.ts) checks every tick's response:

| Response                             | Counted as | Effect                                                                 |
| ------------------------------------ | ---------- | ---------------------------------------------------------------------- |
| 2xx                                  | Success    | Resets the counter; if it had alerted, posts a recovery message        |
| 504                                  | Neither    | Logged as a warning. The route timed out but the tick is still working |
| Any other status (401, 500, 503, …)  | Failure    | Logged; counter + 1                                                    |
| No response (app down, DNS, refused) | Failure    | Logged; counter + 1                                                    |

After 3 failures in a row (`RECOVERY_TICK_FAILURES_BEFORE_ALERT`) it posts one alert to `RC_SSO_OPS_WEBHOOK`
("Workflow retries and recovery are stalled until it succeeds again"). It doesn't alert again until it has
recovered. A common cause is a rotated `API_AUTH_SECRET` that the cron and the app disagree on (401 every tick).

Ticks aren't awaited, so a slow tick working through a backlog doesn't delay the next one. Two ticks running at
once is safe: `SKIP LOCKED` means they never pick the same workflow.

### Other cron tasks

The same Deployment also runs: missing Keycloak clients report (daily 5am), CSS API usage cleanup (daily 4am), and
Entra key rotation (1 January and 1 July). They are unrelated to workflows.

## Several pods

The app runs several pods. They coordinate only through Postgres.

- **No double running.** The claim is a single `UPDATE … FOR UPDATE SKIP LOCKED`, so two pods asking at the same
  moment get different workflows (or one gets nothing).
- **Long steps keep their claim.** The heartbeat renews `claimed_at` every 40s while a step runs. Only a claim
  that hasn't been renewed for 120s is taken over.
- **Crashes.** A pod killed mid-step stops renewing. 120s later its claim counts as abandoned, and the next tick
  re-runs that step on another pod. The step converges, so running it again is safe.
- **Deploys (SIGTERM).** A pod told to stop claims nothing new and starts no new step. A workflow it is running
  releases its claim as soon as the current step finishes, so the next tick (within a minute) continues it on
  another pod. If the pod exits mid-step anyway, the 120s lease takes over.
- **Lock order.** Everything that changes both an integration and its workflow (submissions, `FINALIZE`, failures,
  admin stop) locks the `requests` row first and the `request_workflows` row second, so they can't deadlock.

## Stopping a workflow

An admin (`ADMIN_DASHBOARD_UPDATE_REQUEST` permission) can stop a workflow that will never finish on its own, for
example one retrying a Keycloak error that only a config fix can clear.

- **Where:** admin dashboard → the integration → **Stop Workflow**. API:
  `POST /api/requests/[id]/stop-workflow`.
- **What it does:** in one transaction, sets the active workflow `FAILED` and the integration `planFailed` or
  `applyFailed`, and records a `request-status-update` audit event naming the admin. Afterwards it writes the
  failure outcome and dead letter and posts an ops alert, like any failed workflow.
- **A step already running** is not interrupted. It finishes, the worker sees the workflow is no longer active
  and leaves it. `FINALIZE` checks the workflow is still active under lock before marking it `applied`, so a stop
  and a finish can't both win.
- **Refused (409)** when the integration has no active workflow, or when its `FINALIZE` has already recorded
  success (it is done and completes on its own).
- **Afterwards** the owner can resubmit (or delete) once the cause is fixed. Work already applied stays.

## API accounts

Team and organization API accounts (CSS API service accounts) use the same workflows, but the caller **waits**,
because it reads the client's credentials right afterwards.

- The request waits up to 45s (`WORKFLOW_AWAIT_COMPLETION_BUDGET_MS`). Normal runs finish in a few seconds.
- If the workflow is still retrying when waiting any longer would pass 45s, the account is returned as in
  progress, not as an error. The team page polls it and it finishes on its own when Keycloak recovers.
- Only a workflow that actually ended `FAILED` returns a 422.
- Deleting an API account is refused while any workflow for it is active.
- A delete goes through a delete workflow whenever any earlier workflow tried to apply it to Keycloak, even one
  that never recorded an outcome, because that attempt may have created a client. An account that never reached
  Keycloak is just archived.

## Worked examples

### 1. A normal update

An integration with dev and test is updated at 10:00:00.

| Time     | What happens                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 10:00:00 | `PUT /api/requests?submit=true`. Transaction: row saved, workflow `PENDING` with `PLAN, APPLY_DEV, APPLY_TEST, NOTIFY, FINALIZE`, `requested` event. 200 returned. |
| 10:00:00 | Same pod claims it. `PLAN` → status `planned`.                                                                                                                     |
| 10:00:02 | `APPLY_DEV` completes.                                                                                                                                             |
| 10:00:04 | `APPLY_TEST` completes.                                                                                                                                            |
| 10:00:05 | `NOTIFY` sends emails. `FINALIZE` records success, status `applied`. Workflow `COMPLETED`.                                                                         |

The dashboard ticks each step off as it goes. The cron tick at 10:01 finds nothing to do.

### 2. Keycloak test is down for 25 minutes

Same update, but Keycloak test returns 503 from 10:00 to 10:25.

| Time      | Attempt | What happens                                                                                                                   |
| --------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 10:00:02  | 1       | `APPLY_TEST` gets 503. Retryable. `run_after` = now + up to 2s, same pod retries on a timer.                                   |
| ~10:00:03 | 2       | 503. Retry in up to 4s.                                                                                                        |
| ~10:00:06 | 3       | 503. Retry in up to 8s.                                                                                                        |
| ~10:00:12 | 4       | 503. Retry in up to 16s.                                                                                                       |
| ~10:00:25 | 5       | 503. **Ops alert: "has failed step APPLY_TEST 5 times and keeps retrying"**. `run_after` = 10:10:25. No timer; waits for cron. |
| 10:11:00  | 6       | Cron tick claims it. 503. `run_after` = 10:21:00 (plus the few ms the attempt took).                                           |
| 10:22:00  | 7       | The 10:21 tick ran a moment too early, so the 10:22 tick claims it. 503. `run_after` ≈ 10:32:00.                               |
| 10:33:00  | 8       | Cron tick claims it. Keycloak is back. `APPLY_TEST` completes, then `NOTIFY` and `FINALIZE`. Status `applied`.                 |

`APPLY_DEV` was never re-run. Nobody resubmitted. During 10:00–10:33 the integration showed `planned` with
"Configuring Test environment" failing and retrying, and refused other changes.

### 3. Keycloak rejects the request

`APPLY_PROD` gets a 400 because a redirect URI is invalid for Keycloak.

- Attempt 1 fails with a 400. Permanent. The workflow ends `FAILED`, status `applyFailed`.
- Failure event, dead letter row, ops alert: "failed at step APPLY_PROD and requires manual intervention".
- Dev and test stay applied. The owner fixes the URI and resubmits; a new workflow runs.

### 4. A pod crashes in the middle

Pod A is running `APPLY_TEST` at 10:00:03 when it is killed.

| Time     | What happens                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| 10:00:03 | Pod A dies. Workflow `RUNNING`, `APPLY_TEST` `RUNNING`, claim from 10:00:03.                                   |
| 10:01:00 | Tick. Claim is 57s old, still fresh. Skipped.                                                                  |
| 10:02:00 | Tick. Claim is 117s old. Skipped.                                                                              |
| 10:03:00 | Tick on pod B. Claim is 177s old, abandoned. Pod B claims it, re-runs `APPLY_TEST` (attempt 2), then the rest. |

### 5. A deploy

Pod A gets SIGTERM while running `APPLY_DEV`. `APPLY_DEV` finishes, pod A releases the claim without starting
`APPLY_TEST`, and the next tick (at most a minute later) continues from `APPLY_TEST` on a new pod.

### 6. A second change while the first is running

While example 2 is retrying, the owner edits the integration again and submits. The update is refused with 422
"Another update or deletion of this integration is in progress", and nothing is saved. The same happens for a
delete. They try again once the dashboard shows the integration `applied` (or failed). Their other integrations
are unaffected.

### 7. SDX accepted, Keycloak scope sync failed

`SDX_SUBMIT` POSTs the access request; SDX accepts it with submission id `S-123`. The step saves
`{ sdxAccepted: S-123 }` on its row immediately. Then the Keycloak scope sync fails with a 503. On the retry,
the step sees the saved submission, records it locally if it is missing, and goes straight to the scope sync. SDX
is not sent a second request.

### 8. An admin stops a stuck workflow

A workflow has retried `APPLY_PROD` every 10 minutes for a day because a Keycloak realm setting is wrong. The
admin fixes the realm, or decides it needs the owner to change something, and clicks **Stop Workflow**. The
workflow is `FAILED`, the integration `applyFailed`, an ops alert says it was "stopped by an administrator
(Jane Doe)". The owner resubmits.

## Ops alerts

All alerts go to `RC_SSO_OPS_WEBHOOK` (Rocket.Chat) with project name `request_workflows`. Outside production they
are prefixed `SANDBOX:`.

| Alert                                                              | Sent by | Means                                                    | Action                                            |
| ------------------------------------------------------------------ | ------- | -------------------------------------------------------- | ------------------------------------------------- |
| "… has failed step X 5 times and keeps retrying …"                 | App     | A dependency is having an outage. Sent once per workflow | Check Keycloak / SDX. It recovers on its own      |
| "… failed at step X and requires manual intervention …"            | App     | Permanent error; workflow `FAILED`                       | Read the reason; fix and resubmit                 |
| "… could not complete the optional step NOTIFY and skipped it …"   | App     | Emails didn't go out; integration is applied             | Check the mail service; tell the user if needed   |
| "… was stopped by an administrator (…) at step X …"                | App     | An admin stopped it                                      | None; informational                               |
| "The request workflow recovery tick … has failed N times in a row" | Cron    | Retries and crash recovery are stalled                   | Check the app is up and `API_AUTH_SECRET` matches |
| "The request workflow recovery tick … is succeeding again"         | Cron    | Recovered                                                | None                                              |

Every app alert includes the request id, client id and correlation id.

## Settings

All optional. Defaults are what production uses.

| Variable                               | Default      | Meaning                                                                                                        |
| -------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------- |
| `WORKFLOW_EXECUTION_MODE`              | `background` | `background` (production), `synchronous` (API tests: run to the end before returning), `manual` (engine tests) |
| `WORKFLOW_MAX_STEP_ATTEMPTS`           | `5`          | Attempts before an optional step is skipped, retries slow to 10 min, and ops is alerted                        |
| `WORKFLOW_REQUIRED_STEP_ATTEMPT_LIMIT` | `0`          | Hard cap for required steps; `0` = no limit                                                                    |
| `WORKFLOW_RETRY_BASE_DELAY_MS`         | `2000`       | First backoff ceiling                                                                                          |
| `WORKFLOW_RETRY_MAX_DELAY_MS`          | `120000`     | Largest backoff ceiling                                                                                        |
| `WORKFLOW_SLOW_RETRY_INTERVAL_MS`      | `600000`     | Retry interval after `WORKFLOW_MAX_STEP_ATTEMPTS`                                                              |
| `WORKFLOW_IN_PROCESS_RETRY_CEILING_MS` | `60000`      | Retries up to this run on a timer in the same pod; longer ones wait for the cron                               |
| `WORKFLOW_CLAIM_LEASE_SECONDS`         | `120`        | How old a claim must be before another worker takes it; renewed every third of this                            |
| `WORKFLOW_STEP_TIMEOUT_MS`             | `300000`     | Ceiling on one step                                                                                            |
| `EXTERNAL_REQUEST_TIMEOUT_MS`          | `30000`      | Ceiling on one Keycloak / SDX / BCSC call (not the SDX POST or BCSC registration)                              |
| `WORKFLOW_AWAIT_COMPLETION_BUDGET_MS`  | `45000`      | How long an API account request waits for its workflow                                                         |
| `RC_SSO_OPS_WEBHOOK`                   | —            | Rocket.Chat webhook for alerts (app and cron). No alerts if unset                                              |
| `RECOVERY_TICK_FAILURES_BEFORE_ALERT`  | `3`          | Cron only: failed ticks in a row before alerting                                                               |

## Troubleshooting

**What is this integration's workflow doing?**

```sql
SELECT w.id, w.state, w.current_step, w.attempts, w.last_error, w.run_after, w.claimed_by, w.claimed_at
  FROM request_workflows w
 WHERE w.request_id = :requestId
 ORDER BY w.created_at DESC
 LIMIT 3;

SELECT name, state, attempts, last_error, started_at, completed_at
  FROM request_workflow_steps
 WHERE request_workflow_id = :workflowId
 ORDER BY sequence;
```

**Everything active right now:**

```sql
SELECT id, request_id, state, current_step, run_after, claimed_by, claimed_at, last_error
  FROM request_workflows
 WHERE state IN ('QUEUED', 'PENDING', 'RUNNING')
 ORDER BY run_after;
```

**Logs.** Search for the correlation id (shown in the UI on failure and in every alert). Every workflow log line
carries `correlationId`, `workflowId`, `requestId`, `step` and `attempt`.

| Symptom                                             | Likely cause                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `run_after` long past, nobody claims it             | Cron isn't ticking or gets 401: check the cron logs and alerts                                              |
| `RUNNING`, `claimed_at` old, same step, no progress | Pod died; recovered within ~2 min of the lease expiring by the next tick                                    |
| Same step failing every 10 min with the same error  | Outage, or a fault only a fix clears: fix it, or stop the workflow                                          |
| Integration `planned` but no active workflow        | Repaired by the next tick; if not, check the latest workflow's `completed_at` vs the request's `updated_at` |
| User says "in progress" error on every save         | A workflow is active for that integration: see the first query                                              |

## Code map

| Path                                                                                                         | What's in it                                                                                                  |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| [app/controllers/requests.ts](../app/controllers/requests.ts)                                                | `enqueueIntegrationWorkflow`, `runIntegrationWorkflow`, submit/resubmit/delete/restore, `stopRequestWorkflow` |
| [app/controllers/team.ts](../app/controllers/team.ts), [organization.ts](../app/controllers/organization.ts) | API account create/delete/restore (awaited workflows)                                                         |
| [app/workflow/request-workflow.ts](../app/workflow/request-workflow.ts)                                      | `enqueueRequestWorkflow`, `executeEnqueuedWorkflow`, `getIntegrationProgress`                                 |
| [app/workflow/orchestrator.ts](../app/workflow/orchestrator.ts)                                              | The engine: `runWorkflow`, `drainWorkflows`, retries, failure, stop, shutdown                                 |
| [app/workflow/steps/integration.ts](../app/workflow/steps/integration.ts)                                    | The step definitions                                                                                          |
| [app/workflow/store.ts](../app/workflow/store.ts)                                                            | SQL: create, claim, heartbeat, release, repair, dead letters                                                  |
| [app/workflow/backoff.ts](../app/workflow/backoff.ts)                                                        | Retry timing, lease, timeouts                                                                                 |
| [app/workflow/types.ts](../app/workflow/types.ts)                                                            | States, error classification, error classes                                                                   |
| [app/workflow/audit.ts](../app/workflow/audit.ts), [effects.ts](../app/workflow/effects.ts)                  | Audit events; notifications and role restore                                                                  |
| [app/pages/api/processRequestQueue.ts](../app/pages/api/processRequestQueue.ts)                              | The cron's target                                                                                             |
| [app/pages/api/requests/[id]/progress.ts](../app/pages/api/requests/[id]/progress.ts)                        | Dashboard progress                                                                                            |
| [app/pages/api/requests/[id]/stop-workflow.ts](../app/pages/api/requests/[id]/stop-workflow.ts)              | Admin stop                                                                                                    |
| [cron/src/main.ts](../cron/src/main.ts), [recovery-tick.ts](../cron/src/recovery-tick.ts)                    | Cron schedule and tick alerting                                                                               |
| [app/jest-api/17.request-workflow.test.ts](../app/jest-api/17.request-workflow.test.ts)                      | Engine tests (retries, recovery, shutdown, SDX)                                                               |
