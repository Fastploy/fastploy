# Backup Architecture

## Modules

### Backup control

TypeScript Module responsible for Organization authorization, policy persistence,
starting the runner's tasks, reading their results, retention, and UI data. Its
Interface accepts metadata only.

### Backup runner

Go Module executed inside a Compute as an Agent task (`task.run`): a Backup's on
the database's Server when it can, a restore's on the target's, a restore test's on any Apps
Server with room, with a throwaway copy of the database as the task's sidecar, reached on 127.0.0.1. Its
narrow Interface accepts one immutable run specification, a file of the task's sealed bundle at
`/run/fastploy/spec.json` in tmpfs, and prints one completion record as the last line of its
output, which the task's result carries. Implementations provide database
engines, streaming authenticated encryption, S3-compatible storage, cancellation,
progress, and restore verification.

### Volume backup

A Volume Backup is a backup runner task on the Volume's Server. The Agent takes a snapshot of
the Volume's image (one reflink while its filesystem is frozen, so it is consistent as of one
instant, `volume-snapshot.service.ts`), the runner reads the Volume's files from it read-only
and uploads them with a credential that writes only its run's folder, and the snapshot is
deleted when the run ends. A Volume keeps at most 10 snapshots; restore points are the ones
someone took. A failed snapshot never counts: its Server deletes whatever it left at once,
since an Agent that stopped mid-snapshot may have made it all the same, and the Volume lists
only its latest failed restore point, with its reason, until a later one is saved.

### Connection pooling after a restore

A restore may bring back data older than the database's pooling, or a dump of a database without
it, so PgBouncer could not sign clients in. The worker gives a pooled database its role, function
and grants again once a restore into it ended and whenever a new Replica of it is ready, as after
a deploy (`src/worker/jobs/pooled-databases.service.ts`, every 10 seconds; one that fails is tried
again after a minute). A rollout never waits for it.

### Continuous PostgreSQL

PostgreSQL 17 to 19 Apps get native physical protection on Agent tasks from a continuous schedule. A
Production database gets one by default beside its daily one, in the same storage, unless it ever
had one or its settings don't bound the WAL it keeps (`max_slot_wal_keep_size`). Scheduled backups
create a Full Backup followed by bounded incremental chains (`summarize_wal`): a new Full starts
after 6 incrementals, after 7 days, or with a new WAL generation. A WAL stream, a Replica of role
`BACKUP` on the database's Server, receives WAL through a persistent replication slot, keeps it in a
spool on that Server, and uploads finished segments, oldest first, and, while none of those waits,
the one in progress once a minute, or every 5 seconds when the schedule says so (`walUpload`), and
at once when the database stops, with a credential that writes only the policy's WAL prefix and that
the Agent renews without a restart; with no valid credential, the WAL waits in the spool. Every swap
of the database's Volume (a restore, a PostgreSQL upgrade, either's Undo) starts a new WAL
generation, a folder of its own whose first base backup the worker starts at once. An incremental
Backup reads its parent's manifest with a read-only credential of its own. Every segment and
timeline history file has authenticated, Organization-scoped metadata.

The archive is only as good as its first missing segment, so **its end is its usable end**: the
last commit before that segment. Every restore, Test restore and Server-loss decision goes by it,
never by the newest upload. The runner finds it (`physicalpostgres/wal_archive.go`), and the
control plane finds the same one from the storage's listing (`wal-archive.utils.ts`), both tested
against `testdata/wal-archives.json`. The Backup itself holds the segment it ended in, so the WAL
counts from the next one on, along the newest timeline that descends from the Backup's, and a
segment in progress counts only as the last. A segment whose record, parts list or data is gone or
damaged is missing. Each record says when the last commit up to its file was made (`dataUntil`,
read with `pg_waldump`) and, for the segment in progress, up to where it holds WAL (`reachedLsn`).

