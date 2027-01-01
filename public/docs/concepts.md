# Concepts

Fastploy uses a small set of words throughout the dashboard, the CLI and these docs.

```text
Organization
├── Projects → Environments → Apps → Deployments
└── Compute → Servers
```

## Organization

Your team's account. It owns Projects, Compute, Domains and integrations. People join it as members with a role, and every key and CLI login acts for one person in one Organization.

## Compute and Servers

**Compute** is infrastructure you connect: one or more **Servers**, machines you rent or own, running Ubuntu 24.04 or 26.04. Fastploy installs and operates everything on them, called Fastploy OS: its own container runtime, storage, the encrypted private network between Servers, HTTPS, backups and monitoring, and it keeps that software updated, so Servers need no Docker. You keep root access and pay your provider for the Servers.

Each Server has roles. Servers with the **Apps** role run Apps, and those with the **Databases** role run databases; a new Server has both. Give a Server only **Databases** and it becomes a Database Server: new databases go there first and no App shares it. You can also choose the Server when you add a database, and move a database to another Server later from its Overview. See [Databases](databases.md). **Web traffic** Servers receive the public traffic, when you choose some. **Build Servers** run only builds, so builds never slow your Apps, and each one adds a build that can run at the same time. See [Builds and Build Servers](builds.md).

Removing a Server moves its Apps to the other Servers first. Apps without a Volume start on another Server before they stop here. Apps with a Volume keep running while their Volumes are copied to the Server with the most room, then stop briefly and start there. Fastploy refuses while that would leave no Server with the Apps, Databases or Web traffic role, while no other Server can take a Volume, such as for lack of room, or while a database without a Volume keeps its data on the Server. While they move, **Keep Server** stops the removal. If the Apps cannot move, removal stops by itself and the Server takes Apps again; its card says why until you choose **Dismiss**. A Volume whose copy failed stays where it was, and its Apps start there again.

## Projects and Environments

A **Project** groups the Apps of one product. It has one or more **Environments**, such as Production and Staging, and each Environment runs on exactly one Compute. Environments keep their own Apps, variables and domains, so Staging never touches Production.

Deleting a Project deletes its Apps one by one, each with its domains, Volumes and backup schedules, and then the Project. That starts at once and runs in the background, which takes a few minutes for a Project with many Apps. Until it is done, the Project's card on the Projects page counts the Apps deleted so far and leaves when the Project is gone. When an App cannot be deleted, the card says why; Fastploy tries again a few times, and once it stops, deleting the Project again retries.

## Apps and databases

An **App** is one thing that runs: a web service, a worker, or a database. Apps come from a GitHub repository, any other Git repository over HTTPS (with a token or a Git Connection) or SSH (with a deploy key Fastploy generates for the App; Fastploy trusts the host keys GitHub, GitLab.com and Bitbucket publish, and those its operator adds), each built automatically or from its Dockerfile, a container image, or a database template: PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse or Redis. An App runs one or more **replicas** and can scale on CPU.

Every App has a **private domain** inside its Environment, like `svc-<appId>`. An App that `fastploy.yaml` declares answers at its service name instead: other Apps reach a database named `db` at `db:5432`. Web Apps also get public **domains**: a generated domain below their Compute's built-in domain, like `web.northwind.fastploy.app`, and custom domains on your own **Domains**, each with automatic HTTPS. A database with **public access** answers clients outside Fastploy at an address of the same kind, over TLS only.

## Deployments

A **Deployment** builds an App on its Compute when it comes from source. During a rolling deployment, Fastploy starts a replacement Replica before taking a healthy one out of rotation. The Compute needs room for the extra Replica. When a Volume cannot be shared, Fastploy stops the old version first. The App is unavailable until the replacement is ready.

A Deployment can be Queued, Building, Deploying, Deployed, Failed, Cancelled or Replaced. Replaced means a newer Deployment took its place. The App itself is Running, Stopping or Stopped. Deploying a stopped App updates it without starting it. Its cron jobs pause until you start it again. Rolling back redeploys an earlier commit with the settings and variables it ran with.

