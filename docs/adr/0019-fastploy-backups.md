# ADR 0019: Fastploy Backups, platform storage for database backups

Status: Accepted. Amended 2026-09-27 (below): fastploy.yaml now moves a schedule to other storage by
starting a new one, instead of blocking the plan as the Decision describes.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): backups run as Agent tasks; the PostgreSQL WAL
stream runs as a supervised task with per-prefix credentials, so Continuous PostgreSQL no longer needs a bucket of its
own and is on by default; every Volume gets a daily Volume Backup by default. Since the amendment of 2026-12-19 (at the
end), a new database has one default schedule, the daily one; the amendment of 2026-12-27 adds Continuous PostgreSQL to
Production again.

## Problem

Backups needed a Storage Connection: the Organization's own S3 or R2 bucket and a pasted access key.
Until someone created one, `backup:` in fastploy.yaml failed to apply, and an agent setting up an
application had to stop and ask for keys it may not create. Databases without `backup:` had no backups
at all. Managed databases elsewhere (Neon, Supabase, Railway) back up without any setup.

The Organization's keys also live in its Servers for as long as a backup runs, and continuously for WAL
streaming. Anyone with root on a Server can read them and delete every backup in the bucket.

## Decision

**Every Organization has Fastploy Backups**, a Storage Connection that exists from the start. It stores
backups in one R2 bucket of Fastploy's own Cloudflare account, below `organizations/<id>/`. Own buckets
stay available and are chosen by name.

**Servers never hold a lasting key.** The control plane keeps one parent R2 key and, for every job,
signs a temporary credential locally, as Cloudflare documents: bound to the bucket, to the job's
policy prefix, to the S3 operations the job needs, and to a lifetime that covers the job's deadline.
The credential names its operations and no scope: R2 refuses a token that carries both
(`InvalidArgument: X-Amz-Security-Token`), which only a test against the real bucket showed.

| Job | Operations | Prefix |
| --- | --- | --- |
| Backup | Write, multipart, read. No delete. | Its own run's, `runs/<run>/` |
| Restore, verification | Read, list | The policy's |

**Only the control plane deletes**, with the parent key: retention removes an expired run's prefix at once,
and a daily sweep removes what no backup needs, namely failed or cancelled runs, runs retention deleted,
the backups of schedules deleted a week before, and those of databases gone for a week. A Server that is
taken over can therefore add a backup but neither overwrite nor erase one. The sweep leaves alone every Organization its
control plane does not know, so a development control plane pointed at the production bucket deletes
nothing, and a run of a live schedule the database does not know, as after restoring an older control-plane backup.

**Each Organization gets 10 GB per connected Server**, measured as the size of the backups it keeps
there. When that is used up, new backups to Fastploy Backups are refused with the reason, which opens
the failed-Backup Alert; nothing is deleted beyond what retention keeps. Retention runs before each
refusal, so keeping fewer Backups frees space for the next one. The Backup a Restore takes first always
runs. The Integrations page and `fastploy backups storage` show the space used. Once billing exists,
paying for more is the third way out.

**Production databases are backed up by default**, except Redis, which holds a cache or data an App can rebuild and has no backup engine: every day at 03:00 UTC, the last 7 kept, on the
Organization's Fastploy Backups. The default only starts a schedule where none exists; a schedule changed
or paused in the dashboard stays so. `backup: false` turns it off; `backup:` sets the schedule and the
retention, which the file then keeps. A schedule keeps its storage, so a file naming another one blocks
the plan with the reason instead of failing the apply. Other Environments are backed up when they ask.

**Agents can see where backups go.** `fastploy backups storage` lists the Storage Connections, Fastploy
Backups first; a plan says where each database's backups go; `fastploy validate` refuses a storage name
the Organization does not have and lists the ones it has.

