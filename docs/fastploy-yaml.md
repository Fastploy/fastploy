# fastploy.yaml

A repository declares its whole application in one file: web services, workers, databases, domains, Volumes, cron jobs, backups, and the variables each service needs. An Environment follows the file on one branch. Every push plans the file against the Environment; applying a plan changes the Apps through the same services the dashboard uses and deploys what changed.

The file lives at the repository root as `fastploy.yaml`, or at a path chosen when linking. It never names a Project or an Environment: linking decides where it deploys, so one file serves production from `main` and staging from `develop`. The JSON Schema is at `/schema/v1.json` on the control plane; start the file with `# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json` and editors and agents validate it as they write.

## Example

```yaml
# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json
version: 1
services:
  web:
    port: 3000
    domains: [shop.example.com, shop.example.com/api]
    replicas: 2
    healthcheck: { path: /health }
    predeploy: yarn prisma migrate deploy
    env:
      DATABASE_URL: ${{db.DATABASE_URL}}
      REDIS_URL: ${{cache.URL}}
    secrets: [STRIPE_SECRET_KEY]
    cronJobs:
      nightly-report: { schedule: "0 6 * * *", command: yarn report }

  worker:
    command: yarn worker
    env:
      DATABASE_URL: ${{db.DATABASE_URL}}

  db:
    database: postgres
    volume: 2GB
    backup: { schedule: "0 3 * * *", keep: 14 }

  cache:
    database: redis

environments:
  staging:
    services:
      web: { domains: [staging.shop.example.com], replicas: 1 }
```

## Services

A service is one App. Its name is the App's name and its private domain, so `db:5432` reaches the `db` service from every other service in the Environment. Names are lowercase letters, digits and hyphens, start with a letter, and have at most 40 characters; `environment` is reserved.