A commit's time can't say whether anything is missing: an idle database's last commit is hours old
though its archive is whole. So once a minute the stream asks the database where its WAL ends
(`pg_current_wal_flush_lsn()`) and, once the archive holds that position, writes the time it asked
into the generation's `confirmed.json`: **every commit made until then is in the archive**. It is
one signed object, overwritten each time (`physicalpostgres/wal_confirm.go`), so it needs neither
the Server nor the control plane when it is read. A reader checks it against the usable WAL and
drops it when that lacks the position. Two times follow, always stated apart: the last commit, and
until when nothing is missing.

A Server's clock may be wrong, and one that is ahead would make a stalled stream look like one that
keeps up, so whether a confirmation is recent is never judged by the time it states. It also says
how long after asking the storage received it at most (`storedWithinMs`, a duration the runner
measures, with its upload given up after 20 seconds), so one stored late never looks new. The
control plane counts back from now: by the object's age, which is the storage's `Date` less its
`Last-Modified`, both the storage's own clock, and by that duration. A confirmation from the
storage's future, or one whose age the storage doesn't say, counts as none. The time it states is
what recovery targets and the commits' times are compared with, as those are the Server's clock too.

- A restore replays up to the usable end, never past a gap, and its log and `recoveredLsn` say
  where that was. A time after both the last commit and the confirmation is refused before anything
  is stopped, naming the latest time.
- A segment still missing 15 minutes after WAL behind it arrived never comes: a **hole**. Until
  then a Test restore passes with what the archive restores; a hole fails it with
  `WAL_ARCHIVE_HOLE`, and a restore to the latest data of a running database is refused. A new
  Backup starts after the hole.
- "Restorable up to" is the time until which a passed Test restore held every commit
  (`completeUntil`), so it never lies past a gap and an idle database doesn't look behind.
- After a Server loss the database relocates by itself only when the confirmation is less than 5
  minutes older than the loss, whatever its commits' times. Without one, its newest Backup's start
  counts, as a Backup holds everything written before it.

The stream uploads up to 4 segments side by side and records each once every one before it is
recorded; at the first that fails it stops and tries again from there. So nothing ever lies
behind a gap of its own making.

Storages charge for requests, so a stream that never ends must make few. A segment that fits one 8 MiB
part, as most do, takes three (its data, its parts list, its record), and the confirmation one more a
minute. A database that always writes a little so takes about 173,000 requests a month, less than a
dollar at $5 a million; every 5 seconds it takes about 1.6 million, some $8. A database that writes
more than a segment a minute adds three requests for each.

What a Server loss costs is the data written since the usable
end, measured with the real uploader in a container with the stream's limits (1 CPU, 512 MiB), 60
ms a request, 40 MB/s a connection, and segments that compress to half, over 60 seconds of writes
(median, then most):

| The database writes | One at a time, the segment in progress ahead of waiting ones | One at a time, in order | 4 at once, recorded in order |
| --- | --- | --- | --- |
| 10 MB/s | 1.9 s, 3.0 s | 1.9 s, 3.0 s | 1.9 s, 3.0 s |
| 30 MB/s | 6.6 s, 10.6 s and growing; a gap 82% of the time | 7.6 s, 14.2 s and growing | 1.5 s, 2.2 s |
| 60 MB/s | 16.9 s, 33.6 s and growing; a gap 89% of the time | 18.1 s, 35.5 s and growing | 1.5 s, 2.1 s |

Six at once gains nothing more. Four take about 220 MiB, as each streams its segment from the
spool in 8 MiB parts with a 1 MiB compression window.

Restores resolve the exact Full-plus-incremental ancestry, verify each native manifest,
combine the chain with `pg_combinebackup`, then optionally replay the archive's usable WAL. All
of it happens inside the new Volume: the runner unpacks one incremental Backup at a time beside the
database, combines the two by sharing their blocks (`--copy-file-range` on XFS), and deletes it
before it unpacks the next, so a long chain takes no more room than its largest incremental.
Recovery modes are selected recovery point, latest protected data, or explicit UTC time.
The source Database is not required to be reachable during physical restore.

