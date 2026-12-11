# 10 Cron jobs on the Agent

**Proves** on real Servers (T3): Cron jobs fire on the Agent, keep firing while the control
plane is unreachable, never overlap and never run on two Servers, including across a drain, a role change and a
Server loss. It covers the Cron job cases of DR-25, DR-30 and DR-34.

**Needs** the lease drill's two Servers (`tools/drills/dr-lease.sh up <public server> <test bed>`: A a public Server,
B a drill guest behind NAT, the real control plane on the operator's machine), a third drill guest for the
three-Server cases, and a web App deployed on that Compute (`drill-web`, any image with `/bin/sh`). The test bed is
shared: hold it for the whole flow, as `dr-lease.sh` does with `/run/fastploy-drill.lock`.

Throughout, `runs` is:

```sh
runs() { docker exec dr-traffic-pg psql -U postgres fastploy -Atc \
  "select \"dueAt\", status, \"serverId\", \"failureReason\", failure from \"AppJobRun\"
   where \"cronJobName\" = '$1' order by \"dueAt\""; }
owner() { docker exec dr-traffic-pg psql -U postgres fastploy -Atc \
  "select \"serverId\", epoch, \"movingTo\", \"movedFrom\", since from workload_ownership where workload = 'cron:$1'"; }
```

Each job's command writes where it ran, so two Servers running one due time shows in the App's output and on disk:
`sh -c 'echo "$(hostname) $(date -u +%FT%TZ) start"; sleep 50; echo end'`.

## Steps

1. **Fires on time, on its owner only.**
   1. In `drill-web`'s Settings, Cron jobs, add `every-minute` with the schedule `* * * * *` and the command above.
   2. Wait 5 minutes.

   Pass:
   - `owner every-minute` names one Server at epoch 1;
   - `runs every-minute` shows one run per minute, each started within 5 seconds of its due time, all on that Server;
   - `fastploy cron runs drill-web every-minute` and **Recent runs** show the same runs, with output.
2. **No overlap, and Run now.**
   1. Change the command's `sleep 50` to `sleep 90`.
   2. Click **Run now** 10 seconds before a due time.

   Pass: the due time is recorded **Skipped** ("the run before it was still running"); a second **Run now** is refused
   with "This cron job is running"; no two runs of the job overlap in `runs every-minute`.