| Key | What it sets |
| --- | --- |
| none of `build`, `image`, `database` | Builds the linked repository and branch automatically: the Dockerfile in the service's root directory when the commit has one, otherwise Railpack. |
| `build: { method, root, dockerfile, context, target, args, env }` | How to build: `method` is `auto` (the default), `dockerfile` or `railpack`; paths stay inside the repository. `dockerfile`, `context`, `target` and `args` take effect only with `method: dockerfile`: `auto` builds `<root>/Dockerfile` without them, or Railpack when there is none. Without `args`, the build args set in the dashboard stay. `env` lists the variables the build reads besides those the automatic rule picks ([ADR 0024](adr/0024-build-variables.md)), from `env`, `secrets`, references or Zeeli Vault; it sets `App.buildVariableNames` (`buildVariableNames` among the managed fields), and without it the list set in the dashboard stays. |
| `image: ghcr.io/org/app` | Runs an image instead. The value fixes the repository, with an optional default tag (`ghcr.io/org/app:1.2`, `latest` without one). It is pulled with the Registry connection `registry: <name>` names, or else the one that covers the image best at each deploy ([Registries](registries.md)). The plan blocks an image no Server could pull and redeploys a tag whose digest changed. |
| `database: postgres` | A database from Fastploy's template, with generated credentials: `postgres`, `mysql`, `mariadb`, `mongodb`, `clickhouse` or `redis`. `mysql@8` or `postgres@19` chooses one of the versions the dashboard offers, by its major or its series (`mysql@8.4`); any version of a major Fastploy runs one series of names that series, and another major is refused in the dashboard's words (`findFileVersion` in `src/shared/templates/database-versions.ts`). Without one, a new database runs the recommended version. Export writes the version each database runs by its major, so the file stays valid when the template moves to the major's next series, and the plan refuses a file that would change the version of one that runs. |
| `command`, `args` | The start command, as a line split like a shell splits it (`sh -c "yarn migrate && yarn start"`) or an exec array (`[sh, -c, "…"]`), and its arguments. `command` runs in place of the image's entrypoint and command, `args` after it, or, without `command`, through the image's entrypoint in place of its command. `command` sets the App's **Entrypoint** (`entrypoint`) and `args` its **Start command** (`startCommand`), read as the columns they filled before the two existed (`snapshotCommands`), so a file applied again runs what it ran. |
| `port`, `ports` | The ports the service listens on; `ports` takes numbers or `{ port, protocol: udp }`. |
| `domains: [domain, domain/path]` | Custom domains and path prefixes that reach the first TCP port. The domain must be one of the Organization's. |
| `protection` | Who reaches the service's domains: `team` (people signed in to Fastploy who can see the App), `{ password: { username, secret } }` (the password is the value of a name listed in `secrets`), or `none` / `false` (anyone). Apps only. |
| `traffic` | Traffic protection, all at once (a key it leaves out is off): `rateLimit` (`off`, `normal`, `strict` or `{ average, per, burst, concurrent }`, per visitor and Server, 429), `allow` (the only addresses and ranges that connect, 403; also the firewall source of the service's App public ports and a database's public access) and `securityHeaders`. `traffic: {}` turns it all off; removing the key keeps what is set. Databases take only `allow`. The Compute's container network and its Servers' addresses are always added to a non-empty `allow` (`src/server/compute/own-addresses.utils.ts`), so its own Apps connect alike through the proxy and through the firewall, where Replicas arrive on the trusted container interface anyway. The columns are `rateLimit*`, `allowedAddresses` and `securityHeaders` on `App`; Each Server's proxy applies them from its `proxy.config` without a deploy, with protection. |
| `expose: [{ port, public, protocol, keepClientAddress }]` | TCP/UDP ports published on every Server's public address, for traffic that is not HTTP. `port` is one of the service's ports with the same `protocol`; without `public`, Fastploy picks a free number and keeps it. With `expose` the file sets every public port of the service, and without it the dashboard's stay. Apps only. |
| `public` | A web service with a TCP port and no App domains gets a generated domain below its Compute's built-in domain, which it keeps once assigned. `false` keeps it private: it gets none, and applying removes the one it has, which the plan shows. A database with `true` accepts clients outside Fastploy, over TLS only; `false` closes it again. ClickHouse cannot be public. |
| `replicas`, `autoscale: { min, max, cpu }` | Fixed replicas, or autoscaling on CPU (default target 70 % of `resources.cpu`, which autoscaling needs). Databases run one replica. |
| `resources: { cpu, memory, cpuLimit, memoryLimit }` | Cores (`0.5`) and sizes (`512MB`, `1GB`). `cpu` and `memory` reserve; `cpuLimit` and `memoryLimit` cap. |
| `healthcheck` | `{ path, port }` for HTTP, `{ tcp: port }`, or `{ command: [...] }`, with `interval`, `timeout`, `retries` and `startPeriod` in seconds. During `startPeriod` the check runs every 5 seconds and its failures don't count: the service is ready as soon as one passes. |
| `predeploy` | A command that runs in the new image before each rollout, such as migrations. `{ command, backup: true }` first backs up every database the reference variables and waits for each Backup; a failed Backup fails the deployment before the command runs. |
| `env` | Literal variables and references. A literal that looks like a credential (`sk_live_…`, `ghp_…`, `AKIA…`, a private key) is refused, and so is any literal under a name ending in `PASSWORD`, `PASSWD`, `SECRET`, `SECRET_KEY`, `SECRET_ACCESS_KEY`, `PRIVATE_KEY`, `TOKEN` or `API_KEY`, in any case, unless it is empty or holds a reference. |
| `secrets: [NAMES]` | Variables the service needs whose values never appear in the file. See "Secrets". |
| `volume: 2GB`, `volumeMax: 100GB` | The size a database's data Volume starts with, `2GB` without it, and what it may grow to by itself before it is full, `100GB` without it; with both the same it never grows. Fastploy refuses a size its Server has no room for. A larger `volume` or `volumeMax` applies at once, without a restart, and so does a larger `size` or `max` in an App's `volumes`; a Volume never shrinks. |
| `volumes: [{ path, size, max, shared }]` | An App's Volumes; `max` is what one may grow to by itself, as `volumeMax`. A Volume lives on one Server, where every Replica that mounts it runs: `shared: true` lets several Replicas, all on that Server, mount it at once, and a Volume keeps the sharing it was created with. A Volume its Server has no room for is refused. A file that still names `type` fails validation: Volumes have no type. |
| `backup: { schedule, keep, storage, continuous }` | A database's backups: a UTC cron schedule, how many to keep (`14`) or for how long (`{ days: 30 }`), and a Storage Connection by name, Fastploy Backups when left out. `continuous: true` sets PostgreSQL's continuous schedule, which streams the database's changes as they happen, and leaves the daily one as it is. Production PostgreSQL from 17 on gets a continuous schedule by default beside its daily one. Databases other than Redis in a Production Environment are backed up daily at 03:00 UTC, the last 7 kept, without `backup`; `backup: false` turns backups off. Another `storage` starts a new schedule and then turns the old one off, whose Backups stay restorable until a person deletes it (`FileApplyService.reconcileBackup`). |
| `pooler: true`, `pooler: { size }` | PostgreSQL only: PgBouncer in front of the database, keeping `size` connections open (20 by default). |
| `extensions: [vector, postgis]` | PostgreSQL only: extensions created before the services that reference the database deploy. Removing one from the list leaves it in the database. |
| `cronJobs: { name: { schedule, command, timeout, enabled } }` | Cron jobs, on a five-field UTC cron schedule. |
| `depends_on: [service]` | Deploys after those services. References already imply this order. Services that wait for each other make the file or its plan invalid. |