Latest protected data is the database as the restore stopped it. The restore stops the
database before the runner starts, saves its Volume, and binds that copy read-only into the
runner, which reads the shutdown checkpoint from its control file, waits up to 10 minutes for
the WAL stream to upload every segment up to it, none missing (`pg_waldump` finds the record in
the archive), and replays to it; the restore reports `recoveredLsn`, `stoppedLsn` and the last transaction's
time. A database that did not shut down cleanly has no known end: its restore replays to the
archive's usable end, as the recovery after a Server loss does, and says so in its log and
on the Backups page. Commits a client saw are never silently left out: when the archive does
not reach the stop in time, the restore changes nothing and fails with `WAL_NOT_ARCHIVED`.

A restore never stops an App for an outcome it could have known. Every other kind writes its new
image first and stops the Apps only to save and swap. A restore to the latest data stops first, so
beforehand it is refused, naming the latest time this Backup reaches, when:

- its Backup is of an older WAL generation, whose archive the stream no longer writes to: the
  message and the dialog name the newest Backup of the current one;
- continuous backups are paused, or WAL is missing from the archive;
- the database runs and its stream has not confirmed the archive for 5 minutes. A database that
  doesn't run can't be asked, so it is restored without one;
- part of the chain is gone from the storage, or the storage gives its runner no credential.

Every restore of a Volume is also refused, both when it starts and again just before its Apps stop,
while its Server could not save the Volume: less than 20% of the Volume space is free, or it keeps
10 snapshots none of which may be deleted. Its room is checked when it starts too ("Room").

## Artifact commit protocol

1. Runner writes fixed-memory encrypted stream chunks.
2. Large artifacts roll across provider-safe multipart objects.
3. Every committed object records byte length and SHA-256.
4. Runner writes the part manifest last. Its presence is the atomic completion marker.
5. Runner writes a versioned recovery sidecar containing non-secret metadata.
6. Fastploy marks the run completed only after the runner's result, read from the end of its
   task's output, names the run's artifact and object key, the metadata sidecar, the stored
   size, and the SHA-256, and the control plane, with its own key, finds the part manifest
   with that size and SHA-256, every part, and the metadata in the storage. A run that
   stopped halfway left no part manifest, so a partial dump never counts as a Backup.
