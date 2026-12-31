# fastploy.yaml

`fastploy.yaml` declares a whole application in its repository: web services, workers, databases, domains, Volumes, cron jobs, backups, and the variables each service needs. An Environment follows the file on one branch. Every push plans the file against what runs, and applying a plan changes the Apps through the same rules the dashboard uses, then deploys what changed.

The file lives at the root of the repository, or at a path you choose when linking. It never names a Project or an Environment: `fastploy link` decides where it deploys, so one file can serve Production from `main` and Staging from `develop`.

## An example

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
    volume: 20GB
    backup: { schedule: "0 3 * * *", keep: 14 }

  cache:
    database: redis

environments:
  staging:
    services:
      web: { domains: [staging.shop.example.com], replicas: 1 }
```

The first line lets editors such as VS Code, with the YAML extension, validate the file and describe each key as you type. [fastploy.yaml keys](fastploy-yaml-reference.md) lists every key.

## Services

Each entry under `services` is one App, and its name is the App's name and its private domain: every other service in the Environment reaches `db` at `db:5432`. Names use lowercase letters, digits and hyphens, start with a letter, and have at most 40 characters.

A service runs one of three things:

- **Your repository**, built from the linked branch, when it has neither `image` nor `database`. Fastploy builds the Dockerfile in the service's root directory when there is one, and otherwise detects the language and builds it; `build` chooses the method, the root directory, the Dockerfile, the build context and target, and build arguments. The Dockerfile, context, target and build arguments apply with `method: dockerfile`. Without `build.args`, the build arguments set in the dashboard stay. `build.env` lists the variables the build reads; see [Variables the build reads](#variables-the-build-reads).
- **An image**, with `image: ghcr.io/acme/api`. The value fixes the repository, with an optional default tag such as `ghcr.io/acme/api:1.4` (`latest` without one). When CI builds the image, `fastploy deploy --image api=TAG` deploys the tag it pushed without a commit to the file; the service keeps that tag in its Environment until another deploy names one or the file's `image` changes. See [Deploy images from CI](deploy-images-from-ci.md). A private image is pulled with the Registry connection `registry` names, or else with the connection that covers the image best at each deploy. Every plan and deploy checks that the image can be pulled and pins its tag to a digest; see [Private images](registries.md).
- **A database**, with `database: postgres`, `mysql`, `mariadb`, `mongodb`, `clickhouse` or `redis`. Fastploy runs them from its templates, with generated credentials, on the versions the dashboard offers: PostgreSQL 18 or 19, MySQL 9.7 or 8.4, MariaDB 12.3 or 11.8, MongoDB 9.0, ClickHouse 26.8 and Redis 8.12. `mysql@8` or `postgres@19` chooses one by its major, and `mysql@8.4` works too; without it a new database runs the recommended one, the first named. Exporting writes the major of the version each database runs. The file never changes the version of a database that runs: update it in the dashboard (**Settings**, **Version**), then write the new major if it changed.

`command` and `args` set the start command: `command` runs in place of the image's entrypoint and command and shows as **Entrypoint** in the dashboard, and `args` runs after it, or through the image's entrypoint without one, and shows as **Start command**; `port` or `ports` the ports it listens on; `replicas` or `autoscale` how many copies run, where `autoscale` needs `resources.cpu` because its target is a share of that reservation; `resources` the CPU and memory it reserves (`cpu`, `memory`) and may use at most (`cpuLimit`, `memoryLimit`), where a service without `memoryLimit` may use all the memory its Server has free; `healthcheck` how Fastploy knows it is ready; and `predeploy` a command that runs in the new image before every rollout, such as database migrations, for 30 minutes at most. A health check runs every 15 seconds, waits 5 seconds for an answer and counts the service as not ready after 3 failures, unless `interval`, `timeout` and `retries` say otherwise. A deployment of the file deploys a service only once the services it references run, so a database is up before the pre-deploy command of the App that reads it. Written as `predeploy: { command: yarn prisma migrate deploy, backup: true }`, it first backs up every database the reference variables in `env`, such as `${{db.DATABASE_URL}}`, and runs the command only once each Backup completes, however long it takes. A Backup that fails or cannot start fails the deployment before the command runs, and the running version keeps serving. Each database needs a backup schedule, and `fastploy backups restore` undoes a migration with the Backup it took.

## Domains

`domains` lists the custom domains that reach a service's first TCP port, with an optional path prefix:

```yaml
domains: [shop.example.com, shop.example.com/api]
```

Each one must be below one of your Organization's Domains, added under Domains first, that points at the Environment's Compute; a Domain without a Compute takes it with its first App domain. See [Custom domains](domains.md) for the records to add. HTTPS is automatic. A service with a TCP port and no `domains` gets a generated domain instead, below its Compute's built-in domain and named after the repository and the service, like `shop-web.northwind.fastploy.app` for `web` in the repository `shop`; outside Production it ends with the Environment's slug, like `shop-web-staging.northwind.fastploy.app`. It reaches the service's first TCP port, is live over HTTPS as soon as the service runs, and stays once assigned. `public: false` keeps a service without `domains` private, reachable only by its private domain: it gets no generated domain, and applying the file removes the one it has, which the plan shows first.

## Protection

`protection` decides who reaches a service's domains, so a staging or preview site is not public:

```yaml
services:
  web:
    port: 3000
    secrets: [PREVIEW_PASSWORD]
    protection:
      password: { username: preview, secret: PREVIEW_PASSWORD }
