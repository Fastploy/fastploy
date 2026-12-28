# AI agents

A coding agent can deploy a repository to Fastploy from start to finish: write `fastploy.yaml`, link the repository, deploy, prove that the change runs, read logs when it does not, and measure an App's usage to find why it is slow or unstable. It can also set up whichever way of deploying your team uses: a push, the CLI in CI, the GitHub Action, a Deploy hook or the REST API. You stay in charge of three things only: approving the login, confirming changes, and entering secrets and keys, which the agent never sees.

This works with any agent that can run commands: Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, OpenCode, Windsurf, Cline, Roo Code, Continue, Goose, Amp, Antigravity, Augment, Droid, and others that read `.agents/skills`.

## Hand it the job

Paste this into your agent in the repository you want to deploy:

```text
Deploy this repository to Fastploy. Read https://app.fastploy.com/llms.txt first.
Install the Fastploy CLI if `fastploy` is missing, then follow the fastploy skill.
Never ask me for secret values: send me the link from `fastploy env request` instead.
When every service runs, send me their addresses.
```

The agent then works through the steps below, and stops to ask you when a step needs a person.

## What the agent does

1. **Installs the CLI** if it is missing, with `curl -fsSL https://app.fastploy.com/cli/install.sh | sh`. The installer also installs the Fastploy skill for every agent on the computer.
2. **Runs `fastploy doctor --json`**, which checks the CLI version, the login, the repository, the link, the file and the skill, and once linked what deploying would run into, the latest deployment, the addresses and each service's open Alerts, and names the fix for each problem. It warns when changes are not committed or pushed, since Fastploy deploys what GitHub has.
3. **Asks you to log in** when `doctor` says so. `fastploy login` opens your browser; you approve the computer there. The agent never handles a password or a key.
4. **Writes `fastploy.yaml`** from what the repository needs, and runs `fastploy validate --json` until the file is valid.
5. **Commits and pushes** the file, then runs `fastploy link --project P --environment E --json` once and commits `.fastploy/link.json`. It asks you when Fastploy's GitHub App cannot reach the repository, which you install it on under Settings, Integrations, and when no Server is connected yet. Linking needs a login or key with full access.
6. **Runs `fastploy deploy --json`.** When the plan changes something, the command stops with exit code 2 and the plan. The agent shows you the plan and runs `fastploy deploy --yes --json` only after you agree.
7. **Handles missing secrets** by running `fastploy env request NAME --service web --json` and sending you the link it returns. You enter the values on that page; the agent sees only which names are set. Then it deploys again.
8. **Proves the result.** `fastploy deploy` exits 0 only when every service runs the deployed commit, and prints each service's address. When nothing changed, it says so instead, and `fastploy status --json` prints the addresses. For a later push, `fastploy status --commit SHA --wait --json` gives the same proof.
9. **Reads logs when something fails**: the exit code and each failed service's `failedStage` say where it stopped (build, image, pre-deploy command or rollout), the end of its deployment log comes with the result, `fastploy logs web --deployment --json` prints its last 200 lines (`--lines` takes up to 5000), and `fastploy logs web --since 10m --lines 5000 --json` what the service printed. It fixes the cause and deploys again, or rolls back with `fastploy rollback --json`.
10. **Measures when a running App misbehaves.** For an App that is slow, restarts or runs out of memory, `fastploy metrics web --range 1h --json` gives its CPU, memory, requests, failing requests, response times and restarts, with findings that say what to act on. After deploying a fix, `fastploy metrics web --deployment latest --json` compares the hour before the deploy with the hour after, so the agent reports what the fix changed rather than guessing. [Monitoring](monitoring.md) has the details.

## Install the skill

The skill teaches an agent this workflow, every key of `fastploy.yaml`, and how secrets work. The install script adds it; to add it again or for other agents:

```sh
fastploy skill install
```

It writes the skill once to `~/.agents/skills/fastploy` and links it into each agent's own skills directory, so `fastploy update` updates every agent at once. Options:

- `--agent claude-code,codex` installs for some agents only; `--agent all` for all 16.
- `--project` installs into this repository's `.agents/skills`, with links for agents that read their own directory, so every teammate's agent has it once you commit it.
- `--instructions` adds one paragraph to the agents' instruction files, such as `AGENTS.md` and `CLAUDE.md`, that tells agents to start with `fastploy doctor --json`.

