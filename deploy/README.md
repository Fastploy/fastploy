# Fastploy control-plane deployment

Fastploy operates this stack. Customers only run the generated **Add Compute** command on their Servers.

One Ubuntu 24.04 or 26.04 VPS runs the control plane with Docker Compose: the application as two containers of one image (the API and the worker, after a one-shot migrate step) and PostgreSQL. Cloudflare Tunnel carries public HTTPS, Tailscale carries administration and deployment, and every listener binds to loopback. Nothing on the host is provider-specific: moving to another VPS is a restore from backup.

| Piece | Where |
| --- | --- |
| Control plane | The VPS, Tailscale name in the GitHub variable `DEPLOY_HOST`, tagged `tag:fastploy-prod`. Compose project `fastploy`, state in `/opt/fastploy` |
| Public traffic | Cloudflare Tunnel: `PUBLIC_URL` to `127.0.0.1:3850`. No inbound port is open |
| Configuration | Zeeli Vault, project `fastploy`, environment `production` |
| Releases | The release workflow on GitHub-hosted runners, which join the tailnet for the deployment ([release workflow](../docs/release-workflow.md)) |
| Backups | PostgreSQL's continuous WAL archive and restic on the host, encrypted, to R2 under `FP_CHECKPOINT_REMOTE`: the archive every 30 seconds at most, a backup before every deployment and every 6 hours |

## Prepare the host

From a checkout, point [provision-host.sh](../tools/provision-host.sh) at a fresh VPS whose SSH user is root or has passwordless sudo:

```sh
tools/provision-host.sh --name control-plane ubuntu@203.0.113.7
```

It runs [host-setup.sh](host-setup.sh) on the VPS as root: Docker Engine with Compose, Tailscale and cloudflared from their own package repositories, and rclone and restic from Ubuntu's; `/opt/fastploy` with mode 0700; Tailscale SSH as `tag:fastploy-prod`; the Cloudflare Tunnel unit; and a firewall that closes everything but Tailscale. Running it again is safe. Without a Tailscale auth key, it prints a login URL to open once with an account that owns `tag:fastploy-prod`; with one, run it under `zeeli-vault run production --only TAILSCALE_AUTH_KEY --`.

The firewall denies all inbound traffic except on `tailscale0` and Tailscale's UDP 41641, and turns on only once Tailscale is connected, because it closes public SSH. From then on, use `tailscale ssh root@HOST`, and keep the provider's web console, where the default user's password still works, as the last resort. The same step masks OpenSSH (cloud-init would start it even disabled) and lets it accept keys only, so no SSH daemon listens on any interface; Tailscale SSH does not need it. Docker's published ports bypass ufw; the Compose file publishes on `127.0.0.1` only. Keep it that way.

### Tailscale policy

Administrators reach every machine with Tailscale SSH in check mode. The release workflow's `ship` job runs on a GitHub-hosted runner and joins the tailnet for the job's length as an ephemeral node tagged `tag:release`; it may SSH as root to the control plane (`tag:fastploy-prod`) and the offsite host (`tag:fastploy-offsite`), and nothing else. The production host never connects to either, the drill test bed (`tag:drill`) reaches nothing, and customer Servers never join the tailnet. Merge this into the tailnet policy file, with your administrators in the group:

```json
{
  "groups": { "group:fastploy-admins": ["owner@example.com"] },
  "tagOwners": {
    "tag:fastploy-prod": ["group:fastploy-admins"],
    "tag:fastploy-offsite": ["group:fastploy-admins"],
    "tag:release": ["group:fastploy-admins"],
    "tag:drill": ["group:fastploy-admins"]
  },
  "grants": [
    { "src": ["group:fastploy-admins"], "dst": ["tag:fastploy-prod", "tag:fastploy-offsite", "tag:drill"], "ip": ["tcp:22"] },
    { "src": ["tag:release"], "dst": ["tag:fastploy-prod", "tag:fastploy-offsite"], "ip": ["tcp:22"] }
  ],
  "ssh": [
    { "action": "check", "src": ["group:fastploy-admins"], "dst": ["tag:fastploy-prod", "tag:fastploy-offsite", "tag:drill"], "users": ["root"] },
    { "action": "accept", "src": ["tag:release"], "dst": ["tag:fastploy-prod", "tag:fastploy-offsite"], "users": ["root"] }
  ]
}
```

