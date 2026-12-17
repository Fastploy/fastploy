# Add services in the dashboard

Everything an Environment runs is added from one place: **New** in a Project's canvas, or the button on an empty canvas. **New Project** on the Projects page and the Overview opens the same menu without a Project: the first thing you add creates the Project with it, named after it, such as `shop` for the repository acme/shop or `PostgreSQL` for a database, with a number added when the name is taken (`shop 2`). The new Project starts with a Production Environment on your Compute; when your Organization has more than one Compute, choose it under **Runs on** at the top of the menu. If that first App cannot be added, the Project made for it is removed again, so nothing is left behind and you can try again. Rename the Project later from its menu. It opens a search that lists every way to add an App and every database, and while you type it also finds your GitHub repositories. Type what you want, such as `clickhouse` or the name of a repository, and press Enter. Type an image with its tag or registry, such as `nginx:alpine` or `ghcr.io/acme/web:1`, and the first row is **Add image**, which opens the Container Image page with it filled in.

A pick adds the App with working defaults and opens it on the canvas. A repository first shows its branches, the default one selected, and a **Root directory** for a repository that holds several Apps. A branch or an image deploys straight away when you press Enter or click it. To set its variables first, press ⌘Enter (Ctrl+Enter), or click the variables icon on the row (**Add variables first**):
 the App opens on its Variables tab and waits in the deploy bar until you deploy it. Empty Apps also wait there.

A database is added and deploys as soon as you pick it, on its recommended version, shown on its row, and with the CPU, memory and Volume size it usually needs. Change them later in its settings: the image and its version under **Version** (PostgreSQL also upgrades to a newer major there), CPU and memory under **Scale**, and the Volume size under **Storage**. CPU and memory are reserved on its Server, and the database uses more when the Server has room. Fastploy offers PostgreSQL 18 and 19, MySQL 9.7 and 8.4, and MariaDB 12.3 and 11.8; MongoDB, ClickHouse and Redis run the one version Fastploy has tested. Database rows also show how often each one deploys across Fastploy and how many first deploys succeed, such as `1.2K deploys · 98% succeed`, once at least ten have deployed.

## Review and discard changes

Saved changes that need a deploy, such as a new image, variables, ports or resources, wait in the deploy bar at the top of the canvas until you deploy them; domains and public access are live as soon as you save them. **Review** lists every waiting change per App, with the value that runs now and the one the next deploy brings. Variables show their names only.

**×** on a change, or **Discard all** for an App, puts back what its running Deployment has. Discarding something added since the last deploy, such as a Volume, deletes it, so Fastploy asks first. An App with nothing left to deploy leaves the bar. While deploys run, **Cancel** stops the ones not live yet. `fastploy changes` and `fastploy changes discard` do the same from a terminal.

## What you can add

| Row | What it creates |
| --- | --- |
| GitHub Repository | An App built from a repository on the branch and root directory you choose, deployed again on every push to that branch. |
| Container Image | An App that runs an image from any registry, like `nginx:1.27`. |
| fastploy.yaml | Makes the Environment follow a repository's `fastploy.yaml`; you review its plan before anything changes. See [fastploy.yaml](fastploy-yaml.md). |
| Import Compose | One App per service of a Docker Compose file. You can also drop the file on the canvas. |
| Empty App | An App whose source you choose later. |
| Databases | PostgreSQL, MySQL, MariaDB, MongoDB, Redis or ClickHouse, with generated credentials and a Volume for its data. |

## GitHub repositories

The first time, an admin of your Organization connects GitHub: **Connect GitHub** in this menu, which opens GitHub in a new tab, or **Add GitHub account** in **Settings**, **Integrations**. GitHub first asks you to authorize Fastploy, which tells Fastploy who you are on GitHub and which installations of its GitHub App you manage. Then you install the GitHub App on your personal account or an organization, and choose **All repositories** or **Only select repositories**. When you come back, the menu lists the repositories the App can reach.

A repository that is missing is one the App was not given access to. Below the list, **Add repositories on** an account opens that account's settings for the App on GitHub; add the repository there, come back, and it appears.

### What the GitHub App can access

Only the repositories you give it, with these permissions:

| Permission | What Fastploy does with it |
| --- | --- |
| Contents, read and write | Clones the code to build it, and reads `fastploy.yaml` and Compose files. It writes only a new `fastploy/…` branch for a pull request you merge, when you save a `fastploy.yaml` change in the dashboard. |
| Pull requests, read and write | Starts and deletes previews of pull requests, opens the pull requests above, and comments on an Environment Preview's pull request. |
| Checks, read and write | Posts the `fastploy.yaml` plan as a check on pull requests. |
| Deployments, read and write | Shows each Deployment on its commit and on the repository's Environments page. |
| Metadata, read | Lists repositories and branches. GitHub gives it to every GitHub App. |