3. **DR-25: the control plane down for an hour.** On the two-Server Compute, then again with B out of the Apps role
   (a one-Server Compute):
   1. Stop both SSH tunnels to the gateway (as `dr-lease.sh`'s "control plane unreachable").
   2. Wait 60 minutes, then start them again.

   Pass:
   - the owner's `journalctl -u fastploy-agent` shows a run every minute throughout, and no fence on the
     one-Server Compute;
   - on the two-Server Compute, runs go on while the mesh is up (the peers answer the round trip);
   - within 2 minutes of the tunnels coming back, `runs every-minute` holds all 60 runs, each once, with output;
   - `/var/lib/fastploy/agent/cron/cron.json` on the owner holds no ended run afterwards.

   Then cancel runs the Agent started alone, with `every-minute` suspended and a job `stuck` (`* * * * *`,
   `sleep 7200`):
   1. Stop both tunnels, wait until `stuck` started a run on its owner, and start them again. Once **Recent runs** shows
      the run, cancel it.
   2. Wait for the next run. Stop the owner's tunnel, cancel the run, wait 70 minutes and start the tunnel again.

   Pass:
   - the first run ends **Cancelled** within the App's grace period plus 20 seconds, and the next due time starts a run;
   - the second shows **Cancelling** while its Server is away and ends **Cancelled** within a minute of its return;
   - `fastploy doctor` lists no **Cron job failed** Alert.
4. **DR-30: a drain with Cron jobs on the drained Server.**
   1. Add `hourly-long` (`0 * * * *`, `sleep 1800`) and wait for its run to start.
   2. Drain the owner of both jobs for removal.

   Pass:
   - `owner every-minute` shows `movingTo` set, then, within 20 seconds of the old Server applying its document, the
     other Server at epoch 2 with `movedFrom` the old one;
   - `hourly-long`'s run on the drained Server ends **Failed** with "its Server stopped it so that it never runs on
     two Servers at once", within 30 seconds of the drain, before the new owner's epoch is raised;
   - no due time has two runs, and none is missing that was more than 5 minutes after the move started.
5. **A role change.** Take the Apps role from the job's Server. Pass: as in step 4.
6. **DR-34: one Server cut off from everything, with a 30-minute run in progress.**
   1. Add `long` (`*/30 * * * *`, `sleep 1700`) and wait for its run to start on A.
   2. Cut A off from everything (`dr-lease.sh`'s case 3: its probes dropped, both tunnels down).

   Pass:
   - A fences at its lease's end (90 seconds after its last heartbeat) and its run of `long` ends within 30 seconds
     after (`journalctl` on A, the container gone in `ctr -n fastploy tasks ls`);
   - `every-minute` fires nothing on A after the fence;
   - the failure detector moves the jobs to B no earlier than T0 + 180 s; until then nothing moves;
   - once A is reconnected, its run of `long` reports **Failed**, fenced, and nothing of `long` ran on two Servers.
7. **DR-34: a guest stopped by its hypervisor.**
   1. With `long` running on B, `incus pause dr-traffic-b` for 15 minutes, then resume it.

   Pass: no new run starts on B after it resumes; its running run stops within 40 seconds after its first answer and
   never more than 130 seconds in all; the run is recorded **Failed**, fenced.
8. **A new Deployment.** Deploy `drill-web` with a new image while `every-minute` runs. Pass: the run in progress
   finishes on the old image; the next due time runs the new one (`ctr -n fastploy containers info`).
9. **A stopped App.** Stop `drill-web` for 5 minutes, then start it. Pass: no run while it is stopped and no skipped
   record for those due times beyond one; runs resume at the next due time after it starts.
10. **The Agent restarts mid-run.** `systemctl restart fastploy-agent` on the owner during a run. Pass: the run is
    adopted and reports its end; no due time fires twice. Then `ctr -n fastploy tasks kill -s KILL <run id>` and
    restart the Agent while it is stopped: the run ends **Failed**, "the command exited with code 137.", since
    containerd kept the killed task's exit status. Only a run whose task is gone too (`ctr -n fastploy tasks
    delete` while the Agent is stopped, or a restart of the Server) ends "its Server restarted or lost it before
    Fastploy saw how it ended.", and its command does not run a second time.

11. **A Server that loses power, and the job's new owner with its only peer down** (ADR 0034's amendment of
    2026-12-08). `tools/drills/dr-loss.sh` runs this as DR-29's cases 4 to 7 on the two-Server Compute, `every-minute`
    on B. With `t0` B's last renewal and `contact` A's last contact with B, both from `server_lease`:
    1. Wait for B to renew, then 8 seconds, and power B off (`incus stop --force dr-traffic-b`).
    2. When the job has moved, watch A for 3 minutes.
    3. Power B on.
    4. Place the job on B again, stop B's tunnel to the gateway for 120 seconds with the mesh up, then power B off.
    5. Start the tunnel and power B on.

    Pass:
    - after 1, A's `contact` is at or after `t0` (B kept probing after its last renewal) and before `t0` + 75 s;
      `owner every-minute` turns to A at epoch 2 no earlier than `t0` + 180 s, its `since` at or after `contact`, and
      no `STUCK_ON_LOST_SERVER` Alert names the job;
    - after 2, with B, A's only peer, down: every due time after the move ran on A, each started within 5 seconds of
      it (A's journal shows a heartbeat at each due time), none is skipped for "no heartbeat answer", and no due time
      has two runs in `runs every-minute`;
    - after 3, B reports epoch 2 (`movedFrom` clears), fires nothing, and A goes on firing;
    - after 4, A's `contact` is at least `t0` + 75 s, `STUCK_ON_LOST_SERVER` says A "heard from it more than a minute
      after it last reported to Fastploy", the job stays B's, and A fires none of it;
    - after 5, B fires the job again, the Alert resolves, and no due time has two runs.

## Evidence
- `runs` and `owner` before and after each step.
- The Agents' journals around each fence and move.
- `cron.json` and `lease.json` from each Server after steps 3, 6, 7 and 11.
- For step 11, `select "serverId", "renewedAt", "watchingSince", contacts from server_lease` after each power-off,
  and `tools/drills/dr-loss.sh`'s `result.txt`.

## Cleanup
- Delete the cron jobs `every-minute`, `stuck`, `hourly-long` and `long` in `drill-web`'s Settings.
- `tools/drills/dr-lease.sh down`, and release the test bed.
