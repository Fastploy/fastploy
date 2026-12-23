# Development environment

Fastploy development uses two layers on the developer machine plus a remote test Server:

- The Fastploy server and Agent gateway run on the host with hot reload.
- Docker Compose runs PostgreSQL 19 and the Cloudflare Tunnel for `https://dev.fastploy.com`.
- A live VPS (or any other fresh VM, such as a Proxmox VM) acts as customer Compute. It is connected with the same one-command onboarding flow customers use, which installs the Agent, and the Agent the Server bundle: containerd, runc, `fastploy-proxy`, `fastploy-init` and the volume filesystem.

## Requirements

- Node.js 26 is required: `.nvmrc` pins 26.13.1 and `package.json` `engines` requires `>=26.13.1 <27`. Tests fail on Node 24. CI uses 26.13.1. Version managers that read `.nvmrc`, such as `fnm use` or `nvm use`, pick it up.
- Yarn 4 through Corepack: `packageManager` in `package.json` pins `yarn@4.18.0`. Node 26 no longer ships Corepack, so install it separately (for example `brew install corepack`; CI uses Corepack 0.36.0), then run `corepack enable`.
- Go 1.27 (`agent/go.mod` pins 1.27.4); `dev:stack` builds the Agent on the host.
- Docker with the Compose plugin (`docker compose`). Integration tests also use Docker.
- For the full stack, the development secrets: either a `.env` file copied from `.env.example` ([First run](#first-run)), or the Zeeli Vault CLI (`curl -fsSL https://vault.zeeli.dev/install.sh | sh`) with access to the project's vault. [Without Compute](#without-compute) needs neither.

### Docker on macOS

[OrbStack](https://orbstack.dev) with Rosetta, which runs the AMD64 images of the visual tests and the image builds, works well; Docker Desktop and Colima work the same way. Give Docker about 10 CPUs and 20 GB of memory for the full test suite.

- Testcontainers finds OrbStack's Docker through `/var/run/docker.sock`, which OrbStack links to its own socket when it may use admin privileges (Settings → System). Otherwise point `DOCKER_HOST` at `unix://$HOME/.orbstack/run/docker.sock` and set `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock`, the socket's path inside OrbStack's VM, which Testcontainers' Ryuk container mounts.
- Leave OrbStack's built-in cluster off: none of Fastploy uses it. Turning it on or off, like most changes to OrbStack's settings, restarts OrbStack's Docker engine, which stops every container at once. A test run then fails: its PostgreSQL servers refuse connections.
- On 2026-12-01 the restart that turned OrbStack's built-in cluster on also left it forwarding no published port to its container: `localhost:<port>` took each connection and never answered, so every test run's PostgreSQL setup failed with Prisma's P1001, which the setup now reports as broken port forwarding. `orb restart` fixed it.

The full stack needs a Cloudflare zone you control for the platform domain, with a DNS API token file (below), and a Cloudflare Tunnel for the public URL. Work on the UI and the API needs none of it: see [Without Compute](#without-compute).

## Without Compute

For UI and API work, `yarn dev:local` runs Fastploy with only Node.js, Yarn and Docker: no Zeeli Vault, Go, Cloudflare or test Server.

```bash
yarn install
yarn dev:local
```

It starts the local PostgreSQL alone, generates the Prisma client, applies the migrations, and starts the server with hot reload on `http://localhost:3851`. Sign in as `dev@fastploy.com` with `FP_DEV_ACCOUNT_PASSWORD` from `.dev/local.env`; claim platform ownership at `/operator/claim` with `FP_PLATFORM_BOOTSTRAP_TOKEN` from the same file. Stop it with Ctrl+C, which also stops PostgreSQL.

- **Secrets.** The first run generates the secrets `dev:setup` would store in the vault into `.dev/local.env`, mode 0600, and later runs keep them, so the local database stays readable. `.dev/` is ignored by Git. Delete the file together with the database (`docker compose down --volumes`) to start over.
- **Defaults.** `PUBLIC_URL` defaults to `http://localhost:3851` (or the `PORT` you set) and the Agent gateway is off (`FP_START_AGENT_GATEWAY=false`); exported values win. The rest comes from `.env.development`.
- **What is unavailable.** Without `FP_PLATFORM_DOMAIN`, generated domains, certificates and DNS records are unavailable, and the server says so at startup instead of refusing to start. A platform domain you do set is checked as in production. With the Agent gateway off, no Server can connect, so adding Compute, deployments, logs and terminals need the full stack below. Email stays off without `FP_SMTP_URL`, and Zeeli Vault Environments without a local Vault at `FP_ZEELI_VAULT_URL`.

Production stays strict: it refuses to start without every required setting ([deployment guide](../deploy/README.md#variables)).

## First run

The development secrets come from one of two places. The `dev:*` commands (and `yarn dev`) read them through `tools/dev-env.mjs`: from `.env` at the repository root when it exists, otherwise from Zeeli Vault through `zeeli-vault run`.

### With a `.env` file

```bash
yarn install
cp .env.example .env
yarn dev:setup
# Fill in the platform domain, the Cloudflare values and anything else you use (see the comments in .env),
# and put the Cloudflare DNS API token in .dev/secrets/cloudflare-dns-token (mode 0600).
yarn dev:stack
```

`yarn dev:setup` writes the secrets Fastploy creates itself into `.env` and sets the file's mode to 0600. Git ignores `.env`. Leave a value empty for an optional setting you do not use, such as `FP_SMTP_URL`. A value exported in the shell wins over `.env`.

### With Zeeli Vault

```bash
yarn install
zeeli-vault login
zeeli-vault doctor --json
yarn dev:setup
# Store any name doctor reports missing with `zeeli-vault set development NAME --stdin`,
# and put the Cloudflare DNS API token in .dev/secrets/cloudflare-dns-token (mode 0600).
yarn dev:stack
```

A team that shares a vault environment usually finds every value already stored, and `yarn dev:setup` reports that it has nothing to generate. A fresh vault needs `CLOUDFLARE_TUNNEL_TOKEN`, `FP_PLATFORM_DOMAIN`, `FP_CLOUDFLARE_ZONE_ID` and the other names in `.env.example` stored by hand. `.zeeli-vault.json` links the checkout to its vault project.

Development configuration has two sources:

- Fixed, non-secret settings (the loopback-only PostgreSQL container and its connection URL, binary directories, the development hostnames, and the development account email) are committed in `.env.development`.
- Secrets and per-developer credentials live in `.env` or in Zeeli Vault, in the `development` environment `.zeeli-vault.json` links. `.env.example` lists their names; `zeeli-vault init` reads it as the list of requirements.

`yarn dev` and the `dev:stack`, `dev:infra`, `dev:migrate`, `dev:stack:logs`, `dev:stop`, `dev:reset` and `dev:build` commands start with those secrets in their environment. The commands then load `.env.development` only for variables that are still unset, so a secret or a value exported in the shell overrides the committed default. Prisma commands need no secrets: they read `DATABASE_URL` from `.env.development` through `prisma.config.ts`. Settings in neither file, such as `PORT` or the Agent gateway addresses, use the application defaults; to try an optional setting such as `FP_ENABLE_PRIVILEGED_APPS`, export it in the shell or add it to `.env` or the vault. With Zeeli Vault, check readiness with `zeeli-vault doctor --json`, list names with `zeeli-vault list`, and change a value with `zeeli-vault set development NAME --stdin`. Every name in `.env.example` is a vault requirement, so store an optional one you do not use with an intentionally empty value: `zeeli-vault set development NAME --stdin --allow-empty </dev/null`. Restart the stack after changing a value. Starting a command needs the vault to be reachable; a running stack keeps its values during an outage.

The Cloudflare DNS API token stays a mode-0600 file because the server reads it only from `FP_CLOUDFLARE_DNS_API_TOKEN_FILE` and checks its permissions, as in production.

Email delivery is optional in development. Set `FP_SMTP_URL` to a Nodemailer SMTP connection URL such as `smtp://user:pass@smtp.example.com:587` or `smtps://user:pass@smtp.example.com:465`, and `FP_EMAIL_FROM` to the sender. Without `FP_SMTP_URL`, email delivery is off.

Every email Fastploy sends is a React Email template in `src/server/emails/`, one file each, sharing the look of `email-layout.tsx`; `render-email.ts` renders the HTML and, from the same template, the plain-text part. `yarn emails:preview` renders each template with its `PreviewProps` into `out/email-preview/`; open `index.html` there to see every email beside its subject and plain text. The logo is `public/brand/fastploy-mark-email.png`, a PNG because email clients do not show SVG, served from `PUBLIC_URL`.

`dev:setup` generates the secrets Fastploy creates itself (`BETTER_AUTH_SECRET`, `FP_ENCRYPTION_KEY`, `FP_AGENT_GATEWAY_KEY`, `FP_DEV_ACCOUNT_PASSWORD`, and `FP_PLATFORM_BOOTSTRAP_TOKEN`) when `.env` or the vault does not hold them yet. It lists names only, never reads a value, and prints the names it stored. `--rotate-platform-bootstrap-token` replaces the bootstrap token. The development-only account it configures is:

- Email: `dev@fastploy.com`
- Password: the unique `FP_DEV_ACCOUNT_PASSWORD` generated by `yarn dev:setup`, in `.env` or read with `zeeli-vault get development FP_DEV_ACCOUNT_PASSWORD`. Startup preserves subsequent password changes.

The development account is limited to non-production seeding. `dev:stack` builds the Go Agent binaries, starts infrastructure, applies Prisma migrations, and starts Fastploy. Compute needs the platform domain settings (`FP_PLATFORM_DOMAIN`, `FP_CLOUDFLARE_ZONE_ID`, and the token file); without `FP_PLATFORM_DOMAIN` a development server starts with those features unavailable, and an incomplete platform domain stops it.

`dev:build` runs the production build, which requires a dead-man check (`FP_DEAD_MAN_URL`). Unless you set one, the build pings an empty `data:` URL, so it pages nobody.

Open `https://dev.fastploy.com`, sign in with the development account, then open `/operator/claim` and submit `FP_PLATFORM_BOOTSTRAP_TOKEN` from `.env` or Zeeli Vault once.

## Development URL and tunnel

`PUBLIC_URL` in `.env.development` is `https://dev.fastploy.com`, served by the Cloudflare Tunnel whose token is `CLOUDFLARE_TUNNEL_TOKEN`. The tunnel's public hostname is configured in the Cloudflare dashboard, not in this repository. Its origin is the hostname `vscode-container`, which the `cloudflared` service resolves to the developer machine (and, under `dev:build`, to the app container), on the Agent gateway's port 3850. Only the gateway serves the Agent tunnel (`/api/agent/connect`); it proxies every other request to the Fastploy server on port 3851.

`PUBLIC_URL` must be the origin the browser uses, here the tunnel hostname. The API refuses every change made with the session cookie whose `Origin` is not that origin (403), and Socket.IO refuses such a handshake, so the app opened on another address, such as `http://localhost:3850`, cannot change anything.

When engineers share a vault environment, they share its tunnel token. A second machine running the stack with it joins the same tunnel as another connector, and Cloudflare spreads `dev.fastploy.com` requests across both machines. Run one stack per tunnel at a time.

### Your own tunnel and hostname

To run the stack beside other engineers, use a tunnel of your own:

1. Create a Cloudflare Tunnel with a public hostname such as `ana.dev.example.com` to `http://vscode-container:3850`, and copy its token.
2. Put your values in `.env.development.local` at the repository root, mode 0600. Git ignores it:

   ```bash
   PUBLIC_URL=https://ana.dev.example.com
   CLOUDFLARE_TUNNEL_TOKEN=your-tunnel-token
   ```

3. Run `yarn dev:stack` as usual.

The `dev:*` commands that run `tools/dev-stack.mjs` (`dev:stack`, `dev:local`, `dev:infra`, `dev:build`, `dev:migrate`, `dev:stop`) apply this file over `.env`, the vault and `.env.development`, so it wins even for a name the shared vault holds, such as `CLOUDFLARE_TUNNEL_TOKEN`; under Zeeli Vault a shell export does not, because `zeeli-vault run` injects the vault's value over it. `yarn dev` alone does not read the file. Test Servers then enroll through your hostname.

## Test Server

Use a fresh Ubuntu 24.04 or 26.04 Server on amd64 or arm64 with root access, at least 2 CPUs, 4 GB memory and 40 GiB free disk, and no Docker needed: what the installer's preflight checks ([Agent protocol](agent-protocol.md)). Choose **Add Server** on a Compute and run the command it shows on the Server (`curl -fsSL https://agents.<platform domain>/install.sh | sudo sh`), then paste the setup code when the script asks for it. The command uses the public Cloudflare URL exactly as a customer Server would, so the Server needs only outbound HTTPS. For a Compute of several Servers, they also need to reach each other on the ports the Add Server dialog lists.

The installer checks the Server first (`fastploy-agent preflight`) and changes nothing on one that fails. Run on a Server that already enrolled, it repairs that installation instead of installing a second one; a Server whose identity the control plane refuses (revoked or removed) must be uninstalled first. To take a Server back to clean, run:

```bash
sudo fastploy-agent uninstall               # keeps the volume filesystem and its data
sudo fastploy-agent uninstall --erase-data  # erases it and everything else Fastploy left
```

It undoes each install step in reverse and needs no control plane. [Agent protocol](agent-protocol.md#enrollment-and-signed-requests) describes the steps and what `--erase-data` removes.

## Daily workflow

```bash
yarn dev:stack
yarn dev:stop
```

Stop with Ctrl+C or `yarn dev:stop`. Both stop the host server and Docker services while preserving data. Remote test Servers keep running and reconnect when the stack starts again.

### Hot reload and restarts

Vite, which runs inside the API server, hot-reloads pages and components (`src/web`) without restarting the process. `tsx watch` restarts the whole server (API, Agent gateway, cron jobs, Socket.IO) when a file `src/main.ts` loads outside the excluded paths changes: mainly `src/main.ts`, `src/api/**`, `src/worker/**`, `src/server/config/**`, and `src/server/adapters/db.client.ts`. The exclusions live in the `dev:watch` script.

The dev server runs every part in one process (`FP_ROLE=all`, the default). `FP_ROLE=api` serves only the dashboard, the API and the Agent gateway, `FP_ROLE=worker` runs only the background work (`src/worker/main.ts`), and `FP_ROLE=migrate` updates the database and exits. Production runs the last three as containers of one image (`deploy/docker-compose.yml`). `FP_LOG_FORMAT=json`, which production sets, writes every log line as one JSON record with the request, Organization and Compute it belongs to where known (`src/server/utils/log-context.utils.ts`).

Cron jobs and the Socket.IO terminal keep running the code they started with. After changing a service that a background job or the terminal uses, restart with `touch src/main.ts`. Singletons that must survive hot reloads keep only their state on `globalThis`, not the instance, so edited methods take effect (see `stack-lifecycle.service.ts`).

Tailwind scans only `src/` for class names (`source("../")` in `src/web/globals.css`); scanning the repository root added ~850 ms to every hot reload.

Useful focused commands:

```bash
yarn dev:infra        # PostgreSQL and the tunnel only
yarn dev:migrate      # apply pending migrations to the local database
yarn dev              # the Fastploy server only, with hot reload; needs dev:infra and built Agent binaries
yarn dev:stack:logs   # follow the Docker services' logs
```

`yarn dev` starts the Agent gateway from `.fastploy/agent/bin` and serves the Agent binaries from there. `dev:stack` builds them, and so does `yarn agent:build`.

### Database

The local database is PostgreSQL 19 in Docker at `127.0.0.1:55432` (`DATABASE_URL` in `.env.development`). `dev:stack` and `dev:migrate` run `prisma migrate deploy` against it, which applies the migrations in `prisma/migrations` that it has not applied yet. To change the schema, edit `prisma/schema.prisma` and, with `yarn dev:infra` running, create a migration with `yarn prisma migrate dev --name <what_changed>`; existing migrations use descriptive names, while `yarn prisma-migrate` uses the generic name `migration`. Then update the matching Zod model in `src/shared/model/prisma.model.ts`. The integration tests apply every migration to their own database, so a schema change needs its migration before those tests pass.

A database volume made by an older PostgreSQL major does not start on the new image, which refuses to set up its own directory beside the old one: run `yarn dev:reset` once after a major version change, or carry the data over as production does ([deploy/README.md](../deploy/README.md), "PostgreSQL major versions").

## Production build in Docker

For a compiled production build with the entire control plane in Docker, run
`yarn dev:build`. It builds the web app and Linux gateway/artifacts in Docker, stops
the previous host app, then starts Fastploy, PostgreSQL, and
Cloudflare Tunnel. It waits for health checks and leaves containers running in the
background. It reuses the database and keeps app storage in the
`fastploy-dev_fastploy-storage` volume. It does not seed a development account.
Follow logs with `yarn dev:stack:logs` and stop containers with `yarn dev:stop`.
Re-run `yarn dev:build` after source changes.

Before starting the app, `dev:build` copies the file named by `FP_GIT_SSH_KNOWN_HOSTS_FILE`
(or the host's `~/.ssh/known_hosts`) into a Docker-managed
configuration volume. The app mounts it read-only. No repository bind mount is
needed, including when the checkout is on an external macOS drive. Fastploy always
trusts the published host keys of GitHub, GitLab.com and Bitbucket
(`src/server/apps/known-git-hosts.ts`); the file adds other hosts. If no default
file exists, only those three are trusted; SSH host verification remains enforced.
Re-run `dev:build` after updating trusted host keys.
The Cloudflare DNS API token file is copied into the app container as a Compose secret at
`/run/secrets/cloudflare-dns-token`, mode 0400 and owned by the app user, and
`FP_CLOUDFLARE_DNS_API_TOKEN_FILE` points there.
In this mode only the app gateway is published on loopback port 3850; app ports
3851 and 3901 remain inside the container. Use the canonical public URL for login.

## Endpoints

| Service | Endpoint | Exposure |
| --- | --- | --- |
| Canonical UI and Agent tunnel | `https://dev.fastploy.com` | Cloudflare Tunnel to port 3850 |
| Agent gateway: Agent tunnel, and a proxy to the Fastploy server | `http://127.0.0.1:3850` | all interfaces under `dev:stack` (the default listen address `:3850`); loopback only under `dev:build` |
| Fastploy server (API, dashboard and Socket.IO) | `http://127.0.0.1:3851` | all interfaces under `dev:stack`; inside the app container under `dev:build` |
| Gateway Compute proxy | `http://127.0.0.1:3901` | loopback + bearer key |
| PostgreSQL 19 | `postgresql://127.0.0.1:55432/fastploy` | loopback |

Test Servers never reach the developer machine directly. The Agent connects out through the Cloudflare Tunnel, and Servers in one Compute communicate over their private network.

## End-to-end tests

`e2e/` holds the dashboard's Playwright smoke suite: sign-up, sign-in and sign-out, invitations, the Organization switcher and command palette, the Project canvas and App settings, staged changes, Deployments, Domains, Settings, the operator console, what a Member may not open, and an axe scan of the main pages. It pins today's behaviour for the move to the API and the single-page app ([ADR 0028](adr/0028-api-server-and-spa.md)), so it finds elements by role, label and visible text and opens pages by URL, never by CSS classes or the dashboard's markup. It needs Docker, like the integration tests, and Chromium once: `yarn playwright install --only-shell chromium`.

```bash
yarn e2e                                         # build for production, then run every test (about a minute)
yarn playwright test --project=dashboard         # run again against the last build
yarn playwright test e2e/settings.spec.ts --ui   # pick, watch and step through tests
yarn playwright show-report e2e/.output/report   # the last report, with a trace of each failed test
```

How it runs:

- `e2e/global-setup.ts` starts PostgreSQL 19 (the integration tests' image) and [Mailpit](https://mailpit.axllent.org) with Testcontainers, applies the migrations, seeds the database (`e2e/support/seed/`), and starts the production build, `node dist/main.mjs` with `NODE_ENV=production`, as production runs it: the one-shot migrate step (`FP_ROLE=migrate`), then the API on a free loopback port (`FP_ROLE=api`) and the worker (`FP_ROLE=worker`) as two processes that reach each other only through PostgreSQL. Their logs are `e2e/.output/migrate.log`, `api.log` and `worker.log`. The worker runs with `e2e/support/worker-without-socket-io.mjs` preloaded, which ends it if it ever loads Socket.IO, which only the API serves. The production build rather than `yarn dev`: every route is compiled already, so a first visit takes milliseconds instead of seconds of compiling, and production's own rules apply, such as required email verification and the startup configuration check.
- Nothing leaves the machine. Compute and Zeeli Vault point at loopback ports nothing listens on, and the Agent gateway does not start. Mailpit receives every email, and tests open the links in it. `e2e/support/outbound-network-stub.mjs`, preloaded into the server with `node --import`, refuses every `fetch` to another host and answers Have I Been Pwned's range API with "not breached". That stub is the suite's only test seam, and it lives outside `src/`.
- The seed: Acme with an owner, an admin and a Member, its Storefront Project whose App has four Deployments (reserved through the app's own services, so each carries its settings snapshot), a Checkout Project for the test that stages a change, a Domain, a second Domain in a zone of a Cloudflare connection that Cloudflare refuses, and a Notification Webhook; Globex, a second Organization of Acme's owner; and a platform operator. Every account's password is `PASSWORD` in `e2e/support/seed/accounts.ts`. Each area's records live in their own file in `e2e/support/seed/` (accounts, projects, deployments, compute, domains, settings), and an area adds its records only to its own file; `index.ts` calls them. Every date the dashboard shows is a fixed distance before the seed's "now", 2026-11-24 10:00 UTC (`SEEDED_AT`), so a page whose clock is frozen there reads the same dates on every run.
- On CI (`CI` set) every worker's pages open in Chromium of the pinned Playwright image (`e2e/support/browser-server.ts`), as the visual tests' do. On a VM where containers start beside the browser, each one adds an interface; Chromium on the VM takes each as a network change and fails the requests in flight with `net::ERR_NETWORK_CHANGED`. In the container's own network namespace it sees none of them. Locally the suite uses the Chromium Playwright installed.
- `e2e/auth.setup.ts` signs each role in through the sign-in form once and saves the session; a test picks one with `test.use({ storageState: storageStateOf("owner") })`.
- Tests run in parallel. A test that changes data uses the `freshOwner` fixture, a new Organization and its signed-in owner, or a Project seeded for it. Each test sends its own `cf-connecting-ip`, as Cloudflare does in front of production (the server runs with `NODE_ENV=production`, where only that header names the client), so the sign-in rate limit counts each test on its own.
- No sleeps: assertions wait for what the person would see. Where relative times are asserted, `page.clock` is frozen at the seed's time. `untilVisible` repeats the first click or keystroke on a page that may not be hydrated yet.
- A known bug is pinned with `test.fail()` and a comment that names it. Once fixed, the test reports an unexpected pass, and the line goes.
- `e2e/accessibility.spec.ts` runs axe's WCAG 2.x A and AA rules on the main pages and fails on any violation; each page's results are attached to its test in the report.

A change that alters a covered flow on purpose, such as its words, a route or who may open it, updates the test in the same pull request. CI's `e2e` job runs the suite, on its native AMD64 VM, when anything the production build or its server reads changes, or the suite itself (`E2E_PATHS` in `tools/ci-changes.mjs`) or the label `run:e2e` asks for it, and when a suite fails uploads that suite's report, traces and logs of the three roles (`e2e-dashboard` or `e2e-visual`) before the next suite starts. `yarn e2e:all` runs the suite and the visual baselines here from one build.

### Visual tests

`e2e/visual.spec.ts` takes a screenshot of each main screen at 1440×900 and 390×844 px and compares it with the committed baseline in `e2e/visual.spec.ts-snapshots/`; axe runs on the same render. The screens are the Overview, Projects, the canvas with its App panel, App settings, Deployments, Compute, Backups, Domains, Monitoring, Settings → Team, Settings → Integrations, Settings → CLI, the operator console's Overview, the docs' home and a docs page (signed in and signed out), and the component gallery (`/dev/gallery`, every primitive in each of its states, served only by `yarn dev` and the e2e build), the five reference screens of ADR 0032 (`/dev/reference/*`, [docs/design/reference-screens.md](design/reference-screens.md)), plus the focus ring and the open command palette. A port of a page to the API changes no baseline; a change that means to alter the look updates them and shows the image diff in its pull request.

```bash
yarn e2e:visual          # build for production, then compare every screen (Docker required)
yarn e2e:visual:update   # build, then rewrite every baseline and baseline.json
yarn playwright test --project=visual                            # compare again against the last build
yarn playwright test --project=visual --update-snapshots=all     # rewrite again against the last build
```

How it stays the same from run to run:

- The pages open in Chromium of the pinned Playwright image (`mcr.microsoft.com/playwright:v1.66.0-noble`, AMD64, `e2e/support/browser-server.ts`), never in the browser on your machine. Each worker starts the image with Testcontainers and runs `playwright run-server` in it; the tests run on your machine and the browser reaches the test server through them. Fonts and Chromium's rasterizer differ between macOS, Linux distributions and CPU types, so this is the only way a baseline made on a laptop matches CI. On Apple silicon the image runs emulated, which is slow (about two minutes for the run) but renders the same pixels. With a Docker socket other than `/var/run/docker.sock`, set `DOCKER_HOST`, and `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock` if Testcontainers cannot mount it.
- `e2e/visual.spec.ts-snapshots/baseline.json` records the image and Chromium the baselines were made in. An update writes it; every other run fails when it differs from the pinned image or the browser in use, so a baseline made elsewhere, or one left from before a Playwright upgrade, is refused. Upgrading `@playwright/test` means pinning the matching image (with its digest) in `browser-server.ts` and updating the baselines.
- The browser's clock is installed at the seed's "now" (`page.clock.install`), the time zone is UTC, motion is reduced, and the screenshot disables animations and hides the caret. Each screen waits for its data before the picture is taken, and Playwright takes pictures until two in a row match.
- The comparison is strict: a pixel whose colour moved by more than a few levels counts, and no differing pixel is allowed, so a token changed by one pixel fails it.
- The project runs on its own (`--project=visual`), so no other test changes the data it shows; `yarn e2e` runs only the `dashboard` project.

What a failure means: the report (`yarn playwright show-report e2e/.output/report`) shows each failing screen's expected, actual and diff images. A diff you did not intend is a regression to fix. A diff you did intend is updated with `yarn e2e:visual:update` and reviewed as images in the pull request. An axe failure names the rule and the elements, as in `accessibility.spec.ts`. CI's `e2e` job runs the comparison when the dashboard's pages, components, client code, formatters (`src/shared/format`), styles or dependencies change (`VISUAL_PATHS` in `tools/ci-changes.mjs`) or the label `run:visual` asks for it, and uploads the report when it fails. `yarn e2e:visual` runs it here in the same pinned AMD64 image, so a pass on an Apple silicon laptop is a pass on CI.

## Reset

Normal shutdown preserves all state. For a complete local Fastploy reset:

```bash
yarn dev:reset
yarn dev:stack
```

`dev:reset` permanently deletes the Fastploy Compose app storage and database volumes; and generated local Agent/runtime caches. It stores a newly generated `FP_DEV_ACCOUNT_PASSWORD` for `dev@fastploy.com` while preserving the other Zeeli Vault settings, Cloudflare credentials, source files, `.fastploy/e2e`, and every remote Server. The next `dev:stack` run recreates the DB, applies all migrations, and seeds one verified development account.

After reset, claim platform-owner access again at `/operator/claim`. Test Servers connected to the old database are orphaned; rebuild them before connecting them again.

This environment verifies public Agent enrollment, the Agent's reconnects, image builds, private registry pulls, App deployments and rollouts, metrics, certificates and Volumes on a real Server. It does not reproduce cloud load balancers, physical disk failure, or multi-replica Agent-gateway routing.