environments:
  production:
    services:
      web: { protection: none }
```

- `protection: team` lets in only people signed in to Fastploy who can see the App in its Organization. Everyone else is sent to sign in, and someone outside the Organization, or whose group cannot see the App, is turned away. See [Team login](domains.md#team-login).
- `protection: { password: { username, secret } }` asks for a username and password first. The password is the value of the secret `secret` names, which the service must list under `secrets`, so it never appears in the file. Each deploy reads it: a new value applies with the next deploy, and a deploy without a value fails instead of opening the service. Like other secrets, a missing one keeps a plan from deploying.
- `protection: none`, or `false`, lets anyone in. In an Environment it turns off a protection the service sets for the others, as above, where Production stays public and every other Environment asks for the password.

Every service of an Environment Preview has Team protection, whatever the file sets: a pull request's code is not reviewed yet. Removing the key leaves the protection as it is and hands it back to the dashboard. `fastploy pull` writes it back, except a password set in the dashboard, which has no secret to name; the file says so in a comment.

## Traffic

`traffic` limits what reaches a service's domains before `protection` and the service see a request. It applies at once, without restarting the service:

```yaml
services:
  api:
    port: 3000
    traffic:
      rateLimit: strict
      allow: [203.0.113.7, 198.51.100.0/24]
      securityHeaders: true
  db:
    database: postgres
    public: true
    traffic: { allow: [203.0.113.7] }
environments:
  staging:
    services:
      api: { traffic: { rateLimit: normal, allow: [203.0.113.0/24] } }
```

- `rateLimit` is `off` (or `false`), `normal`, `strict`, or `{ average, per: second | minute, burst, concurrent }`: `average` requests per second or minute for each visitor, `burst` at once before the rate applies (the average unless set), and `concurrent`, how many requests one visitor may have open at once. Past it, the visitor gets 429. Each Server counts on its own.
- `allow` lists the only IPv4 or IPv6 addresses and ranges that may connect, besides the Compute's own Apps and Servers; others get 403. It also limits the service's TCP/UDP ports through the Compute's firewall while its lockdown is on, and a database's public access. A database takes only `allow`.
- `securityHeaders: true` adds HSTS for a year, `nosniff`, a strict referrer policy and same-origin framing.

`traffic` sets all of them together, so a key it leaves out is off, and `traffic: {}` turns everything off. Removing `traffic` from the file keeps what is set and hands it back to the dashboard. An Environment's `traffic` replaces the service's. Apps on the same Compute, and its Servers, can always connect, whatever `allow` says. See [Traffic protection](domains.md#traffic-protection) for who counts as the visitor behind Cloudflare.

## TCP/UDP ports

`expose` publishes a service's ports for traffic that is not HTTP, such as a game server, WebRTC media or a QUIC relay. Each one is open on every Server's public address and needs no domain:

```yaml
services:
  media:
    image: ghcr.io/acme/sfu
    ports: [7880, { port: 30882, protocol: udp }]
    expose:
      - { port: 7880 }
      - { port: 30882, public: 30882, protocol: udp, keepClientAddress: true }
  relay:
    image: ghcr.io/acme/relay
    ports: [30443, { port: 30443, protocol: udp }]
    expose:
      - { port: 30443, public: 30443 }
      - { port: 30443, public: 30443, protocol: udp }
