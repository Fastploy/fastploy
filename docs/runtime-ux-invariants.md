# Runtime UX invariants

The guarantees users rely on from Fastploy's runtime ([ADR 0034](adr/0034-fastploy-runtime.md)), as testable
statements, each with the test that holds it. Code and tests cite them by number ("invariant 8").

Tiers: T0 Go unit, T1 Go with real containerd in a privileged guest, T2 TypeScript unit and integration (with the
FakeAgent where a Server is involved), T3 multi-Server drills, T4 the bare Servers. Drill numbers (DR-n) are listed in
[the drills](drills/README.md#multi-server-drills-dr-n).

## Invariants

### Words

| # | Invariant | Tested by |
| --- | --- | --- |
| 1 | No user sees an orchestrator's words (pod, node for a machine, namespace, manifest and the others `tools/no-engine-words.mjs` lists) in the dashboard, the REST API v1 schema, CLI output (human or `--json`), `/schema/v1.json`, the agent skill or `public/docs`, outside the operator console and "Technical details". | `tools/no-engine-words.test.mjs` over those artifacts; the guard's engine rule over the repository |
| 2 | Status words come only from `src/shared/status/registry.ts`, and API enums use the same words. | the registry's unit spec; an OpenAPI enum test |
| 3 | A failure's first line is a product sentence; raw runtime text follows under "Technical details". | `decide()` unit specs over the scenario corpus; alert detail specs |
| 4 | Each log line, shell and event names a Replica by its stable short ID, never by a runtime object name. | route and CLI specs; App events spec |

### Deploying

| # | Invariant | Tested by |
| --- | --- | --- |
| 5 | A rolling deploy drops no request: under constant load, an App without an unshared Volume answers no 5xx and no connection error while it switches versions. | DR-27 (200 requests per second, ten deploys) |
| 6 | During a rollout an App never has fewer ready Replicas than configured; a version that never becomes ready leaves the previous one serving and marked Live. | `rollout.machine` unit specs; FakeAgent rollout integration |
| 7 | A crashing or out-of-memory new version fails within about a minute and the App rolls back on its own; the Deployment records its failed stage, and the CLI exits 4, 5 or 6 as `docs/cli.md` says. | scenario corpus; FakeAgent; DR-28 |
| 8 | A crash after a version was accepted never fails its deploy; it raises an Alert. | scenario corpus ("crashing-later") |
| 9 | A Replica being stopped receives no new request once every Server has applied the revision without it; 5 s later it gets its stop signal (the image's `STOPSIGNAL` or Compose's `stop_signal`), then its grace period, then SIGKILL. WebSockets stay open until the drain window ends. | T0 stop sequence; FakeAgent ack ordering; DR-27 |
| 10 | Roll back and Cancel run the exact image, settings, variables and Zeeli Vault version recorded on the earlier Deployment, and rebuild only when that image is gone from the registry. Promote deploys image Apps at the digest the source ran and reuses the source's image for Git Apps whose build inputs match. | existing deployment specs, on the FakeAgent |
| 11 | One deployment runs per Environment; another request answers 409 `busy`, and the same idempotency key returns the same deployment. | existing API specs |
| 12 | A pre-deploy step runs once, in the new image, before any new Replica takes traffic; if it fails, the old version keeps serving. | FakeAgent and T1 |
| 13 | A deploy whose changes touch no build input reuses the App's image. | existing build-reuse specs |
| 14 | Stop survives deploys and pauses cron jobs; Start restores the Replica count; Restart keeps a stateless App serving. | FakeAgent |
| 15 | A deploy never drops below the Replicas the autoscaler runs now. | `deployment.service.create.unit.spec.ts`; FakeAgent autoscaling case in `rollout.integration.spec.ts` |

### Running

| # | Invariant | Tested by |
| --- | --- | --- |
| 16 | Replicas of an App spread across Servers; Build Servers never run Apps; a Server is never overbooked by reservations. | `placement` unit and property tests |
| 17 | Containers keep running, restart after a crash, keep passing health checks and fire their cron jobs while the control plane is unreachable, on a one-Server Compute as on any other; after a reboot every App starts from its persisted sealed bundles; the proxy and private addresses keep serving. | DR-25, DR-34, DR-2 |
| 18 | A container's command and arguments expand `$(NAME)` from its variables, and every process exec'd in it (the shell, `postgres-exec`, command checks) sees its variables. | T1: Redis authenticates with its real password; `env` in the shell |
| 19 | Restarting or updating the Agent, or the Fastploy OS, restarts no container. | DR-26; DR-5 |
| 20 | An App on an unreachable Compute reads Unknown ("Can't reach N Apps"), never Failed; a partly ready App reads "Running · n of m Replicas ready". A Replica on a Server that can't be reached or was declared lost never counts as ready: the App reads "Running · n of m Replicas ready" naming that Server, or Unknown once no ready Replica is left, and its Replicas list says "Server offline" or "Server lost". | FakeAgent specs (`live-status.integration.spec.ts`) |
| 21 | A Replica's previous run's output is available after a crash, and "keeps restarting" texts stay true (restart backoff 10 s doubling to 300 s). | T1 logs and backoff tests |
| 22 | With two or more Replicas, an App keeps at least one serving while a Server restarts in its Restart window, is removed, or is lost. An App without Volumes keeps serving with one Replica too while its Server restarts or is removed: its new Replica starts elsewhere first. | FakeAgent drains for a restart and a removal (`rollout.integration.spec.ts`), DR-30 (drain), DR-29 (loss) |

### Networking

| # | Invariant | Tested by |
| --- | --- | --- |
| 23 | Every App keeps its private domain: `${{app.HOST}}`, `db:5432` and stored `svc-<appId>` values always resolve to the same App. | resolver tests |
| 24 | An Environment is a network boundary: nothing in one Environment reaches another, on the same Server or across Servers, and a preview cannot even resolve production names. | Traffic rules matrix (T0, T1); DR-17 |
| 25 | Traffic rules (Open, This Environment, Internet only, Closed) behave the same for every App type, tasks and poolers included. | the Go matrix of the Agent's nftables |
| 26 | Builds reach the internet and the Compute's registry only: never a private address, another Environment or `169.254.169.254`. | build nftables test; DR-17 |
| 27 | An App domain serves valid HTTPS through the documented statuses (Waiting for DNS, Securing, Deploy to go live, App stopped, Starting, Live, Needs attention); generated domains need no DNS; Servers join or leave without any customer DNS change. | Pebble specs; DR-19 |
| 28 | Visitors' addresses behind Cloudflare are the real ones, accepted only from the Cloudflare ranges the control plane ships; forwarded and `Cf-*` headers from any other source are stripped. | proxy httptest |
| 29 | Traffic protection, Protection and blocking changes apply within seconds without a deploy; rate limits answer 429 and allowed addresses 403, counted per Web traffic Server. | proxy httptest; ported `traffic-protection` cases; `app-protection.integration.spec.ts` through a real proxy |
| 30 | A TCP or UDP port is reachable on every entrance at the same number, gets a free number assigned unless the user asks for a specific free one, keeps its number across deploys and Server changes, and shows the visitor's address when the App asks for it. | T1 and T3 with a UDP echo |
| 31 | Uploads and long requests keep the 10-minute read timeout. | proxy httptest |
| 32 | A domain through Cloudflare never meets a missing or wrong certificate (no 526): it is served on 443 only once its certificate reached that Server, and reads Securing until then. | proxy and certificate specs |
| 33 | Port 80 only redirects to HTTPS, for every source, Cloudflare's included. | proxy httptest |
| 34 | Every record Fastploy writes, in the platform zone and in connected customer zones, lists only passing entrances within a minute of a change. | `entrances.integration.spec.ts` |
| 35 | A public database takes one TLS connection string on its shared port. | DR-19 |

### Data

| # | Invariant | Tested by |
| --- | --- | --- |
| 36 | A Volume's data survives container restarts, redeploys, Agent restarts and reboots; a Volume lives on one Server, and its App and every App sharing it run there. | T1 |
| 37 | A Volume image the control plane does not know is never deleted; it is quarantined and raises an Alert. | T0, integration; DR-33 |
| 38 | A Restore always takes "Saved before restore" first, and Undo restore brings the data back. | FakeAgent |
| 39 | Backups run on schedule and on demand, Test restore checks them, deleting a schedule or what it backs up deletes its backups at once, a database not deployed yet is not backed up and raises no Alert, and no Server ever holds a credential that deletes a backup. | retention and WAL cleanup specs in the worker; `backup-runner` tests |
| 40 | Resizing a Volume stops its App briefly, and the dashboard says so before it does. | `volume-model.integration.spec.ts` |
| 41 | Fastploy never silently loses committed data and never runs a workload twice. After a Server loss, only cron jobs and a Continuous PostgreSQL database move by themselves, only when every Server that could take over is connected and confirms the lost one has not contacted it from 75 s after its last answered heartbeat on, and only to a Server the lost one acknowledged; a running cron job's Run on the lost Server ends within its grace before the job moves, and the new Server fires only the due times after the lost one's last contact; the database relocates no earlier than 10 minutes after that heartbeat, to its archive's usable end (the last commit before the first WAL segment it lacks), on a new timeline, with its last commit and the time until which no write is missing stated apart, and only when its WAL stream confirmed less than 5 minutes before the loss that the archive held everything, so an idle database relocates and one whose stream stalled does not. Each takes the room left by the restores already under way, largest first; while no such Server has room, its Alert says so, and a restore that failed before its swap is tried again later each time, at most five times, never once the lost Server is back. Every other database or volume App, and any move the evidence blocks, waits for a person's "Restore on another Server", offered once the Server is declared lost, which shows the backup's time and the window it cannot bring back; if the Server returns first, or after a restore that failed before its swap, nothing is lost and its Apps run there again by themselves; a copy is never started or served while a restore elsewhere is open, nor ever after one swapped; a restore of the control plane keeps every move made in the window it lost. The one bounded exception is a guest stopped by its hypervisor: a Run or PostgreSQL already running there stops within P + G (40 s) after the resumed guest's first answer and never more than L + P + G (130 s) in all, overlapping only with writes from its own clients if it resumes still cut off; those writes are kept apart, never merged. | DR-9, DR-33, DR-34; FakeAgent |

### Cron jobs

| # | Invariant | Tested by |
| --- | --- | --- |
| 42 | A cron job runs on its UTC cron schedule, never overlaps its previous Run, runs in the App's current Deployment, and reports its exit code and one of the documented failure reasons; Runs are kept 7 days with 512 KB of output. | Cron job unit and FakeAgent specs |
| 43 | A command's exit code reaches `fastploy run`, and the run never outlives it: Ctrl+C cancels it at once, a lost client within about six minutes. Any Run in progress can be cancelled, whatever started it; it ends Cancelled, never Failed, opens no Alert and never holds up the next due time. | `src/cli/commands/run.unit.spec.ts`, `task.integration.spec.ts`, `cron-jobs.integration.spec.ts` |

### Operating

| # | Invariant | Tested by |
| --- | --- | --- |
| 44 | `fastploy logs --follow` never prints a line twice or skips one, across polls and Replica restarts. | FakeAgent and CLI specs |
| 45 | The App shell opens in a live Replica for people with the read-write role, rechecks access every 5 s, and can never reach a container of another Environment. | T1 and FakeAgent |
| 46 | Every database, of all six engines, is reachable from any local client through `fastploy db connect` without Public access, and the CLI never prints a credential; the Connect tab shows its connection strings and the command. | T1 per engine; Connect tab spec |
| 47 | A live page makes no request to the Compute per event; its state comes from PostgreSQL within seconds. | live status spy |
| 48 | Every Alert kind in `alert.model.ts` opens and resolves, with at most one open Alert per subject and kind. | FakeAgent per kind |
| 49 | Monitoring keeps its ranges (live, 1 h, 6 h, 24 h, 7 d, 30 d), per-Replica peaks, requests, 4xx and 5xx, latency and rate-limited and blocked counts. | sampler specs |
| 50 | No CLI command prints a variable value or a Deploy hook URL; `--json` shapes and exit codes stay as `docs/cli.md` documents. | existing CLI specs |
| 51 | Variable values never lie on a Server's disk in plain text (they are kept sealed to the Server's key), and never reach the OCI spec, containerd's metadata, a log or the gateway in plain text. | T1 search of the metadata store and `/var/lib`, also after an exec; log masking specs |

