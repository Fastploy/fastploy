# 08 Capacity and cleanup

**Proves** that a Compute stays healthy at launch scale: disk, registry, logs and backups are cleaned on time, and nothing grows without bound.

**Needs** the drill Compute, after flows 01–06 have filled it with history.

## Steps

1. **Baseline.** On each Server, record:
   - `df -h / /var/lib/fastploy/volumes`;
   - `du -sh /var/lib/fastploy/containerd /var/lib/fastploy/logs`;
   - `ctr -a /run/fastploy/containerd.sock -n fastploy images ls -q | wc -l`;
   - the size of the registry's prefix in the Compute's registry storage location (list the bucket).
2. **Registry over a day.** Deploy every App 10 more times across a day: a cron or loop on the operator's machine. Pass: the registry's prefix stops growing once cleanups run, and every App keeps the images of its 5 newest live Deployments (`/v2/APP/tags/list`).
3. **Image garbage on Servers.** Pass: the Servers' image store (`ctr ... images ls`) stays bounded: once the root filesystem's free space falls under one and a half times its reserve, the Agent's housekeeping (every 5 minutes) removes the images no container and no Replica uses, oldest first.
4. **Logs.** Let the lab api print 50 lines a second for an hour. Pass:
   - the Server's disk use from container logs stays bounded: each container's log rotates at 10 MiB and keeps 3 files (`/var/lib/fastploy/logs`);
   - `fastploy logs api --since 10m` answers in under 5 seconds.
5. **Deployment history.** After 50+ deployments of one App, open its Deployments tab and `fastploy status --json`. Pass: both answer quickly, and old deployment logs are pruned as documented.
6. **Backups.** With a policy that keeps 7, run 12 Backups. Pass: exactly 7 remain after retention, and the bucket holds no orphaned objects for the deleted ones (list the prefix).
7. **Temporary files on the control plane.** On the control-plane host, `du -sh` of the Fastploy temp directory before and after the 06:00 cleanup. Pass: only entries older than a day are removed, and it never grows past what a day of builds uses.

## Evidence
- The baseline and end-of-day numbers side by side.
- Tag lists.
- Bucket listings.

## Cleanup
Stop the load and the deploy loop. Delete the drill Project.
