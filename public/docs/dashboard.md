# Add services in the dashboard

Everything an Environment runs is added from one place: **New** in a Project's canvas, or the button on an empty canvas. It opens a search that lists every way to add an App and every database, and while you type it also finds your GitHub repositories. Type what you want, such as `clickhouse` or the name of a repository, and press Enter. Type an image with its tag or registry, such as `nginx:alpine` or `ghcr.io/acme/web:1`, and the first row is **Add image**, which opens the Container Image page with it filled in.

A pick adds the App at once, with working defaults, and opens it on the canvas. A repository or an image deploys straight away when you press Enter or click it. To set its variables first, press ⌘Enter (Ctrl+Enter), or click the variables icon on the row (**Add variables first**):
 the App opens on its Variables tab and waits in the deploy bar until you deploy it. Databases and empty Apps also wait there.

Database rows show how often each one deploys across Fastploy and how many first deploys succeed, such as `1.2K deploys · 98% succeed`, once at least ten have deployed.

## Review and discard changes

Saved changes that need a deploy, such as a new image, variables, ports or resources, wait in the deploy bar at the top of the canvas until you deploy them; domains and public access are live as soon as you save them. **Review** lists every waiting change per App, with the value that runs now and the one the next deploy brings. Variables show their names only.

**×** on a change, or **Discard all** for an App, puts back what its running Deployment has. Discarding something added since the last deploy, such as a Volume, deletes it, so Fastploy asks first. An App with nothing left to deploy leaves the bar. While deploys run, **Cancel** stops the ones not live yet. `fastploy changes` and `fastploy changes discard` do the same from a terminal.

## What you can add

| Row | What it creates |
| --- | --- |
| GitHub Repository | An App built from a repository on its default branch. |
| Container Image | An App that runs an image from any registry, like `nginx:1.27`. |
| fastploy.yaml | Makes the Environment follow a repository's `fastploy.yaml`; you review its plan before anything changes. See [fastploy.yaml](fastploy-yaml.md). |
| Import Compose | One App per service of a Docker Compose file. You can also drop the file on the canvas. |
| Empty App | An App whose source you choose later. |
| Databases | PostgreSQL, MySQL, MariaDB, MongoDB, Redis or ClickHouse, with generated credentials and a Volume for its data. |

## GitHub repositories

The first time, install the Fastploy GitHub App: an admin of your Organization chooses **Install the GitHub App**, which opens GitHub in a new tab. When you come back, the menu lists the repositories the App can reach.

A repository that is missing is one the App was not given access to. Below the list, **Give the GitHub App access** opens that GitHub account's settings for the App; add the repository there, come back, and it appears.

A new App builds from the repository's root. When the root has a `Dockerfile`, Fastploy builds it, and the App listens on the first port its final stage exposes. Without one, Fastploy detects the language and builds it, and the App receives its port as `PORT`. Change the branch, the root directory or the build in the App's Source settings before the first deploy.

## Databases

A database is private to its Environment. Its credentials are generated when it is added, and in Production every database except Redis is backed up every day. Its **Connect** tab shows the credentials and the reference variable other Apps use.

### Upgrading PostgreSQL

A PostgreSQL database stays on its major version, such as 18, and runs its newest release, such as 18.7, at every deploy. **Upgrade to PostgreSQL 19** in its **Settings**, **Version** moves it to the next major in place, with its data and extensions:

1. The database stops, and Fastploy saves its Volume as it is, on its Server.
2. PostgreSQL 19 upgrades a copy of that Volume, with every extension the database has turned on, then gathers the statistics its queries need.
3. Only once that succeeded does the database start on PostgreSQL 19, on the upgraded data. It is stopped for a few minutes; a large database takes longer to gather its statistics.

If the upgrade fails, nothing changed: the database runs PostgreSQL 18 again on its own data, and the **Version** settings say why. A common reason is an extension whose new version cannot read what the old one stored.

For 7 days after an upgrade, **Undo upgrade** brings the database back to PostgreSQL 18 with its data as it was right before the upgrade. Everything written since the upgrade is lost. A database that follows a `fastploy.yaml` with `postgres@18` needs `postgres@19` in the file once it upgraded. With continuous PostgreSQL backups, the next backup after an upgrade or its Undo is a full one.

## Connecting Apps

Other Apps read a database's connection string with a reference variable, never a copied value. A reference names the App in lowercase, with a dash for spaces and other characters:

| App name | Reference |
| --- | --- |
| PostgreSQL | `${{postgresql.DATABASE_URL}}` |
| Session Cache | `${{session-cache.URL}}` |
| api | `${{api.URL}}` |

Add the reference as a variable of the App that connects, then deploy both. [Variables and secrets](secrets.md) lists everything an App offers.

## Public addresses

A new App from a repository or an image gets a generated domain, like `web.northwind.fastploy.app`, live over HTTPS once it runs. Add your own Domain on the Domains page, then a custom domain below it with **Add custom domain** in the App's **Settings**, **Networking**. An App without a generated domain gets one with **Generate domain** there. Databases never get one; switch on public access in their **Networking** settings to reach them from outside Fastploy.

An image gets one only when it looks like a web service. One that listens only on well-known database, cache, queue, mail or SSH ports, such as `redis:7` on 6379 or `postgres:17` on 5432, stays private: a domain only carries HTTPS. Other Apps in the Environment reach it at its private domain. Add a domain in its **Networking** settings if it does serve HTTP.

## Deploy, redeploy and cancel

An App's main button says what it will do. **Deploy changes** deploys the settings saved since its running Deployment; hover it to see which. An App built from a repository keeps the commit it runs when only its settings changed; **Rebuild and deploy**, behind the button's arrow, builds the newest commit on its branch instead. Without changes, an App built from a GitHub repository offers **Deploy latest commit** when its branch has a newer commit than the one it runs (an App from another Git host always offers it), and **Redeploy** when it already runs the newest; hover it to see both commits. An App that runs an image offers **Redeploy**, which runs the same image again with the current settings. **Restart App**, in the App's menu, replaces its Replicas without a new Deployment.

While a deployment runs, the button turns into **Cancel deployment**. A deployment still queued or building never rolls out, and the previous version keeps running. One already rolling out stops, and the previous version runs again; a first deployment leaves the App not running. The same option is on the deployment's row in the App's Deployments, and a Stack's page cancels its whole deployment. `fastploy deploy cancel` does the same from a terminal.

Each row in Deployments says what started it and who, such as "Redeployed by Ana", "Push to main by ana" or "fastploy.yaml apply", and a cancelled one says who cancelled it. The deployment that put the previous version back after a cancel says "Previous version back after cancel", and shows a build time only when it built. For an App in a fastploy.yaml Stack, an open deployment names the keys of its service's block in the file and links to that line on GitHub, at the commit that applied them.
