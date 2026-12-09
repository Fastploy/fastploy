# 14 Volume moves

**Proves** on real Servers (DR-15): a Volume moves from any Server to any other over `wg0`, its files streamed by the Agents with a one-time token and checked against one manifest on both sides, and a move that is interrupted ends with the Volume on the target or back on the source, never on neither or both. It covers:
- a 20 GB move between two Servers that reach each other directly, and one whose mesh path goes through the hub, with equal manifests and the throughput recorded;
- the Volumes and Apps that move together when an App attaches another App's Volume;
- the old image kept on the source for 24 hours, then deleted, and nothing quarantined;
- a `kill -9` of the sending and of the receiving Agent mid-copy, a restart of the control plane mid-copy, and a target Server lost mid-copy;
- the refusals: a target without room, a Server that runs no Apps, a second move of a moving Volume.

**Needs** the drill Compute, with three Apps Servers: two with a direct mesh path between them (`A`, `B`) and one whose mesh path to `A` goes through the hub (`C`, behind NAT or with its direct path blocked, as in [10 Cron jobs on the Agent](10-cron-jobs-on-the-agent.md)), each with at least 50 GB free on its volume filesystem; and a Build Server. Never a production Volume. Not run yet.

## Steps

1. **The Volume.** In the drill Project create `files` from the lab's `file-writer` image on a 25 GB `/data` Volume, pinned to `A` by deploying it while `B` and `C` are drained, then undrain them. In a terminal on `files`, write 20 GB: 10,000 small files, a few 1 GB files, a 4 GB sparse file with 100 MB written in it, a hard link, a symlink, a directory and files owned by uid 1000 with mode 0640, and a file with an extended attribute (`setfattr -n user.drill -v 13`). Then record the tree: `cd /data && find . -printf '%p %u %g %m %s %y %l\n' | sort > /tmp/tree && find . -type f -exec sha256sum {} + | sort > /tmp/sums && sha256sum /tmp/tree /tmp/sums`. Keep both digests.
2. **A move between direct peers.** On the Storage tab, choose **Move** on `/data`. Pass: the dialog names `/data` of `files`, says `files` stops, offers `B` and `C` with their free space and lists the Build Server as not available because it runs no Apps. Move it to `B` and note the time. Pass: the Volume shows Moving and `files` stops at once; on `B`, `ls /run/fastploy/volume-copies/` shows the new image mounted while it copies; within the copy's time `files` runs on `B` (`fastploy status files --json`) and the Volume no longer shows Moving; the App's events say its Volumes moved. In a terminal on `files`, the same two commands give the same two digests as step 1. On the control plane, `SELECT "sentManifest", "receivedManifest" FROM "VolumeMoveCopy" ORDER BY "moveId" DESC LIMIT 1;` shows two equal SHA-256 digests. Record the move's duration and the throughput (20 GB over it).
3. **The old image is kept a day.** On `A`, `ls /var/lib/fastploy/volumes/v/` still lists the old handle and `orphan/` is empty. Pass: 24 hours later (or after the drill operator sets that `VolumeDeletion`'s `notBefore` to now on the drill control plane) the old image is gone from `A`, still with nothing in `orphan/`.
4. **A move over the hub.** Move `/data` from `B` to `C`. Pass: as in step 2; the mesh's path from `B` to `C` goes through the hub during the copy (`fastploy-agent mesh status` on `B`, or the hub's `wg show` counters growing by about 20 GB); the digests are step 1's. Record the duration and throughput beside step 2's.
5. **Volumes that move together.** Create `reader`, which attaches `files`'s `/data` (turn on "Other Apps can attach" first) and keeps a 1 GB `/cache` Volume of its own. Pass: **Move** on either Volume names both `/data` of `files` and `/cache` of `reader`, and both Apps stop; move them to `A`; both Apps start on `A` and both Volumes are there.
6. **The receiving Agent killed mid-copy.** Start a move of `/data` to `B` and, once `B` shows the copy mounted, run `systemctl kill -s KILL fastploy-agent` on `B`. Pass: the move fails within a minute of the Agent's return, saying the copy failed (interrupted); `files` and `reader` start again on `A`; the Volume is on `A` with the same digests; the new image on `B` is deleted and `B`'s `orphan/` is empty.
7. **The sending Agent killed mid-copy.** Repeat step 6, killing the Agent on `A` instead. Pass: the same; nothing on `A` is left mounted under `/run/fastploy/volume-copies/`.
8. **The control plane restarted mid-copy.** Start a move to `B` and, while it copies, restart the drill control plane's API and worker. Pass: the move goes on and ends Moved, with equal manifests and step 1's digests.
9. **The target lost mid-copy.** Start a move to `C` and, while it copies, power `C` off. Pass: once `C` is Lost, the move fails, saying the Server it was moving to stopped responding; `files` and `reader` run on the source with step 1's digests. Power `C` on. Pass: the new image on `C` is deleted, not quarantined.
10. **Refusals.** Pass: moving to a Server whose volume filesystem has less room than the Volumes is refused before anything stops, naming the room it has and the room the move needs; deploying `files` while it moves is refused, saying the Volume is moving; the dialog of a moving Volume says it is already moving.

## Evidence

The release and Agent version; the digests of step 1 and after steps 2, 4, 6, 8 and 9; the two `VolumeMoveCopy` manifests of steps 2 and 4; the durations and throughput of steps 2 and 4; the App events of steps 2, 6, 7 and 9; the `v/` and `orphan/` listings of steps 3, 6 and 9.

## Cleanup

Delete `files` and `reader` with their Volumes, undo the path blocked for `C`, and drain nothing left drained.
