# Cron jobs and commands

An App can run a command on a schedule, such as a nightly cleanup or an hourly sync, and anyone who
can change the App can run a one-off command, such as a seed or a backfill. Both run in a new
container of the App's current Deployment, next to its replicas, and never receive traffic. Manage them in
the **Cron jobs** section of the App's Settings. Database Apps have no cron jobs.

## What a run gets

Every run, scheduled or not, is a task (docs/agent-protocol.md, "Tasks"): a one-shot container of the
Deployment the App runs now, on one of its Compute's Servers, preferring one that runs the App:

- the same image, so it runs the code that is live;
- the same variables, files, CPU and memory limits, user and registry credentials, from the Deployment's
  sealed bundle, so no value appears in the run's definition;
- the same network access: it reaches what the App reaches, including its databases, under the App's
  Traffic rules, and nothing reaches it;
- no Volumes: a Volume belongs to the App's Replicas, which may hold it while the run goes on. Read and
  write such data through the App's own interface or its database instead.

Commands run with `/bin/sh -c`, so `&&`, pipes, quotes and `$VARIABLES` work. An image without a shell
at `/bin/sh`, such as a distroless image, cannot run jobs. Probes, ports and restarts do not apply: a
run is one attempt, and it fails as soon as its command exits with anything other than 0.

A run started after a new Deployment rolled out runs that Deployment; runs already going finish on the
version they started with. Before an App's first deploy nothing can run. A stopped App's cron jobs do
not run on their schedule; they run again once it starts.

## Cron jobs

A cron job has a name, unique within the App, a schedule, a command, a time limit, and whether
it runs on its schedule. Saving one needs no deploy.

The schedule is five cron fields in **UTC**: minute, hour, day of month, month and day of week. Each
field takes numbers, `*`, ranges (`1-5`), lists (`0,30`) and steps (`*/15`, `8-18/2`). Months are 1 to
12 and days of the week 0 (Sunday) to 6. Names such as `MON`, `7` for Sunday, `@daily`, a seconds
field and the `L`, `W` and `#` extensions are refused. Five fields
cannot run more often than once a minute.

| Schedule | Runs |
| --- | --- |
| `*/15 * * * *` | Every 15 minutes |
| `30 * * * *` | Every hour at :30 |
| `0 3 * * *` | Every day at 03:00 UTC |
| `0 9 * * 1-5` | 09:00 UTC, Monday to Friday |
| `0 4 1 * *` | 04:00 UTC on the first of each month |

The Cron jobs section describes common schedules in words and shows when each job runs next.

- **Time limit.** A run that takes longer than the job's time limit (60 minutes unless changed, at
  most 24 hours) is stopped and fails.
- **No overlap.** A run never starts while the previous run of the same job goes on; that run is
  skipped. This counts a **Run now** run too, and **Run now** is refused while a run of the job goes on.
  Different cron jobs run side by side.
- **Missed runs.** A run that cannot start within five minutes of its time, for example while its
  Server was restarting, is skipped rather than started late. Several missed in a row show as one
  skipped run that says how many.
- **Without Fastploy.** A job's Server keeps running it on schedule while it cannot reach Fastploy, and
  reports its runs once it can again; each run is recorded once.
- **One Server at a time.** Each job runs on one Server of the Compute. When that Server is drained,
  removed or loses the Apps role, the job moves to another, and a run never goes on two Servers at
  once: rather than risk that, a Server that may no longer own a job skips its run, or stops a run in
  progress within 30 seconds.
- **Suspend.** Turning off **Run on schedule** keeps the job and stops its schedule. **Run now** still
  works.
