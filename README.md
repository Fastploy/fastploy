<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./public/brand/fastploy-logo-wordmark-dark.svg">
  <img src="./public/brand/fastploy-logo-wordmark-light.svg" alt="Fastploy" width="235">
</picture>

A self-hosted platform for deploying applications and databases.

</div>

Fastploy is a self-hosted platform for deploying **applications** and **databases** to your own
servers. Connect servers as **Compute** and deploy from a web interface; Fastploy's control plane
operates the infrastructure on those servers: the container runtime and its upgrades, storage, the
proxy, TLS, backups, and monitoring. Run the control plane yourself, or use Fastploy Cloud, the
commercial service where we run it for you.

## Key Features

- **App deployments:** Deploy from public or private Git repositories, with automatic builds or a Dockerfile, or from any container image.
- **Database deployment:** Create MySQL, MariaDB, PostgreSQL, MongoDB, ClickHouse and Redis instances in seconds, and open any of them but ClickHouse to clients outside Fastploy over TLS, with a connection string to paste into Vercel or Netlify.
- **Multi-server Compute:** Run apps across multiple Servers with load balancing and persistent storage.
- **Domains:** Every App can get a generated domain like `web.acme.fastploy.app`, live over HTTPS as soon as it runs. Verify your own domain once, then add any subdomain and path below it to an App; a connected Cloudflare account sets the records for you.
- **Monitoring:** View live logs, track CPU, RAM and storage usage, and configure health checks.
- **Automatic HTTPS:** Every domain gets a certificate on its Compute, renewed automatically.
- **Backups:** Production databases back up daily to Fastploy Backups by default, and each backup is test-restored. Schedule Volume backups to your own S3-compatible storage.
- **Infrastructure as code:** Declare an application's services, databases, domains, Volumes, cron jobs and backups in `fastploy.yaml`. The `fastploy` CLI and its agent skill validate, plan, apply and deploy it.
- **Secrets:** Encrypted App variables, or a live link to Zeeli Vault per Organization.
- **Server security:** Fastploy hardens every Server's operating system, scans it from outside, and reports findings with a score.
- **Alerts:** Crashing or failed deployments, offline Servers, failed or missed backups, expiring certificates, full Volumes and security findings raise an Alert by email or signed webhook.
- **Teams:** Invite team members with role-based access control.

## How It Works

1. A user creates an Organization on Fastploy.
2. From **Add Server**, they run one generated command on a fresh Server: Ubuntu 24.04
   or 26.04 on amd64 or arm64 with root access, at least 2 CPUs, 4 GB memory and 30 GiB free disk.
   The Server needs no Docker. The installer checks all of it before it changes anything
   (`agent/internal/preflight`, listed in [the Agent protocol](docs/agent-protocol.md)).
3. The installed Agent opens an outbound HTTPS/WebSocket connection to Fastploy. The
   Server opens no port to the control plane.