7. A run's credential writes only its run's prefix and cannot delete, on Fastploy Backups
   and on an own bucket alike (R2 signed credentials, STS session policies). The worker
   deletes what a failed or canceled run wrote, then retries the run as a new task while the
   schedule allows more attempts. A bucket that can mint no limited credential (`KEY`
   scoping: S3 other than R2 or Amazon S3, without a role) hands the runner its key, which
   reaches and deletes the whole bucket, so only a Production Environment's Apps, never a
   preview's, use it, as the Storage Connection's page says: a schedule of another
   Environment's database or Volume is refused when it is saved, a restore into one when it
   is asked for, and a run of one saved before fails to start (`SCHEDULE_FAILED`) with
   nothing sent to a Server (`assertMayHoldStorageKey` in `backup-policy.utils.ts`, checked
   again by `backupStorageService.runCredentials` for the App each run's task runs for).

## Scheduling

Policy reconciliation registers UTC schedules in the Fastploy process. Every scheduled
run uses the exact cron fire time as a database-unique slot. On restart, Fastploy starts
the latest missed slot once. Manual and scheduled execution start tasks from the same
immutable template. A control-plane outage does not stop a task already running on its
Server; a missed schedule starts after Fastploy returns, and the worker reads every task
that ended meanwhile on its minute tick.

Runners print sanitized structured status and write completion sidecars. Fastploy does not
rebuild missing metadata from those sidecars; the control-plane backup restores it.

## Restore

Database restore streams directly from storage into the engine-native restore process.
PostgreSQL restore runs single-worker `pg_restore` from the stream and needs no
materialized archive; parallel restore is not implemented. A logical Backup restores into
any database of the same engine and the same or a newer version, on any Compute of the
Organization.

A PostgreSQL dump names roles but holds none, as they belong to the server. `pg_restore` so runs
without owners and grants, which would fail at the first role the database lacks, and the runner
then gives them back from the dump's table of contents
(`backup-runner/internal/engine/postgres_permissions.go`): owners, grants and default privileges
of every role the database has. What a missing role owned belongs to the App's role, and its
grants are left out. A row policy or user mapping for a missing role restores with a role made for
the restore, dropped again at its end. Emptying the database first takes back the default
privileges the target had, so the restored tables get no grant the dump lacks. Undo restore and the
saved copy put back after a failed restore go the same way. `psql` runs these statements and could
run programs in the runner, so it gets only plain SQL: a statement from the dump with a backslash,
a colon, a string, a comment or a zero byte outside its quoted names is left out, names the runner
writes itself are quoted identifiers or escape strings, and `\restrict` turns `psql`'s own commands
off where its version has it.

Volume restore writes the Backup's files into a new image on the Volume's Server, stops the
Volume's Apps, saves the current Volume as a snapshot, swaps the new image in one step, and
starts the Apps again, on each tick until the Volume's Server accepted their deploys; Undo
restore swaps the saved snapshot back, with every write the Apps made before they stopped. The image the restore replaced is deleted from the
Server, never quarantined.

### Room

A container's own files are on its Server's root disk, which every App there needs, so no
restore writes its data there. A restore fills its new Volume, and every Test restore fills a
throwaway Volume: an image in the Server's volume filesystem, which holds no more than its size
and which the Agent refuses when the images already there leave too little. The sizes come from
`restore-room.utils.ts`:

| Restored | Room |
| --- | --- |
| Volume Backup | its files' bytes and 5% more, 8 KiB for each file and 512 MiB, at most the Volume's size; when files that share blocks (copies made by reflink) take more apart than the Volume holds, the Volume's size and that excess |
| Continuous PostgreSQL | the most it holds at once: the database as each incremental Backup was taken with that Backup beside it, or the database with the WAL it replays and what that grows it to, at most the Volume's size; then 5% and 256 MiB more |
| Database dump, tested | what the database's Volume takes and 10% more, at most the Volume's size, with 2 GiB more for its WAL or journal and the indexes it sorts |
| Database dump, on another Server | what the database's Volume takes and 10% more, at most the Volume's size, as much again for its WAL and the indexes it sorts, 2 GiB at most, and for MySQL the dump's size for its binary log |

A 10 GiB database's Full Backup takes 10.75 GiB, for example. Every base backup records the
database's size (`BackupArtifact.fileBytes`) and every Volume Backup the excess (`excessBytes`).

A restore's new image is as large as its Volume, or larger when the restore needs the room
(`restore-room.service.ts`): a nearly full database comes back with nobody there to enlarge its
Volume first, above all after its Server is lost. A restore on another Server looks for that room
when it chooses the Server. An image never shrinks, so the Volume keeps the size
(`AppVolume.imageSize`, over the `size` asked for): the dialog of "Restore on another Server", the
App's events and its Volumes tab say so. A throwaway second Volume for the chain would not avoid
it: the combined database shares blocks with its Backups only inside one filesystem, so it would
take twice the database instead.

A restore is checked before it is created, so before any App stops: its image has to fit beside
the Volume it replaces, and what it writes has to leave a fifth of the volume filesystem free, as
it saves the Volume once it has written. One to the latest data saves first, so a tenth is enough.

A dump restores into its running database, in the database's own Volume, so the runner checks that
Volume before it empties anything. Both the Backup and the copy saved first have to fit, the copy
after the Backup failed to load, with a twentieth of the Volume (64 MiB to 1 GiB) left free:

| Engine | Room in the Volume, beside what else is there |
| --- | --- |
| PostgreSQL | the data and 25% more for the indexes it sorts, and its WAL: 120% of the data, at most twice `max_wal_size` |
| MySQL, MariaDB | the data and 30% more for pages a load fills less, and the dumps and 10% more when the server keeps a binary log |
| MongoDB | the data and 10% more, its journal: 150% of the data, at most 3 GiB, and the free room it asks for before it builds an index (500 MiB by default) |
| ClickHouse | the data and 10% more, and as much again, at most 64 GiB, for the parts it merged, which it keeps for eight minutes |

The data is the database's size as the Backup was taken (`BackupArtifact.fileBytes`), or reckoned
from the dump for a Backup without one. Emptying the database gives its present data's room back;
its logs stay. Redis has no dump: its Volume Backup restores into a new image.

A runner that finds too little ends with `VOLUME_TOO_SMALL` and how much is missing, having changed
nothing. The Volume then grows while the database runs, with a tenth of the volume filesystem left
free, the App's events say so, and the restore's next task starts
(`database-restore-run.service.ts`). When the Server has no room to grow it either,
the restore ends with the sizes. A Backup that is larger than the Volume and its Server's room is
refused before the database is even saved.

While the Backup loads, the runner stops it before the Volume is full, since PostgreSQL crashes on
a full disk. A restore that fails once the database is empty, for that or any other reason, or that
is stopped then, loads the saved copy by itself and ends saying so. When that fails too, the restore
keeps `databaseEmptied`: retention keeps both Backups, and Undo restore loads the saved copy
without saving the empty database first, growing the Volume when the database is down because it is
full. Another restore, or an upgrade's Undo, that brings back data from before then clears it, so
that Undo never replaces it unsaved.

A Test restore leaves a fifth free, since below that its Server can take no snapshot. It runs on
the first Server with room, the Volume's or the database's own first. While only other Test
restores take the room it waits for them, a day at most; with room nowhere it fails with
`NO_ROOM_TO_TEST`, the size it needs and what each Server has.

A Test restore that a schedule started also waits, with no Alert, while no Server is open for one
and while the Servers that could take it wait for their Fastploy OS update. The next one of its
schedule replaces it, so waiting ones never pile up or hold back retention. One that a person
started is refused at once with the reason.

While it runs, three guards stop it with its Server healthy. The runner watches the Volume its
throwaway database fills and ends with `DISK_FULL` before that database hangs on a full disk.
The control plane stops a Test restore below a tenth free and a restore below a twentieth
(`SERVER_LOW_ON_SPACE`), by the Server's storage report. And its image holds no more than its
size. However it ends, also when its Server restarted or its task is gone, the image is queued for
deletion. None of the codes of this section says that the Backup is damaged.

A Backup needs no such check: it streams from the database or the snapshot to the storage, and
a continuous schedule's WAL waits in a spool of at most 1 GiB.

### Steps

A Volume restore takes each step on the Agent's report that allows it: the image made, the Apps'
containers stopped, the snapshot taken, the runner's task ended, the Server connected again. The
report's signal reaches the worker at once, and the minute tick takes the steps whose signal was
lost. Both go through one lock per restore, so no step is taken twice. A Volume move and a
PostgreSQL upgrade work the same way. While a Server still deletes Volumes to make room for an
image, the restore, Test restore, upgrade or move that waits for it says so, whether the control
plane holds the image back or the Agent refused it.

Database verification (the restore test) restores the full artifact into a disposable
copy of the database: its current Deployment's spec with no checks, the throwaway Volume where
its data goes (the Agent's `tasks.sidecarVolumes`, so on Servers with an older Fastploy OS a
scheduled test waits for its update and a person's asks for it), and a database, user and password of its own, with the PostgreSQL extensions the Backup's
Deployment had mounted. The runner reports its size, tables, schemas and extensions; the
test fails when the restored database lacks an extension the backed-up one had
(`EXTENSIONS_MISSING`), or shrank against the test before it. By default it runs after every
Backup.

A Volume Backup's Test restore is a restore that replaces nothing (`volume-verification.service.ts`):
a Server makes a throwaway image with room for the Backup's files, the runner's task writes
the Backup into it as root with a credential that only reads the schedule's Backups, checking
every file's SHA-256 against the archive's manifest (`VOLUME_MANIFEST_MISMATCH` otherwise),
and the control plane then compares the files and bytes it wrote with those the Backup
recorded when it was taken (`VOLUME_FILES_MISMATCH`) and with the test before it, as for a
database. However it ends, the throwaway image is queued for deletion; until then the
Server's storage reports count it as known, so it is never quarantined. A Volume's schedule
tests its latest Backup every Sunday at 04:30 UTC by default; failures raise the same Backup
failed Alert as a database's.

A runner whose disk, or whose database's disk, fills up fails with `DISK_FULL`, read from the
write that failed or from what the database's tools printed, never with the `STORAGE_FAILED` that
says a Backup's files are missing or damaged. Its message says what to make larger, the Backup of
a full disk is not retried, and the schedule's alert says the latest Backup could not be tested
rather than that it failed its test.

A restore first takes the Backup "Saved before restore" of the target, then mounts the
catalog extensions the Backup's Deployment had into the target, then restores; Undo restore
restores the saved Backup the same way, unless the restore left the database empty ([Room](#room)). Physical PostgreSQL verification runs the runner on any
Server of the Compute with room: it rebuilds the chain in the throwaway Volume, starts
a real PostgreSQL server from the runner's PostgreSQL tools, waits for readiness, and runs
`SELECT 1`, then reports its tables and extensions; as for a logical Backup, the test fails with
`EXTENSIONS_MISSING` when it lacks an extension the Backup recorded, which every base backup does.
A Test restore of the schedule's newest Backup, whoever starts it, also replays the WAL of its
generation to its end, and keeps where recovery stopped (`recoveredLsn`), the time of the
last transaction it replayed (`recoveredAt`) and the time until which it held every commit
(`completeUntil`); an older Backup is restored as it was taken. The
Backups page and `fastploy backups list` say a continuous schedule is "Restorable up to" the
latest `completeUntil` of a passed Test restore of a Backup still kept. The control plane does not
list the bucket's WAL, so WAL archived since that Test restore is restorable too but not shown
until the next one. A physical restore is a Volume restore: the runner, as root, writes the chain and
the WAL to replay up to the chosen time into a new image on the database's Server, owned by
the database's user; the database stops, the Agent saves the current Volume as a restore point, swaps the new
image in, and the database starts on it, recovering to the time. Undo restore swaps the saved
copy back. A failure before the swap leaves the database as it was.

## Encryption

Artifacts use a versioned chunked AES-256-GCM format (`FPBACK02`). Each artifact receives
independent salt and nonce material. Keys are derived with PBKDF2-SHA256 from the Backup
schedule's recovery key, the artifact ID, and the salt. Authentication failure is a hard
corruption error.

Recovery metadata is stored beside the artifact. Secret recovery material remains
encrypted in Fastploy and is sealed only into a run's task, to its Server's key. A signed recovery
package escrows a Backup schedule's recovery key and storage location; schedules on
Fastploy Backups have none, since their bucket is not the customer's. Fastploy does not
rebuild metadata from bucket sidecars; the control-plane backup restores it.

## Fastploy Backups

[ADR 0019](../adr/0019-fastploy-backups.md) records the decision. Objects live below
`organizations/<organization>/backup-policies/<policy>/runs/<run>/` in one R2 bucket of
Fastploy's account (`FP_BACKUPS_R2_*`). The control plane keeps the parent key and signs a
temporary credential per task: a backup may write, read, and use multipart uploads in its own
run's prefix; a restore or restore test may read and list the policy's prefix. Only the
control plane deletes: the worker's retention removes an expired run's prefix and, for
Continuous PostgreSQL, the WAL no kept Backup needs, in Fastploy Backups and in an own
Storage Connection alike, and a sweep at 05:30 UTC
removes failed or canceled runs, runs retention deleted, what deleted schedules still store
(their backups and WAL, which deleting a schedule or its App already removed unless the storage
failed), and objects over 7 days old whose schedule record is gone. Each
Organization may store 10 GB per connected Server, at least 10 GB; a full allowance refuses
new Backups except the one a Restore takes first.
