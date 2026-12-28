# CLI commands

Generated from the CLI itself; `fastploy <command> --help` prints the same for one command, and `fastploy help --json` prints every command as JSON, with whether it changes anything.

Every command takes --json (one JSON document on standard output), --yes (accept confirmations), --url (Fastploy's address, or FASTPLOY_URL; the one you last logged in to, else https://app.fastploy.com) and --help. FASTPLOY_TOKEN replaces the login, for CI and cloud agents. Exit codes: 0 success, 1 failure, 2 confirmation required, 3 not logged in or not allowed, 4 a deployment failed at its build or image, 5 at its pre-deploy command, 6 at its rollout, 7 waiting timed out. fastploy help --json lists every command, its options and whether it changes anything.

## fastploy login

Sign in with your browser and keep a key for this computer.

```sh
fastploy login [options]
```

| Option | Meaning |
| --- | --- |
| `--no-browser` | Print the link instead of opening a browser |

## fastploy logout

Forget this computer's key.

```sh
fastploy logout
```

## fastploy whoami

Show the user, Organization and access of this key. Changes nothing.

```sh
fastploy whoami
```

## fastploy doctor

Check the CLI and where it is installed, login, repository, link, file and skill, then the linked Environment: what deploying would run into, its latest deployment, its addresses and its services' open Alerts; names the fix for each problem. Changes nothing.

```sh
fastploy doctor [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy init

Write a starting fastploy.yaml from what this repository uses.

```sh
fastploy init [options]
```

| Option | Meaning |
| --- | --- |
| `--force` | Replace an existing fastploy.yaml |

## fastploy validate

Check the keys and values of fastploy.yaml offline; plan checks the rest. Changes nothing.

```sh
fastploy validate [file]
```

## fastploy pull

Write fastploy.yaml from an Environment as it runs today, or open a pull request that adds it.

```sh
fastploy pull [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID |
| `--environment <value>` | Environment name, slug or ID |
| `--force` | Replace an existing file |
| `--pr` | Open a pull request that adds the file to this repository's default branch instead of writing it here |

## fastploy link

Link this folder to an Environment, so commands act on it; in a GitHub repository, the Environment also follows its fastploy.yaml.

```sh
fastploy link [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID |
| `--environment <value>` | Environment name, slug or ID |
| `--branch <value>` | The branch it follows (the repository's default branch); unlink first to change it |
| `--path <value>` | Where the file is (fastploy.yaml); unlink first to change it |
| `--no-file` | Link only this folder: the Environment does not follow a fastploy.yaml, as in a folder without a GitHub remote |
| `--create` | Create the Project and Environment when they do not exist yet |
| `--compute <value>` | The Compute a new Project or Environment runs on (the only one when there is one) |
| `--auto-deploy` | Deploy every push to the branch whose plan is safe (the default) |
| `--no-auto-deploy` | Deploy only on request, such as from CI with fastploy deploy, so a push does not deploy twice; also changes an existing link |
| `--previews` | Give each pull request into the branch an Environment Preview: the whole file at its head commit, with fresh databases and the services' Preview variables, deleted when it closes |
| `--no-previews` | Stop pull request previews and delete the open ones |

## fastploy unlink

Stop an Environment from following this repository's fastploy.yaml, and forget the folder's link to it; its services keep running.

```sh
fastploy unlink [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy plan

Show what deploying fastploy.yaml would change. Changes nothing.

```sh
fastploy plan [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--local` | Plan the file in this checkout instead of the one on GitHub; it cannot be applied |
| `--image <value>` | Deploy the image CI built for a service, as SERVICE=TAG, SERVICE=@sha256:DIGEST or SERVICE=REFERENCE of the repository its image names; repeat for each |
| `--image-tag <value>` | Deploy this tag or @sha256:DIGEST for every service that runs an image, so none runs another version; --image wins for a service it names |

## fastploy deploy

Plan, apply and deploy fastploy.yaml, then wait until every service runs; or with a service, deploy that one with its saved changes, also one no fastploy.yaml names.

```sh
fastploy deploy [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--image <value>` | Deploy the image CI built for a service, as SERVICE=TAG, SERVICE=@sha256:DIGEST or SERVICE=REFERENCE of the repository its image names; repeat for each |
| `--image-tag <value>` | Deploy this tag or @sha256:DIGEST for every service that runs an image, so none runs another version; --image wins for a service it names |
| `--confirm-delete <value>` | Delete this service, which is no longer in the file, with its data; repeat for each |
| `--no-wait` | Return once the deployment starts |
| `--timeout <value>` | Minutes to wait (30) |
| `--idempotency-key <value>` | Running again with the same key, such as the commit SHA, returns the deployment the first run started instead of starting another |

## fastploy deploy cancel

Cancel the Environment's running deployment, or with a service, that service's: what has not rolled out never does, and what is rolling out goes back to the version that ran before.

```sh
fastploy deploy cancel [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy status

Show the services, their addresses and the latest deployment; with --commit, whether it runs. Changes nothing.

```sh
fastploy status [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--commit <value>` | A commit SHA, or HEAD; exits 0 only when it deployed everywhere, also if a later commit has replaced it |
| `--wait` | Wait until the commit is deployed or fails |
| `--timeout <value>` | Minutes to wait (30) |

## fastploy changes

A service's saved changes its running Deployment does not have yet, as old → new values; variables by name only. Changes nothing.

```sh
fastploy changes [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy changes discard

Put back what a service's running Deployment has, for the changes named with --key or for all of them; asks before deleting what was added since.

```sh
fastploy changes discard [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--key <value>` | A change's key, as `fastploy changes` lists it; repeat it for several |
| `--all` | Every change that can be put back |

## fastploy promote

Deploy what another Environment of the Project runs: its commit, and every image service at the exact digest it runs, with this Environment's own settings and secrets.

```sh
fastploy promote [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--from <value>` | The Environment to promote, such as staging |
| `--to <value>` | The Environment to deploy it to (the linked one) |
| `--dry-run` | Name the commit and each service's image digest it would deploy, and change nothing |
| `--no-wait` | Return once the deployment starts |
| `--timeout <value>` | Minutes to wait (30) |
| `--idempotency-key <value>` | Running again with the same key, such as the commit SHA, returns the deployment the first run started instead of starting another |

## fastploy rollback

Deploy an earlier deployment again: of the whole Environment, with the commit and images it ran, or with a service, that service's earlier Deployment with its settings and variables.

```sh
fastploy rollback [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--to <value>` | What to go back to: for the Environment, a deployment's ID or commit; for a service, a Deployment ID, commit or image tag. Otherwise the one before the latest |
| `--dry-run` | Name what it would go back to, and change nothing |
| `--no-wait` | Return once the rollback starts |
| `--timeout <value>` | Minutes to wait (15 for a service, 30 for the Environment) |

## fastploy restart

Restart a service with the same image, settings and variables, and wait until it runs again.

```sh
fastploy restart [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--no-wait` | Return once the restart has begun |
| `--timeout <value>` | Minutes to wait (15) |

## fastploy deploy-hook

Say whether a service has a Deploy hook, or with --print make one: a URL that deploys it on a POST from any CI or tool, without a key. A call builds its branch's newest commit, or with &tag= deploys that image tag. Fastploy shows a URL only when it makes it.

```sh
fastploy deploy-hook [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--rotate` | Replace the URL; the current one stops deploying |
| `--print` | Make the URL and print only it, for a pipe into a secret store such as gh secret set; not with --json |

## fastploy run

Run a command once in a new container of a service's current Deployment, with its variables, secrets and files, print its output as it comes and exit with its exit code. Ctrl+C cancels it, and so do 5 minutes without a connection. Options go before --; the words after it run as given: use sh -c '…' for pipes, && or $VARIABLES. The image needs a shell (sh).

```sh
fastploy run [service] [options] -- <command...>
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--timeout <value>` | Minutes the command may run before Fastploy stops it, up to 1440 (60) |

## fastploy cron

List a service's cron jobs: each schedule (UTC), whether it is on, its next run, and how its latest run went. Changes nothing.

```sh
fastploy cron [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy cron runs

List a service's recent runs of cron jobs and commands, newest first, scheduled and started by a person alike, with when each was due, started and ended, its exit code and why it failed. Fastploy keeps runs 7 days. Changes nothing.

```sh
fastploy cron runs [service] [job] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--since <value>` | Only runs that started since then: 10m, 2h, 1d, or a date and time (7d) |
| `--limit <value>` | At most this many runs, up to 500 (50) |

## fastploy cron run

Run a cron job now, exactly as its schedule runs it (the same image, variables, files, time limit and working directory), print its output as it comes and exit with its exit code.

```sh
fastploy cron run <service> <job> [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy cron cancel

Cancel a run of a cron job or command in progress, however it started, by the ID fastploy cron runs lists: its Server sends the stop signal, then kills what is left after the service's grace period. The schedule goes on.

```sh
fastploy cron cancel <service> <run> [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy logs

Print a service's recent logs, or follow them. Changes nothing.

```sh
fastploy logs [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--lines <value>` | How many recent lines of each Replica, up to 5000 (200) |
| `--since <value>` | Only lines since then: 10m, 2h, 1d, or a date and time; still at most --lines of each Replica |
| `--follow`, `-f` | Keep printing new lines until interrupted; with --json, one JSON document per line |
| `--deployment` | The log of the latest deployment instead: its build, pre-deploy step and rollout |
| `--deployment-id <value>` | The log of this earlier Deployment, by the ID fastploy status or rollback --dry-run names |
| `--run <value>` | The output of one run of a cron job or command, by the ID fastploy cron runs lists: its last 5,000 lines while it runs, its last 512 KB once it ended; kept 7 days |

## fastploy metrics

A service's CPU, memory, requests, failing requests, response times and restarts over a range, what is worth acting on, and how a deploy changed them. Changes nothing.

```sh
fastploy metrics [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--range <value>` | live, 1h, 6h, 24h, 7d, 30d (1h); live is the last 15 minutes |
| `--deployment <value>` | Compare the hour before a Deployment with the hour after it: latest, or a Deployment ID, commit or image tag |
| `--points` | With --json, also every point the dashboard charts |

## fastploy open

Open a service's address, or the Environment in the dashboard. Changes nothing.

```sh
fastploy open [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy env list

List variable names and which the build reads; values are never shown. Changes nothing.

```sh
fastploy env list [options]
```

| Option | Meaning |
| --- | --- |
| `--service <value>` | The service's variables; without it, the Environment's shared variables |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--preview` | The service's Preview variables |

## fastploy env set

Set a variable from standard input, or a hidden prompt in a terminal.

```sh
fastploy env set NAME [options]
```

| Option | Meaning |
| --- | --- |
| `--service <value>` | The service's variables; without it, the Environment's shared variables |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--preview` | The service's Preview variables |
| `--build` | Mark it Used at build: the service's build reads it too |
| `--no-build` | Unmark it: only the running service reads it |

## fastploy env unset

Remove variables.

```sh
fastploy env unset NAME... [options]
```

| Option | Meaning |
| --- | --- |
| `--service <value>` | The service's variables; without it, the Environment's shared variables |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--preview` | The service's Preview variables |

## fastploy env build

Mark variables Used at build, or unmark them with --off; other variables reach only the running service.

```sh
fastploy env build NAME... [options]
```

| Option | Meaning |
| --- | --- |
| `--service <value>` | The service's variables; without it, the Environment's shared variables |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--preview` | The service's Preview variables |
| `--off` | Unmark them: the build stops reading them |

## fastploy env import

Set every variable of a .env file; values stay between the file and Fastploy.

```sh
fastploy env import FILE [options]
```

| Option | Meaning |
| --- | --- |
| `--service <value>` | The service's variables; without it, the Environment's shared variables |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--preview` | The service's Preview variables |

## fastploy env request

Create a link where a person enters values you never see.

```sh
fastploy env request NAME... [options]
```

| Option | Meaning |
| --- | --- |
| `--service <value>` | The service's variables; without it, the Environment's shared variables |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--preview` | The service's Preview variables |
| `--note <value>` | A line for the person, such as where to find the values |
| `--wait` | Wait until every value is set |
| `--timeout <value>` | Minutes to wait (60) |

## fastploy backups list

A service's backup schedules, its database's and its Volumes', and its latest Backups, by ID, whether each passed its restore test. Changes nothing.

```sh
fastploy backups list [service] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |

## fastploy backups run

Back a database up now, such as before a migration, and wait until the Backup finishes.

```sh
fastploy backups run <service> [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--no-wait` | Return once the Backup starts |
| `--timeout <value>` | Minutes to wait (60) |

## fastploy backups restore

Replace a database's data with one of its Backups, after Fastploy backs up the data it replaces, and wait until it finishes.

```sh
fastploy backups restore <service> --backup <id> [--to latest|<time>] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--backup <value>` | The Backup to restore, by the ID fastploy backups list shows |
| `--to <value>` | For a Continuous PostgreSQL Backup: latest, or a time after the Backup such as 2026-12-08T09:30:00Z, to restore to |
| `--no-wait` | Return once the Restore starts |
| `--timeout <value>` | Minutes to wait (60) |

## fastploy backups restore-new

Restore one of a database's Backups into a database Fastploy adds next to it, without changing the database, and wait until it finishes.

```sh
fastploy backups restore-new <service> --backup <id> [--name <name>] [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--backup <value>` | The Backup to restore, by the ID fastploy backups list shows |
| `--name <value>` | The new database's name (the service's own with -restored) |
| `--no-wait` | Return once the new database is added |
| `--timeout <value>` | Minutes to wait (60) |

## fastploy backups storage

Where backups can go: Fastploy Backups and your own buckets, by the name backup.storage takes, and what each Compute keeps there. Changes nothing.

```sh
fastploy backups storage
```

## fastploy db connect

A tunnel from this computer to a database, for psql and other clients, without public access; after --, a command to run with DATABASE_URL pointing at it.

```sh
fastploy db connect <service> [options] [-- <command...>]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--port <value>` | The local port to listen on (any free one) |

## fastploy db create

Add a database to the linked Environment from its template, with generated credentials and daily backups, and start it, on the version and size you choose.

```sh
fastploy db create <postgres|mysql|mariadb|mongodb|clickhouse|redis> [options]
```

| Option | Meaning |
| --- | --- |
| `--project <value>` | Project name or ID, in a folder that is not linked or instead of the linked Project |
| `--environment <value>` | Another Environment of the Project, by its name, slug or ID |
| `--name <value>` | The service's name (the engine's, numbered when taken) |
| `--version <value>` | The version to run: postgres 18 or 19; mysql 9.7 or 8.4; mariadb 12.3 or 11.8; mongodb 9.0; clickhouse 26.8; redis 8.12 (the recommended first, and the one left out) |
| `--cpu <value>` | CPU reserved on its Server, in cores such as 0.5, or none (the template's when left out) |
| `--memory <value>` | Memory reserved on its Server, such as 512MB or 1GB, or none (the template's when left out) |
| `--volume <value>` | The size of its data Volume, such as 20GB (the template's when left out) |
| `--server <value>` | The Server it is made on, by name, one with the Databases role (Fastploy chooses when left out) |

## fastploy skill install

Install the Fastploy skill once and link it into every coding agent.

```sh
fastploy skill install [options]
```

| Option | Meaning |
| --- | --- |
| `--agent <value>` | auto (the agents found), all, or IDs separated by commas: codex, claude-code, cursor, gemini-cli, github-copilot, opencode, windsurf, cline, roo, continue, goose, amp, antigravity, augment, droid, universal |
| `--project` | Install into this repository, to commit it for everyone, instead of for you |
| `--instructions` | Also add one line about Fastploy to AGENTS.md and CLAUDE.md |
| `--force` | Replace another skill named fastploy |
| `--dry-run` | Show what would change |

## fastploy skill show

Print the skill that ships with this CLI. Changes nothing.

```sh
fastploy skill show
```

## fastploy skill refresh

Rewrite your installed copy of the skill with this version's.

```sh
fastploy skill refresh
```

## fastploy update

Install the latest verified CLI into its own directory, remove older copies from the global folders of Node.js, and refresh the skill.

```sh
fastploy update [options]
```

| Option | Meaning |
| --- | --- |
| `--check` | Only say whether an update exists |

## fastploy schema

Print the JSON Schema of fastploy.yaml, or its reference in Markdown. Changes nothing.

```sh
fastploy schema [options]
```

| Option | Meaning |
| --- | --- |
| `--markdown` | Every key with its meaning, references and rules |