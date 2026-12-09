# 19 Autoscaling

**Proves** on real Servers: an autoscaled App moves between its minimum and maximum on the CPU its Agents report, under load and with zero failed requests. It covers:
- scale-out at once, by at most four Replicas or double per 15 seconds, and scale-in only after five calm minutes, each told in the App's events with the CPU that caused it;
- a deploy and a restart that keep the Replicas the autoscaler runs (invariant 15), and Start at the minimum;
- Replicas that wait for room, said once, and start when room frees;
- no scaling without CPU readings, said after a minute, and no scale-in for 300 seconds after the worker starts;
- Autoscale without a CPU reservation refused at save, with the reason, in the dashboard, the REST API and fastploy.yaml.

**Needs** the drill Compute, with two Apps Servers `A` and `B` with at least 2 CPU each and one with Web traffic, a domain for the drill App, and a laptop with [`hey`](https://github.com/rakyll/hey) and the `fastploy` CLI signed in to the drill Organization. Never a production App, and not the owner's test bed Servers while another drill uses them. Not run yet.

Throughout, `load` and `trickle` run on the laptop, and `events` reads the autoscaler's App events from the drill control plane's database (the App's **Events** dialog shows the same, as "Replicas added", "Replicas removed", "Waiting for room to add Replicas" and "No CPU reading for autoscaling"):

```sh
load() { hey -z "$2" -c 40 "https://burn.<domain>/" > "/tmp/drill19-$1.txt"; }
trickle() { hey -z "$2" -c 1 -q 2 "https://burn.<domain>/" > "/tmp/drill19-$1.txt"; }
events() { psql "$DRILL_DATABASE_URL" -Atc \
  "select at, reason, message from app_event where \"appId\" = '<burn id>' and reason like 'SCALE%' order by at"; }
```

A step passes on load only when `Status code distribution` in its file lists `[200]` alone and `Error distribution` is absent.

## Steps

1. **The App.** In the drill Project create `burn` from `python:3.14-alpine`, port 8080, on `burn.<domain>`, with this command, which spends about 20 ms of CPU on each request:

   ```sh
   python3 -c "import hashlib,http.server as h
   class H(h.BaseHTTPRequestHandler):
     def do_GET(s):
       d=b'x'
       for _ in range(60000): d=hashlib.sha256(d).digest()
       s.send_response(200); s.end_headers(); s.wfile.write(d.hex().encode())
   h.ThreadingHTTPServer(('',8080),H).serve_forever()"
   ```

   In its Scale settings choose **Autoscale** with Min replicas 2, Max replicas 6, CPU target 50 %, and CPU 0.25. Deploy. Pass: two Replicas run, one on each Server (`fastploy status burn --json`); on the drill control plane's database (`psql "$DRILL_DATABASE_URL"`), `select "autoscaleMinReplicas", "autoscaleMaxReplicas", "autoscaleCpuPercent", replicas from rollout where "appId" = '<burn id>' order by "startedAt" desc limit 1` gives `2 | 6 | 50 | 2`.
2. **The refusals.** Without saving anything else:
   - in the dashboard, set CPU to None with Autoscale on and save. Pass: "Autoscaling needs a CPU reservation: its CPU target is a share of the CPU each Replica reserves." beside CPU, and nothing saved;
   - `POST /api/v1/apps` with an API key of the drill Organization and the body `{"id": "<burn id>", "cpuReservation": null}`. Pass: refused with the same sentence;
   - in a scratch Stack's `fastploy.yaml`, a service with `autoscale: { min: 2, max: 4 }` and no `resources.cpu`. Pass: the plan fails with "autoscale needs resources.cpu, …".
3. **Out under load.** Run `load out 6m`. Watch `events` and `fastploy status burn --json` every 15 seconds.

   Pass:
   - within 45 seconds of the load starting, "Replicas added" with "2 → … Replicas: CPU use was …% of the CPU reserved, above the 50% target.";
   - no decision adds more than four Replicas or doubles the count (consecutive events 15 seconds apart: 2 → 6 is one step at most when the CPU asks for it, 2 → 4 → 6 otherwise), and the count never passes 6;
   - the new Replicas spread over `A` and `B`;
   - the App's line reads "6/6 replicas running" once they are ready, and its CPU chart shows the use per Replica falling as they join;
   - the `out` file passes.
4. **A deploy keeps the count.** While step 3's load still runs, add a variable `DRILL=1` to `burn` and deploy. Pass: the deployment log says "Rolling out 6 Replicas, one at a time…", six Replicas of the new Deployment run after it, no "Replicas removed" event comes from the deploy, and the `out` file still passes once `load` ends.
5. **In after five calm minutes.** When step 3's load ends, start `trickle in 12m`. Note the time of the last "Replicas added" event or of the deploy's end, whichever is later.

   Pass:
   - no "Replicas removed" before five minutes after that time, then "Replicas removed" with "6 → 2 Replicas: CPU use stayed below the 50% target for 5 minutes and is …% of the CPU reserved now. 2 is the fewest it runs." (or two steps that end at 2);
   - each removed Replica leaves the rotation before it stops: on its Server, `journalctl -u fastploy-agent | grep <replica id>` shows its container stopping at least 5 seconds (the drain time) after the "Replicas removed" event;
   - the `in` file passes.
6. **Restart, Stop and Start.** Run `load restart 3m` until 4 or more Replicas run, then **Restart** `burn`. Pass: the restart rolls out the count that ran (its log says so) and the `restart` file passes. Then **Stop** and **Start** `burn`. Pass: it starts with 2 Replicas.
7. **Waiting for room.** Set Max replicas 20 and deploy. On `A` and `B`, note the free CPU the Compute's Servers page shows; deploy `filler` from the same image with a fixed count that leaves room for only two more Replicas of `burn` in all. Run `load room 4m`.

   Pass:
   - "Waiting for room to add Replicas" once, with "Autoscaling runs … Replicas of … until a Server has room: …" naming the CPU it needs, while `fastploy status burn` shows fewer Replicas than the event's count and the App keeps serving;
   - Stop `filler` while `load` still runs: within 30 seconds the waiting Replicas start, without a new warning;
   - the `room` file passes.
8. **No CPU reading.** With `burn` at its minimum and `trickle quiet 4m` running, stop the Agent on both Servers for 90 seconds (`sudo systemctl stop fastploy-agent`, then `start`), at once, so the failure detector holds back (most of a Compute quiet at once). Pass: the count does not change while the Agents are away, one "No CPU reading for autoscaling" event about a minute after they stopped, none again once they are back, and the `quiet` file passes (containers keep serving without their Agent).
9. **A worker restart.** Run `load worker 2m` until 4 or more Replicas run, then let it end and, at once, restart the drill control plane's worker process (the whole control plane where it runs with `FP_ROLE=all`). Pass: no "Replicas removed" for 300 seconds after the worker came back, then the App scales in as in step 5.

## Evidence

The release and Agent version; the `hey` files of steps 3 to 9; `events` after steps 3, 5, 7 and 8; `fastploy status burn --json` at the peak of step 3 and after step 5; step 1's rollout row; step 2's three refusals; the CPU chart of `burn` over step 3 to step 5.

## Cleanup

Delete `burn` and `filler` and the scratch Stack of step 2.