Unknown keys are errors, reported with their line. The file is read strictly: no duplicate keys, no merge keys, no custom tags, and aliases may not expand far.

## References

`${{service.NAME}}` reads a variable another service in the Environment offers, when a Deployment starts. `${{environment.NAME}}` reads a shared variable of the Environment.

| Service | Offers |
| --- | --- |
| Any | Its own variables, `HOST` (its private domain), `PORT` (its first port), `URL` (its first domain) and `PUBLIC_HOST` (that domain without `https://`) |
| `postgres`, `mysql`, `mariadb`, `mongodb`, `clickhouse` | `DATABASE_URL`, `USER`, `PASSWORD`, `DATABASE`, `PORT`; a `postgres` with `pooler` also `POOLED_URL`, through PgBouncer in transaction mode; a `clickhouse`'s `DATABASE_URL` is its HTTP interface on port 8123, its native protocol is on 9000 |
| `redis` | `URL`, `PASSWORD`, `PORT` |

A reference to a service, or to a variable that service does not offer, fails the build and the Deployment instead of delivering an empty value. A `${{environment.NAME}}` the Environment does not define delivers an empty value, and the deployment log warns about it. References may also name Apps of the Environment the file does not declare.

## Secrets

`secrets` lists names only. Where the values live depends on the Environment:

- Linked to Zeeli Vault: the service receives those keys from the Vault environment.
- Not linked: the values are the App's own encrypted variables in Fastploy.

A plan names every secret without a value (`missingSecrets`, per service). Applying such a plan creates and changes the services but does not deploy them, so someone can set the values: on the plan itself, with `fastploy env request NAME --service web`, which sends a person a link to enter them, or with `zeeli-vault set`. Values never pass through the file, the plan, the CLI output or the agent that asked.

Setting a value on the plan (`setStackSecret` in `src/shared/contracts/app/stack-files.ts`, `POST /api/v1/stacks/:id/secrets`, `fileStackService.setMissingSecret`) takes only a name the latest plan misses for that service and stores it as the App's variable; an Environment linked to Zeeli Vault is told to set it there. A service the plan creates does not exist yet: where pushes deploy, the plan applies first, since it waits for its secrets anyway; otherwise the person applies the plan. Each value then plans the same file again (the stored draft's text and commit), and once nothing is missing a safe plan applies by itself where pushes deploy. Planning again takes the images that run, so a promotion or rollback that waited for secrets is planned again from the file.

## Environments

