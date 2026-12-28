# CI and GitHub Actions

A pipeline uses the CLI with a key instead of a login. It can deploy, or it can wait for the deployment a push started and fail when the change does not run.

## Create a key

In the dashboard, open Settings, then Account and security, and under API keys create a key:

- **Role:** Deploy only. It can plan, deploy, promote, roll back and restart, set a service's variables, run commands with the App's secrets, start backups, and connect to the databases. It cannot delete services, restore backups, link repositories or change the Organization. Whoever has the key can read the App's secrets and data, so keep it as safe as they are.
- **Projects:** only those the pipeline deploys. A key reaches every Environment of its Projects, Production included, so store the key of a pipeline that may deploy Production behind a GitHub Environment with required reviewers.

Store it as a secret of your CI, such as a GitHub Actions repository secret named `FASTPLOY_TOKEN`. The CLI reads `FASTPLOY_TOKEN` and uses it instead of a login.

## Deploy with the Fastploy action

Link the Environment with `fastploy link --no-auto-deploy` first, so that only the workflow deploys it: an Environment deploys on push by itself unless you turn that off.

```yaml
name: Deploy
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: Fastploy/deploy-action@FULL_COMMIT_SHA # v1
        with:
          token: ${{ secrets.FASTPLOY_TOKEN }}
```

The action installs the CLI from Fastploy only when Fastploy's release key signed it, runs `fastploy deploy --yes --json`, writes a summary of each service to the job, and fails the job with the CLI's exit code when the deployment fails. Its `result` output is the JSON document. `image-tag`, `image`, `environment` and `timeout` take what the CLI's options take; `command: promote` with `from: staging` promotes, and `command: status` waits for the deployment a push started. Its `exit-code` output is the CLI's exit code, `version` requires a CLI version and `url` points the action at another Fastploy. The default `idempotency-key`, the run's ID and attempt, makes a step that runs again within the same attempt follow the deployment it already started; re-running the job in GitHub is a new attempt and deploys again.

The job hands the action your key, so pin it to a full commit SHA, which nobody can move: replace `FULL_COMMIT_SHA` with what `gh api repos/Fastploy/deploy-action/commits/v1 --jq .sha` prints, and keep the `# v1` comment so Dependabot proposes new releases. `Fastploy/deploy-action@v1` also works, but runs whatever that tag points to when the job starts. The action never runs a script the server sends: it checks the CLI's signature with the public keys in the commit you pinned, then the package's SHA-256 against the signed release description. Fastploy's servers never hold the signing key, so even a compromised server cannot get a CLI it made into your workflow.

## Deploy from GitHub Actions with the CLI

Every Environment deploys on push unless you turn that off, so first link the one the pipeline deploys with deploying on push off, and commit `.fastploy/link.json`. Otherwise each push deploys twice, once by itself and once from the pipeline:

```sh
fastploy link --project "My project" --environment Production --no-auto-deploy
```

Then the workflow deploys each push to `main`:

```yaml
name: Deploy
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - run: curl -fsSL https://app.fastploy.com/cli/install.sh | FASTPLOY_NO_SKILL=1 sh
      - run: fastploy deploy --yes --json
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_TOKEN }}
```

This install script comes from Fastploy, so the job trusts that server for the CLI it runs. The deploy action does not: it verifies the CLI's signature with the keys in the commit you pin.

`.fastploy/link.json` in the repository tells the CLI where to deploy. `deploy` deploys the head of the branch on GitHub and exits 0 only when every service runs it, so the job fails when the deployment does. Services built from the repository build that commit when it changed a file in the folder they build from; the others keep running what they run.

`--yes` applies any plan without review. To keep a person in the loop, drop `--yes`: the job then fails with exit code 2 whenever the plan changes a service, such as a setting, a variable name or a new service, and deploys by itself a commit that changes only code, or only an image's tag.

Fastploy runs one deployment of an Environment at a time: `deploy` waits for the one that runs.

`--idempotency-key "$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"` makes a step retried within the same run attempt follow the deployment it already started. The exit code says where a deployment stopped: `4` its build or image, `5` its pre-deploy command, `6` its Replicas never became ready, `7` the wait ran out (`--timeout`, 30 minutes by default). [The CLI](cli.md#output-and-exit-codes) lists every code.

## Deploy images CI built

When the workflow builds and pushes an image, deploy exactly that image with `--image`, without a build or a commit to `fastploy.yaml`:

```yaml
      - run: fastploy deploy --image "web=ghcr.io/acme/shop:$GITHUB_SHA" --yes --json
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_TOKEN }}
```

[Deploy images from CI](deploy-images-from-ci.md) has the whole workflow, several services, and promotion from Staging to Production.

## Deploy without a key: the Deploy hook

A pipeline that cannot run the CLI, such as GitLab CI, Bitbucket Pipelines or Jenkins, deploys an App by calling its [Deploy hook](deploy-hooks.md) with `curl -sS --fail-with-body -X POST "$FASTPLOY_DEPLOY_HOOK_WEB"`. It builds the newest commit of the App's branch, or deploys the image tag added with `&tag=`, and answers with the `deploymentId` at once instead of waiting. Turn it on in the App's Settings, Deploy, under Deploy hook, where the URL is shown once, or with `fastploy deploy-hook web --print | gh secret set FASTPLOY_DEPLOY_HOOK_WEB` from a login with full access.

## Verify a push that deploys itself

Every Environment deploys on push unless it was linked with `--no-auto-deploy`. The pipeline then only needs to wait for the result:

```yaml
      - run: fastploy status --commit "$GITHUB_SHA" --wait --environment staging --json
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_TOKEN }}
```

It exits 0 once the commit runs in every service, with the code of the stage it stopped at when the deployment fails (`4`, `5` or `6`, otherwise `1`), and `7` when it has not finished within 30 minutes (`--timeout` changes that). A push that cannot deploy fails the job with the reason after a minute or so: its plan is blocked or misses a secret, or a newer push took its place. A commit that deployed and that a later push already replaced exits 0 too, with `replacedBy` naming the commit that runs now.

## Run a command

```yaml
      - run: fastploy run web -- yarn db:seed
        env:
          FASTPLOY_TOKEN: ${{ secrets.FASTPLOY_TOKEN }}
```

`run` runs the command once in a new container of `web`'s current Deployment, with its variables and secrets, prints its output in the job's log, and exits with the command's exit code, so the step fails when the command does. A Deploy key can run commands. The image needs a shell (`sh`). Migrations that must finish before a Deployment starts belong in `predeploy` in `fastploy.yaml` instead. [The CLI](cli.md#run-a-command) has the options.

## Check the file in pull requests

```yaml
      - run: fastploy validate --json
```

`validate` runs offline and needs no key. Fastploy also adds a check with the full plan to every pull request into a linked branch, and shows each deployment of a commit on the commit and its pull request ([Notifications and GitHub](notifications.md)).

## Other CI systems

Any CI with Node.js 22 works the same way: install the CLI with the script, set `FASTPLOY_TOKEN` from the CI's secret store, and run `fastploy deploy --yes --json` or `fastploy status --commit SHA --wait --json`.