```

- `port` is one of the service's `port` or `ports`, with the same protocol.
- `public` is the number clients connect to. Leave it out and Fastploy picks a free one from 10000 to 65535, which stays with the port; `fastploy status` lists it. Or ask for a free number from 1024 to 65535 other than Fastploy's own (22, 53, 80, 443, 5432, 6379, 6543, 27017 and 51820). A number belongs to one service, which may publish it over TCP and UDP both, as `relay` does; a number another App of the Compute uses, over either protocol, blocks the plan: "Public port 30882/UDP is already in use by another App."
- `protocol` is `tcp` (the default) or `udp`.
- `keepClientAddress: true` lets the service see each client's own address instead of a Server's. The service then answers only on the Servers running one of its replicas, and `fastploy status` lists only those.

The Compute's firewall opens each public port by itself. While the Compute's lockdown is on, only the addresses in `traffic.allow` reach it, when the service sets them; while it is off, every address does. Your hosting provider may run a firewall of its own in front of the Server, Hostinger's for one, which drops the port before it arrives: open it there too. Fastploy scans TCP ports from outside, and `fastploy doctor` names one that is blocked before it reaches a Server. UDP cannot be scanned.

WebRTC and QUIC tell clients which port to use, so such a service must listen on the same number it is published on: `port: 30882, public: 30882`, as above, not a container port of 3478 published on 30882.

With `expose` in the file, it sets every public port of the service: applying creates, changes and deletes them, and each change deploys the service again. Without it, the ports set in the dashboard stay. Public ports belong to a Compute, so an Environment may set its own under `environments`. Environment Previews get none. Databases take `public: true` instead.

## References

`${{service.NAME}}` in `env` reads a variable another service offers, when a Deployment starts:

| Service | Offers |
| --- | --- |
| Any | Its own variables, `HOST` (its private domain), `PORT` (its first port), `URL` (its first domain) and `PUBLIC_HOST` (that domain without `https://`) |
| PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse | `DATABASE_URL`, `USER`, `PASSWORD`, `DATABASE`, `PORT` |
| PostgreSQL with `pooler` | `POOLED_URL`, through PgBouncer |
| Redis | `URL`, `PASSWORD`, `PORT` |

ClickHouse's `DATABASE_URL` is its HTTP interface, `http://USER:PASSWORD@HOST:8123/default`, which most ClickHouse clients take; its native protocol listens on port 9000 of the same `HOST`. ClickHouse stays inside its Environment: it cannot be `public`.

A reference to a service or a name that does not exist fails the Deployment instead of delivering an empty value. `${{environment.NAME}}` reads a shared variable of the Environment, and is empty when the Environment does not define it. References also decide the order services deploy in; `depends_on` adds order where no reference implies it. Two services cannot wait for each other: such a plan is invalid and names them.

## Secrets

`secrets` lists the names of variables whose values must never appear in the file:

```yaml
secrets: [STRIPE_SECRET_KEY, SENTRY_DSN]
```

When the Environment is linked to Zeeli Vault, the service receives those keys from the Vault environment. Otherwise the values are the App's own encrypted variables in Fastploy. A literal in `env` that looks like a credential, such as `sk_live_…`, `ghp_…`, `AKIA…` or a private key, is refused, and so is any literal under a name ending in `PASSWORD`, `PASSWD`, `SECRET`, `SECRET_KEY`, `SECRET_ACCESS_KEY`, `PRIVATE_KEY`, `TOKEN` or `API_KEY`, in any case, unless it is empty or holds a reference. A reference such as `${{db.PASSWORD}}` is fine. See [Variables and secrets](secrets.md).