## Variables

An App's **variables** are encrypted and delivered to it at each Deployment. **Shared variables** belong to an Environment, and a **reference variable** such as `${{db.DATABASE_URL}}` reads a value another App offers. Environments can also read secrets from **Zeeli Vault**. See [Variables and secrets](secrets.md).

## fastploy.yaml and Stacks

An Environment can follow a `fastploy.yaml` in a GitHub repository. The file declares its services, and Fastploy creates and changes the Apps to match it. The Apps a file declares form a **Stack**. See [fastploy.yaml](fastploy-yaml.md).

## Volumes, cron jobs and backups

- A **Volume** keeps an App's files across Deployments. It lives on one Server, where every Replica that mounts it runs, and its Backups are what bring it back if that Server is lost. A **shared** Volume is mounted by every replica at once.
- **Server disk.** Volumes take only the disk space their files use, and grow by themselves before they are full: a Volume starts at the size you give it, 2 GB for a database, and grows up to 100 GB unless you choose another limit on its Storage tab. What you delete goes back to the Server. Volumes leave 10% of the disk, between 10 and 50 GB, to the system and container images, twice that on a Server that builds. Monitoring turns a disk amber at 80% and red at 90%. When that part runs low, the Server removes the container images that nothing on it runs, the oldest first.
- A **cron job** runs a command in an App's current Deployment on a UTC cron schedule.
- **Backups** copy a database, on a schedule, to **Fastploy Backups**, Fastploy's own storage, or to a **Storage Connection** of yours: S3-compatible storage such as Cloudflare R2 or Amazon S3. Production databases other than Redis are backed up every day without any setup. The last 7 are kept. The Volumes of Apps are backed up every day too, kept 7 days, except in previews and for a database that has or had a backup schedule of its own. A Production PostgreSQL database of version 17 to 19 is also backed up continuously, keeping 3 days of changes, unless its backups are off; you can add it to any other on the database's Backups, or with `backup` and `continuous: true` in `fastploy.yaml`. Fastploy Backups holds 10 GB per connected Server.
- A **restore point** keeps a Volume as it is now on its Server, for a quick restore from the Storage tab; a Server keeps up to 10 per Volume. It deletes the oldest when it runs short of disk space, or when a backup or a restore needs a place among the 10. A backup is the copy that survives losing the Server. Restoring a Volume, from a restore point or a backup, saves it as it was first. **Undo restore** brings that copy back for up to 7 days, or less when the Server has to delete it sooner, as it does a restore point; what the App writes after the restore is not kept.

## Backups and restores

