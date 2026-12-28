---
name: fastploy
description: Deploy a GitHub repository to Fastploy with fastploy.yaml and the fastploy CLI. Use when asked to deploy, host or ship an app on Fastploy, add a service, database, domain, worker, cron job, volume, public TCP/UDP port (game server, WebRTC, QUIC) or environment variable there, promote Staging to Production, roll back, run a one-off command or migration, query or restore a database, protect a staging site, set up pull request previews, CI or a deploy hook, find out why a Fastploy deployment or cron job failed, why an app is slow, restarts or runs out of memory, or whether a deploy made it worse, or prove that a commit is live.
---

# Fastploy

Fastploy runs an application from one file in its repository, `fastploy.yaml`. The file declares every service: web services, workers, databases, domains, Volumes, cron jobs, backups, and the variable names each service needs. The `fastploy` CLI links the repository to an Environment, plans the file against what runs, applies the plan, and follows the deployment until every service runs.

Fastploy reads the file from GitHub, never from this checkout: commit and push before you deploy. The docs are at https://app.fastploy.com/docs, and every page is also Markdown for you at https://app.fastploy.com/docs/<page>.md; https://app.fastploy.com/llms.txt lists them.

## Task to command

Pass `--json` to every command and read the exit code first. "Asks" means it exits `2` with `confirmation_required` until run again with `--yes`, which you add only after the person agreed. `--environment NAME` makes a command act on another Environment of the linked Project, such as staging. With `--project NAME` too, it works in any folder, without a link or a repository.

