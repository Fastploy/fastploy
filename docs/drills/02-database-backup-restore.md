# 02 Database backup and restore

**Proves** that every database Fastploy advertises backs up, restores with its data, and verifies, and that retention never deletes a backup in use. It covers these audit findings:
- PostgreSQL 14/15 compression;
- MongoDB restore under another name;
- the MySQL version list;
- retention against restore;
- retried backup results;
- stale reservations.

**Needs** the drill Compute and a bucket: Fastploy Backups, or an R2 bucket connected as a Storage Connection.

## Part A: the version matrix (local, no drill infrastructure)

Run this from a checkout. It needs Docker only.

```bash
bash tools/verify/verify-backup-runner-e2e.sh
```

It backs up, changes and restores one series of each engine through the backup runner's image and S3Mock: by
default each template's image (PostgreSQL, MySQL, MariaDB, MongoDB and ClickHouse). Set
`FASTPLOY_BACKUP_E2E_{MYSQL,MARIADB,MONGO}_IMAGE` and the matching `_VERSION` to prove another series, once for each
version the Backup policy accepts. Pass, for each engine and version:

- the marker row is in the restored database;
- the artifact records its size and checksum;
- verification reports restored content.

MongoDB 8 below 8.0.35 and 9 below 9.0.4 refuse to start on Ubuntu's 7.0 kernel on x86_64, so prove a MongoDB series
on an x86_64 machine ([Backup verification](../backup-platform/verification.md#database-matrix)). Record the results in
the results file.

## Part B: on the drill Compute

1. In the drill Project, create one database of each engine from its template. Write a marker row into each with `fastploy db connect SERVICE -- psql "$DATABASE_URL" -c "…"` or the engine's client; the Project needs no repository, so link an empty folder to it first with `fastploy link --project P --environment E`.
2. For each: `fastploy backups run SERVICE --json`. Pass: exit 0, and `fastploy backups list SERVICE --json` shows the Backup with its size.
3. Delete the marker row, then `fastploy backups restore SERVICE --backup ID --json`. Pass: exit 0, and the marker row is back.
4. **Retention vs restore.**
   1. Set a policy that keeps 1 Backup, and run two Backups.
   2. Start a Restore from the older one.
   3. Trigger retention: run a third Backup.

   Pass: the Restore completes, and the older Backup is deleted only after it ends, by the next retention pass (after
   the next Backup or Test restore).
5. **A retry that succeeds.** Make the first runner attempt fail: for example, make the bucket briefly unreachable by revoking and re-adding its Storage Connection key during the first attempt. Pass: the Backup ends COMPLETED with its artifact, not FAILED.
6. **Stale reservation.**
   1. Start `fastploy backups run SERVICE --no-wait`.
   2. Within the first seconds, restart the control plane. Only on a drill day with the owner's approval: `docker compose restart fastploy` on the host, during a quiet minute.

   Pass: the run does not hang. An attempt that lost the control plane fails, and the next attempt completes once the
   control plane is back; the run ends FAILED only when its attempts are spent, within about 10 minutes. The next Backup
   of that policy starts normally.
7. **MySQL versions.** Try to save a Backup policy for a `mysql:8.2` database. Pass: refused with "MySQL 8.2 is not supported for Backups. Use MySQL 5.7, 8.0, 8.4, 9 or 26."

## Evidence
- `fastploy backups list --json` before and after each restore.
- Marker query output.
- The Backup and Restore IDs.

## Cleanup
Delete the databases. Their schedules and Backups go with them at once, so record the evidence first.
