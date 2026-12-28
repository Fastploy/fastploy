# fastploy.yaml keys

Generated from the model Fastploy validates with; `fastploy validate` checks a file against it offline, and `fastploy schema` prints the JSON Schema.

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

## Top level

| Key | Meaning |
| --- | --- |
| `version` | The file format; always 1. |
| `services` | Services by name. The name is the App's name and its private domain inside the Environment. |
| `environments` | Changes for one Environment, by its slug: a service's domains, expose, public, protection, traffic, replicas, autoscale, resources, env and backup. env merges with the service's; every other key replaces the service's as a whole. |

## Service keys

| Key | Meaning |
| --- | --- |
| `build` | How to build the repository: method (auto, dockerfile or railpack), root (the service's folder; dockerfile and context are read inside it), dockerfile, context and target, build args, and env: the names of variables the build reads, from env, secrets or references. Builds read only those and names starting with NEXT_PUBLIC_, VITE_, PUBLIC_, NUXT_PUBLIC_, EXPO_PUBLIC_, REACT_APP_, GATSBY_ or RAILPACK_; every other variable reaches the service only when it runs. Without args or env, what the dashboard set stays. Without build, image or database, the repository builds automatically. |
| `image` | An image to run instead of building the repository, such as ghcr.io/acme/web, or ghcr.io/acme/web:1.2 for a default tag (latest without one). fastploy deploy --image web=TAG deploys the tag CI pushed, and the service keeps it until this value changes. |
| `registry` | The Registry connection, by name, that pulls image. Without it, the connection whose host and owner match the image most closely pulls it, the oldest first. |
| `database` | A database from Fastploy's template with generated credentials: postgres, mysql, mariadb, mongodb, clickhouse or redis, optionally with its version, such as postgres@18 or mysql@8. Without one, the recommended version. |
| `command` | The start command, as a line split like a shell splits it (sh -c "yarn migrate && yarn start") or an exec array ([sh, -c, ...]). |
| `args` | Arguments for the start command. |
| `port` | The port the service listens on. |
| `ports` | Several ports, as numbers or { port, protocol: udp }. |
| `domains` | Custom domains and path prefixes that reach the first TCP port, such as shop.example.com/api. The domain must be one of the Organization's, pointing at the Environment's Compute; https://app.fastploy.com/docs/domains lists its DNS records. |
| `expose` | TCP/UDP ports published on every Server's public address, for traffic that is not HTTP, such as WebRTC media or QUIC: port, one of the service's ports with the same protocol; public, optional: a free number from 1024 to 65535 other than 22, 53, 80, 443, 5432, 6379, 6543, 27017 and 51820, which belongs to one service, over tcp, udp or both; without it Fastploy picks a free one from 10000 and keeps it; protocol, tcp (default) or udp; and keepClientAddress: true so the service sees each client's own address, which makes it answer only on the Servers running one of its replicas. The firewall opens each one; traffic.allow limits who reaches it while the Compute's lockdown is on. An App that tells clients its port must listen on the public number too. Without expose, the dashboard keeps the ports it set; with it, the file sets them all. |
| `public` | A web service: false gives it no generated domain, and applying removes one it has, so a service without domains stays private. Without public, a generated domain stays once assigned. A database: true opens it to clients outside Fastploy, over TLS only, and false closes it again. |
| `protection` | Who reaches the service's domains: team, only people signed in to Fastploy who can see the App; { password: { username, secret } }, a username and the value of a secret listed in secrets; or none (also false), anyone, which in an Environment turns off the service's protection. An Environment Preview always uses team. |
| `traffic` | Traffic protection on the service's domains, checked on each Web traffic Server before protection and the App: rateLimit (off, normal, strict, or { average, per: second or minute, burst, concurrent }) per visitor, each Server counting on its own, answering 429; allow, the only IPv4 or IPv6 addresses and ranges that may connect besides the Compute's own Apps and Servers, answering 403 to others, which for a database limits public access, and for any service its TCP/UDP ports while the Compute's lockdown is on; and securityHeaders: true for HSTS, nosniff, a strict referrer and same-origin framing. Databases take only allow. Without traffic, what the dashboard set stays; with it, every key it leaves out is off, so traffic: {} turns everything off. |
| `replicas` | A fixed number of replicas. |
| `autoscale` | Replicas between min and max, scaled on CPU; cpu is the target percentage (70) of resources.cpu, which autoscale needs. |
| `resources` | cpu (cores, 0.5) and memory (512MB) reserve that much on a Server; cpuLimit and memoryLimit cap what the service may use. Without memoryLimit it may use all free memory. |
| `healthcheck` | { path, port } for HTTP, { tcp: port }, or { command: [...] }, with interval (15), timeout (5) and startPeriod (0) in seconds, and retries (3). Without port, path uses the service's first port, or 80. During startPeriod the check runs every 5 seconds and its failures don't count: the service is ready as soon as one passes. |
| `predeploy` | A command that runs in the new image before each rollout, such as database migrations. It may take 30 minutes. { command, backup: true } backs up every database the reference variables first and waits for each Backup; a failed Backup fails the deployment before the command runs. |
| `env` | Literal variables and references such as ${{db.DATABASE_URL}}. A literal that looks like a credential (such as a URL with a password), or any literal under a name ending in PASSWORD, PASSWD, SECRET, SECRET_KEY, SECRET_ACCESS_KEY, PRIVATE_KEY, TOKEN or API_KEY, is refused; list it in secrets. |
| `secrets` | Names of variables whose values never appear in the file. A person sets them in Fastploy or Zeeli Vault. |
| `volume` | The size a database's data Volume starts with, 2GB without it. It grows by itself before it is full, while its Server has room, and never shrinks. A size its Server has no room for is refused. |
| `volumeMax` | What a database's data Volume may grow to by itself: 100GB unless the file or the dashboard says otherwise. The same as volume, it never grows. |
| `server` | A database's Server, by name, one of its Compute's with the Databases role. Without it, Fastploy chooses. It is read when the database is created; Move in the dashboard changes it later, and previews ignore it. |
| `volumes` | An App's Volumes: path, the size each starts with, max for what it may grow to by itself (100GB without it), and shared when several Replicas mount it. A Volume lives on one Server, where every Replica that mounts it runs, and keeps the sharing it was created with. |
| `backup` | A database's backups: schedule, a UTC cron schedule; keep, which is required: how many to keep, such as 14, or for how long, such as { days: 30 }; and storage, a Storage Connection by name, Fastploy Backups unless named. continuous: true sets PostgreSQL's continuous schedule and leaves the daily one as it is: it streams the database's changes as they happen, so it restores to any second, and the schedule takes its base backups. Without backup, Production databases other than Redis are backed up daily to Fastploy Backups. Production PostgreSQL from 17 on gets a continuous schedule by default beside any daily one; false turns every schedule off. |
| `pooler` | PostgreSQL only: PgBouncer in front of the database, as true or { size: 30 }, the database connections it keeps open (20 unless set). Services connect through it with ${{db.POOLED_URL}}. |
| `extensions` | PostgreSQL only: extensions to create before the services that reference the database deploy, such as [vector, postgis]. Removing one from the list leaves it in the database. |
| `cronJobs` | Cron jobs by name: a five-field UTC cron schedule, a command, a timeout in minutes (60), enabled. fastploy cron SERVICE and fastploy cron runs SERVICE show their runs of the last 7 days. |
| `depends_on` | Services that deploy before this one. References already imply this order. Services cannot wait for each other in a circle. |

Database engines and the versions Fastploy runs, the recommended first: `postgres` (18 or 19, a volume of at least 2GB), `mysql` (9.7 or 8.4), `mariadb` (12.3 or 11.8), `mongodb` (9.0), `clickhouse` (26.8), `redis` (8.12).

## References

`${{service.NAME}}` in `env` reads a variable another service of the Environment offers, when a deployment starts; `${{environment.NAME}}` reads a shared variable of the Environment. A reference to a missing service, or to a variable that service does not offer, fails the deployment. A shared variable that is not set delivers an empty value, and the deployment log warns about it.

| Service | Offers |
| --- | --- |
| Any | Its own variables, `HOST` (its private domain), `PORT` (its first port), `URL` (its first domain) and `PUBLIC_HOST` (that domain without `https://`) |
| postgres, mysql, mariadb, mongodb, clickhouse | `DATABASE_URL`, `USER`, `PASSWORD`, `DATABASE`, `PORT` |
| clickhouse | `DATABASE_URL` is its HTTP interface, `http://USER:PASSWORD@HOST:8123/default`; its native protocol listens on 9000 |
| postgres with `pooler` | `POOLED_URL`, through PgBouncer in transaction mode; keep `DATABASE_URL` for migrations |
| redis | `URL`, `PASSWORD`, `PORT` |

## Rules

- A service is built from the repository unless it has `image` or `database`; give at most one of `build`, `image` and `database`.
- `image` fixes a service's repository, such as `ghcr.io/acme/web`, with an optional default tag (`latest` without one). CI deploys the tag it pushed with `fastploy deploy --image web=TAG`, without a commit or a build; the service keeps that tag in its Environment until another deploy names one or the file's `image` changes. Another repository is refused.
- Service names are lowercase letters, digits and hyphens, start with a letter, and have at most 40 characters. `environment` is reserved.
- `registry` names a Registry connection and needs `image`; without it, the connection that matches the image most closely pulls it.
- `port` or `ports`, not both; `replicas` or `autoscale`, not both. `autoscale` needs `resources.cpu`, the reservation its target is a share of, also as an Environment's override leaves it.
- Databases do not take `build`, `command`, `args`, `port`, `ports`, `domains`, `expose`, `protection`, `replicas`, `autoscale`, `predeploy` or `cronJobs`; only databases take `volume` and `backup`.
- Only PostgreSQL takes `pooler` and `extensions`. Extensions are the ones Fastploy's PostgreSQL ships: `address_standardizer`, `address_standardizer_data_us`, `autoinc`, `bloom`, `btree_gin`, `btree_gist`, `citext`, `cube`, `dblink`, `dict_int`, `dict_xsyn`, `earthdistance`, `fuzzystrmatch`, `hstore`, `hypopg`, `insert_username`, `intarray`, `isn`, `ltree`, `moddatetime`, `pgaudit`, `pg_cron`, `pgcrypto`, `pg_partman`, `pg_prewarm`, `pg_repack`, `pgrouting`, `pgrowlocks`, `pg_stat_statements`, `pgstattuple`, `pg_trgm`, `postgis`, `postgis_raster`, `postgis_sfcgal`, `postgis_tiger_geocoder`, `postgis_topology`, `postgres_fdw`, `refint`, `seg`, `sslinfo`, `tablefunc`, `tcn`, `tsm_system_rows`, `tsm_system_time`, `unaccent`, `uuid-ossp`, `vector`.
- A name is either in `env` or in `secrets`. Literals that look like credentials, and literals under names ending in PASSWORD, PASSWD, SECRET, SECRET_KEY, SECRET_ACCESS_KEY, PRIVATE_KEY, TOKEN or API_KEY, are refused.
- Schedules are five-field cron expressions in UTC.
- Unknown keys, duplicate keys, merge keys and custom tags are errors, reported with their line.
- The file never names a Project or an Environment: `fastploy link` decides where it deploys, and `environments.<slug>` changes a service for one Environment.
- Deploying never deletes data by itself: shrinking or removing a Volume and changing a service's kind are blocked, and a service removed from the file keeps running until someone deletes it.
- The file is the source of truth. A dashboard change to what it sets opens a pull request that writes it to the file, or lasts as an override until the file applies again; an agent changes the file. Everything the file leaves out stays a dashboard setting.