`fastploy skill show` prints the skill that ships with the installed CLI.

## The contract agents rely on

| Rule | Detail |
| --- | --- |
| One JSON document | Every command takes `--json` and prints one JSON document on standard output. Progress goes to standard error. Two differ: `logs --follow` prints one document per line, and `deploy-hook --print` refuses `--json`. |
| Errors name the fix | A failure prints `{"error": {"code", "message"}}`; the message says what to run next. |
| Exit codes | `0` success, `1` failure, `2` a person must confirm, `3` not logged in, or the login or key was refused, `4` a deployment's build or image failed, `5` its pre-deploy command failed, `6` its Replicas never became ready, `7` waiting ran out. |
| Negative answers | `validate`, `doctor`, `plan`, `status --commit` and a failed deployment exit non-zero with the command's usual document, such as `"valid": false`, `"status": "ERROR"` with each service's `failedStage`, not `error`. A commit that deployed and that a later one has since replaced exits `0`, with `replacedBy` naming the commit that runs. |
| Safe to run again | An Environment runs one deployment at a time: `deploy` waits for the one that runs. `deploy --idempotency-key KEY` run again with the same key follows the deployment the first run started, and the CLI resends its apply after a dropped connection without starting a second one. |
| Commands keep their exit code | `fastploy run web -- CMD` exits with the exit code of `CMD`, which runs once in web's current Deployment, and `fastploy cron run web JOB` with a cron job's. A run that never got an exit code exits `1` with `run_failed`. Stopping `fastploy run` cancels the run on the Server, at once or, when it was killed or lost its connection, within about six minutes. |
| Cron jobs leave a record | `fastploy cron SERVICE --json` shows each cron job's next and latest run; `fastploy cron runs SERVICE JOB --json` its runs of the last 7 days with `failureReason`, and `fastploy logs SERVICE --run ID --json` a run's output. A failed cron job opens an Alert that `fastploy doctor` lists. `fastploy cron cancel SERVICE ID` stops a run in progress. |
| Known commands | `fastploy help --json` lists every command with its options and `changes`, whether it can change anything; read-only commands are safe to run without asking. |
| No hidden prompts | With `--json`, without a terminal, or when CI or an agent it recognises runs it, nothing asks a question. It recognises Claude Code, Codex, Cursor, Gemini CLI, OpenCode, Amp, GitHub Copilot and Augment by themselves; for any other agent, pass `--json` or set `AI_AGENT` to its name. Only `login` waits, up to 10 minutes, until you approve. `--yes` confirms ordinary changes. |
| Deleting data takes a name | A service removed from the file is only released. Deleting it with its data needs `--confirm-delete SERVICE`. |
| Proof, not hope | `deploy` and `status --commit SHA --wait` exit 0 only when that commit deployed in every service; `replacedBy` in the document says when a later commit has replaced it since. A push that cannot deploy ends the wait with the reason, such as a missing secret. A merge or a push proves nothing. A protected address answers a request without a login with a sign-in redirect or 401, so prove it with these commands, not curl. |
| Databases grow by themselves | A database's disk starts at 2 GB and grows before it is full, up to 100 GB unless `volumeMax` says otherwise, so an agent does not guess a size. CPU and memory change only with `resources` in the file. [Databases](databases.md) lists what an agent can do. |
| Databases stay private | `fastploy db connect db -- psql -c '…'` runs a command on this computer through a tunnel to the database, with `DATABASE_URL` in its environment only. `fastploy backups run db --json` backs up before a risky change, and `predeploy: { command, backup: true }` before every migration. `fastploy backups restore db --backup ID` replaces data, so it exits `2` until a person agrees and it runs with `--yes`. |
| Builds on the Compute | A service built from the repository builds on its Compute when its commit deploys, whichever way the deployment started, so a pipeline is optional. Builds wait their turn in the order they were queued; a queued build is not a failure. See [Builds](builds.md). |
| Secrets stay with people | No command prints a value or takes one as an argument. |

## Ways to deploy

Fastploy supports every common way of deploying, and the agent uses the one your team already uses. When nothing is set up yet, a push or `fastploy deploy` is the simplest.

