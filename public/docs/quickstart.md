# Quickstart

This guide deploys an application from a GitHub repository with `fastploy.yaml` and the CLI. It takes about ten minutes once a Server is connected. To hand the whole job to a coding agent instead, see [AI agents](agents.md).

## Before you start

You need four things in Fastploy and one on your computer:

- **An account.** Sign up on Fastploy Cloud at [app.fastploy.com](https://app.fastploy.com).
- **Compute with a Server.** In the dashboard, open Compute and choose Add Server. Run the command it shows as root on a fresh Server, and paste the one-time setup code when the installer asks. The Server needs Ubuntu 24.04 or 26.04 on amd64 or arm64, 2 CPUs, 4 GB memory, 30 GiB free disk, outbound HTTPS, and public TCP 80 and 443 if it serves web traffic. It needs no Docker: Fastploy installs everything Apps run on. The page's **Requirements** lists the rest, and the installer checks all of it before it changes anything.
- **A Project.** Open Projects, choose **New Project** and name it; that creates the Project, with a Production Environment on your Compute. `fastploy link` below can also create it.
- **The Fastploy GitHub App on your repository.** Open Settings, then Integrations, choose **Add GitHub account**, and give the GitHub App the repository, or all of them. [What the GitHub App can access](dashboard.md#what-the-github-app-can-access) lists its permissions.
- **Node.js 22.12 or later with npm**, which the CLI runs on.

## 1. Install the CLI

```sh
curl -fsSL https://app.fastploy.com/cli/install.sh | sh
```

The script downloads the CLI that matches your Fastploy, checks its SHA-256 checksum, installs it with npm, and installs the Fastploy skill for the coding agents it finds on this computer. `fastploy update` keeps it current.

## 2. Log in

```sh
fastploy login
```

Your browser opens on Fastploy. Sign in as usual, check that the code matches the one in your terminal, choose what this computer may do, and approve. The CLI keeps its key in your operating system's keychain. `fastploy whoami` shows who you are logged in as.

## 3. Describe the application

In your repository, write `fastploy.yaml`, or let the CLI start one from the packages your repository uses:

```sh
fastploy init
```

For a Node.js app that uses PostgreSQL through Prisma, it writes:

```yaml
# yaml-language-server: $schema=https://app.fastploy.com/schema/v1.json
version: 1
services:
  web:
    port: 3000
    healthcheck: { path: / }
    predeploy: npx prisma migrate deploy
    env:
      DATABASE_URL: ${{db.DATABASE_URL}}

  db:
    database: postgres
    volume: 2GB
```

Check the port your app listens on and its health check path, then validate the file. `validate` checks its format, offline; `fastploy plan` also checks it against your Environment, such as its images, registries, storage and secrets:

```sh
fastploy validate
```

`${{db.DATABASE_URL}}` is a reference variable: when `web` deploys, it receives the connection string of the `db` database, whose credentials Fastploy generates. See [fastploy.yaml](fastploy-yaml.md) for every service key.

## 4. Push and link

Fastploy reads the file from GitHub, so commit and push it first. Then link the repository to the Environment it deploys to:

```sh
git add fastploy.yaml
git commit -m "Deploy with Fastploy"
git push

fastploy link --project "My project" --environment Production
```

`link` writes `.fastploy/link.json`, which holds only IDs. Commit it too, so teammates and agents deploy to the same place.

## 5. Deploy

```sh
fastploy deploy
```

The CLI plans the file against what runs, shows the plan, and asks before it changes anything. Then it creates the database and the App, builds your code, deploys in dependency order, and waits until every service runs:

```text
Deployed 3f9c2a1 to Production.
  db                   Deployed
  web                  Deployed   https://shop-web.northwind.fastploy.app
```

A service with a TCP port and no `domains` gets a generated domain below its Compute's built-in domain, named after the repository and the service, like `shop-web.northwind.fastploy.app` for `web` in the repository `shop`. It is live over HTTPS as soon as the service runs, and stays when you later add custom domains with `domains`; `public: false` removes it.

## If a secret is missing

When the file lists secrets that have no value yet, `deploy` creates the services, stops, and names the command that asks for them: `fastploy env request STRIPE_SECRET_KEY --service web`, which prints a link where whoever holds the value enters it. To enter it yourself instead:

```sh
fastploy env set STRIPE_SECRET_KEY --service web
```

`env set` reads the value from a hidden prompt, or from standard input, so it never appears in your shell history. Then run `fastploy deploy` again. [Variables and secrets](secrets.md) covers every way.

## What happens next

- **Every push plans.** A push to the linked branch plans `fastploy.yaml` at that commit and deploys it by itself, in Production too, when the plan is safe: the file is valid, nothing is blocked and no secret is missing. Any other plan waits for you to apply it, with `fastploy deploy` or in the dashboard. `fastploy link --no-auto-deploy` makes an Environment only plan on push.
- **Pull requests get a check** that shows what merging would change.
- **Check any commit** with `fastploy status --commit HEAD --wait`, which exits 0 only when that commit deployed in every service, and says when a later one has replaced it.
- **Read logs** with `fastploy logs web --follow`.