`environments.<slug>.services.<name>` may change `domains`, `expose`, `public`, `protection`, `traffic`, `replicas`, `autoscale`, `resources`, `env` and `backup` for one Environment, by its slug. `env` merges with the service's; `replicas` and `autoscale` replace each other, so an Environment sets only one; every other key replaces the service's as a whole, `backup` too, so `backup: false` keeps one Environment's database out of backups. Every App domain of one domain name belongs to one Environment, so production and staging need their own domains.

## Plans

Linking an Environment plans the file once. After that, every push to the linked branch plans the file at that commit, and so do Plan in the dashboard, `fastploy plan` and `POST /api/v1/stacks/:id/plan`. A plan lists, for each service:

- **New**: the service does not exist yet. An App of the same name that belongs to no Stack is adopted instead.
- **Changes**: the settings, ports, domains, Volumes, cron jobs, backups, pooler, extensions, public access and variable names that change. Variable values never appear.
- **Unchanged**. A service built from the repository that keeps running an earlier commit names it, with the folders its build reads.
- **Not in the file**: a service the file declared before. Applying releases it: the App keeps running and the dashboard manages it again. Checking "Delete it when applying" deletes it, with its data.
- **Blocked**: a change Fastploy refuses, with the reason: shrinking a Volume or changing its sharing, removing a Volume, changing a service between an App and a database or between database engines, or a name another Stack uses.

A file with errors plans as invalid, with each error and its line. Nothing applies until it is fixed, and what runs keeps running.

## Applying

Applying writes the plan through the App, App domain, Volume, cron job and backup services, so every rule the dashboard enforces applies to the file too. Databases come first. Then the Stack deploys, in dependency order, the services that were created or changed, every service built from the repository whose build inputs differ between the commit it runs and the plan's commit, and every service whose latest deployment did not run, such as one created while its secrets were missing. Services built from the repository build the commit the plan read. The plan decides which ones keep running an earlier commit and records it on the service as `runs: { commit, folders }`: the latest deployment applied that commit, the App has no pending changes since (`projectDeploymentService.getPending`), and each folder of `buildInputFolders` (the root directory, or a Dockerfile build's context and Dockerfile folder, as the build jobs compute them) is the same Git tree at both commits. `githubAppAdapter.sameFolders` reads the trees one path level at a time; any GitHub error, or a folder missing at either commit, counts as a change. Applying redeploys a service whose running commit changed since the plan. A new commit that deploys nothing still gets a Stack Deployment without services, so `fastploy status --commit` and the CLI's wait read it as live. Unchanged databases and images that run keep running without a restart, and so does a database whose only changes are its backups, pooler, extensions or, except for MySQL and MariaDB, public access: those apply while it runs. An App whose only changes are its protection mode or traffic protection keeps running too, a service built from the repository on the commit it runs (`withRunningCommits` counts a live-only update as unchanged): they apply to its domains at once. A new `protection.password` credential deploys, because a Deployment reads its password from the secret.

A plan applies only against the Environment it was planned against: if anything it compared changed since, applying refuses and asks for a new plan. After an apply, `FileStackService.apply` plans the applied file again at the same commit and stores it as the latest plan, so the Stack's Plan tab says what is left to change instead of what the apply just did; a failure there is logged and leaves the applied plan the latest.


## Images CI builds

A service's `image` fixes its repository. CI deploys the tag it pushed without a commit to the file: `fastploy deploy --image web=TAG` (the plan request's `images`), the App's Deploy hook with `&tag=`, or `POST /api/v1/apps/:id/deploy?tag=`. Each takes a tag, a digest (`@sha256:…`) or a whole reference of the same repository; another repository is refused, so a Deploy key can never run an image of its own choosing (`withImageOverride` in `src/shared/utils/image-reference.utils.ts`).

- The App's `containerImageSource` holds the reference it deploys, so the deploy path and digest resolution read one value. `StackMember.fileImage` records the file's `image` when it was last applied.
- A plan keeps the App's reference while the file's `image` equals `fileImage` and names the same repository; a changed `image` replaces it (`withDeployedImages` in `file-plan.utils.ts`). Each image service's plan carries `image: { file, deploys }`, and a change of only the tag or digest is `tagOnly`, which `fastploy deploy` applies without confirmation.
- `AppSourceOwnershipService.assertEditable` refuses changes to managed fields, except a `containerImageSource` of the file's repository.
- Every App Deployment records the `image` it ran; the history, Stack Deployment status and rollbacks show it. Rolling an image App back writes that image back to the App, so a later deploy does not return to the newer one.