- Backups need the database's official image, or Fastploy's PostgreSQL image, with a version in its tag: PostgreSQL 12 to 19, MySQL 5.7, 8.0, 8.4, 9 or 26, MariaDB 5 to 13, MongoDB 4 to 9, or ClickHouse 24 or newer. Fastploy refuses a backup schedule for any other version.
- A backup is encrypted on your Server before it leaves, with a key of its schedule's own, and counts only once Fastploy finds all of it in its storage: a backup that stops halfway fails and is deleted. After each one, Fastploy restores it into a scratch copy of the database on one of your Servers to test it, unless its schedule's **Test restore** says otherwise; the test fails when the restored data lacks an extension the database had. The continuous backups a Production database gets without setup are tested every Sunday at 05:30 UTC instead.
- A **Volume backup** is tested every week, Sundays at 04:30 UTC, unless its schedule's **Test restore** says otherwise (after every backup, on its own schedule, or only on request): Fastploy restores the latest one into a throwaway Volume on the Volume's Server, checks every file against the list the backup holds, and deletes the throwaway Volume. The test fails when a file doesn't match, when it restores fewer or more files than the backup listed, or when the Server has no room for a Volume that large, which a restore would also need. The Volume and its App are never touched.
- A schedule deletes the backups it no longer keeps, except one that a restore or a restore test is using, and it always keeps the newest backup that passed a restore test. Once Fastploy starts deleting a backup, it can no longer be restored or tested.
- A **ClickHouse** backup holds every database of the server but its system ones: their tables, views, dictionaries and materialized views, and the rows of the tables. Restoring it replaces those databases and leaves the server's others alone. Users and grants made with SQL are not part of it.
- **Continuous PostgreSQL** streams a PostgreSQL 17 to 19 database's changes to Fastploy Backups or a Storage Connection of yours as they happen, and takes a base backup on its schedule, most of them holding only what changed since the one before, with a full one at least once a week. It restores to any second as far back as its schedule keeps, to the latest change it saved, or to a base backup. Losing the database's Server loses at most the last minute of writes, or the last few seconds when the schedule copies changes every 5 seconds. After a PostgreSQL major upgrade, or its Undo, it starts again from a full backup. While your Server can't reach the storage, it keeps about 3 GB of changes on its disk and sends them once it can again. Past that it starts again from a full backup, and the time in between can't be restored. When the database's Server is lost, Fastploy restores the database on another Server by itself, once the other Servers confirm the loss and only if its backups were confirmed to hold every write less than 5 minutes before it.
- **Restoring to a point in time.** On the Backups page, choose **Restore** on a Continuous PostgreSQL backup of the database, then **Restore to**: **This Backup**, **Latest backed-up data**, or **A specific time** (in the time zone you chose under Settings, to the second, after that backup). Fastploy writes the data into a new Volume on the database's Server, keeps the current Volume as a restore point, and starts the database on the new one; the restore then says the time its data reaches. **Undo restore** brings the Volume back as it was, for up to 7 days or until the Server has to delete the copy sooner. A continuous backup restores into the database it came from, which must run one replica on its own Volume.
- A **restore** replaces the data of a database you choose: the one backed up, or another of the same engine and the same or a newer version, in any Project, Environment or Compute, when you may read the database backed up. Fastploy backs the database you choose up first, so **Undo restore** brings its data back for as long as that backup is kept. For this, the database you choose needs a **Database** backup schedule that is on; add one, or turn it on, under its **Backups** first. Fastploy also turns on the PostgreSQL extensions the backed-up database had, so they come back with its data.
- Deleting an App or a database deletes it at once, with its Volumes, its backup schedules and their backups, in Fastploy Backups and in your own bucket alike. Deleting a schedule deletes its backups too. Restore what you need first: a deleted database's backups can't be restored. A database that never ran holds no data, so its schedules wait for its first deploy.
- Stopping a database pauses its scheduled database Backups. The schedule stays on. When the database is ready again, Fastploy takes one Backup for the latest missed time. Volume Backups and Test restores of existing Backups can still run. If a database Backup is in progress, wait for it to finish or cancel it on the Backups page before stopping the database.
- Fastploy alerts when a backup fails, when one fails its restore test, and when a schedule's backups stop arriving, for example because its Compute is offline.
- The Backups page lists the schedules failing now: a failure that a later backup made up for no longer counts, and a failed restore test counts until a later test passes. Its **Activity** tab shows the last 14 days, with backups that failed for the same reason on a day as one line. Fastploy deletes the record of a failed or cancelled backup after 30 days, and of a backup its schedule deleted 30 days after that; backups that still restore stay listed on their schedule. Resolved Alerts show for 7 days and are deleted after 30.
- Before a risky change, such as a migration, `fastploy backups run db` takes a backup and waits for it; it exits 0 only when the backup completed.

## Previews

A pull request can get a **Preview**: a copy of an App built from the pull request's branch, in the Project's **Preview Environment**, deleted when the pull request closes.

An Environment that follows a `fastploy.yaml` can give each pull request an **Environment Preview** instead: an Environment of its own, named like `PR #12`, that runs the whole file with new databases and is deleted with everything in it when the pull request closes. [fastploy.yaml](fastploy-yaml.md#pull-request-previews) explains how.