4. Fastploy installs and updates **Fastploy OS** on each Server, the signed release of its
   Agent, its runtime on [containerd](https://containerd.io/) and its proxy, then deploys,
   scales, and backs up the customer's Apps there. The control plane issues every
   certificate itself.

Fastploy operates the runtime, supported versions, upgrades, security defaults, the proxy,
backup orchestration, and platform monitoring. Customers own their Servers and cloud
billing, Apps, configuration, domains, credentials, and backup destinations. See the
[product contract](docs/product-contract.md).

Running a control plane is covered in the
[control-plane deployment guide](deploy/README.md) and the [release workflow](docs/release-workflow.md).

## Development

Fastploy runs directly on the host for fast frontend and backend hot reload. PostgreSQL
and the Cloudflare Tunnel run in Docker. Onboarding and Compute tests use a
live VPS connected through the same one-command flow customers use.

Prerequisites:

- Node.js 26 (`.nvmrc` pins 26.15.1; `package.json` `engines` requires `>=26.15.1 <27`). Tests fail on Node 24.
- Yarn 4 through Corepack (`packageManager` pins the version). Node 26 no longer ships Corepack: install it separately, for example `brew install corepack`, then run `corepack enable`.
- Go 1.27 (`agent/go.mod`) for the Agent builds.
- Docker with the Compose plugin (`docker compose`).
- The Zeeli Vault CLI (`curl -fsSL https://vault.zeeli.dev/install.sh | sh`) and access to the `fastploy` project.

First-time setup:

```bash
yarn install
zeeli-vault login
zeeli-vault doctor --json
yarn dev:setup
# Store any name doctor reports missing with `zeeli-vault set development NAME --stdin`,
# and put the Cloudflare DNS API token in .dev/secrets/cloudflare-dns-token (mode 0600).
yarn dev:stack
```

Secrets and per-developer credentials live in Zeeli Vault (`fastploy/development`, linked by
`.zeeli-vault.json`); `.env.example` lists their names. Fixed, non-secret settings are committed
in `.env.development`. `yarn dev` and the `dev:*` commands other than `dev:setup` read the secrets
from `.env` when it exists, otherwise from Zeeli Vault (`tools/dev-env.mjs`), then fill the remaining variables
from `.env.development`; a shell value wins.

Daily startup is one command:

```bash
yarn dev:stack
```

It builds the Agent binaries, starts PostgreSQL and the Cloudflare
Tunnel, applies Prisma migrations, then starts the Agent gateway and the Fastploy server. Pressing `Ctrl+C` performs a full graceful shutdown. From another
terminal, the same shutdown is available with:

```bash
yarn dev:stop
```

Every fresh development environment uses the same development-only account:

- Email: `dev@fastploy.com`
- Password: the unique `FP_DEV_ACCOUNT_PASSWORD` that `yarn dev:setup` generates in Zeeli Vault (`zeeli-vault get development FP_DEV_ACCOUNT_PASSWORD`). Startup preserves subsequent password changes.

`yarn dev:setup` generates the missing secrets in Zeeli Vault and keeps existing ones. No Compute is seeded;
connect a test VPS from the Compute UI. Claim platform-owner access once at
`/operator/claim` using `FP_PLATFORM_BOOTSTRAP_TOKEN` from Zeeli Vault.

The stop command preserves PostgreSQL data. Use `https://dev.fastploy.com`
as the canonical development URL; test Servers reach the control plane through it. The
direct `http://127.0.0.1:3850` endpoint is for diagnostics only. See the
[development guide](docs/development-environment.md) for detailed commands.

To erase Fastploy-owned local development data and return to a clean install, run
`yarn dev:reset`, then `yarn dev:stack`. This permanently deletes local Docker app
storage, the PostgreSQL volume, and generated caches. It preserves Zeeli Vault
settings, source files, and remote Servers.

### Checks

```bash
yarn verify
yarn lefthook install   # once per clone: Biome and Oxlint before each commit
```

See [code quality checks](docs/code-quality.md); `.github/workflows/tests.yml` lists the CI jobs.

### How changes ship

Open a pull request against `main` with a Conventional Commit title. CI runs on GitHub-hosted runners and merges the owner's pull request once green. A merge releases and deploys production by itself only while the repository variable `AUTO_RELEASE` is not `false`; it is `false`, so a release is `gh workflow run build-release.yml --ref main -f mode=release`. Never push to `main` directly: the next release would ship code no CI ran on. See the [release workflow](docs/release-workflow.md).

### Test the production build locally

Run:

```bash
yarn dev:build
```

This builds and runs the entire control plane in Docker: the production web app,
the API and worker, Agent gateway, PostgreSQL, and Cloudflare
Tunnel. Docker compiles the frontend, server, and Linux Agent
binaries. A previous host Fastploy process is stopped after the images build.
The command returns once health checks pass; containers keep running in the background.

Configuration comes from `.env` or Zeeli Vault, as for the other `dev:*` commands, and from
`.env.development`; secrets stay outside the image. Existing PostgreSQL data
is reused. App logs and temporary files use the persistent `fastploy-dev_fastploy-storage`
Docker volume, separate from host development's `./storage` directory. GitHub App
secrets pass from Zeeli Vault into the container environment at startup. Trusted Git SSH
hosts come from `FP_GIT_SSH_KNOWN_HOSTS_FILE` or the host's `~/.ssh/known_hosts`.

Open your configured `PUBLIC_URL`, or use `http://127.0.0.1:3850` for local checks.
The API's port 3851 and internal gateway port 3901 stay inside the app container.
Prisma migrations run inside the container before the app starts. Production mode
does not seed the development account; a fresh database uses normal signup.
Run `yarn dev:build` again after code changes. Follow logs with `yarn dev:stack:logs`.
Stop all containers with `yarn dev:stop`, preserving volumes.

## License

Fastploy is dual licensed under the [AGPL-3](LICENSE) and the Fastploy Commercial License. For commercial licensing, contact the maintainers through [GitHub](https://github.com/Fastploy).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).
