# Backup Verification Gates

## Passed automated gates

- [x] Streaming uses fixed-size multipart buffers instead of staging full artifacts.
- [x] Encryption detects wrong keys, corruption, truncation, and reordered chunks.
- [x] S3 adapter detects missing, short, corrupt, reordered, and malformed parts.
- [x] Cancellation and storage failure remove uncommitted objects.
- [x] Organization-scoped service and integration tests reject cross-tenant references.
- [x] Schedule slots are idempotent and the latest missed slot is caught up after restart.
- [x] Retention excludes active restore/verification artifacts and keeps at least one point.
- [x] Physical Full and incremental command/stream integration test with reconstructed PostgreSQL manifest.
- [x] WAL upload of finished segments and of the one in progress, signed metadata tamper rejection, upload in order, restores up to the first missing segment, an idle database's archive confirmed whole, timeline traversal, and range cleanup tests.
- [x] Physical restore path traversal rejection, recovery-mode validation, retained-Volume cutover, and slot lifecycle tests.
- [x] TypeScript compile, Biome lint, production build, all Go packages, and all 115 TypeScript test files (2026-07-18).
- [x] PostgreSQL 18 backup, full-stream verification, restore, and delete through MinIO.
- [ ] Volume Backup to R2 and restore with Undo on the runtime ([drill 12](../drills/12-volume-backups-on-tasks.md)).
- [x] Changed backup code has no new dependency cycles, critical complexity findings,
  or non-generated dead code in Fallow.
- [x] Volume Backup Test restore with the real runner and MinIO: a scheduled Test restore
  writes the latest Backup into a throwaway Volume on the Volume's Server, checks every file,
  records its files and bytes and deletes the throwaway Volume, never quarantined; a damaged
  Backup fails it and raises Backup failed; one stopped while its Volume is made starts no task
  (`volume-backups-on-tasks.integration.spec.ts`, 2026-12-08). Drill
  [24](../drills/24-volume-test-restores.md) not run yet.

## Database matrix

`tools/verify/verify-backup-runner-e2e.sh` backs up, changes and restores one series of each engine
through the runner image (`FASTPLOY_BACKUP_E2E_IMAGE`, default `fastploy-backup-runner:verification`)
and S3Mock. It defaults to each template's image: PostgreSQL 18, MySQL 9.7, MariaDB 12.3, MongoDB 9.0
and ClickHouse 26.8. `FASTPLOY_BACKUP_E2E_{MYSQL,MARIADB,MONGO}_IMAGE` and the matching `_VERSION`
select another series. MongoDB 8 below 8.0.35 and 9 below 9.0.4 refuse to start on Ubuntu's 7.0
kernel on x86_64, which Fastploy OS runs, while their arm64 builds start, so a MongoDB 8 or 9 pass on
an arm64 machine does not prove a Server. Prove a new MongoDB series on an x86_64 Fastploy Server
before `mongodb.template.ts` moves to it.

- PostgreSQL logical backup/restore for every Fastploy-supported major version.
- MySQL, MariaDB, and MongoDB logical backup/restore for every Fastploy-supported major.
- [x] ClickHouse 26.8 backup and restore of tables, views, dictionaries, and both kinds of materialized view, with each view's rows counted once (`tools/verify/verify-backup-runner-e2e.sh`).
- TimescaleDB and engine-specific compatibility paths when the source supports them.

## Real infrastructure

- [x] MinIO provider-safe multipart round trip and deletion.
- [x] Cloudflare R2 PostgreSQL 18 backup, full-stream verification, restore, and deletion.
- [x] Fastploy Backups temporary R2 credentials against the real bucket: multipart upload, reads,
  listing, a refused delete, a refused write outside the policy prefix, and control-plane
  retention deletes (PR #62).
- [ ] Cloudflare R2 retention and credential rotation drill.
- [ ] Representative large PostgreSQL backup and restore with measured memory, disk, duration, and throughput.
- [x] PostgreSQL 17 and 18 Full -> Incremental -> exact restore -> WAL -> PITR -> real boot runner drills.
- [x] PostgreSQL 18 Full -> Incremental -> real verification -> exact restore -> PITR -> rollback on a three-Server Compute of the runtime before ADR 0034.
- [ ] The same on the runtime ([drill 16](../drills/16-postgres-point-in-time-recovery.md)).
- [ ] WAL slot loss, database outage, storage outage, process restart, and PostgreSQL timeline failover drills.
- [ ] Volume image corruption, rollback-failure, Server-loss, and clean-Compute disaster recovery.
- [ ] Packet and filesystem capture proving payload bytes never cross the control plane.
- [ ] Repo-wide quality gate (`yarn test:coverage`, then `yarn quality:check`) recorded for backup code.

## Release claim

Production-ready may be claimed only after the real-provider and clean-infrastructure
restore drills pass. Code, local, and release-environment gates remain separately reported.

Full suite on 2026-07-18: 115 files passed, 576 tests passed, and 4 tests
skipped. Changed-code Fallow attribution reported zero introduced dead code, complexity,
or duplication findings; inherited repo findings remain tracked separately.

## R2 PostgreSQL drill evidence

On 2026-07-16, the pinned backup runner backed up a PostgreSQL 18 database directly
to the development R2 bucket, verified the encrypted artifact, restored the original
rows after a destructive mutation, deleted the artifact, and then confirmed that
verification failed after deletion. The drill used a bucket-scoped 24-hour token.

## Continuous PostgreSQL drill evidence

On 2026-07-18, PostgreSQL 17 and 18 runner drills passed Full and Incremental
backup, authenticated streaming, native chain combination, `pg_verifybackup`, exact
restore, WAL replay, PITR, and real PostgreSQL boot.

The PostgreSQL 18 release-path drill then ran on a three-Server Compute of the runtime
Fastploy used before ADR 0034, with a provider-safe MinIO Storage Connection. Fastploy created and
verified a Full recovery point, created and verified an Incremental recovery point,
restored while the source App was offline, and booted PostgreSQL from the replacement
Volume. A PITR to `2026-07-18T08:50:00Z` retained the marker written at
`08:49:19Z` and excluded the marker written at `08:50:15Z`. The automatic rollback
point restored the excluded marker. PostgreSQL left recovery mode and the persistent
WAL streamer returned healthy after both cutovers.

The drill also exposed and fixed a race in which a finished restore was reconciled twice.
Restore finalization now has an atomic database claim before cleanup and Volume cutover.

The rollback drill also rewound PostgreSQL behind the latest Incremental recovery point.
Fastploy now detects a successful Restore newer than the latest completed Backup and
starts a new Full chain. Run `e4dcd632-e456-4171-886d-336cc2b332dc` proved that path
on the parity Compute and completed automatic restore verification.
