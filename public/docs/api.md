# REST API

Everything the CLI does goes through the REST API at `https://app.fastploy.com/api/v1`, so you can script it in any language.

## Authentication

Send a key as a bearer token:

```sh
curl https://app.fastploy.com/api/v1/whoami \
  -H "Authorization: Bearer $FASTPLOY_TOKEN"
```

Create keys in Settings, Account and security, under API keys. A key belongs to one person and one Organization, and never does more than that person can. It can do less:

| Role | May |
| --- | --- |
| Full access | Everything its person can. |
| Deploy only | Read, deploy, plan and apply `fastploy.yaml`, roll back and restart Apps, run commands, open database tunnels, set and request variables, and start backups. |
| Read only | Read. |

A key can also be limited to some Projects. Some routes below need a **Full key**: a key with Full access that reaches the Project. Listing Computes, reading a Compute's Security activity, and creating, renaming or deleting a Project need a Full key that is not limited to Projects. `GET /whoami` reports a key's user, Organization, role and reach.

## Errors

Failures are JSON problems with a status and, except for `401`, a `detail` sentence that names the fix:

```json
{ "type": "about:blank", "title": "Forbidden", "status": 403, "detail": "This API key can only read." }
```

`400` means Fastploy refused the request, such as a change it cannot make; `401` that the key is missing, wrong, expired or revoked; `403` that the key or its person may not take this action; `404` that the object does not exist or the key cannot see it; `409` that another deployment or change of the Environment's `fastploy.yaml` is running, so try again once it ends; `413` that the body is too large: 1 MiB, or 8 MiB when setting variables; `422` that the request does not match the route; `429` that the key sent too many requests; `503` that the Server the request needs is offline, so try again once it is back.

A key may send 120 requests a minute to each route, 600 to the routes a script polls, such as a Deployment's status, and 1,200 to all routes together. A `429` says in its `Retry-After` header how many seconds to wait. A client that sends `Fastploy-CLI-Version` older than Fastploy supports gets `426` with `"code": "cli_outdated"`.

## Routes

