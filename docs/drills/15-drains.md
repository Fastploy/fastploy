# 15 Drains

**Proves** on real Servers (DR-30): a Server's removal, a System update restart and the Restart window move its Apps off first, under load, with zero failed requests. It covers:
- a two-Replica App and a one-Replica App without Volumes, each started on another Server, available and acknowledged by every entrance before its Replica on the drained Server stops;
- an App keeping data on a Server being removed, moved with its Volume, and the same App staying put, down for the restart only, on a restart;
- Cron jobs on the drained Server moving by the normal change of owner and never running twice (the drain case of [10 Cron jobs on the Agent](10-cron-jobs-on-the-agent.md), step 4, repeated here under load);
- a drain that cannot finish, which stops the removal, says why and leaves the Server serving, and **Keep Server** during a drain.

**Needs** the drill Compute, with three Apps Servers `A`, `B` and `C` with at least 10 GB free on their volume filesystems, and a laptop with [`hey`](https://github.com/rakyll/hey). Never a production App. Not run yet.

Throughout, `load` runs on the laptop and `runs`/`owner` are drill 10's (`runs` and `owner` at its top, pointed at the drill control plane's database):

```sh
load() { hey -z 25m -c 10 -q 10 "https://$1/" > "/tmp/drill15-$1.txt"; }
```

A step passes on load only when `Status code distribution` in its file lists `[200]` alone and `Error distribution` is absent.

## Steps

1. **The Apps.** In the drill Project create, from the lab's `hello` image (any image answering `/` with 200 works):
   - `web2` with 2 Replicas and `web1` with 1 Replica, both on their own domains, no Volumes;
   - `files` from the lab's `file-writer` image with a 1 GB `/data` Volume, and write 200 MB in it; record `cd /data && find . -type f -exec sha256sum {} + | sort | sha256sum`;
   - on `web1`, the Cron job `every-minute` (`* * * * *`) with drill 10's command, which writes where it ran.

   Place `web1`, one Replica of `web2`, `files` and the Cron job on `A` by deploying while `B` and `C` take no Apps, then let them take Apps again. Pass: `fastploy status web1 --json` and `fastploy status files --json` name `A`; `owner every-minute` names `A`.
2. **A restart by hand.** Start `load web1.<domain>` and `load web2.<domain>` in two terminals and keep them running through step 4. On the Compute's Updates, choose **Restart** for `A`.

   Pass:
   - the step shows Waiting with "Starting web1 and web2 on other Servers before they stop here. Moving 1 Cron job to another Server." (or the parts still left), then Restarting, Checking, Starting Apps and Done;
   - `fastploy status web1 --json` names `B` or `C` before `A` goes down (`journalctl -b -1 -u fastploy-agent | tail` on `A` after its return shows the stop of `web1`'s container before the shutdown);
   - `owner every-minute` names `B` or `C` at epoch 2 with `movedFrom` `A` before `A` goes down;
   - `files` stays on `A`, down from the restart until `A` is back, and running with the same digest after it;
   - after the step, `A` takes Apps again: `select schedulable, "drainingSince", "drainWaitingFor" from "ComputeNode" where name = 'A'` on the drill control plane gives `t` and two nulls.
3. **The Restart window.** On `B` (which now runs `web1` or a Replica of `web2`), `touch /var/run/reboot-required`. Set the Restart window to the coming hour, with Automatic restarts on. Pass: when the window opens, a run started by **Restart window** restarts `B` (and not the Servers that need no restart) as in step 2, with the Apps on it started on `A` or `C` first.
4. **The load so far.** Stop both `load` runs. Pass: both files pass. Then `runs every-minute`: no due time has two runs, and none is missing since step 1.
5. **A removal.** Start both `load` runs again. Make sure `web1`, a Replica of `web2`, `files` and `every-minute` are on `C` (move them as in step 1 if not), then choose **Remove** on `C`.

   Pass:
   - the Remove dialog says Apps keeping data on `C` stop while their Volumes are copied;
   - `C`'s line shows **Moving Apps** with what it waits for ("Starting web1 and web2 on other Servers before they stop here. Copying 1 group of Volumes to another Server. Moving 1 Cron job to another Server.", or the parts still left), then **Removing**, and `C` leaves the list once its uninstall finished;
   - `files` stops for its copy only, then runs on `A` or `B` with step 1's digest; its events say its Volumes moved;
   - `every-minute` moved as in step 2;
   - stop both `load` runs: both files pass, and `runs every-minute` has no due time twice.
6. **A drain that cannot finish.** With `A` and `B` left, set `big`, an App from the same image, to reserve more memory than `A` has free and deploy it, so it runs on `B`. Choose **Remove** on `B` while `load big.<domain>` runs.

   Pass:
   - `B` shows **Moving Apps** with "big cannot move to another Server: …" naming the room it needs;
   - 10 minutes after the removal started, `B` is back in the Servers list, Online, with "Removal stopped: big could not move to another Server. …", takes Apps again (deploy a new App; it may land on `B`) and stays in the Compute's DNS;
   - `big` served throughout: stop `load`; its file passes. **Dismiss** clears the reason.
7. **Keep Server.** Choose **Remove** on `B` again and, while it shows **Moving Apps**, choose **Keep Server**. Pass: the removal stops at once, `B` is back as in step 6 without a reason, what already moved stays where it went, and no request failed (run `load` for `web1` through it).
8. **A move that is refused.** Fill `A`'s volume filesystem until it has less room than `files`'s Volumes (`fallocate -l <size> /var/lib/fastploy/volumes/drill-fill` on `A`) while `files` runs on `B`, then choose **Remove** on `B`. Pass: the removal is refused before anything moves, saying "files keeps its data on B, and it cannot move now: …" with the room it needs. Delete `drill-fill`.

## Evidence

The release and Agent version; the `hey` files of steps 4, 5, 6 and 7; the Updates run of steps 2 and 3 with their step words; screenshots of `C`'s line in step 5 and of `B`'s in steps 6 and 7; `files`'s digests of steps 1, 2 and 5; `runs every-minute` and `owner every-minute` after steps 2, 4 and 5.

## Cleanup

Delete `web1`, `web2`, `files` and `big` with their Volumes, reset the Restart window, remove `/var/run/reboot-required` if it is left, and enroll a third Server again if the next drill needs one.
