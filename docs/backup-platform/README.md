# Fastploy Backup Platform

This directory is the implementation contract for Fastploy backups.

## Product contract

- Database payloads move from a database to a Compute-local backup workload and then
  directly to the Organization's Storage Connection. Fastploy Backups, Fastploy's own R2
  bucket, holds database backups, logical and Continuous PostgreSQL, and is where Production
  databases are backed up by default ([ADR 0019](../adr/0019-fastploy-backups.md)), and Volume backups: every new Volume
  but a preview's is backed up daily there by default, a database's only if the database never had a
  database backup schedule (the one made by default goes once an enabled one covers the
  database; one a person made or changed stays; ADR 0034 decision 8). Defaults are only for what
  never had a schedule: turning one off or deleting it brings no other. A Volume's schedule comes
  with the Volume whichever way it was created (the dashboard, a template, the REST API, a Compose
  import, `fastploy.yaml`); should that fail, the worker's check every 5 minutes, or the Volume's Server
  making its image (`volume-work.service.ts`), adds it.
- Volume payloads move from a snapshot of the Volume, read by a runner task on its Server,
  directly to the selected storage.
- Restore and verification payloads move from the Storage Connection directly into
  Compute-local workloads.
- The Fastploy control plane stores policy, run, artifact, and verification metadata. It never proxies backup or restore payloads.
- Every policy, run, artifact, restore, credential, and object prefix
  is scoped to one Organization. Policies, runs, and restores each belong to one Compute; a
  logical restore may read a Backup taken on another Compute of the same Organization.
- A backup is healthy only after an artifact is complete, checksummed, and restorable.

## Backup types