The App also receives push, pull request and installation events, which is how a push deploys. Fastploy never pushes to a branch an App deploys from, and keeps no GitHub token: each build gets a token for its one repository that expires within an hour. Remove repositories on GitHub, or **Remove connection** in **Settings**, **Integrations**, whenever you want.

### What a new App starts with

A new App deploys the branch you picked from the root directory you entered, the repository's root by default, and deploys again on every push to that branch. When that folder has a `Dockerfile`, Fastploy builds it, and the App listens on the first port its final stage exposes. Without one, Fastploy detects the language and builds it, and the App receives its port as `PORT`.

To change them before the first build, add the repository with ⌘Enter (**Add variables first**): the App waits in the deploy bar while you change the build under **Build**, and deploys on push and watch paths under **Deploy**, in its **Settings**.

To build another branch or root directory later, change them under **Source**, **Branch** in the App's **Settings**, save, and click **Deploy now** on the saved message, or deploy later from the deploy bar. **Change** beside the repository picks another repository or source.

## Databases

A database is private to its Environment. Its credentials are generated when it is added, and in Production every database except Redis is backed up every day. Its **Connect** tab shows the credentials and the reference variable other Apps use.

### Upgrading PostgreSQL

A PostgreSQL database stays on its major version, such as 18, and runs its newest release, such as 18.7, at every deploy. **Upgrade to PostgreSQL 19** in its **Settings**, **Version** moves it to the next major in place, with its data and extensions:

1. The database stops, and Fastploy saves its Volume as it is, on its Server.
2. PostgreSQL 19 upgrades a copy of that Volume, with every extension the database has turned on, then gathers the statistics its queries need.
3. Only once that succeeded does the database start on PostgreSQL 19, on the upgraded data. It is stopped for a few minutes; a large database takes longer to gather its statistics.

If the upgrade fails, nothing changed: the database runs PostgreSQL 18 again on its own data, and the **Version** settings say why. A common reason is an extension whose new version cannot read what the old one stored.

For 7 days after an upgrade, **Undo upgrade** brings the database back to PostgreSQL 18 with its data as it was right before the upgrade. Everything written since the upgrade is lost. A database that follows a `fastploy.yaml` with `postgres@18` needs `postgres@19` in the file once it upgraded. With continuous PostgreSQL backups, the next backup after an upgrade or its Undo is a full one.

## App settings

An App's **Settings** tab is one page: Source, Build, Deploy, Scale, Networking, Access, Health check, Storage, Cron jobs, Previews and Danger zone. Type in **Filter settings** at the top, or press `/`, to find a setting by its name or a word for it, such as `uid` or `webhook`. Settings few Apps change, such as the user an App runs as, its stop signal, health check timing, CPU and memory caps, TCP/UDP ports and file mounts, wait behind **Show all settings (N more)**; the filter finds them too, and one that already holds a value always shows.

The **Start command** under **Deploy** is one line, split like a shell splits it: quote a word with spaces, and run a script through a shell, such as `sh -c "yarn migrate && yarn start"`. It runs in place of the image's own command, through the image's entrypoint, as Compose's `command`; leave it empty to run the image's. **Entrypoint**, shown once set or after **Show all settings**, replaces the image's entrypoint, as Compose's `entrypoint`; without a start command it runs alone. **Replica placement** under **Scale** shows once the App's Compute has two or more Servers.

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

## Environments

The Environment chip beside the Project name switches between a Project's Environments, and holds what changes them: **New Environment**, **Duplicate Environment**, **Shared variables** and **Environment settings**.

**Duplicate Environment** makes a new Environment from the one you are in, with a name you give and the Compute it should run on. It copies the Apps with their settings, variables, ports, file mounts, cron jobs and Volumes (empty), and the Environment's Stacks and shared variables. Data, domains, public TCP/UDP ports, Deployments, Backup schedules and the Zeeli Vault link stay behind, and the copies start as new Apps: nothing runs until you deploy them. Auto-deploy is off on the copies, Stacks included, so a push to the branch they share with the source deploys only the source; point a copy at its own branch and turn auto-deploy on when it should follow one. A copy's variables that name another App by its private name (`svc-…`) name that App's copy.

**Deletion protection** stops an Environment, and the Project it belongs to, from being deleted. It turns on by itself the first time something of an App in the Environment reaches a Server, a Deployment that rolled out (even one that failed while rolling out) or a Volume placed on a Server, because from then on the Environment holds data, and you can turn it off or on in **Environment settings**. A Project in which nothing has deployed yet is deleted with a plain confirm; one that holds data asks you to turn protection off and type its name. An Environment is deleted once its Apps are gone, with a plain confirm.

## Navigation

The sidebar has seven destinations. **Monitoring** holds Usage and Alerts, and shows how many open Alerts you have not read. **Infrastructure**, for owners and admins, holds Compute and Domains. **Settings** holds your account with its API keys, and the CLI, and, for owners and admins, the Organization's General, Team, Integrations and Notifications.