| Method and path | Purpose |
| --- | --- |
| `GET /whoami` | The key's user, Organization, role and reach |
| `GET /computes` | The Organization's Computes, to create Projects on. Needs a Full key not limited to Projects |
| `GET /computes/:computeId/security/activity?before=&limit=` | The Compute's Security activity, newest first, up to 200 at a time: lockdown and firewall changes, SSH key removals and sign-ins, each with who did it. Pass the `id` of a page's last entry as `before` for the next page; entries of the same instant are never skipped. Owners and admins, with a key not limited to Projects |
| `GET /projects`, `GET /projects/:id` | Projects the key can read |
| `POST /projects`, `DELETE /projects/:id?confirmationName=` | Create a Project on a Compute with `{ "name", "computeId" }`, or rename one with `{ "id", "name" }`; delete one by repeating its name. Deletion continues in the background: its Apps first, then the Project, and `GET /projects/:id` returns `404` once it is done. Needs a Full key not limited to Projects |
| `GET /environments?projectId=`, `POST /environments` | A Project's Environments, and creating one, which needs a Full key |
| `GET /apps?projectId=`, `GET /apps/:appId` | Apps, with their settings, including `publicPorts`: each public TCP/UDP port's `port`, `publicPort`, `protocol` and `keepClientAddress` |
| `POST /apps`, `DELETE /apps/:appId` | Create an App, or update one by its `id` with every setting; delete one. `publicPorts` adds or changes (with its `id`) public TCP/UDP ports, checked as the dashboard checks them: `publicPort` optional (left out, Fastploy picks a free one from 10000 to 65535; given, a free number from 1024 to 65535 other than 22, 53, 80, 443, 5432, 6379, 6543, 27017 and 51820), `protocol` `TCP` or `UDP`, a number no other App of the Compute publishes over either protocol. See [TCP/UDP ports](domains.md#tcpudp-ports). Needs a Full key |
| `POST /apps/:appId/deploy?forceRebuild=&tag=`, `GET /apps/:appId/deploy`, `GET /apps/:appId/deploy/:deploymentId` | Deploy an App, building again with `forceRebuild=true`; with `tag`, an image App deploys that tag, digest (`@sha256:…`) or reference of its own repository and keeps it. Its Deployments, each with the `image` it ran and `errorMessage` saying why a failed one failed, and one of them. A deploy answers `{ "deploymentId", "status" }` once it starts; while Fastploy tries one again, such as when its Server is offline, `errorMessage` says why it waits, and a deploy that cannot succeed answers 400 with its reason |
| `GET /apps/:appId/deploy/:deploymentId/logs?tailLines=` | A Deployment's log: its build, pre-deploy command and rollout |
| `POST /apps/:appId/deploy/:deploymentId/rollback` | Deploy an earlier Deployment again, with the commit or image, settings, variables and Zeeli Vault version it ran with; an image App keeps that image. Answers like a deploy |
| `POST /apps/:appId/deploy/:deploymentId/cancel` | Cancel a Deployment at any stage: one queued or building never rolls out, one rolling out goes back to the version that ran before, or with none the App stops. Answers `{ "deploymentId", "status": "CANCELLED" }`, or 400 once it ended. Each Deployment's `trigger` and `triggeredBy` say what started it and who, and `cancelledBy` who cancelled it |
| `GET /apps/:appId/deploy-hook` | Whether the App has a [Deploy hook](deploy-hooks.md) URL (`exists`); the URL itself is never returned again |
| `POST /apps/:appId/deploy-hook?rotate=` | Makes the App's [Deploy hook](deploy-hooks.md) URL and returns it, once: Fastploy keeps only its hash. An App that has one gets `created: false` and no URL; `rotate=true` makes a new one and the old URL stops deploying. Needs a Full key, since the URL keeps deploying after the key is revoked |
| `POST /apps/:appId/restart` | Restart an App with the same image, settings and variables; returns `{ "deploymentId" }` once the restart has begun. That Deployment's `status` at `GET /apps/:appId/deploy/:deploymentId` turns `DEPLOYED` when the new Replicas run, or `ERROR` with `errorMessage` when they cannot start |
| `GET /apps/:appId/logs?lines=&since=&after=` | Recent logs: `lines` of them (200, at most 5000), or those since a time. To follow them, poll with `after`, a JSON object of each Replica's name and the time of the last line you have; the reply holds every line after it, without the `lines` limit |
| `GET /apps/:appId/metrics?range=&deploymentId=` | An App's usage over `live` (the last 15 minutes), `1h` (the default), `6h`, `24h`, `7d` or `30d`: a summary, findings in words, its Deployments in the range and every point; with `deploymentId`, the hour before that Deployment against the hour after. See [Monitoring](monitoring.md) |
| `POST /apps/:appId/runs`, `GET /apps/:appId/runs/:runId`, `GET /apps/:appId/runs/:runId/logs?since=` | Run a command once in the App's current Deployment with `{ "command", "timeoutMinutes", "followed" }`, as `fastploy run` does, and return the run's `id`; a run's `status`, `exitCode`, `trigger` (`SCHEDULE` or `PERSON`), `dueAt`, `failureReason` and `failure`, and its output. Runs and their output are kept 7 days |
| `POST /apps/:appId/runs/:runId/cancel` | Cancel a run of a command or cron job, whatever started it: its Server sends the stop signal, then kills what is left after the App's grace period. The run stays `RUNNING` with `cancelRequestedAt` until its Server stopped it, then ends `CANCELLED`; one that ended already stays as it ended. `fastploy cron cancel` uses it |
| `POST /apps/:appId/runs/:runId/follow` | Keep a run started with `"followed": true` going. Fastploy cancels such a run once this was not called for 5 minutes, so it ends with the client that started it |
| `GET /apps/:appId/runs?job=&since=&limit=` | The App's runs of cron jobs and commands, newest first, both scheduled and started by a person; `job` keeps one cron job's by its name. `fastploy cron runs` reads it |
| `GET /apps/:appId/cron-jobs`, `POST /apps/:appId/cron-jobs/:name/runs` | The App's cron jobs with their schedule, whether each is on, its next run and its latest run; and running one now exactly as its schedule does, returning the run's `id`. `fastploy cron` and `fastploy cron run` use them |
| `GET /apps/:appId/variables`, `POST /apps/:appId/variables` | Variable names, and setting or removing values; `?preview=true` for Preview variables |
| `POST /apps/:appId/variables/build` | Mark variables Used at build, or unmark them, with `{ "build": { "NPM_TOKEN": true } }`; returns the names the App marks |
| `GET /apps/:appId/changes`, `POST /apps/:appId/changes/discard` | An App's saved changes that its running Deployment does not have yet, variables by name only; and putting back what runs for the changes named in `{ "keys": ["…"] }`, or for every one without it. Discarding needs a Full key |
| `GET /environments/:id/variables`, `POST /environments/:id/variables` | Shared variable names, and setting or removing values |
| `POST /environments/:id/databases` | Add a database with generated credentials and default backups: `{ "engine": "postgres", "name", "version", "size" }`, where only `engine` is required. Needs a Full key |
| `POST /variable-requests`, `GET /variable-requests/:id` | A link where a person enters values, and which names are set |
| `GET /repository?owner=&name=` | The default branch of a GitHub repository an Environment can follow, or 400 when Fastploy's GitHub App cannot reach it. Needs a Full key of an admin |
| `POST /stacks`, `DELETE /stacks/:id` | Link an Environment to a `fastploy.yaml` in a GitHub repository, or stop following it; its Apps keep running. Needs a Full key |
| `POST /stacks/:id/settings` | Turn deploying on push on or off with `{ "autoDeploy": false }`. Needs a Full key |
| `GET /environments/:id/stack`, `GET /stacks/:id` | The file an Environment follows, its services and their addresses |
| `POST /stacks/:id/previews` | Turn pull request previews on or off with `{ "enabled": true }`: each pull request into the branch gets an Environment Preview. Turning them off deletes the open ones. Needs a Full key |
| `POST /stacks/:id/plan` | Plan the file on the branch with `{}`; with `{ "file": "…" }`, preview that text. `{ "images": { "web": "4f2c9e1" } }` plans images CI built: a tag, digest or reference of the repository each service's `image` names, and `imageTag` one tag for every image service. `{ "release": { "stackDeploymentId" } }` plans an earlier deployment's commit and image digests again, of this Environment or another of the Project, as rollback and promote do |
| `GET /plans/:id`, `POST /plans/:id/apply` | Read or apply a plan; `deleteOrphans` names services to delete, and applying again with the same `idempotencyKey` returns the deployment the first apply started |
| `GET /stack-deployments/:id` | A deployment's status, commit, and each service's status, image, addresses and `errorMessage` when it failed |
| `GET /stacks/:id/deployments?commit=&idempotencyKey=&limit=` | The latest deployments (10, at most 50), those of one commit, or the one an apply with that key started |
| `POST /stacks/:stackId/deployments/cancel` | Cancel the Stack's running deployment: services not deployed yet stay as they are, those deploying go back. Answers `{ "stackDeploymentId" }`; the deployment, and each service it had not deployed yet, ends `CANCELLED` |
| `POST /stacks/:id/secrets` | Set a secret the latest plan waits for with `{ "service", "name", "value" }`; Fastploy plans the file again and applies it when pushes deploy and the plan is safe. Needs a Full key |
| `POST /apps/:appId/file-overrides`, `POST /apps/:appId/file-proposals`, `POST /stacks/:id/file-proposals` | Keep changes to `fields` the file sets until it next applies; open a pull request that writes an App's `fields` to the file or removes them from it (`mode`: `write` or `remove`); or one that writes back every field overridden in the Stack. Need a Full key. See [fastploy.yaml](fastploy-yaml.md) |
| `GET /environments/:id/export`, `POST /environments/:id/export/pull-request` | An Environment as `fastploy.yaml`, secrets as names only; or a pull request that adds that file to the default branch of `{ "repository": { "owner", "name" } }`, which needs a Full key |
| `POST /environments/:id/zeeli-vault` | Link an Environment to Zeeli Vault through the Organization's installation: to the Vault environment `vaultProjectId` and `vaultEnvironmentId` name, or else to the one named like the Environment in the Vault project `vaultProjectId` names, or the one named like the Project. Needs a Full key |
| `GET /storage-connections` | Where backups can go by name, and how much of Fastploy Backups is used |
| `GET /apps/:appId/backups`, `POST /apps/:appId/backups` | An App's backup schedules, its database's and its Volumes', and latest Backups with their restore tests; a database Backup now |
| `GET /apps/:appId/backups/:backupId` | One Backup's status, size and restore test |
| `POST /apps/:appId/backups/:backupId/restore`, `GET /apps/:appId/restores/:restoreId` | Replace a database's data with one of its Backups, after Fastploy backs up the data it replaces, and follow the Restore. Needs a Full key |
| `POST /apps/:appId/backups/:backupId/restore-new` | Restore a Backup into a database Fastploy adds for it, with an optional `name` and `environmentId`, and leave the database backed up as it is. Returns the new database's `appId`, its `name` and the `restoreId` to follow. Needs a Full key |
| `GET /apps/:appId/server-loss`, `POST /apps/:appId/server-loss/restore` | For an App whose Server was lost: what restoring it on another Server would bring back and what it cannot, the Servers that could take it, and starting that restore, on `{ "serverId" }` or else the Server with the most room. Restoring needs a Full key |
| `GET /apps/:appId/tunnel/connection` | A database's user, password and database name, for the command `fastploy db connect` runs through its tunnel |

Setting variables takes `{ "variables": { "NAME": "value", "OLD": null } }`, where `null` removes a variable. Responses list names only; no route returns a variable's value. The one credential a route returns is a database's own, from `tunnel/connection`, to a key that may deploy it.

## OpenAPI

`GET /api/v1/openapi.json` is the OpenAPI 3.1 document of every route; send your key to read it. `/api/v1/openapi` renders it in a browser, which works only where Fastploy makes the document public, since the page cannot send a key.