**Volume and Continuous PostgreSQL backups keep needing an own bucket.** Longhorn holds its target's key
continuously in `longhorn-system` and prefixes it per Compute, not per policy, so it cannot take narrow
credentials yet. A continuous WAL stream never ends, would need its credential re-signed and the
streamer restarted, and its size is not recorded, so the allowance could not measure it. Continuous
PostgreSQL is the paid tier this can become once billing exists.

**Configuration**: `FP_BACKUPS_R2_ACCOUNT_ID`, `FP_BACKUPS_R2_BUCKET`, `FP_BACKUPS_R2_ACCESS_KEY_ID`
and `FP_BACKUPS_R2_SECRET_ACCESS_KEY`. Until they are set, Fastploy Backups is not offered and backups
need an own Storage Connection, as before. Unset later, it is no longer offered, and backups still
scheduled on it are refused with the reason, which opens the failed-Backup Alert.

**Deleting a schedule on Fastploy Backups** keeps its backups available to restore for 7 days; then the
sweep deletes them. They stop counting against the allowance at once.

## Amendment, 2026-09-27: backups outlive what they protect

An audit of what Fastploy backs up found backups that were lost or went unnoticed:

- **Deleting a database deleted its backups.** Its schedules cascaded with the App, and with them the
  keys the backups decrypt with. Now deleting a database marks its schedules deleted and detaches them
  from the App, like deleting a schedule does. For 7 days the Backups page lists a deleted schedule and
  restores its logical backups into another database; afterwards Fastploy Backups deletes them and an own
  bucket keeps its files, which Fastploy no longer lists. Removing a Compute is refused while such
  backups of its databases are restorable, since it would delete their records and keys.
- **A restore went only into the database backed up.** It now goes into any database of the same engine
  and the same or a newer version the person may change, in any Project, Environment or Compute, when
  they may read the database backed up; a deleted database's backups only an Organization admin restores.
  That also restores a database whose Compute is gone. Continuous PostgreSQL and Volume restores still need
  their own database or Volume.
- **Missing backups raised no Alert.** An Alert only opened when a run failed; nothing opened when no
  run started: an offline Compute, a failing default, a run that never ends. `BACKUP_OVERDUE` opens when
  no backup finished since a slot, one interval after it, at least an hour and at most six. A backup
  that failed its restore test opens `BACKUP_FAILED`.
- **Databases from before Fastploy Backups had no default.** At startup and daily, Production databases
  that never had a schedule get the default; a deleted schedule counts, so a person's decision stands.
  Databases in a fastploy.yaml get theirs when the file applies.
- **The file could not move backups.** A schedule keeps its storage and kind, because its backups and key
  live there, so the plan blocked. Now `backup.storage` or `backup.continuous` changing starts a new
  schedule and deletes the old one only after, and the old backups stay restorable for 7 days.
  Environments may override `backup`, so Staging can turn it off.

Agents get `fastploy backups list` and `fastploy backups run --wait`, to take a backup before a risky
migration. Restores stay in the dashboard: they replace data, which a person decides.

## Amendment, 2026-12-12: restore into a new database

Restoring a Backup to look at old data, to copy a database or to bring back a deleted one needed a database to
restore into, made by hand first, and the restore then replaced its data after saving it.

- **A database Backup restores into a new database.** Fastploy adds a database of the Backup's engine from its template
  (the Backup's PostgreSQL major, or the next one Fastploy runs; the template's version of the other engines, which
  must not be older than the Backup) to an Environment the person picks, the database's own by default, named after
  the database with `-restored` unless they name it. It deploys it, and the restore (`RestoreRun.intoNewDatabase`)
  waits until that Deployment runs, for at most an hour, then loads the Backup as any restore does. Nothing is saved
  first, since the database is empty, and no other database changes; a restore that fails leaves the new database for
  the person to restore into again or delete.
- **Who may.** Adding the database takes what adding an App to that Environment takes; reading the Backup takes what
  restoring it into any database takes: write access to the database backed up, and for a deleted database's
  Backups an Organization admin.
