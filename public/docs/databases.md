# Databases

Fastploy runs PostgreSQL, MySQL, MariaDB, MongoDB, Redis and ClickHouse on your own Servers, with generated credentials, a Volume for the data and, in Production, a backup every day. Redis has no database backup: its Volume is backed up every day instead, kept 7 days, except in previews. A database is private to its Environment. Everything on this page that `fastploy.yaml` or the CLI can do, a coding agent can do too.

## Add one

In `fastploy.yaml`:

```yaml
db:
  database: postgres@18
  resources: { cpu: 0.5, memory: 1GB }

web:
  build: { root: . }
  env:
    DATABASE_URL: ${{db.DATABASE_URL}}
```

In the dashboard, choose **New**, **Database**. For an Environment that follows no file, the CLI adds one and starts it: `fastploy db create postgres --cpu 0.5 --memory 1GB`.

## Its disk grows by itself

You do not size a database for the future. Its Volume starts at 2 GB and grows before it is full, while the database runs and without a restart:

- It grows when less than a fifth of it, or less than 512 MB, is free, and sooner while an import fills it fast. Each step makes it half as large again, and at least 1 GB larger.
- It grows up to **100 GB** unless you choose another limit, and only while its Server has room.
- It takes only the disk space its files use, and what you delete goes back to the Server. The size itself never shrinks.
- When it is more than 85% full, because it reached its limit or its Server is full, an Alert opens. Raise the limit, free space, or move the database to a Server with more room.

`volume` and `volumeMax` in the file change where it starts and stops:

```yaml
db:
  database: postgres@18
  volume: 20GB
  volumeMax: 500GB
```

In the dashboard, the limit is on the database's Volume, under **Settings**, **Storage**, **Grows to at most**. The Volumes of Apps grow the same way, with `size` and `max` in `volumes`.

## CPU and memory

A database's CPU and memory do not change by themselves. `resources` reserves them and, with `cpuLimit` and `memoryLimit`, caps them; without a limit the database may use what is free on its Server. `fastploy metrics db --range 24h` shows what it used against that, with findings that say when to raise it. Changing them deploys the database, which stops it for a moment.

`autoscale`, which adds and removes Replicas on CPU, is for Apps. A database runs as one Replica.

## The Server it runs on

Fastploy puts a new database on the Server with the most CPU and memory free, on a Database Server first when you have one: a Server whose only role is **Databases**, which no App shares. To choose the Server yourself, pick it when you add the database in the dashboard, or name it in the file:

```yaml
db:
  database: postgres@18
  server: db-1
```

`fastploy db create` takes the same name as `--server`.

It must be one of the Compute's Servers with the **Databases** role. `server` is read when the database is created, so changing it later moves nothing, and previews ignore it.

To move it later, open its **Overview** and press **Move** beside its Server, now or at a time you choose. It keeps running while its data is copied, then stops briefly for the last changes. If anything goes wrong, it stays where it is. When its Server is almost full, it stops until the move ends, and the dialog says so first.

## Versions, extensions and backups

- **Versions.** PostgreSQL takes the newest release of its major at every deploy. The other engines stay on their exact release until you update them under **Settings**, **Version**. See [Updating a database](dashboard.md#updating-a-database).
- **Extensions.** `extensions: [vector, postgis]` turns on PostgreSQL extensions before the services that use the database deploy. In the dashboard, the database's **Extensions** tab does the same: before the first deploy you choose what the database starts with, and the first deploy mounts and creates those. One that cannot be created stays on the tab with the reason, also in the Deployment's log, and Fastploy tries it again every minute. A copy of the Environment starts with the choices that were still waiting.
- **Pooler.** `pooler: true` runs PgBouncer in front of PostgreSQL, for many short connections. See [PostgreSQL pooler and extensions](fastploy-yaml.md#postgresql-pooler-and-extensions).
- **Backups.** See [Volumes, cron jobs and backups](concepts.md#volumes-cron-jobs-and-backups).

## What an agent can do

| Task | How | Asks you first |
| --- | --- | --- |
| Add a database | `database:` in the file, or `fastploy db create` | With `db create`, no; with the file, yes |
| Choose the Server a new database runs on | `server: NAME` in the file, or `fastploy db create --server NAME` | With `db create`, no; with the file, yes |
| Let its disk grow further | `volumeMax: 500GB` in the file, then `fastploy deploy --json` | Yes, the plan shows it |
| Give it more CPU or memory | `resources` in the file, then `fastploy deploy --json` | Yes, the plan shows it |
| Turn on extensions or the pooler | `extensions` and `pooler` in the file | Yes, the plan shows it |
| See how full and how busy it is | `fastploy metrics db --range 24h --json` | No |
| Query it | `fastploy db connect db -- psql -c 'select 1'` | No |
| Back it up now | `fastploy backups run db --json` | No |
| Restore it | `fastploy backups restore db --backup ID --json` | Yes, it replaces the data |
| Copy old data into a new database | `fastploy backups restore-new db --backup ID --json` | No, the database keeps its data |

Moving a database that already exists to another Server, updating its version and undoing an update are done in the dashboard.
