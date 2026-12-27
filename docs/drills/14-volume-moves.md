# 14 Volume moves

**Proves** on real Servers (DR-15): a Volume moves from any Server to any other over `wg0` while its Apps run, its blocks streamed by the Agents with a one-time token and checked against one digest on both sides, and a move that is interrupted ends with the Volume on the target or back on the source, never on neither or both. It covers:
- a 20 GB move between two Servers that reach each other directly, and one whose mesh path goes through the hub, with equal digests, the throughput and the time the Apps were stopped recorded;
- a move of each database engine while a client writes to it, with every acknowledged write on the target;
- a move at a set time, and one cancelled while it copies;
- the Volumes and Apps that move together when an App attaches another App's Volume;
- the old image kept on the source for 24 hours, then deleted, and nothing quarantined;
- a `kill -9` of the sending and of the receiving Agent mid-copy, a restart of the control plane mid-copy, and a target Server lost mid-copy;
- the refusals: a target without room, a Server that runs no Apps, a second move of a moving Volume.

**Needs** the drill Compute, with three Apps Servers: two with a direct mesh path between them (`A`, `B`) and one whose mesh path to `A` goes through the hub (`C`, behind NAT or with its direct path blocked, as in [10 Cron jobs on the Agent](10-cron-jobs-on-the-agent.md)), each with at least 50 GB free on its volume filesystem; and a Build Server. Never a production Volume. Not run yet.

## Steps

1. **The Volume.** In the drill Project create `files` from the lab's `file-writer` image on a 25 GB `/data` Volume, pinned to `A` by deploying it while `B` and `C` are drained, then undrain them. In a terminal on `files`, write 20 GB: 10,000 small files, a few 1 GB files, a 4 GB sparse file with 100 MB written in it, a hard link, a symlink, a directory and files owned by uid 1000 with mode 0640, and a file with an extended attribute (`setfattr -n user.drill -v 13`). Then record the tree: `cd /data && find . -printf '%p %u %g %m %s %y %l\n' | sort > /tmp/tree && find . -type f -exec sha256sum {} + | sort > /tmp/sums && sha256sum /tmp/tree /tmp/sums`. Keep both digests.
2. **A move between direct peers.** On the Storage tab, choose **Move** on `/data`. Pass: the dialog names `/data` of `files`, says `files` stops briefly at the end, offers `B` and `C` with their free space and lists the Build Server as not available because it runs no Apps. Move it to `B` and note the time. Pass: the Volume shows Moving, the dialog counts the bytes copied, and `files` keeps running on `A`; it stops only for the last changes, then runs on `B` (`fastploy status files --json`) and the Volume no longer shows Moving; the App's events say its Volumes moved. In a terminal on `files`, the same two commands give the same two digests as step 1. On the control plane, `SELECT "sentDigest", "receivedDigest" FROM "VolumeMoveCopy" ORDER BY "moveId" DESC LIMIT 1;` shows two equal SHA-256 digests. Record the move's duration, the throughput (20 GB over it) and how long `files` was stopped.
3. **The old image is kept a day.** On `A`, `ls /var/lib/fastploy/volumes/v/` still lists the old handle and `orphan/` is empty. Pass: 24 hours later (or after the drill operator sets that `VolumeDeletion`'s `notBefore` to now on the drill control plane) the old image is gone from `A`, still with nothing in `orphan/`.
4. **A move over the hub.** Move `/data` from `B` to `C`. Pass: as in step 2; the mesh's path from `B` to `C` goes through the hub during the copy (`fastploy-agent mesh status` on `B`, or the hub's `wg show` counters growing by about 20 GB); the digests are step 1's. Record the duration and throughput beside step 2's.
5. **Volumes that move together.** Create `reader`, which attaches `files`'s `/data` (turn on "Other Apps can attach" first) and keeps a 1 GB `/cache` Volume of its own. Pass: **Move** on either Volume names both `/data` of `files` and `/cache` of `reader`, and both Apps keep running until the last changes; move them to `A`; both Apps start on `A` and both Volumes are there.
6. **The receiving Agent killed mid-copy.** Start a move of `/data` to `B` and, once `B` shows the copy mounted, run `systemctl kill -s KILL fastploy-agent` on `B`. Pass: the copy starts again by itself once the Agent is back, `files` and `reader` keep running on `A`, and the move ends on `B` with the same digests; nothing is in either `orphan/`. Kill it three times during one move. Pass: the move fails, both Apps never stopped, and the new image on `B` is deleted.
7. **The sending Agent killed mid-copy.** Repeat step 6, killing the Agent on `A` instead. Pass: the same, and `A` keeps no snapshot of the copy once the move ended.
8. **The control plane restarted mid-copy.** Start a move to `B` and, while it copies, restart the drill control plane's API and worker. Pass: the move goes on and ends Moved, with equal digests and step 1's digests.
9. **The target lost mid-copy.** Start a move to `C` and, while it copies, power `C` off. Pass: once `C` is Lost, the move fails, saying the Server it was moving to stopped responding; `files` and `reader` still run on the source with step 1's digests. Power `C` on. Pass: the new image on `C` is deleted, not quarantined.
10. **Refusals.** Pass: moving to a Server whose volume filesystem has less room than the Volumes is refused before anything stops, naming the room it has and the room the move needs; deploying `files` while it moves is refused, saying the Volume is moving; the dialog of a moving Volume shows how far the move is instead of offering another.
11. **Databases under writes.** For each of PostgreSQL, MySQL, MariaDB, MongoDB and Redis (with its append-only file), fill 2 GB, then let a client insert one numbered row every 10 ms and note each number the database acknowledged. Move the database to `B` and back. Pass: every acknowledged number is in the database after each move, none twice; record how long the client was refused each time.
12. **At a set time, and cancelled.** Plan a move for five minutes ahead. Pass: the dialog names the time, nothing moves before it, and the move starts within a minute of it. Start another and choose **Cancel move** while it copies. Pass: the Apps never stop, the Volume stays, and both Servers lose the copy.
13. **A nearly full Server.** Fill `A` until less than 6% of its volume filesystem is free. Pass: the dialog says `A` is almost full and that the Apps stop until the move ends, and the move works that way.

## Evidence

The release and Agent version; the digests of step 1 and after steps 2, 4, 6, 8 and 9; the two `VolumeMoveCopy` digests of steps 2 and 4; the durations, throughput and stops of steps 2, 4 and 11; the App events of steps 2, 6, 7 and 9; the `v/` and `orphan/` listings of steps 3, 6 and 9.

## Cleanup

Delete `files` and `reader` with their Volumes, undo the path blocked for `C`, and drain nothing left drained.