The job joins with Tailscale's workload identity federation ([`tailscale/github-action`](https://github.com/tailscale/github-action)), so GitHub holds no Tailscale secret: the job exchanges its GitHub OIDC token for a Tailscale credential. Create the federated identity in the Tailscale admin console under **Settings > Trust credentials**: issuer GitHub (`https://token.actions.githubusercontent.com`), subject `repo:Fastploy@301894383/fastploy@1490354358:environment:production:job_workflow_ref:Fastploy/fastploy/.github/workflows/build-release.yml@refs/heads/main` (the same subject as the vault's [trust rule](#trust-rule), so only `build-release.yml`'s jobs in the `production` environment on `main` can join), the `auth_keys` write scope and the tag `tag:release` only. Store its client ID and audience in repository variables; neither is a secret:

```sh
gh variable set TS_OIDC_CLIENT_ID --body CLIENT_ID
gh variable set TS_OIDC_AUDIENCE --body AUDIENCE
```

### Tunnel routes

In the Cloudflare dashboard, give the tunnel one public hostname: `PUBLIC_URL` to `http://127.0.0.1:3850`. Do not put browser login challenges in front of it: Servers enroll and Agents connect through it. The host gets the tunnel token only from a deployment, which starts `cloudflared` once the control plane runs, so a new host never answers with an empty stack.

## Configuration in Zeeli Vault

Production configuration lives in [Zeeli Vault](https://vault.zeeli.dev), project `fastploy`, environment `production`. GitHub holds no application values, and nobody writes secret files on the VPS by hand. The release workflow's `ship` job exchanges its GitHub OIDC token for a short-lived read-only vault credential with `zeeli-vault github run`, which passes only the keys `node tools/deployment/configuration.mjs --keys` lists. The job fails if one is missing, so create unused optional keys empty:

```sh
zeeli-vault set production FP_CANARY_COMPUTE_ID --allow-empty --stdin </dev/null
zeeli-vault set production FP_SMTP_URL --stdin   # paste the value, then Ctrl-D
```

Enter values without surrounding quotes. The running control plane never reads the vault, so a vault outage only stops deployments.

### Trust rule

Create the rule in the vault under **Settings > GitHub**, and have a vault administrator approve it: repository `Fastploy/fastploy`, workflow `.github/workflows/build-release.yml`, branch `main`, GitHub environment `production`, vault project and environment `fastploy` / `production`. Store its ID in the repository variable `VAULT_RULE_ID`.

The repository's OIDC subject names the workflow file and branch as well as the environment. Set it once:

```sh
gh api --method PUT repos/Fastploy/fastploy/actions/oidc/customization/sub \
  -F use_default=false -f 'include_claim_keys[]=repo' -f 'include_claim_keys[]=context' -f 'include_claim_keys[]=job_workflow_ref'
```

The `prepare` and `ship` jobs' subject is then `repo:Fastploy@301894383/fastploy@1490354358:environment:production:job_workflow_ref:Fastploy/fastploy/.github/workflows/build-release.yml@refs/heads/main`: the owner and repository with the numeric IDs GitHub assigns them, the environment, and the workflow file on `main`. The rule matches that subject exactly, so a job of another workflow, branch or environment, or a pull request's copy of this one, gets no vault credential. Renaming the workflow file breaks the rule.

### Variables

Plain single-line values. Deployment rejects double quotes, backticks, backslashes, `$` and line breaks in them and writes them to `/opt/fastploy/runtime.env`.

| Key | Required | Value |
| --- | --- | --- |
| `PUBLIC_URL` | Yes | HTTPS origin of the application, for example `https://app.example.com` |
| `FP_PLATFORM_DOMAIN` | Yes | Zone for managed App domains, for example `apps.example.com` |
| `FP_CLOUDFLARE_ZONE_ID` | Yes | Cloudflare zone ID of the platform domain |
| `FP_EMAIL_FROM` | Yes | Sender, for example `Fastploy <noreply@example.com>` |
| `FP_ACME_EMAIL` | Yes | Certificate account contact |
| `FP_CHECKPOINT_REMOTE` | Yes | rclone remote and path of an S3-compatible bucket under which backups keep their restic repository, for example `backups:fastploy/control-plane` |
| `FP_DEAD_MAN_URL` | Yes | HTTPS ping URL of a dead-man check, such as a healthchecks.io check with a 1-minute period and a few minutes' grace. The control plane posts to it every minute it is healthy, and a failed scheduled backup posts to its `/fail` path, so a dead control plane or a failed backup pages you ([Health](#health)). The application refuses to start without it, and a release whose vault lacks it fails before it builds |
| `FP_CANARY_COMPUTE_ID` | No, empty until the platform has a Compute | UUID of an internal Compute that receives each new Fastploy OS and Agent target first ([Compute maintenance](../docs/compute-maintenance.md#the-canary-compute)) |
| `FP_ENABLE_PRIVILEGED_APPS` | No | `true` lets Apps request privileged containers |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID` | No | Platform GitHub App, see below |
| `FP_CLOUDFLARE_OAUTH_CLIENT_ID` | No | Cloudflare OAuth client that Organizations connect their Cloudflare accounts through, see below |
| `FP_BACKUPS_R2_ACCOUNT_ID`, `FP_BACKUPS_R2_BUCKET`, `FP_BACKUPS_R2_ACCESS_KEY_ID` | No | Fastploy Backups: the Cloudflare account and R2 bucket that hold every Organization's default backups, and the Access Key ID of an R2 token with Object Read & Write on that bucket only. Set all four Fastploy Backups keys or none |
### Secrets

Deployment writes secrets to mode-0600 files. Only the containers that need them mount them; backup and tunnel credentials stay root-only.

| Key | Required | Value |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Yes, stable | Password of the PostgreSQL superuser `fastploy`, which the application and backups use |
| `BETTER_AUTH_SECRET` | Yes, stable | Authentication signing secret. A leaked one is replaced with its [runbook](../docs/security-incident-response.md#2-rotate-better_auth_secret) |
| `FP_ENCRYPTION_KEY` | Yes, stable | Encryption key for stored customer credentials. It changes only through a [rotation](../docs/encryption-key-rotation.md) |
| `FP_ENCRYPTION_KEY_PREVIOUS` | No, empty except during a rotation | The encryption key a [rotation](../docs/encryption-key-rotation.md) retires, read until every stored value is re-encrypted |
| `FP_AGENT_GATEWAY_KEY` | Yes, stable | Internal Agent gateway authentication key |
| `FP_CHECKPOINT_KEY` | Yes, stable | Password of the backup repository, 32 random bytes as 64 hexadecimal characters |
| `FP_CHECKPOINT_RCLONE_CONFIG` | Yes | rclone configuration for `FP_CHECKPOINT_REMOTE`, including credentials |
| `CLOUDFLARE_TUNNEL_TOKEN` | Yes | Token of the Cloudflare Tunnel that carries the public hostnames |
| `FP_CLOUDFLARE_DNS_API_TOKEN` | Yes | Zone:Read and DNS:Edit token restricted to the platform zone |
| `FP_SMTP_URL` | Yes | Nodemailer URL: `smtps://USER:PASSWORD@smtp.example.com:465` or `smtp://…:587` for STARTTLS, reserved characters percent-encoded |
| `FP_PLATFORM_BOOTSTRAP_TOKEN` | No | Initial owner claim token. Set it empty after claiming the owner, then redeploy |
| `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_WEBHOOK_SECRET` | No | Platform GitHub App. Supply all six GitHub App values or none |
| `FP_CLOUDFLARE_OAUTH_CLIENT_SECRET` | No | Secret of the Cloudflare OAuth client |
| `FP_BACKUPS_R2_SECRET_ACCESS_KEY` | No | Secret of the Fastploy Backups R2 token. It stays in the control plane, which signs short-lived, narrow credentials for each backup job |

Generate each stable value once with at least 32 random bytes, for example `openssl rand -hex 32`. Existing data, enrolled Servers and backups depend on them. An upgrade compares all five with those production runs with and refuses a changed one before it installs anything: the four that containers read, and `FP_CHECKPOINT_KEY`, without which the backup repository cannot be opened. Two have a way to change: `BETTER_AUTH_SECRET`, once, after its [runbook](../docs/security-incident-response.md#2-rotate-better_auth_secret) leaves a marker on the host, and `FP_ENCRYPTION_KEY` during a [rotation](../docs/encryption-key-rotation.md): a new key with the running one as `FP_ENCRYPTION_KEY_PREVIOUS`, and removing that previous key once no stored value needs it. Escrow `FP_ENCRYPTION_KEY` and `FP_CHECKPOINT_KEY` offline as well, apart from each other: without them no backup restores and no stored customer credential decrypts. After changing production values, a vault administrator also writes an encrypted offline copy of the vault with `zeeli-vault backup --output fastploy-vault-DATE.age --recipient AGE_RECIPIENT`.

For R2, `FP_CHECKPOINT_RCLONE_CONFIG` uses the endpoint of the account that owns the bucket; another account's endpoint answers 403:

```ini
[backups]
type = s3
provider = Cloudflare
access_key_id = ACCESS_KEY_ID
secret_access_key = SECRET_ACCESS_KEY
endpoint = https://ACCOUNT_ID.r2.cloudflarestorage.com
no_check_bucket = true
```

The Cloudflare OAuth client is created in the account that owns the platform zone, under **Manage Account** > **OAuth clients**: authorization code grant with refresh tokens, `client_secret_basic`, redirect URL `<PUBLIC_URL>/api/integrations/cloudflare/callback`, and the scopes Zone Read, DNS Read, DNS Write, Workers R2 Storage Read, Workers R2 Storage Write and Account Settings Read, with Zone Settings Read optional. Without it the Cloudflare connection is hidden ([ADR 0014](../docs/adr/0014-cloudflare-connection.md)).

### GitHub settings

Repository variables: `DEPLOY_HOST` (the host's Tailscale name), `OFFSITE_HOST` (the [offsite host](#offsite-copy)'s Tailscale name; when it is unset, releases skip the offsite check with a notice), `VAULT_RULE_ID`, the release App's `RELEASE_APP_CLIENT_ID`, `AUTO_MERGE_AUTHOR` (the login whose green pull requests merge themselves; unset, none do), and optionally `AUTO_RELEASE`, which keeps merges from releasing while it is `false` ([Release Fastploy](../docs/release-workflow.md#release-and-deploy)). `TS_OIDC_CLIENT_ID` and `TS_OIDC_AUDIENCE` (the Tailscale federated identity, [Tailscale policy](#tailscale-policy)).

The repository itself has no secret. Anyone who may push a branch could read one from a workflow on it, so each release secret is in GitHub environments whose deployment branches are limited to `main`, and only the jobs that name the environment read it:

| Environment | Secret | Job |
| --- | --- | --- |
| `production` | `RELEASE_APP_PRIVATE_KEY` | `prepare` of the Release workflow; `ship` runs in it for its OIDC subject |
| `release` | `RELEASE_SIGNING_KEY` | `build` of the Release workflow |
| `merge` | `RELEASE_APP_PRIVATE_KEY` | `merge` of the Merge workflow |

Make one with its branch rule, then its secret:

```sh
gh api --method PUT repos/Fastploy/fastploy/environments/NAME \
  -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
gh api --method POST repos/Fastploy/fastploy/environments/NAME/deployment-branch-policies -f name=main -f type=branch
gh api --method PUT repos/Fastploy/fastploy/environments/NAME -F can_admins_bypass=false \
  -F 'deployment_branch_policy[protected_branches]=false' -F 'deployment_branch_policy[custom_branch_policies]=true'
gh secret set SECRET --repo Fastploy/fastploy --env NAME < FILE
```

The secrets' copies are `FP_RELEASE_SIGNING_KEY` and `RELEASE_APP_PRIVATE_KEY` in the vault's `escrow` environment; pipe one in with `zeeli-vault get escrow NAME | gh secret set ...`, so it is never printed. Dependabot has no secret, so no run Dependabot started holds a key.

The rest of the repository's protection, all of it needed because the code is public:

- The ruleset `main` requires a pull request and the `ready` check from GitHub Actions, and forbids deleting `main` and force pushes. The ruleset `release tags` lets no one but the release App create, move or delete a `v*` tag.
- Actions runs only actions pinned to a full commit SHA, a workflow's `GITHUB_TOKEN` reads by default and cannot approve pull requests, and every pull request from a fork waits for a maintainer's approval before its workflows run.
- Every checkout sets `persist-credentials: false`, so no later step finds a token in `.git/config` (`tools/ci-paths.test.mjs`).
- The organization requires two-factor authentication; secret scanning with push protection, Dependabot alerts and security updates, and private vulnerability reporting are on.

The release App is a GitHub App, `fastploy-release`, installed on this repository only, with these repository permissions:

| Permission | Access | Why |
| --- | --- | --- |
| Contents | Read and write | The Release workflow commits `chore(release): vX.Y.Z` to `main`, tags it and creates the GitHub release; CI's merge job merges green pull requests and updates their branches |
| Pull requests | Read and write | CI's merge job merges a green pull request and updates a branch that fell behind `main` |
| Workflows | Read and write | A pull request that changes `.github/` may only be merged by a token with this permission; the merge job asks for it only then |
| Metadata | Read | Required by GitHub |

The release commit and the merges use the App because a push or merge made with `GITHUB_TOKEN` starts no workflow, so nothing would release. The App's key reaches only the `prepare` job and the merge job, each on a fresh GitHub-hosted runner that runs no pull request's code: `prepare` runs on pushes to `main` and manual runs, and the merge job, without a checkout, as `merge.yml` is on `main`. Reads that need Checks or Actions use the job's `GITHUB_TOKEN`. The ruleset on `main` must let the App push the release commit and merge without a review, so the App is on its bypass list. No environment has required reviewers; the trust rule matches the name `production`.

## Deployment

The release workflow uploads the release to `/opt/fastploy/incoming` over Tailscale SSH and runs [deploy.sh](deploy.sh) there in a transient systemd unit, `fastploy-deploy-RUN_ID-ATTEMPT` after the workflow run, so a dropped connection does not stop it. The script:

1. Refuses to run next to another deployment or backup, on a host without an installation (unless `--initialize` or `--restore`), with `--initialize` or `--restore` on a host that has one, and when the vault's stable secrets differ from those production runs with, except for an encryption key [rotation](../docs/encryption-key-rotation.md) or a [replaced `BETTER_AUTH_SECRET`](../docs/security-incident-response.md#2-rotate-better_auth_secret).
2. Installs the Compose file, `runtime.env`, `images.env` (the release's image digests), the secret files, [backup.sh](backup.sh) and the backup units.
3. Pulls the images by digest with the deploying job's registry login, which can only read packages and which the job removes when it ends.
4. Backs up, then starts the release with `docker compose up --wait`: the one-shot `fastploy-migrate` container migrates the database and exits, and only once it succeeded do the API (`fastploy`) and the worker (`fastploy-worker`) start ([Processes](#processes-memory-and-connections)). Compose replaces every changed container before it starts any, so the old API and worker stop before the migrate step runs, and a failed migration leaves the new ones created but stopped: the control plane is down until a fixed release, or the backup the deployment took, is deployed.
5. Starts the tunnel and checks `/api/health` locally and publicly, then prints `Deployed ghcr.io/fastploy/fastploy@sha256:…`.

The control plane is down from the start of `docker compose up` until the new API answers: the old containers stop, the migrate step runs, then the API and the worker start. The host keeps:

```text
/opt/fastploy/
  compose.yml  runtime.env  images.env  backup.sh
  deploy.lock        held by a deployment or a backup
  secrets/           application secrets, UID 1001, mounted read-only
  recovery/          backup repository password and rclone configuration, root-only
  wal/               the WAL archive's rclone configuration, PostgreSQL's (UID 70) only, mounted read-only
  restic-cache/      restic's local cache
  incoming/          the release in transit; the job removes it
/etc/cloudflared/fastploy-tunnel-token
/etc/systemd/system/fastploy-backup.service  fastploy-backup.timer
```

`images.env` and the running containers are the only record of the deployed release.

To inspect it:

```sh
tailscale ssh root@HOST
cd /opt/fastploy && docker compose --project-name fastploy --file compose.yml --env-file runtime.env --env-file images.env ps
docker inspect --format '{{.Config.Image}}' fastploy-fastploy-1   # the digest the job printed
docker inspect --format '{{.State.ExitCode}} {{.State.FinishedAt}}' fastploy-fastploy-migrate-1   # 0, and when it ran
docker logs fastploy-fastploy-worker-1 --since 10m 2>&1 | jq -rR 'fromjson? | .msg'   # one JSON record per line; errors go to stderr
journalctl -u 'fastploy-deploy-*' -u fastploy-backup --since today
```

`deploy.sh` prints the host's Docker Compose version and refuses one older than 2.17, which `up --wait --wait-timeout` and the migrate step's `service_completed_successfully` need, before it changes anything.

Never run `docker compose down --volumes`, and never deploy an older release over a migrated database: the workflow deploys only the latest release. A failed deployment prints its journal in the job. Before `docker compose up`, nothing running changed: fix the cause and run the workflow again. After it, the release may have migrated the database: fix forward, or restore the backup the deployment took.

### Rolling back the two-container layout

The layout is the Compose file's, not the image's: every release from 0.45.0 runs any role `FP_ROLE` names, and runs all of them in one process when it names none. To go back to one container, revert the change to `deploy/docker-compose.yml` on `main` and release: the workflow deploys the release's own Compose file, and `docker compose up --remove-orphans` removes `fastploy-worker` and `fastploy-migrate`, so the single `fastploy` container runs the API, the worker and the migrations again. The database needs nothing: the two-container release added no migration, and the worker lock keeps a stray worker from running beside the new one. The two-container Compose file needs this release or a later one: an older image never marks its worker alive, so the worker container never turns healthy and `docker compose up --wait` fails, and an image older than 0.45.0 ignores `FP_ROLE`, so each container would run every part, with two workers.

The worker reaches Compute through the API's Agent gateway, so a restart of the API container, by a deployment or by Docker after a crash, takes the gateway away for a few seconds. The worker rides through it on its own (`src/server/compute/compute-gateway.utils.ts`):

- A call to a Server's Agent that cannot reach the gateway fails as against a Server that is offline (`ServerOfflineException`); the worker's loops call again on their next pass, every few seconds.
- Every 15 seconds the heartbeat asks the gateway and records since when it has not answered (`WorkerHeartbeat.gatewayUnreachableSince`, null while it does). The operator console's Health page shows it. After two minutes `/api/health` reports `gateway`, the worker container turns unhealthy, and the dead-man check stops getting pings; after ten minutes of it the worker exits, and Compose starts a fresh one.

## Health

`/api/health` reads the database, never the worker's memory, so it holds however the API and the worker are split. It answers `{"status":"ok"}` only while the database answers, the active worker wrote its heartbeat (the `WorkerHeartbeat` row, every 15 seconds) within the last minute with no cron job stuck past its time limit, and it has not been without the API's Agent gateway for two minutes (`gatewayUnreachableSince`). Otherwise it answers 503 with short codes in `problems` (`database`, `heartbeat`, `jobs`, `gateway`); the worker's logs name the job. Each healthy minute the worker posts to `FP_DEAD_MAN_URL`, so the dead-man check pages you when it hangs or stops. It posts to the `/fail` path instead, which pages at once, while the WAL archive fails, while the host's disk is over 90% full, and once `PUBLIC_URL/api/health` has not answered from Fastploy (with its `X-Request-Id`, not a Cloudflare error page) for three minutes in a row, because every other check runs inside the host and passes while Cloudflare or the tunnel is down. After 10 minutes without a healthy minute the process exits, and Compose's `restart: unless-stopped` starts a fresh one.

Only one worker runs at a time: the one that holds the PostgreSQL advisory lock `pg_try_advisory_lock(hashtext('fastploy'), hashtext('worker'))`. Another started beside it waits and tries again every 5 seconds. A worker that loses the lock's connection stops: the `fastploy-worker` container (`FP_ROLE=worker`) exits and Compose restarts it; a process that runs everything (`FP_ROLE=all`, development) stops its jobs, waits up to a minute for those under way, and tries again. The `fastploy-worker` container is healthy while the worker hears from PostgreSQL, as the active worker or as a standby: it touches `/tmp/fastploy-worker-alive` after each heartbeat and each standby turn, and the health check wants it under a minute old. Work that runs longer holds a lock of its own (`fastploy:volume-move:<id>`, `fastploy:stack-deployment:<id>`, `fastploy:stack-lifecycle:<id>`), so a worker that starts recovering leaves it alone. Five failed starts in a row end the process. The API and the worker reach each other only through PostgreSQL: `LISTEN`/`NOTIFY` on the `fastploy_*` channels, advisory locks and leases, each on connections of their own, named in `pg_stat_activity` as `fastploy-listen`, `fastploy-notify`, `fastploy-lock` and `fastploy-lease`. Work that calls an Agent or Cloudflare holds a lease (the `Lease` table: a key, a holder and an expiry), never a transaction: an App's changes, a change to a Compute's Servers, a Cloudflare token refresh. A lease lasts 30 seconds and its holder renews it every 10; one whose process died is taken over once it expires. `SELECT * FROM "Lease"` shows who holds what.

### Processes, memory and connections

One image runs as three containers, each with `FP_ROLE` and the rest of the configuration in common (`deploy/docker-compose.yml`):

| Container | `FP_ROLE` | Runs | Memory limit | Prisma pool (`DATABASE_CONNECTION_LIMIT`) |
| --- | --- | --- | --- | --- |
| `fastploy-migrate` | `migrate` | Once per deployment, before the others: `prisma migrate deploy`, then the data SQL cannot migrate; exits | 768 MiB | 2 |
| `fastploy` | `api` | The dashboard, the REST API, Socket.IO, the database tunnel and the Agent gateway (a child process) | 2 GiB | 10 |
| `fastploy-worker` | `worker` | Schedules, reconcilers, Compute watches, rollouts, Stack deployments, recovery | 1.5 GiB | 10, one copy |

The worker reaches Compute through the API's Agent gateway, whose internal listener the API container opens on the Compose network as `fastploy-agent-gateway:3901`; it is never published, and it answers only requests that carry `FP_AGENT_GATEWAY_KEY`. Both mount the storage volume, where deployment and App logs live, and `fastploy-tmp`, where one writes files the other serves or cleans up. Every log line is one JSON record (`FP_LOG_FORMAT=json`): `time`, `level`, `role`, `msg`, and `requestId`, `organizationId`, `computeId` and `job` where the line belongs to one; each response carries its `X-Request-Id`. The Agent gateway's own lines come through the API's log.

**Memory**, on the 8 GB host. Measured with the e2e suite running against the API and the worker as two processes: the API peaked at 714 MB resident and the worker at 349 MB, with no Agent connected. The limits leave the API room for the gateway and bursts of server rendering, and the worker for the watches and log streams of many Computes. Node sizes its heap from the container's limit. The migrate step runs alone: Compose stops the old containers before it and starts the new ones after it.

| Holder | Budget |
| --- | --- |
| `fastploy` (API) | 2 GiB, limited |
| `fastploy-worker` | 1.5 GiB, limited |
| `fastploy-migrate` | 0.75 GiB, limited, only during a deployment |
| PostgreSQL | about 1.5 GiB at 150 connections: 128 MB shared buffers and about 10 MB per connection; never limited, so it is never killed |
| Docker, cloudflared, Tailscale, the host | about 0.5 GiB |
| A backup: restic and `pg_dump` | about 0.5 GiB, every 6 hours and before each deployment |
| Page cache | the rest, about 1.4 GiB |

**PostgreSQL connections.** `deploy/docker-compose.yml` sets `max_connections=200`. Each process holds its own connections; the API's container runs one, the worker's one:

| Holder | Per process | `fastploy` (API) | `fastploy-worker` |
| --- | --- | --- | --- |
| Prisma's pool (`connection_limit`, from `DATABASE_CONNECTION_LIMIT`; `src/server/adapters/db.client.ts`) | 10 | 10 | 10 |
| Short advisory locks: a build start's, a registry turn's (`MAX_LOCK_CONNECTIONS`, `src/server/utils/pg-lock.utils.ts`), each with at most one nested inside it | 10, up to 20 | up to 20 | up to 20 |
| Leases: an App's, a change to a Compute's Servers, a Cloudflare token refresh (`LEASE_CONNECTIONS`, `src/server/utils/lease.utils.ts`) | 2 | 2 | 2 |
| `LISTEN` (`fastploy-listen`) and `NOTIFY` (`fastploy-notify`), each closed after a minute unused | 2 | 2 | 2 |
| Long advisory locks: a Volume move (two), a restore step, a running Stack deployment or operation | one each | about 2 | about 10 |
| The worker lock | | | 1 |
| **Total** | | **about 36** | **about 45** |

With the host backup's `pg_dump` and an operator's `psql` (about 30) and PostgreSQL's 3 reserved superuser connections, that is at most about 114 of 200. The migrate step holds 3 (Prisma's CLI and a pool of 2) and runs alone. ADR 0028's formula, which counts what is always open, gives 10 (the API's pool) + 10 (the worker's) + 2 `LISTEN` + 1 worker lock = 23, plus a connection per running restore. A lock that waits 60 seconds for one of its process's lock connections, or 30 minutes for another holder (`lock_timeout`), fails instead of holding a connection for good; a query waits 30 seconds for a free Prisma connection.

## Backups

[backup.sh](backup.sh) backs up the database (`pg_dump` while the control plane runs, leaving out the rows of usage history, so charts start over after a restore of the dump, and a `pg_basebackup` with every row) and the application's storage volume with restic, to a repository under `FP_CHECKPOINT_REMOTE/restic`, encrypted with `FP_CHECKPOINT_KEY`. restic talks to the bucket over S3 itself, with the endpoint and keys of that rclone remote. Every deployment backs up first. `fastploy-backup.timer` runs `backup.sh scheduled` every 6 hours (04:00, 10:00, 16:00 and 22:00 UTC): a backup, then retention (the last 10, one a day for 14 days, one a week for 8 weeks), `restic check --read-data-subset=5%`, which also reads a random 5% of the stored data, a test restore of the newest backup into a scratch PostgreSQL that must hold the migrations, and Organizations once production has any, a test restore of its base backup and the WAL archive to their end ([WAL archive](#wal-archive)), deletion of archived WAL older than 8 days, and `docker image prune --all`. A run missed while the host was off runs when it starts. A failure shows as a failed `fastploy-backup.service` and posts to the `/fail` path of `FP_DEAD_MAN_URL`.

List them on the host with `/opt/fastploy/backup.sh snapshots`.

### WAL archive

PostgreSQL archives its write-ahead log continuously: each finished 16 MiB segment, and at least every 30 seconds while anything commits (`archive_timeout`), compressed with zstd and encrypted by an rclone crypt remote with `FP_CHECKPOINT_KEY`, to `FP_CHECKPOINT_REMOTE/wal/<cluster>/`. The image's `fastploy-wal` runs it (`archive_command` and `restore_command`), with the configuration `backup.sh wal-config` writes to `/opt/fastploy/wal` at every deployment. Each backup also takes a base backup (`pg_basebackup`, in the same restic snapshot as the dump), which the archive replays from. So a lost host loses at most about the last 30 seconds of commits, and the database restores to any moment of the last 7 days: `backup.sh scheduled` deletes archived segments older than 8 days. A failing archive shows in `pg_stat_archiver` and posts to `FP_DEAD_MAN_URL/fail` within a minute, and PostgreSQL keeps the segments it could not archive in its volume until it can. The scheduled run checks the archive too: it restores the newest base backup and the archive to their end into a scratch PostgreSQL, which must reach a commit under two minutes old.

### Restore to an earlier point

When a bad migration, an operator's mistake or a bug destroyed data, restore the database in place to the moment before it. Every Agent keeps running what it holds; the control plane holds each Compute until it adopted what its Servers did since that moment:

```sh
tailscale ssh root@HOST
cd /opt/fastploy
compose() { docker compose --project-name fastploy --file compose.yml --env-file runtime.env --env-file images.env "$@"; }
compose stop fastploy fastploy-worker postgres
flock deploy.lock ./backup.sh restore '2026-12-08 03:00 UTC'
compose up --detach --wait
```

`backup.sh restore TIME` takes the newest backup at or before TIME, restores its base backup and the data volume, replays the archive to TIME, and prints the last commit it restored. The data directory it replaces stays in the volume as `19/docker.before-restore-<time>`; delete it once the restore is good. Without TIME it replays the archive to its end, as `deploy.sh --restore` does on a new host.

The control plane's migrate step sees that the database was restored (its cluster's timeline changed) and holds every Compute: no workloads, network or volume documents go out, a Server's lease renewal answers with no epochs, and no Cron Job is placed. Each Server's next heartbeat (every 15 seconds) reports its ownership epochs and the generation of the workloads document it runs; the control plane adopts both, so a Cron Job moved in the lost time stays with its new Server and its old copy stays fenced. Each Server also lists its Volumes' images again, and a Volume that moved to another Server in the lost time stays there with its newest data; its Apps restart once. Once every Server of a Compute reported, the worker releases the Compute and its documents go out again with a generation above the Servers'. An Agent refuses a workloads document older than the one it runs, so a release never rolls a Server back. A Server that will not come back keeps its Compute held, and the worker logs `[Restore] Compute … stays held until these Servers report since the restore`: remove that Server from the Compute. Volume images the restored database does not know are quarantined after the release, never deleted ([agent protocol](../docs/agent-protocol.md), "Volumes").

### PostgreSQL major versions

The control plane's PostgreSQL image (`infra/postgres`) names its major version in `PG_MAJOR`, and its data directory is `/var/lib/postgresql/<major>/docker` in the `postgres-data` volume. A release whose image is a newer major than the running data directory moves the database during `deploy.sh`, after the usual backup:

1. The API and the worker stop, so nothing writes, and the script counts the rows of every table.
2. `pg_dump` of the running PostgreSQL, every row, usage history included, to `/opt/fastploy/postgres-upgrade`.
3. The old PostgreSQL stops, a temporary one of the new image with no network makes a new cluster in the new major's directory beside the old one, and `pg_restore` loads the dump in one transaction.
4. The new cluster is recorded as the database's own (`control_plane_database`), since the dump names the old one and the next start would otherwise read the move as a restore and hold every Compute. Every table's row count must match. The new images start, the WAL archive starts a new cluster's folder in the bucket, and a backup runs at once, so the point-in-time restore has a base backup of the new major.

A failure at any step, or a stop of the deployment (`INT`, `TERM`, `HUP`), removes the new directory, puts back the running release's `compose.yml`, `runtime.env`, `images.env` and `backup.sh`, and starts the old containers on the old directory, as they were: the release fails, production keeps running on the old major, and its backups and restores work as before. A move cut short with no chance to roll back, as by a reboot, leaves its work directory `/opt/fastploy/postgres-upgrade`: the next deployment starts the old containers on the old directory first, then moves again. The disk needs free space of about three times the database (twice in the volume's filesystem and twice in `/opt/fastploy`'s when they differ).

The old data directory stays in the volume after a successful move, for a rollback: deploy the release before it, after pointing `PGDATA` back if the compose file changed, and the old major starts on its own data as of the moment of the move. Delete `/var/lib/docker/volumes/fastploy_postgres-data/_data/<old major>` once the new one runs well; the deployment prints the path.

Base backups start only on their own major. Each backup is tagged `postgres-<major>`; `backup.sh restore` refuses one of another major, and older backups restore through their dump instead: restore it with `pg_restore` into an empty database of the running image, as the scheduled test restore does. Their WAL stays in the archive under the old cluster's folder until it is 8 days old.

### Offsite copy

The host's R2 key can delete objects, so a compromised host could delete every backup with it. [offsite-copy.sh](offsite-copy.sh) keeps a second copy on a separate machine, the offsite host (`tag:fastploy-offsite`, its Tailscale name in the repository variable `OFFSITE_HOST`), which the production host cannot reach: only administrators and `tag:release` may connect to it. `fastploy-offsite-copy.timer` pulls the repository an hour after each scheduled backup with its own R2 token, which can only read the backup bucket. restic never changes a stored object, so the copy refuses a changed one, and it stops after 40 deletions: a repository wiped or rewritten in R2 leaves the copy as it was and fails `fastploy-offsite-copy.service`. Objects that retention removes in R2 move to `/srv/fastploy-offsite/removed/` and stay for 30 days. Every release reads `/srv/fastploy-offsite/copied-at` on the offsite host over Tailscale SSH, and warns in the job when the copy is more than 12 hours old or cannot be read.

Set it up once, as root on the offsite host (`OFFSITE` below, its Tailscale name), an Ubuntu machine with Tailscale SSH as `tag:fastploy-offsite`, with an R2 API token that has Object Read only on the backup bucket:

```sh
tailscale ssh root@OFFSITE 'cat >/root/offsite-copy.sh' <deploy/offsite-copy.sh
tailscale ssh root@OFFSITE 'bash /root/offsite-copy.sh install source:BUCKET/PATH/restic' <offsite-rclone.conf
gh variable set OFFSITE_HOST --body OFFSITE
```

`offsite-rclone.conf` holds one rclone remote named `source`: `type = s3`, `provider = Cloudflare`, `endpoint = https://ACCOUNT_ID.r2.cloudflarestorage.com` and the token's `access_key_id` and `secret_access_key`. Delete the local file afterwards. To restore from the copy when R2 has lost the backups, point restic at it on the offsite host (`restic --repo /srv/fastploy-offsite/restic snapshots` with `FP_CHECKPOINT_KEY`), or copy it back into a bucket and restore as in [Move to another host](#move-to-another-host).

The copy holds the restic repository, base backups included, but not the WAL archive: restored from the copy, the database comes back to its newest base backup.

This covers the control plane only. Customer database backups go to Fastploy Backups, a separate R2 bucket (`FP_BACKUPS_R2_*`, [ADR 0019](../docs/adr/0019-fastploy-backups.md)), or to the customer's own storage; customer workloads and Volumes live on customer Compute.

## Move to another host

Also the way back from a lost host. The configuration stays in the vault unchanged.

1. Provision the new host under a new Tailscale name: `tools/provision-host.sh --name NEW_HOST ubuntu@NEW_IP`.
2. If the old host still runs, stop it after a last backup, so two control planes never act on the same customer Compute:

   ```sh
   tailscale ssh root@OLD_HOST 'flock /opt/fastploy/deploy.lock /opt/fastploy/backup.sh &&
     systemctl disable --now cloudflared fastploy-backup.timer &&
     docker compose --project-name fastploy --file /opt/fastploy/compose.yml --env-file /opt/fastploy/runtime.env --env-file /opt/fastploy/images.env stop'
   ```

   A lost host must never start again.
3. `gh variable set DEPLOY_HOST --body NEW_HOST`, then run the **Release** workflow with `restore`: `gh workflow run build-release.yml --ref main -f mode=restore`. The new host restores the newest backup and replays the WAL archive to its end, starts the latest release, and takes over the tunnel. Cloudflare sends traffic to whichever host runs it, so DNS does not change.

A brand-new installation runs the workflow with `-f mode=initialize` instead.

## Renewals

The **Nightly** workflow's `renewals` job ([renewal-report.mjs](../tools/renewal-report.mjs)) checks, over RDAP and TLS, when the domains and certificates listed in `nightly.yml` expire. It keeps the issue "Renewals due" open while one of them is 30 days or less away, or could not be checked, and comments on it again at 14 and 7 days. Payments need account logins, so check the accounts that carry the host, the zones, the tunnel, the backup buckets and the dead-man check by hand each month, and replace a payment card on every account before it expires.

## Network

The Compose file also sets values that are not in the vault:

| Key | Value |
| --- | --- |
| `FP_AGENT_GATEWAY_TRUSTED_PROXIES` | The proxies besides Cloudflare's published ranges whose `CF-Connecting-IP` the Agent gateway takes: CIDRs, and `default-gateway`, the container's default route's gateway. cloudflared reaches the gateway through the published port, so its connections arrive from that gateway; Compose sets `default-gateway,127.0.0.1/32`. A header from any other address is ignored, and the gateway logs a warning once when it sees one before any trusted connection |

Customer Servers need outbound HTTPS and mesh peer connectivity. The Agents' and the runtime's own ports stay private to the mesh; Servers that serve App domains need public TCP 80/443. See [Compute infrastructure firewall](../docs/compute-firewall.md).