- **Cancel.** A run in progress can be cancelled, whatever started it ([Cancelling a run](#cancelling-a-run)). The
  schedule goes on: the next due time runs as usual.
- **Delete.** Deleting a cron job cancels a run of it in progress, **Run now** runs too; its past
  runs stay among the App's runs.

Previews do not copy cron jobs and cannot have any, so a pull request never runs a production
schedule. Commands can run in a preview.

## Running a command

**Run command** takes a command, starts it once, and opens its output. It gets the same time limit a
new cron job starts with, 60 minutes. `fastploy run --timeout <minutes>` and `timeoutMinutes` on
`POST /api/v1/apps/:appId/runs` set another, from 1 minute to 24 hours. **Run now** on a cron job
starts its command the same way, with its time limit.

A run that `fastploy run` started ends with it. Ctrl+C, SIGTERM and a closed terminal cancel it; when the CLI
is killed or loses its connection, Fastploy cancels it after five minutes without a word from the CLI, plus up to a
minute. A run started from the dashboard, with **Run now** or with `fastploy cron run` goes on by itself.

Do not put secrets in commands: people who can read the App see commands in the Cron jobs section. Put them in
the App's variables and refer to them, as in `psql "$DATABASE_URL" -c 'select 1'`.

## Cancelling a run

**Cancel** on a run in **Recent runs** or in its dialog stops it, once confirmed: a scheduled run, a **Run now** run or a
command. So do `fastploy cron cancel` and the REST API. Its Server sends the command the stop signal, then kills what
is left after the App's grace period. The run shows **Cancelling** until its Server says how it ended, then
**Cancelled**, which is not a failure and opens no Alert. A command that ended on its own before the cancellation reached
it keeps its end, **Done** or **Failed**.

A run that no Server was sent yet ends at once and never starts. A run on a Server that is away stays **Cancelling**: the
Server stops it once it is back, or reports how it ended meanwhile. If the Server is removed instead, the run ends
**Cancelled**.

## Runs and their output

**Recent runs** lists the runs of the last seven days, newest first: scheduled runs, **Run now** runs and
commands. **Logs** opens a run's output, live while it runs and kept for seven days after; it shows how
long the run took and why it failed. The cron jobs list shows each job's last run.

Each run records whether its schedule or a person started it, when it was due (scheduled runs), started
and ended, its status and exit code, and, for a failed run, the reason:

| Reason | What happened |
| --- | --- |
| `EXIT_CODE` | The command exited with a code other than 0 |
| `OUT_OF_MEMORY` | It reached the App's memory limit and was stopped |
| `TIMED_OUT` | It ran longer than its time limit |
| `COULD_NOT_START` | Its Server could not create or start its container, or did not start it within 15 minutes |
| `IMAGE_PULL` | Its image could not be downloaded |
| `UNKNOWN` | Its Server stopped it because the job may have moved to another Server, or the Server restarted or lost it before Fastploy saw how it ended |

A run never starts twice by itself. One whose Server restarted while it ran fails as `UNKNOWN`, because it may have done
part of its work: check that before you run it again.

A run someone cancelled has the status **Cancelled** (`CANCELLED`) and no reason, also one that Ctrl+C in `fastploy run`
or deleting its cron job cancelled; until it ended, `cancelRequestedAt` says when that was asked.

A skipped run has the status **Skipped** and says why: the previous run still went on, it could not
start within five minutes, or its Server could not confirm it still owned the job.

A cron job whose latest run failed opens a **Cron job failed** Alert, which `fastploy doctor`
lists too. It resolves when a later run succeeds, scheduled or **Run now**, or when the job is suspended
or deleted. A cancelled run neither opens nor resolves it. The same Alert opens when no Server of the Compute
could take a running App's job for two minutes, since its runs are not happening.

From the CLI and the REST API:

| | CLI | REST API |
| --- | --- | --- |
| Cron jobs, next run, last run | `fastploy cron web` | `GET /api/v1/apps/:appId/cron-jobs` |
| Runs, scheduled and manual | `fastploy cron runs web [job] --since 7d` | `GET /api/v1/apps/:appId/runs?job=&since=&limit=` |
| One run's output | `fastploy logs web --run <id>` | `GET /api/v1/apps/:appId/runs/:runId/logs` |
| Run a cron job now and wait | `fastploy cron run web <job>` | `POST /api/v1/apps/:appId/cron-jobs/:name/runs` |
| Cancel a run, whatever started it | `fastploy cron cancel web <id>`, or Ctrl+C in `fastploy run` | `POST /api/v1/apps/:appId/runs/:runId/cancel` |

`fastploy cron run` exits with the run's exit code, like `fastploy run`.

## Who can do what

People who can read the App see its cron jobs, commands, runs and output. People who can change
or deploy the App add, edit, suspend and delete cron jobs, run them now, run commands and cancel runs.

## Limits

- Commands and schedules run only where `/bin/sh` exists.
- A scheduled run's output is read when its Server reports that it ended; while it runs, **Logs** reads it
  live from its Server.
- Runs and their output stay seven days. Fastploy keeps the last 512 KB of a run's output; while it runs,
  the output is read live from its Server.

## How it works

Fastploy stores cron jobs (`AppCronJob`) and records their runs (`AppJobRun`); each run is a
`Task` its Server's Agent runs (`src/server/runtime/task.service.ts`, docs/agent-protocol.md, "Tasks").

- A run is recorded first, then its task is made with the source `run-<run ID>`, so it runs once, on a
  Server chosen then: connected, open to new Replicas, whose Agent runs tasks and that holds the
  Deployment's sealed bundle; one running a Replica of the App first, then the least loaded. With none,
  the run is not kept and the request says why.
- The task reaches its Server as a `task.run` item with the Deployment's runtime spec, the command as
  `["sh", "-c", command]`, no checks and the time limit. Its `RUNNING` result carries the container's
  address, which joins the Compute's `net.config` as a `TASK` member, so the App's Traffic rules apply to
  it; its final result ends the task and the run, with its exit code, whether the kernel killed it for
  memory, timed out or was cancelled, and the end of its log, read from the Server (which keeps a task's
  log a day), or the 16 KiB tail its result carried when the Server cannot be read.
- Cancelling a run (`appJobRunService.cancel`) sets its `cancelRequestedAt` and its task's, which sends `task.cancel`: the
  Agent sends the stop signal, then kills what is left after the grace period, and the task's own result says it was
  cancelled. Deleting an App cancels its tasks the same way. A task whose `task.run` item was never sent ends without
  its Server; a run cancelled before its task was made has the task cancelled as soon as it is.
- `fastploy run` starts its run with `followed`, which sets `followedUntil` five minutes ahead
  (`FOLLOWED_RUN_SILENCE_MS`), and renews it every 30 seconds through `POST /apps/:appId/runs/:runId/follow`.
  The sweep below cancels a run whose `followedUntil` passed. Five minutes outlast an update of the control plane,
  during which the CLI keeps trying.
- Every minute (`job-runs` in `alert-monitor.service.ts`, `appJobRunService.sweep`) runs and tasks older
  than seven days are deleted, and the **Cron job failed** Alerts are reconciled.
- The pre-deploy step is a task too, with the source `pre-deploy-<Deployment ID>`, so a retried deploy
  waits for the step it already started instead of running it again.

Scheduled runs (ADR 0034, "Scheduled jobs") fire on the Agent:

- **Placement.** Each job is a fenceable workload `cron:<job ID>` in `workload_ownership`, owned by one
  Apps Server of its Compute: connected, open to new Replicas, running tasks and holding the App's current
  Deployment's sealed bundle, which a Server that joins gets too (`job-assignment.utils.ts`, carried out by
  `cron-job-placement.service.ts`,
  which the worker runs every 10 seconds and a job's or an App's change runs at once). A job stays on its
  Server until that Server is drained, removed, loses the Apps role or no longer holds the Deployment;
  when open Servers' counts differ by more than one, one job a pass moves to the emptiest.
- **The document.** The owner's `workloads.desired` carries the job in `cronJobs` with its schedule, command,
  time limit, a task spec of the App's current Deployment and `since`, the time from which its due times are
  this Server's; `ownership` carries its epoch. A stopped App's or a suspended job's ownership stays but the job
  leaves `cronJobs`, so nothing fires.
- **Moves.** A move is fenced by revision: the job first leaves the old Server's document (`movingTo`); only
  once that Server applied a document without it does it join the new Server's, at a raised epoch, with
  `movedFrom` until the old Server reports that epoch. A lost Server's jobs move only by the lease rule (ADR 0034, "Server leases")
  (`takeOverFromLost`, after `serverLeaseService.verdict` says "move"), with `since` set to the latest of its last
  renewal and every peer's last contact with it and watch start: it fired no due time after that.
- **Firing.** The Agent (`agent/internal/runtime/cron.go`) computes each job's next due time in UTC and fires
  it as a local task named by a new run ID. It fires only when `Lease.MayFire` allows: it owns the job at an
  epoch no peer has passed and, when the takeover set is not empty, a round trip that started after the due
  time came back without saying the job moved; without one yet it sends a heartbeat at once, so a job fires even
  when every other Server is down. On a one-Server Compute no round trip is needed. A run while
  the previous one goes on, one more than five minutes late, or one the lease does not allow is recorded as
  skipped. When `Lease.Allowed` turns false, the Agent stops the job's run within G (30 seconds).
- **Runs.** The Agent keeps its runs in `cron.json` and sends up to 200 in each heartbeat's `cronRuns`; the
  control plane records each by its ID in the heartbeat's transaction (`appJobRunService.recordCronRuns`),
  only for Apps on the Server's Compute, and changes a recorded run only for the Server that started it, so
  a run sent twice is one, an ended run never turns running again, and a skipped record gives way to a real
  run of the same due time. The Agent forgets an ended run once a heartbeat carrying it was answered. A run
  whose container is gone after the Agent restarted ends as lost; the sweep ends a scheduled run still
  running after 25 hours, or whose Server was removed, the same way.
- **Cancel.** A scheduled run has no `Task`, but the Agent runs it as a task named by the run's ID, so the Server it runs
  on gets `task.cancel` with that ID (`appJobRunService.cancelsFor`). The heartbeat that carries its end says
  `cancelled`. An Agent that does not send `cancelled` yet counts as having cancelled any run that failed after someone asked.
- **Run now** is a `task.run` to the job's owner, with `cronJob` set, so the Agent refuses it while a run of
  the job goes on; it is refused while the job moves.