| Way | When | What the agent does |
| --- | --- | --- |
| Push | The Environment deploys on push (the default for every Environment, unless changed) | Pushes, then proves it with `fastploy status --commit SHA --wait --json` |
| `fastploy deploy` | From a logged-in computer, or from CI | Runs it with `--json`; in CI, with a Deploy-role key in `FASTPLOY_TOKEN` |
| GitHub Action | GitHub Actions deploys | Adds `uses: Fastploy/deploy-action@SHA # v1`, pinned to the full commit SHA of the v1 release, with `token: ${{ secrets.FASTPLOY_TOKEN }}`; see [CI and GitHub Actions](ci.md) |
| Images from CI | CI builds and pushes the image | `fastploy deploy --image web=REGISTRY/IMAGE:TAG`; see [Deploy images from CI](deploy-images-from-ci.md) |
| Deploy hook | A pipeline or tool that can only call a URL: GitLab, Bitbucket, Jenkins, a CMS, a cron job | `fastploy deploy-hook web --print \| gh secret set FASTPLOY_DEPLOY_HOOK_WEB`, then a `curl -sS --fail-with-body -X POST` step; making the URL needs full access; see [Deploy hooks](deploy-hooks.md) |
| REST API | A script or platform of your own | `POST /api/v1/apps/{appId}/deploy`; see [REST API](api.md) |

## Keys for CI and cloud agents

An agent without a browser, such as a cloud agent or a CI job, uses a key instead of `fastploy login`, and so does a pipeline that runs `fastploy deploy`. Both are normal ways to use Fastploy. Create the key in Settings, Account and security, under API keys: choose the role **Deploy only** and limit it to the Projects it works on. A Deploy only key deploys, but it cannot link a repository, add a database with `fastploy db create`, restore a backup or make a Deploy hook: do those once yourself, or give the agent a full key. It can run commands with the App's secrets and reach its databases, so keep it as safe as they are. Store it as `FASTPLOY_TOKEN` in the CI's or the cloud agent's secret settings yourself: a key never goes into a prompt, a chat or a file, so the agent never sees one. The agent can write the workflow that reads `FASTPLOY_TOKEN` and tell you where to store it. See [CI and GitHub Actions](ci.md).

## Software factories

When many agents change code across many repositories, keep each step behind its own policy. Fastploy gives each one a gate and a proof:

| Step | Fastploy |
| --- | --- |
| Change code and infrastructure | The agent edits the code and `fastploy.yaml`; `fastploy validate` runs with the repository's checks. |
| Review | Each pull request gets a check with the plan of its head commit. |
| Merge | Merging deploys by itself in every Environment that deploys on push, as each does unless it was linked with `--no-auto-deploy`, and only a plan that is valid, blocks nothing and misses no secret. |
| Deploy, under its own policy | Link Production with `fastploy link --no-auto-deploy`, so it applies plans on request: `fastploy deploy --json` for the merged commit. |
| Verify live | `fastploy status --commit SHA --wait --json`; exit 0 is the proof. |
| Promote | `fastploy promote --from staging --to production --json` deploys the commit and exact image digests of Staging's latest finished deployment. |
| Recover | `fastploy rollback --json` brings back the Environment's newest deployment of an earlier commit, `fastploy rollback SERVICE --json` one service's, and both wait until it runs. |
| Previews | `fastploy link --previews` gives every pull request an Environment Preview of the whole file, deleted when it closes; `protection: team` keeps it to the Organization. |
| Hold for a person | Exit 2, a plan waiting under "Changes need review", or an `env request` link. |
| Credentials | One Deploy key per factory in `FASTPLOY_TOKEN`, limited to its Projects, or a Deploy hook per App for tools without the CLI. |

## Machine-readable docs

- [/llms.txt](/llms.txt): every page, the agent workflow, and the `fastploy.yaml` keys in one file.
- Any page as Markdown: add `.md` to its address, such as [/docs/fastploy-yaml.md](/docs/fastploy-yaml.md).
- [/schema/v1.json](/schema/v1.json): the JSON Schema of `fastploy.yaml`, for editors and validators.
- [/skill.md](/skill.md): the skill itself.
- `fastploy schema --markdown` and `fastploy help --markdown` print the file keys and every command, offline; `fastploy help --json` prints the commands as JSON.
