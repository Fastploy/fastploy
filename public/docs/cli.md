# The CLI

`fastploy` deploys a repository's `fastploy.yaml` from a terminal, a CI job or a coding agent, and operates what runs: status, logs, addresses, variables and commands. [CLI commands](cli-reference.md) lists every command and option.

## Install

```sh
curl -fsSL https://app.fastploy.com/cli/install.sh | sh
```

The CLI needs Node.js 22.12 or later with npm. The script reads the latest release from Fastploy, checks the download's SHA-256 checksum, and installs it in `~/.fastploy` (or `$FASTPLOY_HOME`), one copy whatever Node.js version is active, so version managers such as fnm, nvm and asdf never leave a terminal with an old copy. It removes copies earlier installs left in the global folders of Node.js, adds `~/.fastploy/bin` to `PATH` in your shell's startup file (`~/.zshrc`, `~/.bashrc`, fish's `conf.d`, or `~/.profile`; set `FASTPLOY_NO_MODIFY_PATH=1` to add it yourself), and installs the Fastploy skill for the coding agents on the computer. Set `FASTPLOY_NO_SKILL=1` to skip the skill. Open a new terminal afterwards. Settings, CLI in the dashboard shows the install and login commands for the Fastploy you are signed in to, and the main commands.

The CLI always comes from the Fastploy you use, so it matches the API it talks to. Fastploy signs every CLI release with a key its servers never hold. The install script comes from the same server as the CLI, so it cannot prove that signature to you; to check it, install with the deploy action's installer from a commit you pinned, which carries the public keys:

```sh
base=https://raw.githubusercontent.com/Fastploy/deploy-action/FULL_COMMIT_SHA
curl -fsSL --remote-name-all "$base/install-cli.mjs" "$base/release-signature.mjs"
FASTPLOY_URL=https://app.fastploy.com node install-cli.mjs
fastploy update
fastploy skill install
```

The installer puts the CLI in the global folder of the Node.js version you use. `fastploy update` then moves it to `~/.fastploy` and adds it to `PATH`, and `fastploy skill install` adds the skill for your coding agents.

## Update

```sh
fastploy update
```

Downloads the latest release, checks that Fastploy's release key signed it and that the download matches the signed checksum, installs it in `~/.fastploy`, removes older copies from the global folders of Node.js, and refreshes the installed skill. It refuses an unsigned release and never installs an older one. Run it once from a copy an older install put in a global folder of Node.js and it moves the CLI to `~/.fastploy`; `fastploy doctor` warns about such copies and about a skill older than the CLI. Your login and links stay. `fastploy update --check` only says whether a release is available. In a terminal, the CLI checks for a new release at most once a day, and once there is one, says so after each command until you update. When Fastploy stops supporting an old CLI, every command says to run `fastploy update`.

## Log in

```sh
fastploy login
```

Your browser opens on a page with a code. Sign in, check the code matches your terminal, choose what this computer may do (full access, deploy, or read, for every Project or some), and approve. [What a key may do](#what-a-key-may-do) lists the difference. The CLI receives a key named after the computer, stored in the operating system's keychain, or in `~/.config/fastploy/credentials.json`, readable only by you, where no keychain works. The key lasts 90 days and renews while you use it. The code is valid for 10 minutes.

`fastploy whoami` shows the user, Organization and access of the key in use. `fastploy logout` forgets it. Settings, Account and security lists every computer's key and revokes it.

On a machine without a browser, `fastploy login --no-browser` prints the link to open elsewhere. In CI and cloud agents, set `FASTPLOY_TOKEN` to a key instead; it replaces the login.

### What a key may do

| Access | What it allows |
| --- | --- |
| Read | Status, logs, metrics and lists. It cannot `plan`, so `doctor` skips that check. |
| Deploy | Also `plan`, `deploy`, `promote`, `rollback`, `restart` and `deploy cancel`; variables and request links of a service; `run`, `cron run` and `cron cancel`; `backups run`; and `db connect`. |
| Full | Also `link` for a repository, `unlink`, `pull --pr`, `db create`, `changes discard`, `deploy-hook --print` and `--rotate`, `backups restore` and `restore-new`, and `deploy --confirm-delete`. |

A key never does more than its person may. `link --create` and the shared variables of an Environment also need an admin of the Organization.

Treat a Deploy key like the App's own secrets: `run` starts any command with the App's variables and secrets, and `db connect` reads and changes a database's data.

## Check your setup

```sh
fastploy doctor
```

Checks the CLI version, the login, the repository, the link, the file and the skill, and names the fix for each problem. The repository check warns about changes that are not committed or pushed, since Fastploy deploys what GitHub has.

Once the repository is linked, `doctor` checks the Environment too: what deploying now would run into (a file on GitHub that is invalid, a change Fastploy refuses, an image no Server could pull, a secret without a value, a registry it cannot reach), how the latest deployment ended, and each address that is not live yet, with what it waits for, including a public TCP port the outside scan found blocked before it reaches a Server, which almost always means the hosting provider's firewall. Planning for the check changes nothing that runs. A login that may only read cannot plan, so `doctor` warns that it skipped that check. `--environment staging` checks another Environment of the Project. In a folder linked without a repository, it skips the repository and file checks; in a folder that is not linked, `--project` with `--environment` checks that Environment and skips the folder.

## Start a file

```sh
fastploy init
fastploy pull --project "My project" --environment Production
fastploy pull --project "My project" --environment Production --pr
fastploy validate
```

`init` writes a first `fastploy.yaml` from what the repository uses: one web service, and the databases its packages point to: PostgreSQL, MySQL or MongoDB, the first one it finds, plus Redis and ClickHouse. `pull` writes the file from an Environment as it runs today, so Apps made in the dashboard move onto the file; it lists what it left out. `--pr` opens a pull request that adds the file to the repository's default branch instead of writing it here, and `--force` replaces an existing file. `validate` checks the file's keys and values offline and exits 1 with each error and its line; `plan` also checks what only your Environment can tell, such as references and secrets. `fastploy schema` prints the file's JSON Schema, and `--markdown` every key. See [fastploy.yaml](fastploy-yaml.md).

## Link a folder

```sh
fastploy link --project "My project" --environment Production
```

Links the repository's GitHub `origin` to an Environment, which then follows `fastploy.yaml` on the repository's default branch. `link` never assumes a Project or Environment, even when you have only one: name both, or pick them when it asks. `--branch` follows another branch and `--path` finds the file elsewhere. To change either later, run `fastploy unlink`, then link again; until then `link` refuses. The link is saved in `.fastploy/link.json`, which holds only IDs: commit it so teammates and agents use it too. The Fastploy GitHub App must be installed on the repository.

A repository is not required. In a folder without a GitHub `origin`, or with `--no-file`, `link` links only the folder: nothing about the Environment changes, and every command that works on services acts on it. Use it for a Project you made in the dashboard, with Apps from images or databases:

```sh
fastploy link --project "My project" --environment Production --no-file
fastploy status
fastploy db connect db -- psql
```

Or link nothing, and name the Project and Environment in the command:

```sh
fastploy db connect db --project "My project" --environment Production
fastploy run web --project "My project" --environment Production -- yarn db:seed
```

A push to the branch deploys by itself when its plan is safe, in every Environment, Production included: the file is valid, nothing is blocked and no secret is missing. Otherwise it waits for `fastploy deploy`. `--no-auto-deploy` makes an Environment deploy only on request, so a pipeline that runs `fastploy deploy` does not deploy each push twice; `--auto-deploy` turns deploying on push back on. Both also change an Environment that is already linked.

`--previews` gives each pull request into the branch an Environment Preview, named after the pull request (`PR #12`): the whole file at the pull request's head commit, with empty databases and each service's Preview variables, deleted when the pull request closes. Pull requests from forks never get one. `--no-previews` turns them off and deletes the open ones. See [Pull request previews](fastploy-yaml.md#pull-request-previews).

`fastploy unlink` stops the Environment from following the file, or forgets the link of a folder without one. Its services keep running, and so do their private domains; you manage them in the dashboard again. Linking the Environment again, even to another repository, takes them over.

Most commands act on the linked Environment. `--environment NAME` acts on another Environment of the same Project, such as `--environment staging`, and `--project NAME` on another Project. `plan`, `promote` and `deploy` without a service need an Environment that follows the file. Link a second one with `fastploy link --project "My project" --environment Staging`, and `--create` to make it: `.fastploy/link.json` keeps naming the first Environment, which stays the default. To make another Environment the default, delete `.fastploy/link.json` and link again.

When the Project or Environment does not exist, `link` says so and suggests `--create`. When Fastploy's GitHub App cannot reach the repository, install it on the repository in Settings, Integrations, then link again: `--create` checks this before it creates anything.

## Plan and deploy

```sh
fastploy plan
fastploy plan --local
fastploy deploy
fastploy deploy SERVICE
```

`plan` shows what deploying would change, for the file on GitHub. `plan --local` previews the file in your checkout before you push it; that plan cannot be applied.

`deploy` plans, shows the plan and asks before it changes a service, applies it, and follows the Deployment until every service runs. It deploys the file and code on GitHub, not your checkout, and says so when your checkout is at another commit. Builds use the commit the plan read. A service built from the repository builds it only when the commit changed a file its build reads: its `build.root`, or for a Dockerfile build the Dockerfile's folder and `build.context`. Otherwise it keeps running the commit it runs, and the plan and `deploy` say so, as in `runs 1a2b3c4, no changes in apps/web`. It builds anyway when its settings or variables changed since it deployed, and when Fastploy cannot compare the two commits on GitHub. Deploying only a new image tag, or a commit that changes only a README, builds nothing.

`deploy web` deploys only `web`, with its saved changes, and waits until it runs. It does not read `fastploy.yaml`, so it also deploys a service that the file does not name, or one of an Environment without a file.

- `--image web=TAG` deploys the image CI built for `web`: a tag, a digest (`@sha256:…`) or a whole reference of the repository its `image` names. Repeat it for several services. A new tag alone needs no confirmation, and the service keeps it until another deploy names one. See [Deploy images from CI](deploy-images-from-ci.md).
- `--image-tag TAG` deploys one tag or `@sha256:` digest to every service that runs an image, so none runs another version. `--image` wins for a service it names.
- `--idempotency-key KEY` makes running `deploy` again with the same key, such as the commit SHA or the CI run, follow the deployment the first run started instead of starting another.
- `--yes` confirms without asking.
- `--no-wait` returns once the Deployment starts, and `--timeout` sets how many minutes it waits (30).
- `--confirm-delete SERVICE` deletes a service that is no longer in the file, with its data. It needs a key with full access, and a person who may delete Apps in the Project. Without it, such a service keeps running and the dashboard manages it again.

An Environment runs one deployment at a time. `deploy` waits for one that runs, such as the one a push started, and when another starts between its plan and its apply, it waits for that one and plans again. A push that arrives while a deployment runs waits too, and deploys once that one ends; a newer push takes the place of one that waits, and `status` names it as queued. When the connection drops, `deploy` sends its plan and apply again: the apply carries a key, so Fastploy returns the deployment it already started instead of starting a second.

A plan also warns about a new domain whose DNS does not send it to the Compute yet. It still deploys, and the address goes live once its record is in place.

## Status and logs

```sh
fastploy status
fastploy status --commit HEAD --wait
fastploy logs web --follow
fastploy open web
```

`status` shows the services, their addresses and the latest Deployment. A service's public TCP/UDP ports appear once per Server, as `tcp://203.0.113.10:30881` or `udp://…`, and only on the Servers running a replica for one that keeps the client's address. With `--commit`, it says whether that commit runs, and `--wait` waits until it does or fails: the exit code is 0 only when it deployed in every service, where one may keep running an earlier commit with the same files for its build. A commit that builds nothing still gets a Deployment, without services, so it reads as live too. A commit that deployed and that a later commit then replaced exits 0 too, and says so: `Deployed 1a2b3c4 to Production, since replaced by 5d6e7f8 on 1 Oct 2026, 09:30 UTC, which runs now.`, with the later deployment in `replacedBy`. A later deployment that failed replaces nothing. A commit that services deployed on their own, through a [Deploy hook](deploy-hooks.md), the dashboard or the REST API, counts too: `status` names the services that run it, and fails when one of their deployments failed or was cancelled. When a push cannot deploy, `--wait` says why within a few minutes instead of waiting on: its plan is blocked or misses a secret (exit 1), or the branch has a newer push (exit 1, code `not_deployed`). A key that may only read cannot see the reason, so it waits the whole time. `logs` prints the last 200 lines of each Replica, each as `<replica> | line`; `--lines` takes up to 5000. `--since 10m` (or `2h`, `1d`, or a date and time) leaves out older lines, but still prints at most `--lines` of each Replica, and `--follow` keeps printing every new line once, from each Replica, including the Replicas a deploy starts and a Replica that restarts after a crash, whose last lines before the crash print too; with `--json`, `--follow` prints one JSON document per line, with the service, the Replica and the line. `logs web --deployment` prints the log of web's latest deployment instead, and `--deployment-id ID` the log of an earlier one: the build, the pre-deploy command and the rollout, which is where a failed deployment says why. When a deployment fails, `deploy` and `status` print, for each failed service, the reason with its fix and the end of that log; an image that does not exist or an App that crashes on start fails within a minute. [When a deployment fails](troubleshooting.md) explains each reason. The next `deploy` deploys a failed service again, even when the file did not change. `open` opens a service's address, or the Environment in the dashboard.

The text shows statuses in the dashboard's words, such as Deployed or Failed. With `--json` they appear as the API names them: a deployment is `PENDING`, `DEPLOYING`, `DEPLOYED` (running), `ERROR` (failed) or `CANCELLED`; a service's Deployment can also be `BUILDING`, and `SHUTDOWN` once a later one replaced it.

## Promote

```sh
fastploy promote --from staging
fastploy promote --from staging --to production
fastploy promote --from staging --dry-run
```

`promote` deploys what another Environment of the Project runs: the commit its latest finished deployment deployed, and every service that runs an image at the exact digest it ran when that deployment finished. An image deployed later to one service alone, with a Deploy hook, the dashboard or `deploy SERVICE`, is not promoted: run `fastploy deploy` in the source first. Settings that differ per Environment, the variables and the secrets stay the target's own. Services built from the repository build that commit in the target. Without `--to` it deploys to the linked Environment. It shows the plan and asks like `deploy`, and both Environments must follow the same repository. `--dry-run` deploys nothing: it names the commit and, for each service, the image digest it would run or the commit it builds, and exits `1` when the plan could not apply.

## Roll back, restart and cancel

```sh
fastploy rollback
fastploy rollback --to 3f2a91c
fastploy rollback web
fastploy rollback web --to 3f2a91c
fastploy restart web
fastploy deploy cancel
fastploy deploy cancel web
```

`rollback` without a service rolls the whole Environment back: it deploys the commit of the newest earlier deployment of another commit, with every image service at the digest it ran then, and waits like `deploy`. Variables stay as they are now. `--to` takes a deployment's ID or commit, among the Environment's latest 50, and `--dry-run` names the one it would take. Two deployments of one commit that ran different images differ only by ID: without `--to`, `rollback` skips them, and when there is no other commit it lists their IDs. To take back one service's image, `fastploy rollback web` is simpler.

`rollback web` deploys an earlier Deployment of one service again, with the commit or image, settings and variables it ran with, and waits until it runs; the exit code is 0 only then. A service that runs an image keeps the image it went back to. Without `--to` it takes the Deployment before the latest one, and after a rollout that never became ready, that is the one still serving. `--to` takes a Deployment ID, a commit or an image tag of one of the service's latest 20 Deployments, which keep their settings, and `--dry-run` names the Deployment it would take without changing anything. `restart` restarts a service with the same image, settings and variables, and waits until its new Replicas run; the exit code is 0 only then. When they cannot start, it exits with the code of what failed, as a failed deployment does: `6` when they never became ready, `4` when their image could not be pulled, with the reason and the end of the log. It exits `1` for a restart that was cancelled, and for a service that is stopped, which a restart does not start. `--no-wait` returns once the restart has begun, and `fastploy logs web --deployment` shows how the Replicas start.

`deploy cancel` cancels the Environment's deployment in progress, and `deploy cancel web` that service's deployment: one still queued or building never rolls out, and one rolling out goes back to the version that ran before; a first deployment leaves the service not running. A cancelled deployment reads `CANCELLED`, and `deploy`, `status --commit` and `rollback` waiting for it end with a non-zero exit code.

Which one to use:

| Situation | Command |
| --- | --- |
| A deploy failed and you fixed the cause | Push, then `fastploy deploy`: it deploys every service whose latest deployment failed |
| Production must work now and the fix comes later | `fastploy rollback`, or `fastploy rollback web` for one service |
| A deploy is still running and must not finish | `fastploy deploy cancel`, or `fastploy deploy cancel web` |
| A service hangs but nothing changed | `fastploy restart web`; it never applies a change |
| Dashboard edits you do not want | `fastploy changes discard web --all` |

## Changes waiting to deploy

```sh
fastploy changes SERVICE
fastploy changes discard SERVICE --key setting:cpuLimit
fastploy changes discard SERVICE --all
```

`changes` lists what was saved for a service, in the dashboard or with `fastploy env`, that its running Deployment does not have yet, as old → new values, such as `CPU cap: 0.5 cores → 1 cores (setting:cpuLimit)`. Variables appear by name only. `changes discard` puts back what the running Deployment has, for the changes named with `--key` (repeat it for several) or for every one with `--all`. Discarding something added since the last deploy, such as a Volume, deletes it with its data, so that asks first: an agent or CI job exits 2 until it runs again with `--yes`. Discarding needs a key with full access. To keep a change to something `fastploy.yaml` sets, write it into the file and deploy.

## Back up and restore databases

```sh
fastploy backups list db
fastploy backups run db
fastploy backups restore db --backup 0f4f7a5e-7c1b-4e59-9d4a-3a3b0b1f2c11
```

`backups run db` backs up a database now, or the Volume of a service that has one with a backup schedule, and waits until the Backup completes; the exit code is 0 only then, and a failed Backup exits 1 with its `error`. `--no-wait` returns once it has started. `backups list db` shows its schedules and latest Backups, each with its ID. A Backup's `verified` is `true` once a restore test restored it into a scratch database and checked it, `false` when that test failed, and `null` until one has run. A schedule tests each Backup once it completes unless it was set to test on its own schedule or only on request, so a Backup that `backups run` just finished still shows `null`. `backups list web` shows a service's Volume schedules the same way: a Volume's Backups are tested every week by restoring the latest one into a throwaway Volume on its Server and checking every file, so their `verified` says whether that last test passed.

`backups restore db --backup ID` replaces all data in db with one of its Backups. It asks first: a person answers in the terminal, and an agent or CI job exits 2 until it runs again with `--yes`. Fastploy backs up the data it replaces before the restore starts, and deployments of db that are still waiting or building are cancelled. The command waits until the restore finishes, and the exit code is 0 only when it completed; a failed or cancelled restore exits 1 with its `error`. When it completes, it names the Backup of the replaced data in `safetyBackupId`: restore that Backup to undo the restore. `--no-wait` returns once it has started, and `--timeout` sets the minutes to wait (60). Restoring needs a key with full access, and access to Backups. A Continuous PostgreSQL Backup restores into a new Volume of the same database, as the Backup holds it, or with `--to latest` to the latest data its WAL holds, or with `--to 2026-12-08T09:30:00Z` to that second; the current Volume is saved first, the result names in `recoveredAt` the time the data reaches, and **Undo restore** on the Backups page brings the replaced data back. `backups restore-new db --backup ID` restores a Backup into a database Fastploy adds next to db, named with `--name` or else after db with `-restored`, and leaves db as it is. A restore into another database you already have is on the Backups page.

To back up before migrations on every deploy, give `predeploy` `backup: true` in `fastploy.yaml`; see [fastploy.yaml](fastploy-yaml.md).

## Connect to a database

```sh
fastploy db connect db
fastploy db connect db --port 5433
fastploy db connect db -- psql
fastploy db connect db -- npx prisma studio
```

`db connect` opens a tunnel from this computer to a database, without public access: it listens on `localhost`, and each connection a client makes travels through Fastploy to the database. Without a command it prints `Tunnel to db on localhost:PORT` and keeps the tunnel open until you press Ctrl+C; with `--json` it prints `{"service", "host", "port"}` once it listens. `--port` picks the local port; without it, any free one.

After `--`, it runs a command on this computer with `DATABASE_URL` pointing at the tunnel, and for PostgreSQL also `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` and `PGDATABASE`, so `psql` needs no arguments. It exits with the command's exit code, and Ctrl+C goes to the command. The values reach only the command's environment: `db connect` never prints them, and they never appear in its output or in `--json`. With `--json`, the command's own output goes to standard error.

The tunnel needs a key that may deploy the database, and its database running. A connection lasts until the client closes it or its Server's Agent loses its connection to Fastploy, as when the Agent or Fastploy updates; connect your client again then. When the database is not running, `db connect` says so: start or deploy it, then connect again.

## Run a command

```sh
fastploy run web -- yarn db:seed
fastploy run web --timeout 10 -- node scripts/backfill.js --since 2026-09-01
fastploy run web -- sh -c 'psql "$DATABASE_URL" -c "select 1"'
```

`run` runs a command once in a new container of the service's current Deployment, with its image, variables, secrets and files, but no Volumes, next to its running Replicas, which it leaves alone. It prints the command's output as it comes and exits with the command's exit code, so a CI step or an agent uses it like a command on its own computer. With one service in the Environment, `fastploy run -- yarn db:seed` picks it.

Options go before `--`, and everything after it is the command. Its words run as given: `$NAME`, `*`, pipes and `&&` mean nothing until you wrap them in `sh -c '…'`. Fastploy starts every command, and every cron job, through `sh`, so an image without a shell, such as a distroless one, cannot run any. A command has at most 4,000 characters. The container mounts none of the service's Volumes, which belong to its Replicas. Databases do not run commands.

Ctrl+C cancels the run: its Server sends it the stop signal and kills what is left after the App's grace period. So does closing the terminal. The CLI waits up to a minute for that and exits 130; press Ctrl+C again to leave at once. When the CLI loses its connection, the run goes on for five minutes: the CLI picks it up again if the connection returns, and otherwise Fastploy cancels the run within about a minute after that. So a run never outlives the terminal, job or agent that started it. For work that should go on by itself, use a [cron job](fastploy-yaml.md) and `fastploy cron run`.

A command stops after 60 minutes; `--timeout` sets up to 1440. A run that Fastploy stopped at that limit, or that could not start, exits 1 with the code `run_failed` and the reason. With `--json`, `run` prints nothing as it goes and one document at the end: `service`, `run` (its ID), `status` (`SUCCEEDED`, `FAILED` or `CANCELLED`), `exitCode`, `output` (the lines it printed), `startedAt`, `finishedAt`, and `failureReason` and `failure` when it failed. Fastploy keeps each run and its output 7 days: `fastploy cron runs SERVICE` lists them, and the Cron jobs section of the App's Settings shows them. A command that prints a lot at once can lose lines: Fastploy reads the last 5,000 lines while it runs, and keeps the last 512 KB.

## Cron jobs

```sh
fastploy cron SERVICE
fastploy cron runs SERVICE nightly-report --since 7d
fastploy logs SERVICE --run 0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70
fastploy cron run SERVICE nightly-report
fastploy cron cancel SERVICE 0b8e4a52-7c1d-4e3f-9a6b-2d5c8e1f4a70
```

`cron` lists each cron job's UTC schedule, whether it is on, its next run and the outcome of its latest run in the last 7 days. If you see `check schedule`, edit the job to give it a valid next run.

`cron runs` lists the runs of the last 7 days, newest first, both scheduled and started by a person, or one cron job's with its name; `--since` takes `10m`, `2h`, `1d` or a date and time. Each run says whether its schedule or a person started it (`trigger`), when it was due, started and ended, its `status` and `exitCode`, and why it failed in `failureReason`:

| `failureReason` | What happened |
| --- | --- |
| `EXIT_CODE` | The command exited with a code other than 0 |
| `OUT_OF_MEMORY` | It reached the service's memory limit |
| `TIMED_OUT` | It ran longer than the cron job's time limit |
| `COULD_NOT_START` | Its Server could not create or start its container, or did not start it within 15 minutes |
| `IMAGE_PULL` | Its image could not be downloaded |
| `UNKNOWN` | Its Server stopped it because the cron job may have moved to another Server, or the Server lost it before Fastploy saw how it ended |

`logs --run ID` prints one run's output: its last 5,000 lines while it runs, and once it ended its last 512 KB (at most 20,000 lines), kept 7 days. `cron run` runs a cron job now exactly as its schedule does, with the same image, variables, files, time limit and working directory, prints its output as it comes and exits with its exit code, like `run`. A cron job whose latest run failed opens an Alert, which `fastploy doctor` lists; the next successful run resolves it.

`cron cancel` stops a run in progress by the ID `cron runs` lists, whether its schedule or a person started it. Its Server sends the stop signal and kills what is left after the App's grace period; `cron runs` shows it as Cancelling until then, and as Cancelled after. A cancelled run opens no Alert, and the schedule goes on.

## Variables

```sh
fastploy env list --service web
fastploy env set NAME --service web
fastploy env request NAME --service web
fastploy env import .env.production --service web
fastploy env unset NAME --service web
fastploy env set NAME --service web --build
fastploy env build NAME --service web [--off]
```

Without `--service`, they act on the Environment's shared variables. `--service` takes the name of any service of the Environment, also one that `fastploy.yaml` does not name; a wrong name fails with the list of names. No command prints a value or takes one as an argument. `env import` takes a file of at most 100 variables. `env request` asks for at most 50 names, with a `--note` of up to 500 characters, and its link works for 60 minutes. See [Variables and secrets](secrets.md).

`--build` marks a variable Used at build, so the service's build reads it too, and `--no-build` unmarks it; `env build` marks names without setting a value, such as a Zeeli Vault key, and `--off` unmarks them. `env list` shows which variables the build reads, `(used at build)` or `(used at build, automatic)` for names such as `NEXT_PUBLIC_*`, and with `--json` gives each variable `build` and `automatic`. `env unset` stops the build reading the variable too. See [Variables the build reads](builds.md#variables-the-build-reads).

## Output and exit codes

`--json` makes a command print one JSON document on standard output, for scripts and agents; progress goes to standard error. Two differ: `logs --follow` prints one document per line, and `deploy-hook --print` refuses `--json`. Failures print `{"error": {"code", "message"}}`. A negative answer exits non-zero with the command's usual document instead: `validate` with `"valid": false`, `doctor` with `"ok": false`, `plan` of an invalid file or a blocked change, `status --commit` for a commit that has not deployed, a failed deployment from `deploy`, `promote`, `status --commit`, `rollback` or `restart` (with the code of the stage it stopped at), and a backup from `backups run` or a restore from `backups restore` that did not complete, with its `error`. `run`, and `db connect` with a command, exit with the exit code of the command they ran.

These ask before they change anything, so an agent or CI job gets exit code 2 until it runs them again with `--yes`: `deploy`, `promote` and `rollback` of the whole Environment when the plan changes a service, `unlink`, `deploy-hook --rotate`, `changes discard` of something added since the last deploy, and `backups restore`. A new image tag alone never asks. `logs --follow` and `db connect` without a command run until you stop them. When a command needs a choice it cannot make, such as which service, it exits 1 with the code `choice_required` and the options in `error.choices`.

`fastploy help --json` prints every command with its options, and `changes`: whether it can change anything in Fastploy or on your computer. `fastploy <command> --help --json` prints one. `-y` is short for `--yes` and `-h` for `--help`, and `fastploy --version` prints the CLI's version. Each request names the CLI's version, and the coding agent or CI running it, in its User-Agent, such as `fastploy-cli/0.17.0 (claude-code)`. Settings > Account and security shows it next to each key's last use, so you can tell which agent used a key.

| Exit code | Meaning |
| --- | --- |
| `0` | Success. |
| `1` | Failure. The message names the fix. |
| `2` | A person must confirm. Run again with `--yes` after they agree. |
| `3` | Not logged in, or the login or key was refused: expired, revoked or denied. |
| `4` | A deployment failed at its build, or because its image could not be pulled. |
| `5` | A deployment failed at its pre-deploy command. |
| `6` | A deployment's new Replicas never became ready: they crashed or failed their health check. |
| `7` | Waiting ran out, as `--timeout` sets. The deployment may still finish: `fastploy status --commit SHA --wait` follows it. |

A failed service in `--json` names where it stopped in `failedStage`: `BUILD`, `IMAGE`, `PREDEPLOY`, `ROLLOUT` or `CONFIG` (its variables or settings), next to `errorMessage` and the end of its log.

## Files and settings

| What | Where |
| --- | --- |
| Key | The operating system's keychain, or `~/.config/fastploy/credentials.json` |
| The CLI itself | `~/.fastploy/` (or `$FASTPLOY_HOME`), its command in `~/.fastploy/bin` |
| Account and update check | `~/.config/fastploy/` (or `$XDG_CONFIG_HOME/fastploy`) |
| Link | `.fastploy/link.json` in the repository |
| `FASTPLOY_TOKEN` | A key that replaces the login |
| `FASTPLOY_URL` | Another Fastploy's address; `--url` does the same for one command |
| `FASTPLOY_NO_UPDATE_CHECK` | Skips the daily release check |

To remove the CLI, run `fastploy logout`, then delete `~/.fastploy` (or `$FASTPLOY_HOME`), `~/.config/fastploy`, the line the installer added to your shell's profile (for fish, the file `~/.config/fish/conf.d/fastploy.fish`), the skill in `~/.agents/skills/fastploy`, and the links to it in your agents' own folders, such as `~/.claude/skills/fastploy`. A CLI you installed with npm yourself goes with `npm uninstall --global fastploy`.