### Servers

| # | Invariant | Tested by |
| --- | --- | --- |
| 52 | Connecting a Server stays one command with a one-hour setup code, needs no inbound access from Fastploy, works behind NAT, and its dialog lists the Server's real port requirements. | install specs; DR-1, DR-4 |
| 53 | System updates restart one Server at a time in the Restart window. | existing `system-update` specs on the FakeAgent |
| 54 | A Server's security report lists the runtime's own programs by product name. | `agent/internal/hostsecurity` report tests |
| 55 | A Server becomes active and takes Apps only once its firewall is known to work. A firewall that is gone or failed to apply comes back without anyone acting, and shows as a critical finding and an Alert until it does; a Server that was active keeps serving. | T0 install order, check and repair; T1 flushed rules; FakeAgent `firewall.integration.spec.ts` |
| 56 | A Server whose install failed or stopped says so on the Compute page and in the Security tab, with the step, the reason and the command that continues the install, and can be removed. | `progress.integration.spec.ts`; `compute-servers` and `server-security-details` specs |
| 57 | A Server whose firewall, private network or volume filesystem fails at boot recovers with nobody acting once the cause is gone. No App starts before the firewall works, and the Server and an Alert say that its Apps are down because of it. | T1 `testBootRecovery` on real systemd; FakeAgent `firewall.integration.spec.ts` |
| 58 | A Server that joins can take every App, Cron job and command of its Compute without a redeploy, with the settings each App's running Deployment has, never later ones, and no Replica restarts for it. An App that can't leave a lost Server opens an Alert with the reason. | FakeAgent `server-join.integration.spec.ts` |
| 59 | An App with two or more Replicas spreads over its Compute's Servers again by itself after a Server joins or comes back: one Replica at a time once the Compute was calm for five minutes, without fewer Replicas serving, and never back and forth. An App that keeps data never moves this way. | `placement` property tests; FakeAgent `server-join.integration.spec.ts` |
| 60 | A file of the Agent that a power cut or a disk error damaged needs no reinstall: the Server boots under a lockdown of its own, never without one, gets the lost documents again as soon as it is connected, and `fastploy-agent repair` succeeds. | T1 `testBootWithDamagedFiles` on real systemd; FakeAgent `firewall.integration.spec.ts` |
| 61 | An App with a Volume starts as soon as its Server's volume filesystem is mounted. | T1 `testBootReplicaWithAVolume` on real systemd |

## Product language

The words users read are in [Product language](product-language.md); the renames ADR 0034 brought (decisions 17 to
19) are recorded in the ADR.
