# 11 Database Backups on tasks

**Proves** on real Servers: database Backups, Test restores and restores run as Agent tasks of the backup runner. It covers:
- each engine backed up on schedule and on demand, on the database's Server, with a credential that writes only its run's folder and deletes nothing;
- a Test restore on any Apps Server, into a throwaway copy of the database beside the runner, that checks the data and its extensions;
- a restore into the same and a newer PostgreSQL major, after "Saved before restore", with the extensions coming back, and Undo restore;
- a failed Backup saying so, with its alert, and nothing partial kept;
- the worker deleting expired Backups and Continuous PostgreSQL's WAL, in Fastploy Backups and in a Storage Connection;
- `BACKUP_OVERDUE` and cancellation as before.

**Needs** the drill Compute, at least two Apps Servers, with a `FP_BACKUP_RUNNER_IMAGE` pinned by digest; a drill bucket on R2 and one on Amazon S3 (or MinIO) with a role, each as a Storage Connection of the drill Organization; Fastploy Backups enabled on the drill's control plane. Never a production database, never the production Fastploy Backups bucket's objects of another Organization.

## Steps

1. **Five engines on demand.** In the drill Project create `pg18` (`fastploy db create postgres --version 18`), `mysql`, `mariadb`, `mongo` and `clickhouse` from their Templates, write a marker into each (`fastploy db connect SERVICE -- <client>`), and run `fastploy backups run SERVICE --json` for each. Pass: each exits 0 with a Backup `COMPLETED`; on the database's Server, `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls` showed a `t…` container of the runner image while it ran, and none after; the Backup's size matches the bucket's `artifact.data` parts.
2. **On schedule.** Give `pg18` a schedule every 15 minutes on the R2 Storage Connection. Pass: a Backup arrives within the next slot, its trigger `SCHEDULED`.
3. **The run's credential cannot delete.** While a Backup of `pg18` runs, read the runner's spec on its Server (`cat /run/fastploy/tasks/<task>/…/spec.json` as root in the task's tmpfs, or `ctr … task exec` into the task) and, from the Server, try `aws s3 rm` of the run's own `artifact.data` and of an older run's, and `aws s3 cp` into another run's folder with that credential. Pass: every one is refused (`AccessDenied`), on R2 and on the S3 bucket; the Backup still completes.
4. **Test restore.** Run **Test restore** on each engine's latest Backup. Pass: each passes; while it runs, a task with a `-database` sidecar runs on some Apps Server, the sidecar keeps its data in a throwaway Volume, `df -h /` on that Server does not change, and both containers and the throwaway Volume are gone afterwards. On `pg18`, enable pgvector, write a `vector` column, back up, and test: it passes and the restored database lists `vector`. Then, on the control plane, remove `vector` from that Backup's `postgresExtensions` (drill database only) and test again: it fails `EXTENSIONS_MISSING` naming `vector`, with its alert.
5. **Restore into the same and a newer major.** Create `pg18b` (18) and `pg19` (19), each with a marker of its own, then restore `pg18`'s Backup into each (`fastploy backups restore pg18b --backup ID --yes`, then into `pg19`). Pass: each restore lists a "Saved before restore" Backup first; the restored databases hold `pg18`'s rows and `SELECT extname FROM pg_extension` lists `vector`; `pg19` mounted the `vector` image before the restore wrote (its deployment lists the extension).
6. **Undo restore.** Undo the restore of `pg19`. Pass: its own marker is back and `pg18`'s rows are gone.
7. **A failed Backup.** Stop `mysql`, then run `fastploy backups run mysql`. Pass: it exits non-zero; the Backup is `FAILED` saying the database didn't answer; the `BACKUP_FAILED` alert opens; nothing of the run is left in the bucket. Start `mysql` and back up again: the alert resolves.
8. **Cancellation.** Start a Backup of a database with a few GB of data and stop it from the dashboard. Pass: it is `CANCELLED` at once, its task is gone within the grace period, and its folder in the bucket is empty within a minute.
9. **Overdue.** Turn the drill Compute's Servers off for longer than `pg18`'s schedule allows. Pass: `BACKUP_OVERDUE` opens, and resolves after the next Backup once the Servers are back.
10. **Retention.** Set `pg18`'s schedule to keep 2 and take 3 Backups, on the R2 Storage Connection and again on Fastploy Backups. Pass: the oldest is deleted by the worker (the control plane's log, no task on any Server) and its folder is gone from the bucket. For a Continuous PostgreSQL schedule keeping 1 Full, after a new Full the WAL segments before it are deleted and those after it stay.

## Evidence

The release and Agent version, the Backup and Test restore IDs of steps 1, 2 and 4, the refusals of step 3, the restore and Undo IDs with the markers before and after of steps 5 and 6, the alert of step 7, the bucket listings of steps 7, 8 and 10.

## Cleanup

Delete every database the flow created, their schedules and Volumes, and the drill buckets' `organizations/<drill organization>/` folders.
