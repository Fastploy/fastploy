# 17 Runtime upgrades (DR-11)

**Proves** on real Servers: a Fastploy OS update that changes the Agent, containerd, runc and the proxy reaches every Server through the Server bundle, under load, with nothing dropped. It covers:
- the canary Compute first, and the fleet only once its run completed;
- one Server at a time, each drained first: its Agent, then its runtime, then its proxy, with every container kept through containerd's upgrade;
- a proxy upgrade under 200 requests per second with open WebSockets: zero resets and zero 5xx;
- the runtime check after the runtime upgrade and after a System update restart: a container drops to an unprivileged user;
- a step that fails: the Server goes back to what it ran, takes Apps again, and the run stops with the Agent's reason.

**Needs** the drill control plane with `FP_CANARY_COMPUTE_ID` set to a drill Compute `canary` (one Apps Server is enough), a second drill Compute `fleet` with two Apps Servers `A` and `B` that also take web traffic, both Computes on a release `N`, and a release `N+1` built from a commit that changes something a Server runs (an Agent, `proxy/` or `setup/server-bundle/` change, so its bundle version is newer; a newer containerd or runc in `bundle.base.json` proves the most). A laptop with [`hey`](https://github.com/rakyll/hey) and [`websocat`](https://github.com/vi/websocat). Never a production Compute: the production canary Compute is never a drill target. Not run yet.

Throughout, `load` runs on the laptop, and `bundle`, run on a Server, prints what it runs:

```sh
load() { hey -z 20m -c 10 -q 20 "https://$1/" > "/tmp/drill17-$1.txt"; }
bundle() { jq -r .version /var/lib/fastploy/bundle/current.json; /usr/local/lib/fastploy/bin/containerd --version; /usr/local/lib/fastploy/bin/runc --version | head -1; sha256sum /usr/local/lib/fastploy/bin/fastploy-proxy; fastploy-agent --version; }
```

A load passes only when `Status code distribution` in its file lists `[200]` alone and `Error distribution` is absent.

## Steps

1. **The Apps.** On `fleet` create, from the lab's `hello` image, `web2` with 2 Replicas on its own domain, and `echo` from the lab's `ws-echo` image (any WebSocket echo server works) on its own domain; and `ledger`, a PostgreSQL database, on `A`. On `canary` create `web1` with 1 Replica. Record `bundle` on every Server, and `ctr -a /run/fastploy/containerd.sock -n fastploy tasks ls` on `A` and `B` (each container's PID). Pass: **Platform console > Maintenance** shows no run of `N+1`.
2. **The canary first.** Start `load web1.<canary domain>`, `load web2.<fleet domain>` and, on the laptop, `websocat -t wss://echo.<fleet domain>/` with a line typed every few seconds; keep them running through step 4. Deploy `N+1` to the drill control plane.

   Pass:
   - within a minute the Maintenance page shows a **Canary** run of `canary` at the new version, and says "The canary Compute canary updates to <version> first.";
   - `canary`'s Server shows Agent, Runtime, Proxy in turn, then Done; `bundle` on it prints the new versions;
   - `fleet` has no run until `canary`'s is Done, then gets one within a minute.
3. **One drained Server at a time.** Watch `fleet`'s run.

   Pass:
   - `A`'s step shows Moving Apps with what it waits for ("Starting web2 on other Servers before it stops here." or what is left), then Updating with Agent, Runtime and Proxy in turn, then Done; only then does `B`'s step leave Waiting, and it goes the same way;
   - while `A` updates, `select schedulable, "drainingSince" from "ComputeNode" where name = 'A'` on the drill control plane gives `f` and a time, and both Replicas of `web2` run on `B` (`fastploy status web2 --json`); after `A`'s step it gives `t` and null;
   - `ledger` stays on `A` and answers throughout (`fastploy db connect ledger -- psql -c 'select 1'` every few seconds);
   - `bundle` on `A` and `B` prints the new versions; `ctr … tasks ls` lists every container of step 1 that did not move with the same PID: containerd's upgrade restarted none;
   - `journalctl -u fastploy-agent | grep -i "runtime check"` on each Server shows the check after the bundle (or nothing failed), and `ctr -a /run/fastploy/containerd.sock -n fastploy containers ls | grep fastploy-runtime-check` is empty: the check container is gone.
4. **The proxy under load.** Stop the loads and `websocat`. Pass: both `hey` files pass; `websocat` was never cut off (each line typed came back, and the connection stayed open through both proxy upgrades); `journalctl -u fastploy-proxy` on `A` and `B` shows one reload each and no restart.
5. **A failing step.** Build release `N+2` the same way as `N+1`. On `B`, before deploying it, make only the new Agent fail to start:

   ```sh
   mkdir -p /etc/systemd/system/fastploy-agent.service.d
   printf '[Service]\nExecStartPre=/bin/sh -c "! /usr/local/bin/fastploy-agent --version | grep -q <N+2 Agent version>"\n' > /etc/systemd/system/fastploy-agent.service.d/drill17.conf
   systemctl daemon-reload
   ```

   Unset `FP_CANARY_COMPUTE_ID` (or point it at `fleet`) so `fleet` starts at once, start `load web2.<fleet domain>`, and deploy `N+2`.

   Pass:
   - `A` updates as in step 3; `B`'s Agent update rolls back within 2 minutes: `B`'s step is Failed with "The Agent <N+2> did not take over: …", the run is Failed with "B: …", and no Server after `B` started;
   - `fastploy-agent --version` on `B` prints `N+1`'s version, and `bundle` on `B` prints `N+1`'s bundle: nothing else changed;
   - `B` takes Apps again: `schedulable` is `t` and `drainingSince` null, and `web2` gets a Replica on it again at its next deploy;
   - stop `load`: its file passes.

   Remove `drill17.conf` and `systemctl daemon-reload`. Pass: `fleet`'s run of `N+2` stays Failed (a release with a newer bundle starts the next run), and `B` keeps running `N+1`'s Agent.
6. **The runtime check after a restart.** On `fleet`'s Updates, choose **Restart** for `A`. Pass: the step shows Restarting, Checking, Starting Apps and Done; on `A`, `journalctl -u fastploy-agent -b | grep -i "runtime check"` shows the check after the boot, and `select "runtimeCheckedAt", "runtimeCheckError" from "SystemUpdateStep" order by "phaseStartedAt" desc limit 1` gives a time and null.

## Evidence

Releases `N`, `N+1` and `N+2` with their Agent and bundle versions; `bundle` on every Server after steps 1, 3 and 5; the `hey` files of steps 4 and 5; a screenshot of the Maintenance page during step 3 and after step 5; `ctr … tasks ls` on `A` and `B` before step 2 and after step 3; the `fastploy-proxy` journal lines of step 4; the step of step 6.

## Cleanup

Delete `web1`, `web2`, `echo` and `ledger`, remove `drill17.conf` if it is left, set `FP_CANARY_COMPUTE_ID` back, and redeploy the drill control plane's usual release if the next drill needs it.
