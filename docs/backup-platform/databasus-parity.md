# Databasus Capability Parity

Fastploy ports Databasus recovery behavior into Fastploy-native boundaries. It does not
copy the Databasus application shell. Organizations, Team, Apps, Compute, Storage
Connections, authorization, and UI remain Fastploy concepts.

## Porting rules

- Database and restore payloads stay inside the selected Compute and its Storage
  Connection: Fastploy Backups or the Organization's own bucket. Fastploy never proxies
  payload bytes.
- Databasus backup algorithms become narrow Compute-local runners. TypeScript services
  own authorization, metadata, scheduling, and the reconciliation of the runner's tasks.
- Existing Fastploy services are extended instead of duplicating Databasus workspaces,
  users, schedulers, storage catalogs, or notification configuration.
- A capability stays hidden from product UI until its real backup and restore gate passes.
- A successful checksum is not a successful restore verification.

## Capability matrix

| Capability | Fastploy implementation | Status |
| --- | --- | --- |
| PostgreSQL, MySQL, MariaDB, MongoDB logical backup and restore | `fastploy-backup-runner` native clients: PostgreSQL 12 to 19, MySQL 5.7, 8.0, 8.4, 9 and 26, MariaDB 5 to 13, MongoDB 4 to 9 | Implemented; complete version matrix pending |
| ClickHouse logical backup and restore | `fastploy-clickhouse` over ClickHouse's HTTP interface, for ClickHouse 24 or newer: every non-system database's definitions, and its tables' rows in Native format | Implemented; 26.8 tested |
| Direct S3-compatible streaming | Compute-local runner and Storage Connection | Implemented and R2-tested |
| Authenticated encryption and corruption detection | `FPBACK02` chunked AES-256-GCM | Implemented |
| Count retention | Fastploy retention reconciler | Implemented |
| Time and GFS retention | Fastploy retention planner and deletion reconciler | Implemented; real retention drill pending |
| Backup retry policy | Agent task attempts up to the policy's limit (`maxAttempts`, 3 by default) | Implemented; failure drill pending |
| Cancellation | Cancel the runner's task, clean uncommitted objects, record cancellation | Implemented; real cancellation drill pending |
| Backup progress and reports | Stored/raw size, duration, attempts, and terminal state | Implemented; live progress pending |
| Real restore verification | Disposable database workload, restore, health probe, table report | Implemented; engine matrix drill pending |
| Verification schedule | After-backup or independent UTC schedule | Implemented; restart drill pending |
| Verification capacity preflight | Room for the throwaway Volume on a Server, and the runner task's CPU and memory limits | Implemented; Server-pressure drill pending |
| Notifications | Backup failed and Backups overdue [Alerts](../alerts.md), by email and webhook; no per-Backup success message | Implemented for failures |
| Database health checks | Compute-local connection probes and availability history | Required |
| Safe restore | Pre-restore recovery point, restore only after completion, and rollback point | Implemented; real PostgreSQL rollback passed |
| Recovery-key export | Signed recovery package per Backup schedule on an own Storage Connection, with explicit confirmation | Implemented; offline recovery drill pending |
| Metadata reconstruction | Not ported: the control-plane backup restores artifact metadata with its Backup schedules | Not planned |
| External database connection | Organization-scoped database connection independent of an App | Required |
| PostgreSQL physical full backup | PostgreSQL 17 to 19 `pg_basebackup`, self-contained WAL fetch, reconstructed native manifest | Implemented; runner matrix and PostgreSQL 18 Compute drill passed |
| PostgreSQL incremental backup | Native WAL-summary incremental chain, `pg_combinebackup` restore, and Full-chain reset after Restore | Implemented; runner matrix, PostgreSQL 18 Compute drill, and post-Restore reset passed |
| WAL streaming and PITR | Persistent slot and queue, encrypted upload of finished segments and of the one in progress, signed catalog, timeline history, recovery target | Implemented; real PITR passed, failover drill pending |
| Physical-chain retention | Ancestor-safe artifact retention and authenticated WAL-range cleanup | Implemented; real retention drill pending |
| Break-glass recovery | The control-plane backup ([deployment guide](../../deploy/README.md#backups)) restores Organizations, Compute, Backup schedules, and artifact metadata together | Implemented; tested by a nightly restore |
| Volume backup and restore | The runner's `VOLUME` engine on a snapshot of the Volume, and a restore that writes a new image and swaps it in with Undo | Implemented |

## Deliberately reused instead of ported

| Databasus concept | Fastploy owner |
| --- | --- |
| Workspace and membership | Organization and Team |
| Database created inside Databasus | App or External Database Connection |
| Storage catalog | Storage Connections |
| Backup scheduler process | Fastploy backup scheduler |
| Verification agent registration | Agent tasks on the Compute's Servers |
| Standalone notifier catalog | Shared Fastploy notification destinations |
| Docker/Compose/Helm installation | Fastploy Compute lifecycle |

## Completion definition

Parity is complete only when every required row is implemented, exposed through the
Fastploy UI where appropriate, covered by authorization and isolation tests, and proven
through real backup and restore drills. Tests include every supported database major,
large datasets, cancellation, process restart, credential rotation, corrupt and missing
objects, storage outages, database outages, Server loss, and clean-Compute recovery.