## Variables the build reads

A build reads only some of a service's variables: names that frameworks write into the code it builds, such as `NEXT_PUBLIC_*` and `VITE_*`, the automatic build's `RAILPACK_*` settings, and the names `build.env` lists. Every other variable reaches the service only when it runs, so changing one deploys without a build.

```yaml
services:
  web:
    build:
      env: [NPM_TOKEN, SENTRY_AUTH_TOKEN]
    env:
      NEXT_PUBLIC_API_URL: https://api.example.com # read by the build automatically
      DATABASE_URL: ${{db.DATABASE_URL}}           # only when it runs
    secrets: [NPM_TOKEN, SENTRY_AUTH_TOKEN]
```

A name in `build.env` can come from `env`, `secrets`, a reference or Zeeli Vault. Without `build.env`, the names marked Used at build in the dashboard stay. See [Builds](builds.md#variables-the-build-reads).

## Volumes, cron jobs and backups

- `volumes` gives an App files that outlive its Deployments: `{ path: /data, size: 5GB }`, and `shared: true` when several replicas mount them. A Volume lives on one Server, where every Replica that mounts it runs; Volumes have no `type`, and the file refuses one. A Volume keeps the sharing it was created with: changing it blocks the plan, so create a Volume at another path and move the data.
- A database's data starts with 2GB and grows by itself before it is full, up to 100GB, while its Server has room. `volume: 20GB` starts it larger, and `volumeMax: 500GB` lets it grow further; in `volumes`, `max` does the same for an App's.
- `cronJobs` runs commands on a five-field UTC cron schedule such as `{ schedule: "0 6 * * *", command: yarn report }`. The schedule must have a next run within five years. If either day field starts with `*`, both must match. For example, `0 0 */2 * 1` runs at midnight on Mondays that fall on odd days of the month. If neither field starts with `*`, either can match. `fastploy cron SERVICE` shows each cron job's next and latest run, `fastploy cron runs SERVICE` the runs of the last 7 days with why one failed, and `fastploy cron run SERVICE JOB` runs one now. A failed run opens an Alert.
- `backup` backs a database up on a schedule and keeps a number of backups (`keep: 14`) or days of them (`keep: { days: 30 }`); `keep` is required. Backups go to Fastploy Backups, Fastploy's own storage, unless `storage` names one of your Storage Connections; `fastploy backups storage` lists the names. Databases in a Production Environment other than Redis are backed up every day at 03:00 UTC, the last 7 kept, without `backup`; `backup: false` turns backups off. A schedule keeps its storage when the file stops naming one. Fastploy Backups holds 10 GB per connected Server; `fastploy backups storage` shows how much is used, and while it is full new backups fail, with an alert, until fewer are kept.
- A PostgreSQL database may also have a continuous schedule, which streams its changes so it can be restored to any second of what it keeps and takes its base backups on its schedule. In a Production Environment, PostgreSQL from 17 on gets one by itself beside its daily schedule, which keeps 3 days. `backup` sets the daily one, or with `continuous: true` the continuous one, and leaves the other as it is; both may use Fastploy Backups or a Storage Connection of yours. `backup: false` turns both off.
- Naming another `storage` starts a new schedule there and turns the old one off; the old one keeps its backups, restorable on the Backups page, until you delete it. Deleting a database deletes its schedules and their backups at once.

```yaml
services:
  db:
    database: postgres
    backup: { schedule: "0 * * * *", keep: { days: 14 }, storage: company-r2, continuous: true }
environments:
  staging:
    services:
      db: { backup: false }
```

## PostgreSQL pooler and extensions

```yaml
db:
  database: postgres
  volume: 20GB
  pooler: true
  extensions: [vector, postgis]

api:
  predeploy: yarn prisma migrate deploy
  env:
    DATABASE_URL: ${{db.POOLED_URL}}
    DIRECT_URL: ${{db.DATABASE_URL}}
```

- `pooler` runs PgBouncer in front of the database, and `${{db.POOLED_URL}}` connects through it in transaction mode, for many short connections such as serverless functions or many replicas. Prepared statements keep working. `{ size: 30 }` sets how many database connections it keeps open: 20 unless set, at most 40. Session state such as `LISTEN`, advisory locks and `SET` needs the direct `DATABASE_URL`, so use it for migrations.
- `extensions` creates PostgreSQL extensions once the database runs, before the services that reference it deploy, so migrations can use them. Fastploy's PostgreSQL includes pgvector (`vector`), PostGIS, pgRouting, pg_cron, pg_partman, HypoPG, pg_repack and pgAudit, and PostgreSQL's own modules such as `pg_trgm`, `pgcrypto`, `citext`, `hstore` and `uuid-ossp`; `fastploy validate` refuses any other name. Removing a name from the list leaves the extension in the database.
- Adding either to a running database applies to it at once, without restarting it.

## Public databases

```yaml
db:
  database: postgres
  pooler: true
  public: true
```

`public: true` opens a database to clients outside Fastploy, such as a front end on Vercel or Netlify, over TLS only. It gets an address below its Compute's built-in domain, like `db.northwind.fastploy.app` (`db-staging.northwind.fastploy.app` outside Production), and its connection strings are in its **Networking** settings in the dashboard:

| Database | Connect with |
| --- | --- |
| PostgreSQL | `postgresql://…@db.northwind.fastploy.app:5432/…?sslmode=require`; with `pooler`, also port `6543` through PgBouncer, for serverless functions |
| Redis | `rediss://default:…@cache.northwind.fastploy.app:6379` |
| MongoDB | `mongodb://…@docs.northwind.fastploy.app:27017/…?authSource=admin&tls=true` |
| MySQL, MariaDB | `mysql://…@shop.northwind.fastploy.app:<port>/…?ssl-mode=REQUIRED`, on a port of its own |

The certificate is valid for the address, so clients can verify it: with libpq 16 or later, `sslmode=verify-full&sslrootcert=system` checks it against the system's certificate authorities. MySQL and MariaDB turn away any client that does not start TLS. `public: false` closes the database again; removing the key leaves it as it is and hands the switch back to the dashboard. Opening or closing PostgreSQL, Redis or MongoDB applies at once; MySQL and MariaDB restart once to serve the certificate. Apps in the same Environment keep using the private domain. `fastploy status` shows the public address without credentials. `redis-cli` needs `--sni` with the address; client libraries send it on their own.

## Environments

`environments.<slug>.services.<name>` changes a service for one Environment, by the Environment's slug. It may change `domains`, `expose`, `public`, `protection`, `traffic`, `replicas`, `autoscale`, `resources`, `env` and `backup`; `env` merges with the service's own. Every other key replaces the service's as a whole: `resources: { memory: 1GB }` also drops the service's `cpu`. `backup` does too, so `backup: false` keeps Staging's copy of a database out of your backups. Every App domain belongs to one Environment, so Production and Staging need their own, and so do public ports when both run on one Compute.

## Plans

A plan compares the file with what runs and lists, for each service:

| Plan | Meaning |
| --- | --- |
| New | The service does not exist yet. An App of the same name that belongs to no Stack is adopted instead, and the plan lists what adopting it changes, such as the repository it builds from. |
| Changes | The settings, ports, public ports (`expose 30882/udp → 30882 added`), domains, protection, Volumes, cron jobs, backups, pooler, extensions, public access and variable names that change. Values never appear, and a password shows as its username and secret name. A change of an image's tag alone deploys without confirmation. |
| Unchanged | Nothing to do. A service built from the repository that the plan's commit changed no file of keeps running its commit, and says which: `runs 1a2b3c4, no changes in apps/web`. |
| Not in the file | A service the file declared before. Applying releases it: it keeps running, and the dashboard manages it again. |
| Blocked | A change Fastploy refuses, with the reason, such as shrinking or removing a Volume, changing whether its replicas share it, turning an App into a database, or a public port another App of the Compute uses. |

A file with errors plans as invalid, listing each error with its line, and what runs keeps running. Plans come from `fastploy plan`, `fastploy deploy`, the dashboard, and every push to the linked branch. A service that runs a tag CI deployed shows it next to the file's `image`.

## Applying

Applying writes the plan through the same rules as the dashboard, so the file cannot store anything the dashboard would refuse. Databases come first. Then Fastploy deploys, in dependency order, the services that are new or changed, every service built from the repository whose build reads a file the plan's commit changed, and any service whose last Deployment did not run. A build reads its `build.root`, or for a Dockerfile build the Dockerfile's folder and `build.context`, so in a monorepo a commit to one service's folder builds that service alone, and a commit that changes only a README builds nothing. A service whose settings or variables changed since it deployed, or whose commits Fastploy cannot compare on GitHub, builds anyway. Builds use exactly the commit the plan read, so deploying a new image tag never rebuilds a service. A commit that deploys nothing still gets a Deployment without services, so `fastploy status --commit` reads it as live. Unchanged databases and images keep running, and so does a database whose only changes are its backups, pooler, extensions or, except for MySQL and MariaDB, public access: those apply to it while it runs. A larger size or `max` of a Volume that exists applies while its database or App runs, too.

A plan applies only to the Environment it was planned against: if something changed since, applying refuses and asks for a new plan. After an apply, Fastploy plans the file again, so the plan shows what is left to change.
 A plan with missing secrets applies without deploying, so the services exist and someone can set the values. The plan on the Environment's fastploy.yaml page asks for each missing value right there; once none is missing, a safe plan applies by itself in an Environment that deploys on push.

## Deploy on push

Every Environment deploys on push, Production included: merging a pull request is the review. A push applies its plan by itself when the file is valid, nothing is blocked and no secret is missing. Anything else waits under "Changes need review" on the Environment's fastploy.yaml page until someone applies it there or runs `fastploy deploy`. The same page's settings turn deploying on push off, so pushes only plan.

A push never deletes a service. One you remove from the file is unlinked from it and keeps running with its data. Delete it on its App page with **Delete App**, or, before the plan applies, tick **Delete it and its data when applying** on the plan.

## Pull requests

A pull request into a linked branch gets a GitHub check with the plan of its head commit. It fails for an invalid file or a blocked change, is neutral while secrets are missing, and passes otherwise. Its last line says what merging does: "Merging applies this plan to Production.", or that the plan then waits for its secrets or for a review.

## Pull request previews

Turn on **Pull request previews** in the settings of the Environment's fastploy.yaml page, with `fastploy link --previews`, or with `POST /api/v1/stacks/:id/previews` and `{ "enabled": true }`. A pull request into the linked branch then gets an **Environment Preview** when it opens, reopens or gets a new commit; one that is open already gets it at its next commit. It is an Environment of the same Project on the same Compute, named after the pull request, such as `PR #12`, that runs every service of the file at the pull request's latest commit.

- Every new commit on the pull request deploys there, as a push to a branch that deploys on push would: the plan applies unless the file is invalid or a change is blocked. The Environment Preview has its own fastploy.yaml page with its plans and deployments.
- Databases and Volumes start empty, never with data from the Environment it previews. Services get generated domains with the pull request in them, like `shop-web-pr-12.northwind.fastploy.app`; the file's `domains` and `backup` are left out, since your domains and backups belong to the Environment it previews.
- Each service deploys with its Preview variables, never with the variables, shared variables or Zeeli Vault values of the Environment it previews. Set them with `fastploy env set NAME --service web --preview`, or under Settings, Previews on the service's App. A service whose secrets are not among its Preview variables waits for them, as in any Environment; setting one deploys the waiting preview at once, without a new push.
- Fastploy keeps one comment on the pull request up to date: which Preview variables the preview waits for, by name, with the command that sets each, then whether it is deploying, its address once it runs, or why it failed.
- When the pull request closes or merges, Fastploy deletes the Environment Preview with its Apps, databases and Volumes. Turning previews off deletes every open one.
- Pull requests from forks never get one, since their code would run with your Preview variables. At most 5 run at once. A pull request over that limit gets none; once another closes, push to it or reopen it to get its own.

## Changing what the file sets

Nothing on an App is read-only, and the file stays the source of truth. Each field the file sets carries the "In fastploy.yaml" mark. Saving a change to one asks how to keep it:

- **Save and open a pull request**, the default: the change applies now, and Fastploy opens a pull request that writes it to fastploy.yaml on the branch the Environment follows, such as "Set web's replicas to 3 in fastploy.yaml". The plan check runs on it, and merging it applies it like any other push.
- **Save as a temporary override**: the change applies now, and the field shows "Differs from fastploy.yaml" until the file applies again, which puts the file's value back.
- **Stop managing it in the file**: the change applies now, and the pull request removes the key from fastploy.yaml, so the setting stays as set here.

The pull request changes only the lines it must; comments and the rest of the file stay as they were. A key an Environment can change under `environments` (`domains`, `expose`, `public`, `protection`, `traffic`, `replicas`, `autoscale`, `resources`, `env`, `backup`) is written to that Environment's section when the file sets it there, or when other Environments follow the same file, so a change to Production never reaches Staging. A variable whose new value holds a reference, such as `${{db.DATABASE_URL}}`, or a plain setting such as `LOG_LEVEL=debug`, is written to `env`. A value that looks like a credential (such as a URL with a password, or any value under a name ending in `PASSWORD`, `PASSWD`, `SECRET`, `SECRET_KEY`, `SECRET_ACCESS_KEY`, `PRIVATE_KEY`, `TOKEN` or `API_KEY`), or a name the file already lists under `secrets`, never appears in the file or the pull request: the variable moves to the service's `secrets`, the pull request says so ("API_KEY moved to secrets; its value stays in Fastploy"), and the value stays in Fastploy. Removing an extension on the database's Extensions tab removes it from `extensions`. Changing which variables are Used at build writes `build.env` and leaves the rest of `build` as it is. In the variables editor, the rows of variables the file sets carry a lock marked "In fastploy.yaml", or "Differs from fastploy.yaml" once you change them, and stay editable.

The Environment's fastploy.yaml page lists every setting that differs from the file under "Changed in the dashboard", with its value in the dashboard and in the file (a variable's value is never shown), and **Write to fastploy.yaml** opens one pull request with all of them. Its plan says which of them applying puts back to the file's value.

