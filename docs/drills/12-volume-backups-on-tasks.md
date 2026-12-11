# 12 Volume Backups on tasks

**Proves** on real Servers: Volume snapshots, restore points and file-level Volume Backups on the Agent. It covers:
- a snapshot of a Volume under writes, consistent as of one instant, with the window its writes were blocked recorded, at 1 GB and at 50 GB;
- the Agent thawing a frozen Volume after `kill -9` mid-freeze;
- a Volume Backup read from a snapshot on the Volume's Server, with a credential that writes only its run's folder and deletes nothing, read back whole by the control plane;
- a restore into a new image, the Volume saved first and swapped in one step, and Undo restore;
- restore points: save, restore and delete, and the oldest deleted when the Server runs short of room;
- the default Volume Backup schedule on every new Volume, kept 7 days, deleted by the worker;
- deleting a Volume or an App: its last Volume Backup first, then its image, with nothing quarantined, and that Backup restored into another App's Volume;
- downloading a stopped App's Volume.

**Needs** the drill Compute, with a `FP_BACKUP_RUNNER_IMAGE` pinned by digest, at least two Apps Servers; Fastploy Backups enabled on the drill's control plane and an own drill bucket (R2, `FP_TEST_R2_*`) as a Storage Connection of the drill Organization. Never a production Volume, never the production Fastploy Backups bucket's objects of another Organization. Not run yet.

## Steps

1. **A default Volume Backup.** In the drill Project create `notes` from a small image that writes to a SQLite database in WAL mode on a `/data` Volume (the lab's `sqlite-writer`, one insert every 10 ms), and deploy it. Pass: the App's Backups list a schedule "Daily at 03:30" on Fastploy Backups keeping 7 days, created with the Volume.
2. **A snapshot under writes.** Run **Back up now** on `notes`. Pass: on the Volume's Server, `ls /var/lib/fastploy/volumes/s/` shows a `<handle>.s-…` snapshot while the Backup runs and none after; `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls` showed a `t…` container of the runner image binding `/fastploy/volume` read-only; the Backup is `COMPLETED`; the snapshot's `blockedMicroseconds` is in the Agent's journal on that Server ("froze a volume for a copy") and in the control plane's `VolumeSnapshot` row. Record it.
3. **The run's credential cannot delete.** While a Volume Backup runs, read the runner's spec from its task's tmpfs on the Server and, from the Server, try `aws s3 rm` of the run's own `volume` object and of an older run's, and `aws s3 cp` into another run's folder with that credential. Pass: every one is refused (`AccessDenied`); the Backup still completes.
4. **Restore with Undo.** Note the row count, then restore the Backup of step 2 from the Backups page. Pass: the restore is `COMPLETED`; `notes` restarted; the count is the Backup's; `sqlite3 /data/app.sqlite 'PRAGMA integrity_check'` in a terminal answers `ok`; the Volume's handle changed (`fastploy status notes --json`) and the old image was deleted from the Server, not quarantined (`ls /var/lib/fastploy/volumes/orphan/` is empty). Then **Undo restore**. Pass: every row written before the restore stopped `notes` is back, and `PRAGMA integrity_check` answers `ok`.
5. **Restore points.** Save a restore point from the Storage tab, write 100 more rows, and restore the point. Pass: the 100 rows are gone and the list shows the "Saved before restore" copy. Delete the restore point. Pass: its `s/` image is gone from the Server within a minute.
6. **Room (DR-21).** Fill the drill Server's volume filesystem to 92% with a throwaway Volume, then save a restore point. Pass: the Agent refuses it, saying a snapshot needs 20% free; within the next storage report the oldest restore point on the Server is deleted; the Volume space Alert opens; `sqlite-writer` writes without an error until 2% is free. Delete the throwaway Volume.
7. **A database under writes (DR-13).** Create `pg18` (`fastploy db create postgres --version 18`) with checksums on, run `pgbench -c 8 -T 300` against it, and save a restore point of its Volume during the run, then restore that point. Pass: `pg18` starts on the restored Volume; `pg_amcheck --all` and, with it stopped, `pg_checksums --check` are clean; the restore point's blocked window is within the budget (under a second).
8. **Freeze window at 50 GB.** Give `notes` a 50 GB Volume, fill 45 GB of it with files while `sqlite-writer` keeps writing, and back it up. Pass: the Backup completes; record `blockedMicroseconds` and the Backup's duration. Restore it into a new image and record its duration.
9. **kill -9 mid-freeze (DR-22).** On the Volume's Server, run `systemctl kill -s KILL fastploy-agent` while a restore point is being saved (repeat a few times, with `sqlite-writer` writing, so one kill lands while the Volume is frozen). Pass: within 15 seconds `notes` writes again (the thaw timer); the snapshot is `Not saved` or saved, never left frozen; `systemctl list-units --all 'fastploy-thaw-*' 'fastploy-frozen-*'` lists nothing a minute later. Repeat with a reboot instead of the kill: the Volume is thawed at boot and `notes` starts.
10. **Download while stopped.** Stop `notes` and download `/data` from the Storage tab. Pass: the archive holds `app.sqlite`, and no snapshot is left in `s/` afterwards.
11. **Retention.** Set `notes`'s schedule to keep 2 and take 3 Backups. Pass: the worker deletes the oldest (the control plane's log, no task on any Server) and its folder is gone from Fastploy Backups.
12. **Deleting a Volume.** Add a second Volume `/extra` to `notes`, deploy, write a file there, and delete the Volume from the Storage tab. Pass: the dialog says a last Backup is taken and until when Backups stay restorable; the Volume reads "Taking a last Backup" until that Backup is `COMPLETED`, then leaves the list; its image goes from the Server with the next deploy; the Backups page lists its schedule as Deleted, "restorable until" 7 days on.
13. **Deleting an App.** Delete `notes` with its last Backup. Pass: a Volume Backup runs first; the App stays "Deleting" until it completed; only then is `volume.delete` sent and the image gone from the Server, `orphan/` empty; the Backup stays restorable on the Backups page.
14. **A deleted App's Volume Backup.** Create `notes2` from the same image with a `/data` Volume and deploy it. On the Backups page press **Restore** on the last Backup of step 13 and choose `notes2 /data`. Pass: the restore is `COMPLETED`, `notes2` holds the rows `notes` had when it was deleted, and `PRAGMA integrity_check` answers `ok`.

## Evidence

The release and Agent version; the Backup, restore and Undo IDs; `blockedMicroseconds` of steps 2, 7 and 8 and the 50 GB Backup's and restore's durations; the refusals of steps 3 and 6; the integrity checks of steps 4 and 7; the Agent's log of step 9; the bucket listings of steps 11 to 13.

## Cleanup

Delete every App the flow created with their Volumes, the drill bucket's `organizations/<drill organization>/` folder, and the throwaway Volume of step 6 and `pg18`.
