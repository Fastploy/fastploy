# 16 PostgreSQL point-in-time recovery (DR-32)

**Proves** on real Servers: Continuous PostgreSQL on the runtime, on by default. It covers:
- the default continuous schedule on a new Production PostgreSQL database, beside its daily one;
- the WAL stream, a Replica of role `BACKUP` on the database's Server, with its spool on that Server and its credential written into its tmpfs;
- the first base backup of a WAL generation, then incremental base backups (`summarize_wal`) that read their parent with a read-only credential;
- a restore to a recorded time whose data equals what the database held at that time (DR-32), to the latest WAL, and to a Backup, each into a new Volume, with Undo restore;
- a key rotation that leaves no gap in the WAL, and WAL kept in the spool while the Server cannot reach the bucket or the control plane;
- the recovery point in seconds, and the restore time of a 10 GB database;
- a Test restore that replays WAL.

**Needs** the drill Compute, at least two Apps Servers, with a `FP_BACKUP_RUNNER_IMAGE` pinned by digest; Fastploy Backups enabled on the drill's control plane; the drill bucket on R2 (`FP_TEST_R2_*` in Zeeli Vault, `fastploy/development`) as a Storage Connection of the drill Organization, with a second R2 API token for it ready for step 6. Never a production database, never the production Fastploy Backups bucket's objects of another Organization. Not run yet.

## Steps

1. **The default schedule.** In the drill Project's Production Environment create `ledger` (`fastploy db create postgres --version 18`). Pass: its Backups page lists two schedules on Fastploy Backups, "ledger backups" (Database, daily at 03:00, keep 7) and "ledger continuous backups" (Continuous PostgreSQL, a base backup daily at 03:00, keep 7); `fastploy status ledger --json` lists a Replica of role `BACKUP` on the database's Server; on that Server, `ls /var/lib/fastploy/wal/` lists the policy's ID, owned by 65532, and `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls` a container of the runner image with the label `fastploy.com/replica` of that Replica.
2. **The first base backup.** Pass: within a minute of the stream being ready, a Full Backup of the continuous schedule is `COMPLETED` without anyone asking, its WAL generation 1; the bucket's `…/runs/wal/1/` folder fills with segments, and a `.partial` object of the segment in progress changes every 5 seconds while the database is written to.
3. **A recorded point.** Create `CREATE TABLE ledger (id bigserial PRIMARY KEY, note text, at timestamptz DEFAULT clock_timestamp())` and run a writer that inserts a row every 100 ms (`fastploy db connect ledger -- psql -c "…"` in a loop from the operator's machine, or the lab's `pg-writer`). After 2 minutes record the time (`SELECT clock_timestamp()`), `pg_current_wal_lsn()` and the manifest `SELECT count(*) || ':' || md5(string_agg(id || '/' || note, ',' ORDER BY id)) FROM ledger WHERE at <= '<time>'`. Keep the writer running.
4. **An incremental base backup.** Run **Back up now** on the continuous schedule twice. Pass: the first after the Full is Incremental with the Full as its parent, the second with the first as its parent; both `COMPLETED`, each much smaller than the Full.
5. **Restore to the recorded time (DR-32).** Restore the latest Backup to **A specific time**, the time of step 3. Pass: the restore lists "Saved before restore" first; `ledger` restarts; its Volume's handle changed (`fastploy status ledger --json`); the Backups page says "data as of" the time; the manifest of step 3, taken again with the same bound, is equal; no row is later than the time; the restore's `recoveredLsn` is at or after the LSN of step 3. Then **Undo restore**. Pass: the rows written until the restore saved the Volume are back.
6. **Key rotation leaves no gap.** With the writer running, open the drill Storage Connection and save it with the second R2 API token. Pass: the WAL stream's container is not restarted (its `restarts` label is unchanged) and its credential file in the container's tmpfs changed; after a minute, the bucket's WAL folder of the current generation has every segment name in sequence from the first to the current one, none missing (`aws s3 ls` with the drill credential, sorted); the old token, revoked in Cloudflare, fails and the stream keeps uploading.
7. **Spooling.** On the database's Server, drop its traffic to R2 and to the control plane (`nft add rule inet filter output ip daddr { <R2 addresses>, <control plane address> } drop` in a throwaway table) for 20 minutes, longer than the WAL credential's life, while the writer runs. Pass: `ledger` keeps answering; `ls /var/lib/fastploy/wal/<policy>/` grows with finished segments; the stream's `.health` keeps being written. Remove the rule. Pass: within a minute of a fresh credential arriving, the spool empties and the bucket's segments are again in sequence with none missing; a restore to the latest WAL (step 8) includes rows written during the cut.
8. **Restore to the latest, and the recovery point.** Note the time, then stop the writer with `kill -9` of the Server's power (power the guest off in Proxmox, not a clean shutdown) at a moment you did not pick in advance. Move `ledger` to the other Apps Server or start the Server again, then restore **Latest backed-up data**. Pass: the newest restored row is at most 10 seconds older than the newest row the writer reported as committed. Record the difference: this is the recovery point.
9. **Restore to a Backup.** Restore the Full of step 2 to **This Backup**. Pass: the rows are those at the end of that Backup and no later; Undo restore brings the latest back.
10. **10 GB.** Fill a fresh `ledger10` to 10 GB with `pgbench -i -s 680`, wait for its Full, write with `pgbench -T 60`, and restore **Latest backed-up data**. Record the restore's duration from **Restore** to the database answering, and compare it with the local benchmark (`tools/benchmark/README.md`, "Continuous PostgreSQL").
11. **Test restore with WAL.** Run **Test restore** on the latest continuous Backup. Pass: it passes, on any Apps Server, with no Volume; the run's log says it replayed WAL.

## Evidence

The release and Agent version; the policy ID and the Replica of step 1; the Backup IDs of steps 2 and 4 with their kinds and parents; the time, LSN and both manifests of steps 3 and 5 and the restore's `recoveredLsn`; the segment listings of steps 6 and 7; the spool listing during the cut; the recovery point of step 8; the 10 GB restore time of step 10; the Test restore of step 11.

## Cleanup

Delete `ledger` and `ledger10` with their schedules and Volumes, the drill bucket's `organizations/<drill organization>/` folder, the throwaway nftables table of step 7, and the revoked R2 token.
