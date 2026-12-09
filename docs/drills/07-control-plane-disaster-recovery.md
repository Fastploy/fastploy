# 07 Control-plane disaster recovery

**Proves** that the control plane's backup restores: the database, the credentials it encrypts, and the work that was pending, from a dump and to a point in time from the base backup and the WAL archive. It runs entirely on a scratch VM that can never reach production Computes, DNS or customers.

**Needs** the scratch VM on Proxmox and the owner's approval to use the backup credentials from Zeeli Vault production. Read `deploy/README.md` (Backups and Restore) first.

## Safety first

A restored control plane holds production tokens: Cloudflare, GitHub, Agent gateway keys. Started with network access, its reconcilers would act on production DNS and Computes. So:

- **Firewall the VM before restoring.** Allow inbound SSH from the tailnet only. Allow outbound only to the R2 endpoint while downloading, then deny all outbound.

  ```sh
  ufw default deny outgoing
  ufw allow out on tailscale0
  ufw allow out to <R2 endpoint IP range> port 443   # only while restoring
  ufw enable
  ```

- **Never run `deploy.sh --restore` or the Release workflow's `restore` on the scratch VM.** They take over the Cloudflare Tunnel, which is production.
- Never start the `fastploy` container there. Start only PostgreSQL.

## Steps

1. On the scratch VM, install restic and PostgreSQL 18 client tools.
2. Restore the newest snapshot with restic.
   - `deploy/backup.sh` shows how the repository is addressed: `s3:<endpoint>/<FP_CHECKPOINT_REMOTE path>/restic`.
   - It also shows the S3 keys it reads from the rclone remote, and that the restic password is `FP_CHECKPOINT_KEY`.
   - Take those from Zeeli Vault production with `zeeli-vault run production --only …`, without printing them.

   ```sh
   restic snapshots --latest 1
   restic restore latest --target /restore
   ```

   Pass:
   - `restic check` is clean;
   - the restore holds the Fastploy database dump and the application volume.
3. Start a scratch PostgreSQL 18 (`docker run --network none …`) and load the Fastploy dump. Pass:
   - `prisma migrate status` against it reports no pending migration for the restored release;
   - row counts of `Organization`, `Compute`, `App`, `AppDeployment` and `BackupRun` match production within the backup's age (read production counts with the owner).
4. **Credentials decrypt.** With the restored database and `FP_ENCRYPTION_KEY` from the vault, run a one-off script from a release checkout (`yarn tsx`) that decrypts one stored credential of the drill Organization, such as its Storage Connection key. Print only its length. Pass: the length is non-zero, and it decrypts without error.
5. **Pending work.** Before taking the backup, leave one Backup run PENDING and one deployment PENDING in the drill Organization. Pass: both rows are in the restored database with their state, so a restored control plane would resume them through the startup and minute-by-minute recovery, and not run them twice (their IDs are unique and reserved).
6. **Point in time.** Restore the newest base backup (`base.tar` in the snapshot's `backup-work`) into a second scratch PostgreSQL 18 with `recovery.signal`, `restore_command` reading the WAL archive (`FP_CHECKPOINT_REMOTE/wal/<cluster>/`, an rclone crypt remote with `FP_CHECKPOINT_KEY`; `deploy/backup.sh wal-config` shows how) and `recovery_target_time` set to a minute before the drill started. Pass:
   - recovery reaches the target and promotes;
   - the last commit it restored (`SELECT max("updatedAt") FROM "Compute"` or another busy table) is under a minute before the target;
   - replayed to the archive's end instead, the last commit is under a minute before production's at the same moment.
7. **Time it.** Record the minutes from "VM ready" to step 4 passing. That is the control plane's recovery time objective today.

The in-place restore and what the control plane does afterwards (it holds every Compute until each Server reported its epochs and generation, and Agents refuse an older workloads document) are proven locally by DR-33, `tools/drills/dr-33-control-plane-restore.sh`, which needs only Docker and Go: a stand-in host with MinIO, a scheduled backup, a lost host, a restore to an earlier point, and the restored control plane with two Servers.

## Evidence
- The `restic snapshots` line used.
- `restic check` output.
- Row counts.
- The decrypt check's length output.
- The point-in-time restore's target, its last commit, and the archive's end.
- Timings.

## Cleanup
Destroy the scratch VM and its disk. It holds a full copy of production data.