| Type | Implementation | Consistency |
| --- | --- | --- |
| Database logical | `fastploy-backup-runner` using native database tools | Database-consistent within engine guarantees |
| Continuous PostgreSQL | PostgreSQL 17 to 19 full and incremental physical backups plus WAL streaming | Database-consistent, selectable recovery point, latest, or point in time |
| Volume | `fastploy-backup-runner`'s `VOLUME` engine reading a frozen-and-reflinked snapshot: tar with a SHA-256 manifest, zstd, encrypted | Consistent as of one instant (crash-consistent), not database-consistent; Redis is saved (`BGSAVE`) first |
| Platform | Control-plane backup with restic ([deployment guide](../../deploy/README.md#backups)) | Fastploy control-plane state only |

Logical Backups support PostgreSQL 12 to 19, MySQL 5.7, 8.0, 8.4, 9 and 26, MariaDB 5 to 13,
MongoDB 4 to 9, and ClickHouse 24 or newer. The version comes from the tag of the App's official
image. `SUPPORTED_VERSIONS` in `src/server/backups/backup-policy.utils.ts` and
`backup-runner/internal/engine/plan.go` change together, and a new series is proven with
`tools/verify/verify-backup-runner-e2e.sh` ([Verification gates](verification.md#database-matrix)). A
Backup restores into the same engine at the same or a newer version; for MySQL, MariaDB, MongoDB and
ClickHouse an older minor series of the same major is refused.

Database backup is the primary recovery path for database Apps. A Volume backup is a
separate infrastructure recovery layer and must never be presented as a verified
database backup.

## Data paths

```text
Database -> runner task (Agent)    -> Storage Connection
Database -> WAL stream (Replica of role BACKUP) -> Storage Connection   (Continuous PostgreSQL)
Volume   -> snapshot -> runner task (Agent) -> Storage Connection
Storage Connection -> runner task  -> target database
Storage Connection -> runner task  -> new Volume image -> saved copy, handle swapped in one transaction
```

Saving a Storage Connection lists the bucket, writes a small test file and deletes it, as backups
will, with a 5-second connection and 15-second request timeout. A failure names what to fix: the
bucket, the access key, the secret key, the region, the endpoint or its certificate, the access the
key lacks, or R2 not being enabled on the Cloudflare account (`aws-s3.service.ts`). The form says which
region each storage takes: `auto` for R2, the bucket's region for Amazon S3, and otherwise the
provider's, or `us-east-1` when it names none.

Rotating a connection's keys is editing it with the new ones. The save tests them first. The
copies a Compute keeps between runs (the WAL stream of each Continuous PostgreSQL schedule, the
Compute registry that stores its images in the bucket) hold credentials minted from the keys, and
saving new keys makes every one minted with the old ones due, so the control plane mints new ones
at once and hands them to the Servers (`computeCredentialsService.renew`); the Agent rewrites a WAL
stream's credential without restarting it. Database and Volume Backups get a credential at each run.
A Compute that cannot be reached keeps credentials minted with the old keys, so keep those valid
until it took new ones; the Storage credentials expiring Alert names a Server that missed them.

The control plane may decrypt a Storage Connection long enough to mint a run's credential,
confirm what a runner stored, or delete expired Backups. It must not log, cache, serialize, or
return decrypted credentials. Each run of the runner gets a temporary credential sealed into its
task, limited to its run's prefix (a Backup) or its schedule's (a restore or restore test, read
only), and without delete: a signed R2 credential on Fastploy Backups and an R2 bucket, an STS
session on Amazon S3 or a bucket with a role. A bucket with neither gets its key (`KEY`).

## Runtime ownership

- Fastploy's UTC scheduler owns database backup schedules (logical and Continuous
  PostgreSQL) and restore test schedules, records an immutable schedule slot, and catches
  up the latest missed slot after a restart.
- Agent tasks own scheduled and on-demand database backup, restore, and real restore
  verification, Continuous PostgreSQL's base backups, physical restore and its
  verification too. Volume Backups and Volume restores run on Agent
  tasks too: the Backup reads a snapshot on the Volume's Server; a restore writes a
  new image, stops the Volume's Apps, saves the Volume, swaps the new image in and starts them, so Undo
  restore brings back every write.
- The worker owns retention: it deletes expired Backups, and the WAL no kept Backup needs,
  itself, so no Server holds a credential that deletes a Backup.
- One WAL stream per Continuous PostgreSQL policy, a Replica of role `BACKUP` on the
  database's Server, owns its persistent replication slot, its spool on that Server, the
  upload of finished segments in order and then of the one in progress once a minute (every 5 seconds if asked), and its health
  ([Agent protocol](../agent-protocol.md), "WAL streams"). Only that one streams: once the
  database's data is swapped, as on another Server after a Server loss, a stream of the
  generation before only uploads its spool, also on a Server that comes back, and stops after
  its handover.
- A continuous schedule that is turned off or deleted loses its stream and its replication slot at
  once, also before the database's first start. A stream or base Backup still running then makes
  the slot again, and a stopped database keeps it, so every 5 minutes the worker drops the slots
  (`fp_wal_<policy>`, `fp_base_<policy>`) that no schedule of the App needs
  (`postgres-wal-stream.service.ts` `dropLeftSlots`). It decides while it holds the App and the
  stream's turn, so a schedule turned on meanwhile keeps its slot.
- A Volume Backup or snapshot of a database is a copy of its files, its slots among them, so one
  restored onto another App's Volume brings the slots of the database it was taken from. They go in
  the same pass unless something reads them. A physical Backup (`pg_basebackup`) holds no slots. A slot
  without Fastploy's names is never touched.
- Fastploy's scheduler owns Volume backup schedules as database ones, and the worker their retention.
- Fastploy reconcilers own desired configuration, metadata, health, and cleanup.

Continuous PostgreSQL protects PostgreSQL 17 to 19 databases beside their daily logical Backups: on
by default in Production ([ADR 0019](../adr/0019-fastploy-backups.md)), added by a person elsewhere. A restore to a point in time, to the latest WAL or to a
Backup writes a new Volume on the database's Server, saves the current one first, and swaps it
in, so Undo restore brings the saved copy back. A restore to the latest WAL stops the database
before it reads the archive, so it restores every commit until the stop. What an archive restores
ends before the first WAL segment it lacks, and every time Fastploy states goes by that
([Architecture](architecture.md)). Release remains
gated on drill DR-32 ([16 PostgreSQL point-in-time recovery](../drills/16-postgres-point-in-time-recovery.md))
and the gates in [Verification gates](verification.md).

## Required documents

- [Architecture](architecture.md)
- [Threat model](threat-model.md)
- [Verification gates](verification.md)
- [Third-party provenance](provenance.md)
- [Databasus capability parity](databasus-parity.md)
- [ADR 0019: Fastploy Backups](../adr/0019-fastploy-backups.md)