**Deploy on push** (Settings on the Environment's fastploy.yaml page) applies a push's plan by itself when nothing is blocked and no secret is missing (`planIsSafe`). A service the file drops does not hold a push back: applying unlinks it, and it keeps running with its data until someone deletes the App. A push whose plan is out of date by the time it applies is planned again. A push GitHub tells of twice deploys once (`FileStackService.onPush`), and a branch reset to an earlier commit deploys that commit. It is on for every new link, Production included (`FileStackService.link`): merging a pull request is the review, as on Render and Railway. Plans that are not safe wait on the page under "Changes need review" until someone applies them. Turning it off makes pushes only plan. See [ADR 0023](adr/0023-fastploy-yaml-without-locks.md).

## Pull requests

A pull request into a linked branch gets a GitHub check, "Fastploy plan (Environment)", with the plan of its head commit: failed for an invalid file or a blocked change, neutral while secrets are missing, passed otherwise. Its last line says what merging does (`mergeLine` in `file-plan-check.utils.ts`): "Merging applies this plan to Production." for a safe plan where pushes deploy, that it waits until its secrets are set or someone reviews it otherwise, and that someone applies it where pushes only plan. The check needs the Checks permission on the Fastploy GitHub App; without it, GitHub refuses the check with 403 and Fastploy logs one line naming the missing permission. Write-back pull requests mention the plan check only when the installation has Checks write.


## Environment Previews

With `Stack.previewsEnabled`, `environmentPreviewService` (`src/server/stacks/file/environment-preview.service.ts`) gives each open pull request from the same repository into the Stack's branch an Environment of type `PREVIEW`, `PR #12`, with its own FILE Stack (`previewSourceStackId`, `previewPullRequest`). Every `opened`, `reopened`, `synchronize` and `closed` event reads the pull request from GitHub: open plans its current head and applies unless invalid or blocked, copying each service's Preview variables from the previewed service before planning and once more after an apply that created services; closed calls `environmentService.deleteWithApps`, and the App deletion reconciler deletes the Apps and then the Environment. `servicesForEnvironment` leaves `domains`, `expose` and `backup` out for `PREVIEW` and gives every App Team login. The reconciler's 15-minute `environment-previews` job deletes previews whose pull request closed or whose Stack is gone or turned previews off. Previews ignore pushes and post no plan check. Instead `environmentPreviewCommentService` (`environment-preview-comment.service.ts`) keeps one comment per preview on its pull request (`Stack.previewCommentId`, edited in place, posted again if someone deleted it): the Preview variables the latest plan waits for, by name, with the `fastploy env set NAME --service S --preview --environment SLUG` command for each, then the latest Stack Deployment's state, address or failure. The preview service writes it after each pull request event, and `githubDeploymentService.reportStackDeployment` whenever a preview's Stack Deployment starts or ends; it needs only the Pull requests write permission previews need anyway. Setting a Preview variable (the App's Previews settings, `POST /apps/:appId/variables?preview=true`, which `fastploy env set --preview` calls, or a fulfilled variable request) calls `retryWaiting`, which deploys again the open previews whose latest plan waits for that service's Preview variables. See [ADR 0022](adr/0022-environment-previews.md).

## Changing what the file sets

Nothing on an App is read-only. The file stays the source of truth, and a change made in the dashboard either goes back into the file through a pull request or lasts until the file applies again. The Stack member's `managedFields` list what the file sets, and the App page reads them from one context (`managed-by-file.tsx`): each field the file sets carries the "In fastploy.yaml" mark, and saving a change to one asks how to keep it:

- **Save and open a pull request** (the default): `overrideFileFields`, the save, then `proposeFileChanges` with `mode: "write"`. The pull request writes the fields as the App runs them now.
- **Save as a temporary override**: `overrideFileFields` and the save. The field shows "Differs from fastploy.yaml".
- **Stop managing it in the file**: `overrideFileFields`, the save, then `proposeFileChanges` with `mode: "remove"`, whose pull request removes the keys. Once it merges and applies, the file no longer manages them.