| Task | Command | Done when |
| --- | --- | --- |
| Check the setup | `fastploy doctor --json` | `ok: true`; each `checks[]` entry with `status: "fail"` says why in `message`, most with a `fix` |
| Log in on the person's computer | `fastploy login`: it opens the browser and waits until the person approves (`--no-browser` prints the link) | exit `0` |
| Log in in CI or a cloud sandbox | the person stores a Deploy-role key as `FASTPLOY_TOKEN`; `fastploy whoami --json` checks it | exit `0`, `key.role` |
| Write a first file | `fastploy init`, or for Apps made in the dashboard `fastploy pull --project P --environment E` (`--pr` opens a pull request that adds it instead) | `fastploy.yaml` exists |
| Check the file | `fastploy validate --json` | `valid: true` |
| Link the repository, once | `fastploy link --project P --environment E [--create] --json`, then commit `.fastploy/link.json` | exit `0` |
| Work on a Project that has no repository, such as databases or images | `fastploy link --project P --environment E --no-file --json` in any folder, or `--project P --environment E` on each command | exit `0`; `fastploy status --json` lists the services |
| Add a database to an Environment that follows no file | `fastploy db create mysql --version 8.4 --cpu 0.5 --memory 1GB --volume 20GB --json`; each flag is optional, and `--cpu none` or `--memory none` reserves nothing. In `fastploy.yaml`, write `database: mysql@8` instead | exit `0`, `version.label` |
| See what a deploy would change | `fastploy plan --json` (the file on GitHub); `--local` for this checkout's file, which cannot be applied | exit `0`, no `blocked` service |
| Deploy | commit, push, `fastploy deploy --json` (asks when a service changes) | exit `0`, every service `DEPLOYED`, `urls`; `deployment: null` when nothing changed, then `fastploy status --json` has the `urls` |
| Deploy one service with its saved changes, also one the file does not name | `fastploy deploy SERVICE --json` | exit `0`, `status: "DEPLOYED"` |
| Deploy now, wait later | `fastploy deploy --no-wait --json`, then `fastploy status --commit SHA --wait --json` | exit `0` |
| Prove a commit runs | `fastploy status --commit SHA --wait --json` (`HEAD` works) | exit `0` |
| Deploy an image CI built | `fastploy deploy --image web=TAG --json` | exit `0` |
| Ship Staging to Production | `fastploy promote --from staging --to production --dry-run --json`, then without `--dry-run` (asks) | exit `0` |
| Undo a bad deploy | `fastploy rollback --json` (asks) or `fastploy rollback SERVICE --json`; `--dry-run` names the target | exit `0` |
| Stop a deploy in progress | `fastploy deploy cancel [SERVICE] --json` | `status: "CANCELLED"` |
| Restart without changing anything | `fastploy restart SERVICE --json` | exit `0` |
| See dashboard edits not deployed yet | `fastploy changes SERVICE --json`; `fastploy changes discard SERVICE --key KEY` or `--all` drops them (asks before deleting something added since, such as a Volume) | `changes` lists them |
| Read logs | `fastploy logs SERVICE --since 10m --json`; a deployment's build and rollout log with `--deployment` | `lines` |
| Find why a service is slow, restarts or runs out of memory | `fastploy metrics SERVICE --range 1h --json` (`live`, `6h`, `24h`, `7d`, `30d`); see [When an App is slow or unstable](#when-an-app-is-slow-or-unstable) | `findings`, `summary` |
| Check what a deploy changed | `fastploy metrics SERVICE --deployment latest --json`, or a commit or Deployment ID | `comparison.findings` |
| Run a script, seed or backfill | `fastploy run SERVICE -- COMMAND...` | the command's exit code |
| See cron jobs and why one failed | `fastploy cron SERVICE --json`, then `fastploy cron runs SERVICE [JOB] --since 7d --json` and `fastploy logs SERVICE --run ID --json` | `lastRun`, each run's `failureReason` |
| Run a cron job now, as its schedule does | `fastploy cron run SERVICE JOB --json` | the run's exit code |
| Stop a stuck run of a cron job or command | `fastploy cron runs SERVICE --json` for its ID, then `fastploy cron cancel SERVICE ID --json` | exit `0`; later `status: "CANCELLED"` |
| Query a database | `fastploy db connect DB -- psql -c 'select 1'` | the command's exit code |
| Give a database more room, CPU or memory | `volumeMax: 500GB` (what its disk may grow to by itself) or `resources` on the service in `fastploy.yaml`, push, `fastploy deploy --json` (asks) | exit `0` |
| Back up a database now | `fastploy backups run DB --json` | exit `0`, `status: "COMPLETED"` |
| Restore a database | `fastploy backups list DB --json`, then `fastploy backups restore DB --backup ID --json` (asks) | exit `0`, `safetyBackupId` |
| Look at a database's old data, or copy it | `fastploy backups restore-new DB --backup ID --json` | exit `0`, `database` |
| Change a variable and ship it | `printf %s "$VALUE" \| fastploy env set NAME --service web`, then `fastploy deploy --json`, which deploys every service with saved changes; without a build unless the name is Used at build | exit `0` |
| A build needs a variable | `fastploy env set NAME --service web --build`, or `build.env: [NAME]` in the file | the log says `The build reads 1 variable: NAME.` |
| Secrets the person must enter | see [Secrets](#secrets) | |
| Previews of pull requests | `fastploy link --previews --json` | `previews: true` |
| Deploy from a tool that cannot run the CLI | `fastploy deploy-hook SERVICE --print \| gh secret set FASTPLOY_DEPLOY_HOOK_SERVICE` | exit `0`, nothing printed |
| Add a service, database, domain, worker, cron job or Volume | edit `fastploy.yaml` (`references/file.md`), validate, push, deploy | exit `0` |
| Publish a TCP/UDP port, such as WebRTC media or a QUIC relay | `expose: [{ port, public, protocol: udp }]` on the service, see [TCP/UDP ports](#tcpudp-ports); validate, push, deploy | `fastploy status --json` lists `udp://IP:PORT` per Server |
| Stop following the file | `fastploy unlink --json` (asks); services keep running | exit `0` |
| Every command and option | `fastploy help --json`; `changes: false` commands only read and are safe to run without asking | |

## Workflow

1. Run `fastploy doctor --json`. Fix every check whose `status` is `fail`, with its `fix` or as its `message` says, before going on. Once the repository is linked, it also checks the Environment: what deploying would run into (`plan`, `secrets`), the latest deployment, addresses that are not live yet, and each service's open Alerts (`alerts`), such as Replicas restarting or memory near its limit, with the command that shows more.
   - `fastploy: command not found`: install it with `curl -fsSL https://app.fastploy.com/cli/install.sh | sh`. It installs into `~/.fastploy/bin` and adds that to `PATH` for new terminals only, so in this shell run `export PATH="$HOME/.fastploy/bin:$PATH"` first.
   - The `install` check warns about older copies of the CLI, or a CLI outside `~/.fastploy`: run `fastploy update`, which moves it there and removes the others. The `skill` check warns when the installed skill is older than the CLI: run its `fix`.
   - Not logged in: `fastploy login` opens a browser where the person approves this computer. In CI or a cloud sandbox the CLI reads a key from `FASTPLOY_TOKEN`, which is a normal way to deploy: the person creates a Deploy-role key in Settings > Account and security and stores it in the CI's or sandbox's secret settings. A key's value never passes through you: never ask for one, paste one or print one.
   - An error with code `cli_outdated`: run `fastploy update`, then retry once.
   - The `repository` check warns about changes that are not committed or pushed: Fastploy deploys what GitHub has, so a fix that is not pushed does not deploy.
2. Write or change `fastploy.yaml` at the repository root. Read `references/file.md` for every key and reference. To start, `fastploy init` writes a first file from the repository's packages, and `fastploy pull --project P --environment E` writes the Apps an Environment already runs (`--pr` opens a pull request that adds it to the default branch instead). Production databases other than Redis (PostgreSQL, MySQL, MariaDB, MongoDB and ClickHouse) are backed up daily to Fastploy Backups without any setup, with a restore test after each backup; run a database the file supports with `database:`, such as `database: clickhouse` for analytics events, never as an `image:`, which Fastploy does not back up; only name `backup.storage` when the person wants their own bucket, choosing from `fastploy backups storage --json`, which also shows how much of Fastploy Backups' 10 GB per Server is used. A person connects a bucket in the dashboard; never ask for its keys. `continuous: true` adds PostgreSQL's continuous schedule, on Fastploy Backups or a bucket, and leaves the daily one as it is. Changing `backup.storage` starts a new schedule there and turns the old one off; its Backups stay until a person deletes that schedule.
3. Run `fastploy validate --json` until `valid` is true. It is the server's own check.
4. Commit the file and push it to the branch the Environment follows.
5. Once per repository: `fastploy link --project P --environment E --json`, then commit `.fastploy/link.json`. Without `--project` or `--environment`, the error lists the choices, even when there is only one. Ask the person which Project and Environment the application belongs in; never pick one that runs other applications on your own. When the person names ones that do not exist yet, `--create` makes them, on the only Compute or the one `--compute` names. Two errors need the person: `no_compute`, when no Server is connected yet, and a repository Fastploy's GitHub App cannot reach, which they install the app on in Settings > Integrations. `--create` checks both before it makes anything. When the repository has `.zeeli-vault.json` and the Organization installed Zeeli Vault, `link` also connects the Environment to Vault; the result says which Vault environment, or why not. Linking a second Environment of the same Project, such as Staging, keeps `.fastploy/link.json` on the first; pass `--environment staging` to any command to act on it. A push deploys by itself in every Environment, Production included, when its plan is valid, blocks nothing and misses no secret; anything else waits for `fastploy deploy`. When CI runs `fastploy deploy` for an Environment, link it with `--no-auto-deploy` so a push does not deploy twice (`--auto-deploy` turns it back on, also on an existing link).
6. Run `fastploy deploy --json`. It plans, applies, deploys and waits until every service runs. A service built from the repository builds the new commit only when it changed a file in the folder the service builds from; otherwise the plan and the result say `runs <sha>, no changes in <folder>` and it keeps running. An Environment runs one deployment at a time: `deploy` waits for one that runs, and a push that arrives meanwhile waits too and deploys after it (`status` shows it as `queuedCommitSha`).
7. Report the `urls` of each service from the result, or from `fastploy status --json` when nothing changed (`deployment: null`); `addresses` says which are live and what the others wait for. Exit 0 from `fastploy deploy` or `fastploy status --commit <sha> --wait --json` is the proof that a commit is live; a merge or a push is not.

## The agent contract

- Pass `--json` to every command, which also keeps it from asking questions. Standard output is one JSON document, or one per line with `logs --follow`; failures are `{"error": {"code", "message", ...}}`, and the message names the fix.
- Exit codes: `0` done, `1` failed, `2` a person must confirm, `3` not logged in, or the login or key was refused, `4` a deployment failed at its build or because its image could not be pulled, `5` at its pre-deploy command, `6` its Replicas never became ready (they crashed or failed their health check), `7` waiting ran out (`--timeout`; the deployment may still finish, `fastploy status --commit SHA --wait --json` follows it). A negative answer prints the command's usual document instead of `error`: `validate` with `valid: false`, `doctor` with `ok: false`, `plan` with an `INVALID` status or `blocked` services, `status --commit` for a commit not deployed yet, `deploy`, `promote`, `status --commit`, `rollback` and `restart` with a failed deployment (`status: "ERROR"`, each failed service's `failedStage`: `BUILD`, `IMAGE`, `PREDEPLOY`, `ROLLOUT` or `CONFIG`), and `backups run`, `backups restore` and `backups restore-new` with a Backup or restore that did not complete (`status: "FAILED"` and its `error`). Read the exit code first. `fastploy run` exits with its command's own code.
- `deploy SERVICE --no-wait`, `rollback SERVICE --no-wait` and `db create` return once the Deployment starts, with its `deploymentId` and `status`. While Fastploy tries the start again, such as when a Server is offline, `waiting` says why ("It waits: REASON Fastploy tries again." without `--json`); that is not a failure yet. Follow it with `fastploy logs SERVICE --deployment --json`.
- Commands are safe to run again. `deploy --idempotency-key KEY` (the commit SHA, or the CI run) followed by the same command with the same key follows the deployment the first one started instead of starting a second; the CLI already resends a dropped apply without deploying twice.
- `fastploy help --json` lists every command with its options and `changes`: those with `changes: false` only read, and are safe to run without asking.
- Exit `2` (`confirmation_required`): show the person the plan from `error.plan` and ask. Run the command again with `--yes` only after they agree.
- Never pass `--confirm-delete SERVICE` unless the person named that service for deletion. It needs a key with full access. It deletes the service, its data and its backups at once.
- Before a change that could damage a database, such as a migration that drops or rewrites data, run `fastploy backups run DB --json`, which waits for the backup, and stop if it exits 1: `error` says why it failed. For migrations that run on every deploy, `predeploy: { command: …, backup: true }` backs up every database the reference variables before the command runs, and a failed backup stops the deploy.
- `fastploy backups restore DB --backup ID --json` replaces all of a database's data with a Backup (IDs from `fastploy backups list DB --json`). It exits `2` until run with `--yes`: only run it with `--yes` after the person agreed to that Backup. It backs up the replaced data first and names that Backup in `safetyBackupId`, which undoes the restore. For a Continuous PostgreSQL Backup, `--to latest` or `--to` a time such as `2026-12-08T09:30:00Z` restores to the latest data or to that second; it saves the replaced Volume instead, names in `completeUntil` the time until which the data holds every write, in `recoveredAt` that of the last one (older on an idle database) and in `recoveredLsn` its WAL position, and Undo restore on the Backups page brings the replaced data back. `--to latest` stops the database first and restores every commit until then (`recoveredTo` `STOP`); a database that did not shut down cleanly comes back to the newest data its Backups can restore (`ARCHIVE`). A time they do not reach, or the latest data when that Backup can't restore it, is refused before anything stops, with the time or the newer Backup that can.
- `fastploy backups restore-new DB --backup ID --json` restores a Backup into a database Fastploy adds next to DB, named in `database` (DB's name with `-restored`, or `--name`), and changes no data of DB, so it does not ask. A continuous Backup is refused, as it restores only into its own database: restore one of the database's daily database Backups into a new database instead. Prefer it to `backups restore` when the person wants to look at or copy old data. It waits until the new database has deployed and the restore ended; delete the new database once the person is done with it.
- These ask, so they exit `2` without `--yes`: `deploy`, `promote` and `rollback` without a service when the plan changes a service, `unlink`, `deploy-hook --rotate`, `changes discard` of something added since the last deploy, and `backups restore`. A new image tag alone never asks.
- These never end on their own, so do not run them where you wait for an exit: `logs --follow`, and `db connect` without a command. `login` waits until the person approves in the browser.
- With several services and none named, a command that acts on one exits `1` with `choice_required` and `error.choices`; pass the service as the first argument. `link` and `pull` do the same for `--project` and `--environment`.
- Leave `volume` out unless the data is large from the start. A database's Volume starts at 2GB, takes only the disk space its files use, and grows by itself before it is full, up to 100GB or its `volumeMax`, without a restart; the Volumes of Apps do the same up to their `max`. A size only ever goes up. Fastploy refuses a starting size the Servers have no room for, naming each Server's room; pick a smaller one.
- Only the disk grows by itself. A database's CPU and memory change with `resources` in the file, and `autoscale` is for Apps, since a database runs as one Replica. `server: NAME` on a database, or `db create --server NAME`, picks the Server a new one runs on, one of the Compute's with the Databases role; it is read only when the database is created. Moving a database that already exists to another Server and updating its version are done in the dashboard: ask the person.
- A plan with `blocked` services changes nothing: Fastploy refuses shrinking or removing Volumes, changing a service's kind, and images no Server could pull. Change the file back, or ask the person.
- A blocked image says what fixes it. Fix a wrong image name or tag in the file. For a private image, a person adds or updates a Registry connection under Settings > Integrations; never ask for its token. `registry: NAME` picks a connection by name; without it, the connection that covers the image best pulls it. Each image service's `pull` says which: "pulled with Registry connection NAME (best match)", or that a public image needs none. An image whose registry Fastploy cannot reach, such as one on the person's own network, is checked from a Server of the Compute instead, and `pull` ends with "checked from Server NAME"; it is blocked only when no Server reaches the registry either, since a Server runs an image only by its digest.

## Which command fixes what

| Situation | Command | What it does |
| --- | --- | --- |
| A deploy failed and you fixed the cause | push, `fastploy deploy --json` | Deploys every service whose latest deployment failed, even when the file did not change |
| Production must work now, the fix comes later | `fastploy rollback --json` | The Environment's newest earlier deployment of another commit, every image at the digest it ran; variables stay as they are now |
| One service broke after a deploy | `fastploy rollback SERVICE --json` | That service's Deployment before the latest, with the commit or image, settings and variables it ran with |
| A deploy is still running and must not finish | `fastploy deploy cancel [SERVICE] --json` | Queued or building never rolls out; rolling out goes back to the version that ran before; a first deployment leaves the service not running |
| A service hangs but nothing changed | `fastploy restart SERVICE --json` | Same image, settings and variables; never applies a change |
| Dashboard edits you do not want | `fastploy changes discard SERVICE --all --json` | Puts back what the running Deployment has |
| A dashboard edit you want to keep | write it into `fastploy.yaml`, push, deploy | The file is the source of truth |

## Error codes

| `error.code` | Exit | Do |
| --- | --- | --- |
| `unauthorized` | `3` | `fastploy login`, or the person replaces `FASTPLOY_TOKEN` |
| `forbidden` | `3` | The key may not do this: the person uses a key with more access (full access for `link`, `unlink`, `pull --pr`, `db create`, `changes discard`, `backups restore`, `backups restore-new`, making a Deploy hook URL and `--confirm-delete`; deploy access for `plan`; `link --create` and shared variables also need an Organization admin) |
| `access_denied`, `expired` | `3` | The person denied `fastploy login` in the browser, or did not approve it in time; run it again once they are ready. From `env request --wait` (exit `1`), `expired` means the link ran out: request the names again |
| `cli_outdated`, `unreadable_answer` | `1` | `fastploy update`, then retry once |
| `not_linked` | `1` | `fastploy link --project P --environment E`, or pass both options to the command itself; add `--create` when the message says the Environment no longer exists |
| `not_found` | `1` | A name is wrong; the message lists the ones that exist, and `link` suggests `--create` |
| `choice_required` | `1` | Pass one of `error.choices` as the message says |
| `confirmation_required` | `2` | Show the person `error.plan` or the question; rerun with `--yes` once they agree |
| `not_deployed` | `1` | The branch has a newer push, which deploys instead: follow the commit the message names |
| `already_linked` | `1` | The Environment follows another branch or file: ask the person, then `fastploy unlink` and link again |
| `older_release` | `1` | The Fastploy server offers no newer CLI: keep this one |
| `invalid_file`, `blocked` | `1` | Fix `fastploy.yaml` (`error.issues`, `error.services`), or ask the person |
| `missing_secrets` | `1` | See [Secrets](#secrets) |
| `rejected` | `1` | Fastploy refused the request, such as a deploy that cannot succeed; the message says why and what to change |
| `busy` | `1` | Another operation holds the Environment; retry shortly (`deploy`, `promote` and `rollback` already wait) |
| `rate_limited` | `1` | Too many requests with this key in a minute, even after waiting out `Retry-After` five times; wait a minute, then retry |
| `timeout` | `7` | `fastploy status --commit SHA --wait --json` keeps following; the deployment may still finish |
| `run_failed` | `1` | The command never got an exit code: it ran past `--timeout` or could not start |
| `no_compute`, `no_repository`, `linked_elsewhere` | `1` | Tell the person: connect a Server; push the repository to GitHub as `origin`, which only `--branch`, `--path`, deploys on push and previews need; the Environment follows another repository (`--no-file` links just the folder) |
| `cancelled` | `130`, `143`, `129`, `1` | `fastploy run` was stopped, and its run cancelled on the Server; `1` when someone else cancelled the run |
| `network`, `server_error` | `1` | Retry once, then tell the person |
| `usage` | `1` | Wrong arguments: `fastploy COMMAND --help --json` |

## Builds

Fastploy builds every service that comes from the repository on its own Compute: the service's `Dockerfile`, or an automatic build that detects the language when there is none, whichever way the deployment started. A push or `fastploy deploy` needs no pipeline at all; a CI pipeline is optional, and the next section lists the ways one deploys. The build reads only the variables Used at build, as build secrets (`RUN --mount=type=secret,id=NAME,env=NAME` in a Dockerfile), and never writes them into the image: names like `NEXT_PUBLIC_*` and `VITE_*` automatically, and others listed in `build.env` or marked with `fastploy env set NAME --build`; the rest reach the service only when it runs (see `references/secrets.md`). An image already built from the same commit and build inputs on the same Compute is reused, also across Environments: promoting reuses Staging's image when the build variables match. Deployments of the same commit and build inputs that start together, such as Staging's and Production's for one push, build once: the others wait for that build, which their log says, and reuse its image. A Compute runs its builds in the order they were queued: one at a time, or one per Build Server, a Server a person gave the Builds role that runs nothing but builds. A build that waits its turn stays queued; that is not a failure. A build may take 240 minutes, its wait included. https://app.fastploy.com/docs/builds.md has the details.

## Ways to deploy

Fastploy supports every common way of deploying. Use the one the person or the repository already uses; when nothing is set up yet, a push or `fastploy deploy` is the simplest. Never steer the person away from one they chose.

- **Push.** An Environment that deploys on push (every one, Production included, unless `fastploy link --no-auto-deploy` turned it off) deploys each push whose plan is safe. Prove it with `fastploy status --commit SHA --wait --json`. When the push cannot deploy, that ends with `blocked`, `invalid_file`, `missing_secrets` or `not_deployed`; with a key that may only read, it waits until `--timeout`.
- **The CLI in CI.** A job runs `fastploy deploy --yes --json` with `FASTPLOY_TOKEN`, or uses `uses: Fastploy/deploy-action@SHA # v1`, pinned to the full commit SHA `gh api repos/Fastploy/deploy-action/commits/v1 --jq .sha` prints, with `token: ${{ secrets.FASTPLOY_TOKEN }}`. It waits and fails the job when the deployment fails, and applies `fastploy.yaml` changes too. Write the workflow, and ask the person to create a Deploy-role key limited to the Project and store it as the CI secret `FASTPLOY_TOKEN`. Link that Environment with `--no-auto-deploy`, so a push does not deploy twice.
- **Images CI builds:** see the next section.
- **Deploy hook.** A secret URL that deploys one service on a POST, for pipelines and tools that cannot run the CLI: GitLab CI, Bitbucket, Jenkins, a CMS, a cron job. `fastploy deploy-hook SERVICE --print | gh secret set FASTPLOY_DEPLOY_HOOK_SERVICE` turns it on and stores its URL in GitHub Actions without you seeing it; `--print` only goes without `--json`, and needs a login or key with full access. Fastploy shows a URL only when it makes it, so for a service that already has one, `--print` fails and names the `--rotate --print` pipe, which replaces it. `fastploy deploy-hook SERVICE --json` changes nothing: it says whether the service has a URL (`exists`) and its `store` names the pipe to adapt for another secret store. The pipeline step is `curl -sS --fail-with-body -X POST "$FASTPLOY_DEPLOY_HOOK_SERVICE"`, with `&tag=TAG` appended for a service that runs an image; `--fail-with-body`, not `-f`, so a refused call prints its `message`. A call builds the newest commit of the service's branch, or deploys the tag, and answers with a `deploymentId` at once, without waiting; it does not apply `fastploy.yaml` changes. `fastploy status --commit SHA --wait --json` follows a commit a Deploy hook built too, reporting each service that deployed it under `services`. `--rotate` replaces a leaked URL and exits `2` until the person agrees. https://app.fastploy.com/docs/deploy-hooks.md has the details.
- **REST API.** `POST /api/v1/apps/{appId}/deploy` with a key answers `{ deploymentId, status }` once the deployment starts, with `errorMessage` while Fastploy tries it again, such as when its Server is offline; one that cannot succeed answers 400 with its reason. https://app.fastploy.com/docs/api.md lists every route.

A key and a Deploy hook URL are secrets: they go from Settings or the CLI straight into a secret store, never through the conversation, a file or a log.

## CI-built images

When CI builds an image (GitHub Actions pushing to GHCR, for example), the service in `fastploy.yaml` names only its repository, `image: ghcr.io/acme/web`, and CI deploys each build with `fastploy deploy --image web=ghcr.io/acme/web:$GITHUB_SHA --yes --json`, with `FASTPLOY_TOKEN` set from a Deploy-role key. Never commit a new tag to the file for each release.

- `--image` takes a tag, a digest (`@sha256:…`) or a reference of the file's repository; another repository fails. Repeat it for several services.
- When only tags change, only those services deploy and nothing is built. A new tag alone needs no confirmation, so it never exits `2`.
- `--image-tag TAG` gives every service that runs an image the same tag, so none runs another version; `--image` wins for a service it names.
- The service keeps that tag in its Environment until another `--image` names one or the file's `image` changes.
- `fastploy promote --from staging --to production --json` deploys Staging's latest finished deployment to Production: its commit, and every image at the exact digest it ran then, with Production's own settings and secrets. It shows the plan and exits `2` like `deploy`.
- In GitHub Actions, `uses: Fastploy/deploy-action@SHA # v1` (the full commit SHA of the v1 release) with `token: ${{ secrets.FASTPLOY_TOKEN }}` installs the CLI, deploys, and fails the job with the CLI's exit code; `command: promote` with `from: staging` promotes.
- A private image needs a Registry connection a person adds in the dashboard; never ask for the token.
- https://app.fastploy.com/docs/deploy-images-from-ci.md has a complete GitHub Actions workflow.

## One-off commands

`fastploy run SERVICE -- COMMAND...` runs a command once in a new container of the service's current Deployment, with its image, variables, secrets and files, but no Volumes, prints its output as it comes, and exits with the command's own exit code. Use it for seeds, scripts and backfills; a migration that must finish before the new version serves belongs in the service's `predeploy`.

- Options go before `--`. The words after it run as given: wrap `$VARIABLES`, pipes and `&&` in `sh -c '…'`. The image needs a shell (`sh`): without one, as in a distroless image, no command or cron job runs. A command has at most 4,000 characters.
- `--json` prints one document at the end with `output`, `exitCode` and `status`. A command that prints a lot at once can lose lines from `output`; Fastploy keeps the last 512 KB. `run_failed` means the command never got an exit code (it ran past `--timeout`, 60 minutes by default, or could not start).
- Stopping the command (Ctrl+C or SIGTERM) cancels the run on its Server. When the CLI is killed or offline for 5 minutes, Fastploy cancels it too, so never start one in the background and leave: use a cron job and `fastploy cron run` for work that must go on alone.
- Databases do not run commands, and the command gets none of the service's Volumes.
- Never run a command that prints the service's secrets, such as `env` or `printenv`.

## Cron jobs

`fastploy cron SERVICE --json` lists a service's cron jobs with their schedule (UTC), whether each is on, its next run and its latest run. `fastploy cron runs SERVICE [JOB] --since 7d --json` lists runs, scheduled and started by a person (`trigger`), with when each was due, started and ended, its `exitCode` and, for a failure, `failureReason`: `EXIT_CODE`, `OUT_OF_MEMORY`, `TIMED_OUT`, `COULD_NOT_START`, `IMAGE_PULL` or `UNKNOWN`. A run someone cancelled has the status `CANCELLED`, and a due time that did not fire, such as while the run before still ran, `SKIPPED`; neither is a failure. Like one-off commands, cron jobs run without the service's Volumes. `fastploy logs SERVICE --run ID --json` prints a run's output: its last 5,000 lines while it runs, its last 512 KB once it ended. Fastploy keeps runs and their output 7 days.

To check a fix, `fastploy cron run SERVICE JOB --json` runs the job now exactly as its schedule does and exits with its exit code. A failed cron job opens an Alert that `fastploy doctor` lists; a later successful run resolves it.

`fastploy cron cancel SERVICE RUN_ID --json` stops a run in progress, whether its schedule or a person started it, and returns at once: the run stays `RUNNING` with `cancelRequestedAt` until its Server stopped it. The schedule goes on. `already_ended` means there was nothing left to stop.

## TCP/UDP ports

`expose` publishes a service's port on every Server's public address, for traffic that is not HTTP:

```yaml
media:
  image: ghcr.io/acme/sfu
  ports: [7880, { port: 30882, protocol: udp }]
  expose:
    - { port: 30882, public: 30882, protocol: udp, keepClientAddress: true }
```

- `port` must be one of the service's `port` or `ports` with the same protocol. `public` is optional: without it Fastploy picks a free number from 10000 and keeps it (read it from `fastploy status --json`); with it, a free number from 1024 to 65535 other than 22, 53, 80, 443, 5432, 6379, 6543, 27017 and 51820. One service may publish a number over tcp and udp both; a number another App of the Compute uses, over either protocol, blocks the plan, so pick another or leave `public` out.
- WebRTC and QUIC tell clients their port: make the service listen on the public number itself (`port: 30882, public: 30882`).
- `keepClientAddress: true` shows the service each client's own address, but it then answers only on the Servers running a replica; `fastploy status` lists only those.
- The firewall opens the port by itself, limited by `traffic.allow`. When `fastploy doctor` says a port "is blocked before it reaches the Server", the hosting provider's firewall drops it: tell the person to open that TCP port there. UDP cannot be checked from outside.
- With `expose` in the file, the file owns all of the service's public ports; without it, the dashboard keeps them. An Environment can set its own under `environments`. Databases use `public: true` instead.

## Databases

`fastploy db connect DB -- psql -c 'select 1'` runs a command on this computer through a tunnel to the database, with `DATABASE_URL` (and `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` for PostgreSQL) in its environment, without making the database public, and exits with the command's code. `fastploy db connect DB --json` only opens the tunnel and prints `{service, host, port}`; it runs until stopped. Never print, echo or log those variables, and never ask the person for database credentials. When it says the database is not running, start or deploy it, then connect again.

## Protected services and previews

- `protection: team` on a service lets only signed-in members of the Organization reach its addresses; `protection: { password: { username: NAME, secret: SECRET } }` asks for a password whose value is a secret listed under `secrets` (request it with `fastploy env request`). Protect staging and previews, and keep production public with `protection: none` under `environments.production.services.SERVICE`. A protected address answers a request without a login with a redirect or 401, so prove a deployment with `fastploy status`, never with curl.
- `traffic` on a service limits what reaches it: `rateLimit: normal` or `strict` (or `{ average, per: minute, burst, concurrent }`) answers 429 past the limit per visitor, `allow: [203.0.113.7, 198.51.100.0/24]` lets only those addresses in, besides Apps and Servers of the same Compute (403 for others, and the only sources of its TCP/UDP ports and a database's public access), and `securityHeaders: true` adds HSTS and friends, which stops other sites from framing the App. `fastploy metrics` shows what it refused. An allow list also refuses your own curl from elsewhere, so prove a deployment with `fastploy status`. `traffic: {}` turns it all off; removing `traffic` keeps what is set.
- `fastploy link --previews` gives each pull request into the branch an Environment Preview named `PR #N`: the whole file at the pull request's head commit, with empty databases, generated domains, no backups, and each service's Preview variables (a person enters them through `fastploy env request NAME --service web --preview`), never the real secrets. It is deleted when the pull request closes; forks never get one. `--no-previews` turns them off and deletes the open ones.
- Notifications (webhooks to Slack or any URL, by event and Environment) and the GitHub App's Deployments reporting are set up by a person in the dashboard; nothing for you to do.

## Secrets

Never put a secret value in `fastploy.yaml`, a command line, a log, a commit or a message, and never ask a person to paste one into the conversation. List secret names under `secrets:`; the values live in Fastploy or Zeeli Vault.

When `fastploy deploy` fails with `missing_secrets`, the services exist and wait for values:

- Environment not linked to Zeeli Vault (`secretSource: "fastploy"`): run `fastploy env request NAME... --service SERVICE --json` and give the person the `url`. They enter the values on that page; you only see which names are set. `--wait` returns once all are set. Then run `fastploy deploy --json` again. The error's message names these commands, with `--environment` when you deployed another Environment.
- Linked to Zeeli Vault (`secretSource: "vault"`): ask the person to add the names with `zeeli-vault set`, then deploy again.

Database connection strings are not secrets to request: reference them, as in `DATABASE_URL: ${{db.DATABASE_URL}}`. `references/secrets.md` has the details.

## When a deployment fails

A deployment fails within about a minute when its problem cannot fix itself, after five minutes when its Replicas start but never become ready, and after 10 minutes when something it needs stays unavailable, such as an offline Server.

1. Read `errorMessage` of each failed service in the result: it names the cause, the fix, and the command for its log. `log` holds the end of that log; for a service that crashed, its last output.
2. Act on the cause:
   - The image does not exist, or the registry refused it: fix `image:` in the file, or ask the person to add a registry connection that can read it. `fastploy plan --json` catches most of these before anything deploys, as a `blocked` service.
   - A Replica stopped with an exit code: read `log` for the App's own error, such as a missing variable or an unreachable database. Exit code 0 means the process ended on its own: start the server in the foreground. 127 means the start command was not found.
   - A Replica used more than its memory limit: raise the service's memory limit, or lower its use.
   - No Replica accepts connections on port N: make the App listen on `0.0.0.0` and that port (`PORT` for services built from the repository), or change the service's `port:`.
   - A Health Check fails: fix its path or port, or the endpoint.
   - No Server has enough CPU or memory, or none is ready: this is not in the code. Tell the person.
   - The build failed or the pre-deploy step failed: read `log` for the build or the command's error.
3. `fastploy logs SERVICE --deployment --json` prints the last 200 lines of its latest deployment's log, the build, the pre-deploy command and the rollout; `--deployment-id ID` an earlier one's; `--lines` takes up to 5000. `fastploy logs SERVICE --since 10m --lines 5000 --json` prints what the running service printed since then, at most `--lines` (200 without it) of each Replica; `--follow --json` streams one JSON document per line.
4. When production must work again before the fix, `fastploy rollback --json` rolls the whole Environment back to its newest earlier deployment of another commit, with every image at the digest it ran then, and waits like `deploy`; `--to` takes a deployment's ID or commit; only an ID reaches another deployment of the commit that runs now. `fastploy rollback SERVICE --json` deploys one service's Deployment before the latest again, with the commit, settings and variables it ran with, and waits until it runs. `--to` picks another by Deployment ID, commit or image tag, and `--dry-run` names the Deployment it would take without changing anything. `fastploy restart SERVICE --json` restarts a service without changing it and waits until it runs again; when its Replicas cannot start, it exits with the code of what failed, `6` or `4`, with `errorMessage` and `log`, like a failed deployment. A cancelled restart exits 1, and so does a service that is stopped, which stays stopped.
5. Fix the code or the file, validate, commit, push, and run `fastploy deploy --json` again. It deploys every failed service again, even when the file did not change.

https://app.fastploy.com/docs/troubleshooting.md lists every reason and its fix.

## When an App is slow or unstable

Fastploy records each service's usage every minute: CPU, memory, network, ready Replicas, restarts and, for services people reach through a domain, requests by status and response times. Measure before you change anything, and measure again after.

1. `fastploy doctor --json` lists each service's open Alerts under `alerts`, with the command that shows more.
2. `fastploy metrics SERVICE --range 1h --json`. Read `findings` first: each `warn` is worth acting on and says why, at the levels the Organization's usage Alerts use. `summary` has the numbers: `memory.peakPercentOfLimit`, `cpu.avgPercentOfLimit`, `restarts`, `replicas.minutesWithoutReady`, `requests.serverErrorPercent` and `requests.responseP95Seconds`. Usage is every Replica's together; `limits` and every percentage are per Replica. A point covers a minute for `live` and `1h`, 5 minutes for `6h`, 15 for `24h`, an hour for `7d` and 6 hours for `30d`; `--points` adds them all, and `deployments` lists the deploys in the range.
3. Read the logs around the bad moment: `fastploy logs SERVICE --since 1h --lines 5000 --json`.
4. Fix the cause:
   - Memory near its limit, or restarts after it: find what keeps growing, or raise `resources.memoryLimit` in the file.
   - CPU near its limit, and slow responses with it: raise `resources.cpuLimit`, or `replicas`.
   - Failing requests: the logs say why.
   - Slow responses with CPU and memory to spare: the services and databases it calls, such as a query without an index.
   - No Replica ready: see [When a deployment fails](#when-a-deployment-fails).
5. Push the fix and deploy. Once it has run a few minutes, `fastploy metrics SERVICE --deployment latest --json` compares the hour before that deploy with the hour after: `comparison.findings` says what got better or worse, and `before` and `after` hold both summaries. Report those numbers, not a guess.