Until an owner of the GitHub account accepts the Fastploy GitHub App's permission to write to repositories, Fastploy cannot open these pull requests: it links to GitHub's editor for the file instead, and says what to change there.

An image's tag or digest changes without asking, as CI deploys it with `fastploy deploy --image`, the App's Deploy hook or the REST API; the repository stays the file's. Delete App is unavailable for an App the file declares: remove it from the file, which unlinks it once applied, then delete the App. Everything the file does not mention, such as the security context or a domain's Cloudflare proxy, is the dashboard's, and removing a key from the file hands that setting back to the dashboard with its current value.

Agents do the same through the REST API: `POST /api/v1/apps/:id/file-overrides` with `{ fields }` keeps a change as an override, `POST /api/v1/apps/:id/file-proposals` with `{ fields, mode: "write" | "remove" }` opens the pull request, `POST /api/v1/stacks/:id/file-proposals` writes every override back, and `POST /api/v1/stacks/:id/secrets` sets a secret the plan waits for.

## Starting from what runs

`fastploy pull` writes `fastploy.yaml` from an Environment as it runs today, so Apps made in the dashboard move onto a file. `fastploy pull --pr`, or exporting the Environment to a repository in the dashboard, opens a pull request that adds the file to the repository's default branch instead. Variables with references, and plain settings such as `GREETING: hello`, are written into `env`. A credential becomes a `secrets` name, never its value: a value that looks like one (an API key, a token, a private key or a URL with a password), a variable whose name ends in `PASSWORD`, `PASSWD`, `SECRET`, `SECRET_KEY`, `SECRET_ACCESS_KEY`, `PRIVATE_KEY`, `TOKEN` or `API_KEY`, and each Zeeli Vault variable the service selects. A web service without a domain is written with `public: false`, so it stays private. Docker build arguments stay in the dashboard, since the file would show their values; a comment names each service that has them, and they stay until the file sets `build.args`. The variables marked Used at build are written to `build.env`. Apps the file cannot express yet are left out with a comment that says why.