The variables editor marks the rows of variables the file sets with a lock labelled "In fastploy.yaml", or "Differs from fastploy.yaml" once overridden, the way it marks the variables Fastploy generates for a database. The list of variables Used at build is the field `buildVariableNames`, held by the key path `build.env` (`fileKeysOf`), so writing it back or removing it changes only `build.env` and keeps the rest of `build`, such as `args`.

Overrides are the member's `overriddenFields`, written by `AppSourceOwnershipService.override` (only fields in `managedFields`). The guards, `assertUnmanaged`, `assertEditable` and `StackService.assertVariablesEditable`, refuse a change to a managed field unless it is overridden, so the REST API and other writers keep the same rule: override first (`POST /api/v1/apps/:id/file-overrides`). The Backups page does too: deleting a database's schedule that the file's `backup` sets (`BackupPolicyRow.fileStack`) says the next apply creates it again, then overrides `backupPolicy` and deletes. `assertBackupsEditable` lets any schedule change while its App or Project is being deleted, since no apply will restore it. The next apply of the file writes the file's values again and clears the list (`FileApplyService.remember`), so an override shows in the next plan as a change back to the file's value, and a push to a branch that deploys on push puts it back. The Stack's page lists every overridden field under "Changed in the dashboard" with the dashboard's and the latest plan's file values (`overrideValues`; never a variable's value), its plan marks the services whose overrides an apply puts back even when the plan predates them, and `proposeDriftToFile` (`POST /api/v1/stacks/:id/file-proposals`) writes them all in one pull request.

`FileProposalService` (`src/server/stacks/file/file-proposal.service.ts`) builds the pull request:

- It reads the file at the Stack's branch, maps each field to its keys (`fileKeysOf` in `app-source-ownership.service.ts`, the same table the refusals name keys from) and takes their values from `exportService` in `file-export.service.ts`, the mapping `fastploy pull` uses, so the file and the export never disagree. `env.NAME` follows the export's rule (`variablePatches` in `file-patch.utils.ts`): a value with a `${{ }}` reference, or a plain setting, is written to `env`; a credential-like value (`isCredentialLiteral` in `fastploy-file.utils.ts`) or a name the file already lists under `secrets` never enters the file, the pull request or the editor hint, and its name moves to the service's `secrets` instead ("API_KEY moved to secrets; its value stays in Fastploy"), while the value stays the App's variable. A variable the App no longer has leaves both; `extensions.NAME` removes the extension from the list, the only change the Extensions tab makes to it.
- A key an Environment may change (`domains`, `expose`, `public`, `protection`, `traffic`, `replicas`, `autoscale`, `resources`, `env`, `backup`) goes under `environments.<slug>.services.<name>` when the file sets it there already, or when another Environment follows the same file and path, so a change to Production never reaches Staging. Removing a key removes it from the service and from this Environment's section.
- `patchFile` (`file-patch.utils.ts`) edits the text with the `yaml` package's Document API and then writes back only the lines that changed, so comments and formatting of everything else survive; when the file's lines do not survive a round trip one for one, it keeps the whole round trip, comments included. The result must parse as a valid file, and a change that changes nothing is refused.
- `githubAppAdapter.commitFile` creates a branch `fastploy/<title>-<random>` from the commit it read and commits the file; `createPullRequest` opens the pull request into the Stack's branch, titled plainly, such as "Set web's replicas to 3 in fastploy.yaml", with each change listed and "Fastploy opened this pull request on behalf of" the person (and "(REST API)" for a key). The plan check runs on it, and merging applies it as any push does.
- An installation without the Contents or Pull requests write permission gets GitHub's 403 ("Resource not accessible by integration"). The result is then `{ kind: "edit", url, reason }` instead of an error: GitHub's editor for the file with what to change there, or, when the branch was committed but the pull request refused, the compare page to open it from that branch. [GitHub App](github-app.md) lists the permissions.

An image's tag or digest changes without asking, as CI deploys it; its repository is the file's. Delete App is disabled with the reason for an App the file declares: remove it from the file, which unlinks it once applied, then delete the App. Everything the file does not mention is the dashboard's, and removing a key from the file hands that setting back to the dashboard with its current value.

## Exporting

An Environment's Apps export as a fastploy.yaml (`GET /api/v1/environments/:id/export`, `fastploy pull`), so Apps made in the dashboard move onto a file. `exportEnvironmentToRepository` (`POST /api/v1/environments/:id/export/pull-request` with the repository's owner and name, `fastploy pull --pr`) opens a pull request that adds it to a repository's default branch instead, refused when the branch has a `fastploy.yaml` already; without write access it links to GitHub's new-file page, filled in while the URL stays short. Variables with references, and plain settings, export in `env`; a credential (`isCredentialLiteral` in `src/shared/utils/fastploy-file.utils.ts`, the rule writing a dashboard change back uses), a selected Zeeli Vault key and a protection password variable export as `secrets` names, never their values. Databases export as their engine, size, resources, backups, pooler, public access and installed extensions. Apps the file cannot express yet, such as those built from a plain Git URL, are left out with a comment that says why. A web App with a TCP port and no domain exports with `public: false`, so applying the file keeps it private. Docker build args stay in the dashboard, since the file would show their values: a comment names each App that has them, and leaving out `build.args` keeps them. The names marked Used at build export as `build.env`, without those the automatic rule picks.