- **Where.** The Backups page offers "A new database" first among the databases to restore into, and it is the
  default for a deleted database's Backups; a database's backup schedules in its Storage settings restore one of
  their Backups the same way; agents get `fastploy backups restore-new`, which asks nothing, since it replaces no
  data. Continuous PostgreSQL Backups still restore only into their own database; their schedule's database
  Backups restore into a new one.

## Amendment, 2026-12-19: deleting is deleting, one default schedule

Deleting a database added on the canvas waited for a last backup of a database that held nothing, and a new
PostgreSQL database showed two schedules backing up at once. This replaces the 2026-09-27 amendment's first point and
the 7 days the sections above keep a deleted schedule's backups.

- **Deleting an App or a database is immediate.** No last backup runs: its pooler and WAL streams stop, then the App,
  its Volumes, its schedules and their backups go. The typed-name confirmation is what protects the data.
- **A deleted schedule's backups go with it,** whether a person deletes the schedule or the App it backs up, in
  Fastploy Backups and an own bucket alike: the control plane deletes the schedule's prefix, its runs and its WAL, at
  once. The schedule's row stays, marked deleted and detached from the App, so a database whose schedule a person
  deleted gets no new default one and the daily sweep knows the prefix is no one's: it deletes whatever a failed
  deletion or a late upload left there, WAL included, without waiting. A deletion a restore still needs is refused.
  On an own bucket the daily try goes on until it worked (`storageClearedAt`), and an Alert says so after a day.
  Deleting a Volume deletes its schedules the same way. A deleted Storage Connection keeps its row without its keys,
  since those schedules' rows and the records of restores name it; one that a Compute's images are in is not deleted.
  There is no restorable deleted database, and removing a Compute no longer waits for one.
- **A fastploy.yaml moving backups turns the old schedule off** instead of deleting it, so moving storage loses no
  backup.
- **One default schedule per database:** the daily logical backup. Continuous PostgreSQL is a schedule a person adds
  (`continuous: true` in the file); ADR 0034 decision 7 is amended accordingly. Schedules that exist stay as they are.
- **A database not deployed yet is not backed up.** A schedule counts once its App has a Deployment that ran (and, for a
  Volume's, once the Volume was made on its Server): the scheduler starts nothing before, "Back up now" says there is
  nothing to back up yet, a pre-deploy backup skips it, and no failed run or overdue Alert appears.

## Amendment, 2026-12-27: Production PostgreSQL is backed up continuously by default

With daily backups only, losing a Server loses up to a day of writes, and the database waits for a person to restore it.
Continuous backups lose a minute and let it move to another Server by itself. They were left off because their stream
uploaded every 5 seconds with five requests each time, about $13 a month for one database that is always written to.

- **A minute instead of 5 seconds, and three requests instead of five:** less than a dollar a month. A person picks 5
  seconds for a database that is worth it.
- **Every Production PostgreSQL database from 17 on gets a continuous schedule** beside its daily one, in the daily
  one's storage, an hour later, its restores tested weekly. It restores to any second of the last 3 days; the daily ones
  reach a week back. It replaces "one default schedule per database" above for
  PostgreSQL. Existing databases get it too, and those of a fastploy.yaml; `backup: false` there still turns all off.
- **Not for** a database that ever had a continuous schedule, one whose daily backups are off, or one whose settings
  don't bound the WAL it keeps for the stream (`max_slot_wal_keep_size`), which could fill its Volume while the storage
  is away.
- **The daily one stays,** since a continuous backup restores only into its own database, never a new or newer one.

## Consequences

- A database deployed from fastploy.yaml has backups without a single extra step.
- Fastploy pays for the storage (R2: about $0.015 per GB-month, no egress fees) until billing includes
  it; the allowance bounds that cost at about $0.15 per Server a month.
- The recovery package of a Fastploy Backups policy cannot point at a bucket the customer can open;
  restores go through Fastploy.
- The runner and the control plane pass a session token with storage credentials; the runner that
  understands it ships before the control plane sends it.
