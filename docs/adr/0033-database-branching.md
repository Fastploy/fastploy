# ADR 0033: Database branching

Status: Deferred. It starts after the Compute layer of [ADR 0031](0031-compute-layer.md) runs on the owner's Servers.
What it needs from that work is decided there now, so nothing built in ADRs 0028 to 0032 has to be redone for it.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): a branch is a clone of a volume snapshot on
the same Server, started as a plain database App, with no CloudNativePG; branching starts after the owner's Apps are
restored on the runtime.

## Context

The owner plans database branching: a copy of a database, with its data, made in seconds for a preview, a test or an
experiment, and deleted with it.

Xata's open-source platform (`xataio/xata`) shows the shape on the same base Fastploy is moving to:

- every branch is a CloudNativePG cluster;
- a branch operator restores it from a CSI volume snapshot (copy-on-write, seconds), from object storage at a point in
  time, or from a base backup;
- a CloudNativePG plugin hibernates idle branches, and a SQL gateway wakes them on the next connection.

Copy-on-write lives in the storage layer, so the storage choice decides whether branching is possible at all. Longhorn
had snapshots. Removing it without a replacement would have closed the door.

## What ADRs 0028 to 0032 already provide

- **Copy-on-write storage:** each volume is one image file on an XFS filesystem with reflink, and the Fastploy CSI
  driver snapshots it atomically (freeze, one `FICLONE`, thaw) and clones it within one Server. Snapshot handles name
  their Server and restore into another namespace ([ADR 0031](0031-compute-layer.md)). These are fixed at install,
  which is why they are decided now.
- **Point in time:** the Barman Cloud plugin archives every PostgreSQL database's WAL to object storage, so a branch
  can start from any moment in the retention window, on any Server.
- **Consistent snapshots:** a snapshot is crash-consistent, so PostgreSQL and MariaDB recover from it as after a
  power cut, with no WAL archive needed.
- **Somewhere for a branch to live:** a preview is already a whole Environment with its own databases
  ([ADR 0022](0022-environment-previews.md)). `${{service.NAME}}` references resolve inside the Environment
  ([ADR 0010](0010-app-variables.md)), so the preview's Apps reach a branch with no change to their variables.
- **The surfaces:** stable IDs in routes, the `apiRoute` contract, Activity and CLI parity
  ([ADR 0028](0028-api-server-and-spa.md), [ADR 0032](0032-dashboard-experience.md)) take a new resource without new
  plumbing.

## Decision, when it starts

- **A branch is a database App** in another Environment, recording its source App, its source type and the moment it
  was taken.
  - **From a snapshot:** the control plane snapshots the source's volume (a standby's, when it has one), imports the
    snapshot into the branch's namespace, and bootstraps a new cluster from it, pinned to that Server. It takes
    seconds and shares blocks until written.
  - **From a point in time:** a recovery from object storage, on any Server. It takes as long as the data takes to
    copy. The branch reads the source's backup prefix with a short-lived read-only credential, removed before any App
    connects, so a preview never holds access to production backups.
  - **MariaDB:** the same snapshot path, bootstrapped by mariadb-operator. Other engines copy logically or do not
    branch.
- **A branch has its own credentials.** A clone carries its source's passwords, so recovery sets new ones for the
  owner and the superuser before any App connects.
- **Defaults:** one instance, no backups, deleted with its Environment, and the same size as its source. Branches
  count towards a volume's snapshot limit and need the physical free space of ADR 0031.
- **Production data stays protected.** [ADR 0012](0012-preview-isolation.md) keeps production secrets out of
  previews, and a branch of a Production database holds production data. So:
  - branching from Production needs its own permission and is off for pull-request previews by default;
  - masking rules for chosen columns run before a branch is handed over, chosen and reviewed in this ADR when it
    starts.
- **Idle branches hibernate** through CloudNativePG's hibernation. Waking on the next connection needs a proxy that
  holds the connection, a separate decision. Until then, a branch wakes from the dashboard, the CLI or a deploy.
- **The dashboard:**
  - the database's page lists its branches;
  - a preview shows where and when its databases branched from;
  - creating one asks for the source, the moment and the masking.
- **Not a goal:** merging data back. Schema changes travel as migrations in code.

## Not chosen

- **Separated storage and compute (as Neon):** a storage service of its own, far beyond reflink on a local filesystem.
- **A dump and restore for every preview:** minutes to hours for a large database. It stays the fallback for engines
  without snapshots.

## Sources

- Xata open source: https://github.com/xataio/xata
- Xata, open-source Postgres branching with copy-on-write: https://xata.io/blog/open-source-postgres-branching-copy-on-write
- CloudNativePG backups on volume snapshots: https://cloudnative-pg.io/docs/1.30/appendixes/backup_volumesnapshot
- CloudNativePG declarative hibernation: https://cloudnative-pg.io/docs/1.30/declarative_hibernation
- mariadb-operator physical backups: https://mariadb.com/docs/tools/mariadb-enterprise-operator/backup-and-restore/physical_backup