## REST API

| Method and path | Purpose |
| --- | --- |
| `POST /api/v1/stacks` | Link an Environment to a repository's file, by owner and name as a git remote gives them |
| `GET /api/v1/environments/:id/stack`, `GET /api/v1/stacks/:id` | The Stack, its services and their URLs, and its latest deployment |
| `DELETE /api/v1/stacks/:id` | Stop the Environment from following the file; its Apps keep running |
| `POST /api/v1/stacks/:id/settings` | `{ autoDeploy }`: whether a push to the branch deploys by itself |
| `POST /api/v1/stacks/:id/previews` | `{ enabled }`: turn Environment Previews on or off; off deletes the open ones |
| `POST /api/v1/stacks/:id/plan` | Plan the file on the branch, with `images` and `imageTag` for images CI built, or `release` for an earlier Stack Deployment's commit and images (promote, rollback); with `{ file }`, preview that text without storing it |
| `GET /api/v1/plans/:id`, `POST /api/v1/plans/:id/apply` | Read or apply a stored plan; `deleteOrphans` names services to delete |
| `GET /api/v1/stack-deployments/:id` | A deployment's status, the commit it deployed, and each service's status and URLs |
| `GET /api/v1/stacks/:id/deployments` | The latest deployments (`limit`, 10 by default, up to 50), those of one `commit`, or the one an apply with `idempotencyKey` started |
| `GET /api/v1/environments/:id/export` | The Environment as a fastploy.yaml |
| `POST /api/v1/environments/:id/export/pull-request` | `{ repository: { owner, name } }`: a pull request that adds the export to the repository's default branch |
| `POST /api/v1/apps/:id/file-overrides` | `{ fields }`: let these fields the file sets change until the file applies again |
| `POST /api/v1/apps/:id/file-proposals` | `{ fields, mode }`: a pull request that writes the fields as the App runs them (`write`) or removes them from the file (`remove`) |
| `POST /api/v1/stacks/:id/file-proposals` | One pull request with every overridden field of the Stack's Apps |
| `POST /api/v1/stacks/:id/secrets` | `{ service, name, value }`: set a secret the latest plan waits for |

The proposal routes answer `{ kind: "pull-request", url, number }`, or `{ kind: "edit", url, reason }` when the GitHub App cannot write to the repository.

Planning and applying need a key that can deploy to the Environment; linking, unlinking, changing deploy on push or previews, overrides, pull requests and secrets need a full-access key. The [CLI](cli.md) wraps these routes: `fastploy link`, `plan`, `deploy`, `status` and `pull` (`--pr` for the export's pull request).
