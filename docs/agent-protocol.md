# Agent protocol

One Go Agent per Server, `fastploy-agent`, talks to the control plane with protocol 1, below. Two Go binaries take
part:

- **`fastploy-agent`**, a systemd service on every Server ([ADR 0031](adr/0031-compute-layer.md),
  [ADR 0034](adr/0034-fastploy-runtime.md)). It installs the Server, enrolls it, holds one session with the control
  plane, runs the work it receives, reports, and updates itself.
- **`fastploy-agent-gateway`**, which runs beside the control plane. It is the public edge: it serves the Agents'
  sessions, and passes every other request to the control plane.


## Protocol 1

[ADR 0031](adr/0031-compute-layer.md) defines one versioned protocol between one Agent per Server and the control
plane. This section is its wire format: the endpoints, the
session and the messages.

### What is frozen

Protocol 1 freezes once the owner's Servers run it. From then on a change to anything marked frozen below bumps the
protocol version and needs an ADR. Until each provisional part passes the review gate of the work item that builds it,
it may still change; after that gate it is frozen too.

| Frozen | Provisional, until its gate |
| --- | --- |
| The formats below: keys, signatures and every signed string, the challenge, sealed values | `POST /v1/progress` |
| The work envelope, the work list, results and `error.json` | `reboot` |
| Enrollment, its request and its answer | |
| The hello, its facts, the facts report and the capabilities; the welcome and the refusal | `mesh.config` and the mesh report |
| The security report (schema 1) | `volumes.copy`, the `volume.*` kinds and the storage report |
| The kinds already built: `security.desired`, `security.keyRemoval`, `security.operation`, `security.report`, `cleanup`, `update`, `bundle.apply` | `workloads.desired`, the runtime's streams and `report.runtime` ("The runtime") |
| `POST /v1/installed` (`installed.json`) and `GET /v1/releases/{version}/{file}` | |

`kinds.json` lists the provisional kinds, and both suites hold their lists to it (`provisional` in
`agent/internal/proto/v1/kinds.go` and `src/shared/agent-protocol/v1/index.ts`).

**Adding is not a version bump.** A new kind of work, with the new capability that gates it, is added within protocol
1: the control plane sends a kind only to a Server whose hello names its capability, and an Agent that receives a kind
it does not know answers a `FAILED` result with the error `unknown work kind "<kind>"` and does nothing else. A new
report or message follows the same rule. Changing or removing anything frozen is a new protocol version.

### How it is pinned

| What | Where | Fails when |
| --- | --- | --- |
| One JSON fixture per message | `agent/protocol/v1/testdata/*.json` | |
| Go | `agent/internal/proto/v1/*.go`, held by `fixtures_test.go` | a fixture does not decode strictly (below), or does not encode back to the same bytes (whitespace aside: the same fields in the same order with the same values) |
| TypeScript | `src/shared/agent-protocol/v1/*.ts`, held by `fixtures.unit.spec.ts` | a fixture does not parse with its schema unchanged, an unknown key in any of its objects is accepted, or a fixture has no schema |
| Capabilities and kinds | `capabilities.json` and `kinds.json`, read by both suites | a capability, a kind, a provisional mark or the capability a kind needs exists on one side only |
| Signatures | `testdata/vectors/signatures.json`: one fixed test identity's signatures, the request targets both sides accept and refuse, and weak identity keys, and a session challenge made with a test gateway key; `agent/internal/identity/identity_test.go`, `agent/internal/gateway/challenge_test.go`, `src/server/compute/agent-identity.utils.unit.spec.ts` and `agent-session.utils.unit.spec.ts` | either side builds another message or signature, or accepts what the other refuses |
| Contract run | `src/__tests__/integration/app/api/agent-protocol-v1.integration.spec.ts` with `agent/internal/{identity,gateway,agentrun}/contract_test.go` | the Agent's own enrollment, signing, session and work code (`fastploy-agent run` on a fake host) and real gateways, run against the real handlers and PostgreSQL, are answered or refused otherwise, or run a work item other than once |

Every field is always sent. A value that is absent is `null`, never a missing key; the security report's
`firewall.blockedDrops`, which today's report leaves out when nothing was dropped, is `{}` in protocol 1;
`firewall.filtering` says whether the lockdown's chain is loaded, since the Agent's one table, `inet fastploy`, exists
whether or not a lockdown runs. `v1.Decode` refuses a
missing field, an unknown or differently cased key, a duplicate key, `null` where the struct has no pointer, and
anything after the value; the Zod schemas are `.strict()` at every depth and keep times as strings. Times are
RFC 3339 (`2026-12-01T10:00:00Z`), and the control plane refuses one whose year in UTC is not 1 to 9998, which its
database's driver could write but not read back.

**A report speaks for its own Server only.** Whatever a report or result names (a workload, Replica, App, Cron job
run, snapshot) changes something only when it belongs to the Server that sent it or to its Compute; the rest is left
out, and the Server's other content still counts. NUL characters are removed from every string, as PostgreSQL's text
has none.

### Formats

| Value | Format |
| --- | --- |
| Identity key | Ed25519, generated by the Agent at install and never sent: `ed25519:` and the 32-byte public key in unpadded base64url, spelled one way only; a small-order point or a non-canonical encoding is refused |
| Sealing key | X25519, generated by the Agent at install and never sent: its age recipient, `age1…` (Bech32, as `age-keygen` prints it). Sealing uses age (`filippo.io/age`, `typage`) |
| Sealed value | an age file encrypted to one Server's sealing key, in standard base64. Every secret the control plane hands a Server travels this way, never in plaintext, such as copy tokens (`volumes.copy`) |
| Signature | Ed25519, 64 bytes in unpadded base64url (86 characters), spelled one way only |
| Enrollment proof | the identity key's signature over `fastploy-enroll-v1\n<sha256 hex of the setupCode field as sent>\n<identityKey>\n<sealingKey>` |
| Sealing key signature | the identity key's signature over `fastploy-sealing-key-v1\n<identityKey>\n<sealingKey>` |
| Signed request | `Authorization: Fastploy-Agent server=<serverId>,ts=<unix seconds>,nonce=<16 bytes, unpadded base64url>,sig=<signature>`, exactly so: one space, no other parameters, `ts` in decimal without leading zeros (`0` or `[1-9]` and at most 11 more digits). Signed over `fastploy-agent-request-v1\n<host>\n<serverId>\n<METHOD>\n<target>\n<ts>\n<nonce>\n<sha256 hex of the body>`. `host` is `agents.<platform domain>`, lowercase, with a port only when it is not the scheme's default. `target` is the request target exactly as sent under that host, in the one spelling no URL parser rewrites (below). The API accepts `ts` within ±120 s and each nonce once |
| Request target | `/` and one or more segments, then optionally `?` and a non-empty query. A segment is one or more of `A–Z a–z 0–9 - . _ ~ ! $ & ' ( ) * + , ; = : @` and is neither `.` nor `..`; the query is the same characters plus `/` and `?`. So a target never holds an empty segment (`//`, a trailing `/`), a `?` with nothing after it, `#`, `\`, a space, any character outside ASCII, or `%`: protocol 1's paths and queries are plain identifiers, so percent-encoding is refused outright rather than accepted in one of its spellings, which keeps one spelling per target and leaves nothing for a parser to decode (`%2e%2e`, `%2F`, `%5C`, `%41`) |
| Challenge | `GET /v1/challenge`: base64url of expiry (8 bytes, big-endian unix seconds) ‖ random (16 bytes) ‖ HMAC-SHA256 with `FP_AGENT_GATEWAY_KEY` over `fastploy-challenge-v1` ‖ expiry ‖ random; valid 60 s |
| Session upgrade | headers `X-Fastploy-Server`, `X-Fastploy-Challenge`, `X-Fastploy-Hello` (base64url of the hello, at most 16 KiB) and `X-Fastploy-Signature`, over `fastploy-session-v1\n<challenge>\n<serverId>\n<sha256 hex of the hello>` |
| WireGuard key | 32 bytes in padded base64, as `wg` prints it |

### Messages

| Message | Sent | Fixture | Go | Zod |
| --- | --- | --- | --- | --- |
| Hello | Agent → gateway, in the session upgrade | `hello.json`, `hello.first-start.json` | `Hello` | `agentHelloZodModel` |
| Challenge | `GET /v1/challenge` | `challenge.json` | `Challenge` | `agentChallengeZodModel` |
| Welcome | when the session opens, in `X-Fastploy-Welcome` | `welcome.json` | `Welcome` | `agentWelcomeZodModel` |
| Refusal (`revoked`, `fenced`, `protocol`) | instead of a session, under `403` | `refusal.json` | `Refusal` | `agentRefusalZodModel` |
| Enrollment | `POST /v1/enroll` | `enroll.request.json` | `EnrollRequest` | `agentEnrollRequestZodModel` |
| Enrollment answer: Server ID, Compute, name, mesh address, bundle | its answer | `enroll.answer.json` | `EnrollAnswer` | `agentEnrollAnswerZodModel` |
| Refusal of an HTTPS endpoint | every answer but `200` | `error.json` | `ErrorAnswer` | `agentErrorZodModel` |
| Progress of an install step (provisional) | `POST /v1/progress`, then the session: before enrollment with the setup code as `Authorization: Bearer`, after it as a signed request | `progress.json`, `progress.preflight.json` | `Progress` | `agentProgressZodModel` |
| Work item | `POST agent:80/v1/work`, answered `202` with its journalled state as a result | `work.<kind>.json`, one per kind | `Work`, payload by kind | `agentWorkZodModel` |
| Pending work | `GET /v1/work`, signed | `work-list.json` | `WorkList` | `agentWorkListZodModel` |
| Result | `POST /v1/results`, signed | `result.json`, `result.<kind>.json` for kinds with result data | `Result`, `ResultData(kind)` | `agentResultZodModel` |
| Recorded | `200` to a result or a report | `recorded.json` | `Recorded` | `agentRecordedZodModel` |
| Country ranges | `GET /v1/artifacts/country-ranges.<hash>`, signed | `artifact.country-ranges.json` | `CountryRanges` | `agentCountryRangesZodModel` |
| Security report | `POST /v1/reports/security`, signed | `report.security.json` | `SecurityReport` (`hostsecurity.Report`, schema 1) | `agentSecurityReportZodModel` |
| Storage report (provisional) | `POST /v1/reports/storage`, signed | `report.storage.json` | `StorageReport` | `agentStorageReportZodModel` |
| Mesh report (provisional) | `POST /v1/reports/mesh`, signed | `report.mesh.json` | `MeshReport` | `agentMeshReportZodModel` |
| Facts report | `POST /v1/reports/facts`, signed | `report.facts.json` | `FactsReport` | `agentFactsReportZodModel` |
| Containers (provisional) | `GET agent:80/v1/runtime/containers` | `runtime.containers.json` | `RuntimeContainers` | `agentRuntimeContainersZodModel` |
| Runtime report and its answer (provisional) | `POST /v1/reports/runtime`, signed | `report.runtime.events.json`, `report.runtime.snapshot.json`, `report.runtime.heartbeat.json`, `report.runtime.answer.json` | `RuntimeReport`, `RuntimeRecorded` | `agentRuntimeReportZodModel`, `agentRuntimeRecordedZodModel` |
| Usage statistics (provisional) | `GET agent:80/v1/runtime/stats` | `runtime.stats.json` | `RuntimeStats` | `agentRuntimeStatsZodModel` |
| Proxy statistics (provisional) | `GET agent:80/v1/proxy/stats` | `proxy.stats.json` | `ProxyStats` | `agentProxyStatsZodModel` |
| Image digest (provisional) | `POST agent:80/v1/runtime/images/resolve` and its answer | `image.resolve.json`, `image.resolved.json` | `ImageResolve`, `ImageResolved` | `agentImageResolveZodModel`, `agentImageResolvedZodModel` |
| Log entry (provisional) | each line of `GET agent:80/v1/runtime/containers/{id}/logs` | `log.entry.json` | `LogEntry` | `agentLogEntryZodModel` |
| Exec request, exit and resize (provisional) | frames of `GET agent:80/v1/runtime/containers/{id}/exec` | `exec.request.json`, `exec.exit.json`, `exec.resize.json` | `ExecRequest`, `ExecExit`, `ExecResize` | `agentExecRequestZodModel`, `agentExecExitZodModel`, `agentExecResizeZodModel` |
| Update confirmation | `POST /v1/installed`, signed, by an updated Agent whose session cannot open | `installed.json` | `Installed` | `agentInstalledZodModel` |
| Capabilities | the hello; each kind's in `kinds.json` | `capabilities.json` | `Capabilities`, `Kind.Capability()` | `AGENT_CAPABILITIES`, `AGENT_WORK_KINDS[kind].capability` |

**Work.** Every item is `{id, kind, revision, payload, deadline}` with a UUID, safe to deliver twice. A desired-state
document (`bundle.apply`, `mesh.config`, `security.desired`) carries the revision it describes; an operation carries
`revision: null`. `kinds` in [kinds.go](../agent/internal/proto/v1/kinds.go) lists every kind, with whether it is a
document, whether it is still provisional, the capability an Agent must name to be sent it, its payload and its result;
the structs beside it say what each field means, most of them in [work.go](../agent/internal/proto/v1/work.go).
`src/shared/agent-protocol/v1/index.ts` holds the same kinds, and `kinds.json` holds both to one list. The sections
below say what the Agent does with them:

| Kinds | Section |
| --- | --- |
| `build.*` | [Builds](#builds) |
| `bundle.apply`, `reboot`, `runtime.check`, `update` | [Updates and the Server bundle](#updates-and-the-server-bundle) |
| `cleanup` | [Install, repair and uninstall](#install-repair-and-uninstall) |
| `mesh.*` | [The mesh](#the-mesh) |
| `net.config` | [The container network](#the-container-network) |
| `proxy.*` | [The proxy](#the-proxy) |
| `registry.gc` | [The registry](#the-registry) |
| `security.*` | [Server security](server-security.md) |
| `storage.credentials` | [Storage credentials](#storage-credentials) |
| `task.*` | [Tasks](#tasks) |
| `volume.*`, `volumes.copy` | [Volumes](#volumes) |
| `workloads.desired` | [The runtime](#the-runtime) |

A capability may gate an optional field rather than a kind (`requiredCapabilities` in
`src/shared/agent-protocol/v1/index.ts`): `security.desired` needs `security.blocking` while it blocks and
`security.countryRanges` while it blocks countries, and `security.operation` needs `kernel.choice` for
`SET_BOOT_KERNEL`, and `volume.clone` needs `volume.cloneReplaces` for `replaces`, and `volumes.copy` needs `volume.copyAppVolume` for `appVolume`. A route's `stopped` in `proxy.config` never holds the document back: the control plane writes it only
for an Agent that names `proxy.stopped` (`src/server/runtime/proxy-config.service.ts`).

**Results** are `{workId, attempt, state, output, error, data}`; `state` is `RUNNING`, `SUCCEEDED`, `FAILED`,
`RESTARTING` (before a reboot) or `ROLLED_BACK` (an update that never confirmed). `data` is
what the kind answers with, such as the kernel the Server booted for `reboot`, sent by the Agent after the boot:
`result` in [kinds.go](../agent/internal/proto/v1/kinds.go) names its struct, and it is `null` for a kind without one.

**Progress** names a step of `fastploy-agent install` (`preflight`, `enroll`, `packages`, `session`, `firewall`,
`volumes`, `mesh`, `runtime`, `network`, `proxy`, `checks`, `installed`) and its state (`RUNNING`, `SUCCEEDED`,
`FAILED`, `SKIPPED`), with a detail a person reads: the preflight's lists every refusal and its fsync measurement. The
control plane keeps each step's latest state, the last report winning, on the installation the setup code started
(`ServerInstallation`), since the preflight reports before the Server exists; the Server it enrolls is linked to it by
its setup code. The dialogs that add a Server (the first one when a Compute is created, and every one after) issue
a `SERVER` setup code, show the `install.sh` command that holds it, and follow that code's steps as they arrive, with
the reason a step failed, and the Server it enrolled. A signed `installed` `SUCCEEDED` makes the Server active and a
Compute still connecting ready (ADR 0034 decision 33), but only once the control plane knows the Server's firewall
works: the Agent applied a `security.desired`, or its security report shows the lockdown's chain. Until then the step
shows as running with the firewall's error, the Server takes no App, and the result or report that shows the firewall
working makes it active. A Server that is already active stays active, and keeps serving, whatever its firewall does;
a firewall that stops working is a critical finding ([Server security](server-security.md#findings-score-and-alerts)).

To change a message: change the Go struct, the Zod schema, the fixture and this section in one pull request.

### Enrollment and signed requests

The API serves protocol 1 under `/api/agent/v1` (`src/api/agent/v1`, listed in `src/api/host/routes.ts`),
where the gateway sends `agents.<platform domain>/v1/…` (but the challenge and the session, which it serves itself),
and the installer under `/api/agent/install.sh` (listed in the same route table), where it sends
`agents.<platform domain>/install.sh`; a signed request's target is the one without `/api/agent`.

| Endpoint | Auth | Answers |
| --- | --- | --- |
| `POST /v1/enroll` | the setup code in the body | `200` the enrollment answer; `400 {"error"}` for a body the schema refuses; `403 {"error"}` for a proof that does not verify, a sealing key that is not an age recipient, a setup code that is unknown, expired, used or not a Server's, a Compute being removed, a suspended Organization, a taken name or identity, or a hostname that cannot name a Node; `413` over 16 KiB; `429` past 60 attempts a minute from one address  or 20 a minute for one Compute |
| `GET /install.sh` | none | `200` the installer as `text/x-shellscript`, never cached |
| `GET /v1/install/release.json`, `/release.json.sig`, `/fastploy-agent-linux-amd64`, `/fastploy-agent-linux-arm64` | `Bearer <setup code>` | `200` from the current platform release: `release.json`'s exact bytes, its signature in base64 and a newline, or the Agent binary, which takes a `Range` (`206`, `416`); `404 {"error"}` without a setup code that could still enroll (unknown, expired, used, not a Server's, a Compute being removed, a suspended Organization), saying no more; `429 {"error"}` past 60 downloads a minute from one address, counted before the setup code is looked up; `503 {"error"}` while the control plane has no signed release, as in development |
| `POST /v1/progress` (provisional) | `Bearer <setup code>` before enrollment, a signed request after | `200` `recorded.json`; `400 {"error"}` for a body the schema refuses; `401 {"error": "The signed request is refused."}` for every refused signed request; `403 {"error"}` for a setup code refused as by the downloads, all alike, for a step other than `preflight` and `enroll` sent with a setup code, for a Server without an installation, or for a protocol the control plane does not serve; `413` over 16 KiB; `429` past 120 reports a minute from one address with a setup code |

- **`install.sh`** (`src/api/agent/v1/install-script.ts`, POSIX sh under 100 lines) is what a person runs:
  `curl -fsSL https://agents.<platform domain>/install.sh | sudo sh`, then pastes the setup code (`FP-…`) the dialog
  shows when the script asks for it on the terminal; without a terminal it takes `FASTPLOY_SETUP_CODE`. It refuses
  `--code`: the code is never on a command line, where `ps` shows it to every user of the Server, not the person's, not
  curl's (it goes in a header file only root can read) and not the Agent's (it goes in `FASTPLOY_SETUP_CODE`). It
  needs root, `curl`, `openssl`, `sha256sum` and `base64`, and takes `x86_64` or `aarch64`. It downloads
  `release.json`, `release.json.sig` and the Agent for its architecture from `/v1/install/` over HTTPS only, reading
  each answer's HTTP status; verifies the signature with `openssl pkeyutl -verify -rawin` against the release keys it
  embeds (`publicKeys` of `agent/internal/release/release.go`, which `tools/release-signing.test.mjs` holds equal);
  checks the binary's SHA-256 against the signed `release.json`; installs it as `/usr/local/bin/.fastploy-agent.new`
  and renames it over `/usr/local/bin/fastploy-agent`, so a running Agent keeps its own file and nothing half-written
  is run; and execs `fastploy-agent install --agents-url <agents URL>` with its own arguments. curl retries timeouts,
  408, 429 and 5xx; a status other than 200 or 404 after that says the control plane is unavailable and fails. A 404
  for `release.json` means the code is spent or invalid: with `/usr/local/bin/fastploy-agent` installed and the
  identity's `ed25519.key` present, the script says so and execs the installed Agent's `install` the same way, which
  repairs a Server that enrolled, and enrolls the same keys with the same code again when the first answer was lost,
  which answers with the same Server at any time, the code's hour past or not; anywhere else it fails. The script
  itself still comes from the control plane, so a first install trusts it (ADR 0025's first-install caveat): to check
  it against GitHub instead, save it, compare its `RELEASE_KEYS` with `publicKeys` in
  `agent/internal/release/release.go` at the release's tag, read the rest, and run the saved copy with
  `sudo sh install.sh`. It sets no version floor: the script and the release it fetches come from the same control
  plane in one install, so a floor that control plane writes into the script could be no stronger than trusting it,
  and from then on the Agent's self-update refuses a release older than itself.
- `fastploy-agent install` generates both keys and writes them into a new temporary directory beside
  `/var/lib/fastploy/identity/`, synced to disk, then renames it into place, so a crash leaves both keys or neither:
  `ed25519.key` as PKCS #8 PEM and `x25519.key` as an age identity, `0600` in a `0700` directory owned by the Agent's
  user. Keys are never replaced, and the Agent refuses a key file or directory that another user can read, that
  another user owns, or that is a symbolic link. It signs the enrollment and keeps the answer in `server.json`.
- The Agent's client (`identity.NewClient`) sends every request, not only the first, over `https://` (or `http://`
  to a loopback address in development), never through a proxy named in the environment, and binds its signed
  requests to the agents URL's host, or to a host it is configured with: a development control plane answers on a
  loopback address but still checks `agents.<platform domain>`.
- The Agent refuses an enrollment answer that names no Server or Compute.
- The control plane checks that the sealing key is an age recipient, then the proof and the sealing key's signature,
  before it looks at the setup code. The code must be a Server's (`purpose = SERVER`) for a
  Compute that is not being removed, in an Organization that is not suspended. It is spent in one transaction that
  locks the Compute. The Server is stored with its public keys, the setup code, its enrollment as its first contact (`lastSeenAt`), and the IPv4 address in `CF-Connecting-IP`, never one it
  reports itself. That header is Cloudflare's only because the API is reached only through Cloudflare Tunnel and the
  gateway: an origin reachable directly would let a client name any address, so the outside probe treats the
  value as a hint to verify, never as proof.
- **A retry** of a lost answer gets the same answer only with the same setup code and both of the same keys; anything
  else is refused as a used code.
- **A name** belongs to one live Server of a Compute. A revoked Server gives its name up: enrolling a
  machine under it deletes the revoked row, so a replaced machine keeps its hostname.
- **A signed request** is checked in this order, and nothing is written before the signature verifies: the header's
  form; the target exactly as received, which the custom server records in `X-Fastploy-Request-Target` before any URL
  parser can fold `..` or drop an empty `?` (replacing any copy a client sent), which must equal the path and query of
  the URL the handler answers (so a server that does not record it cannot be fooled by a client's header) and be one
  no parser rewrites; the time within ±120 s; a Server that is neither revoked nor fenced; the signature
  over `agents.<platform domain>`, the Server, the method, the target and the body; then its nonce in
  `AgentRequestNonce` as `request:<nonce>` (a session challenge is `challenge:<random>`, below), recorded once across
  every API instance, and the contact in `lastSeenAt`. The maintenance schedule deletes expired nonces every ten
  minutes. Every refusal is answered alike, so a caller cannot tell which check failed.
- Revoking a Server (`ComputeNode.revokedAt`, kept from its first revocation) refuses its next signed request and its
  next session on every API instance, and closes its open session on its gateway before `revoke` returns (below).

### Install, repair and uninstall

`fastploy-agent install` (`agent/internal/install`) runs ordered steps. Each may have a `Check`
(already done as `Apply` leaves it, then reported `SKIPPED`, so a second install changes nothing), an `Apply`, a
`Repair` (without one, repair reports it `SKIPPED`) and an `Uninstall`; install stops at the first step that fails,
reported `FAILED` with its reason. Each state is printed and sent to `POST /v1/progress`, with the setup code until the
Server is enrolled and as a signed request from then on, three tries each; a report that does not arrive never stops
the install. Step 11, `checks`, runs at every install and repair: a volume is made, mounted, written, read and
deleted on the volume filesystem ("Volumes"), so a Server whose kernel or tools cannot mount volumes is never reported
installed. `packages` comes before `session` because the control plane sends the firewall as soon as the session opens,
and the Agent needs `nft` to apply it.

| # | Step | Check | Apply and repair | Uninstall |
| --- | --- | --- | --- | --- |
| 1 | `preflight` | none: it always runs | `agent/internal/preflight` (below); refuses with every failed rule at once; keeps the install's choices in `/var/lib/fastploy/agent/install.json` for repair | |
| 2 | `enroll` | the identity and `server.json` exist | generates the keys, or takes those a lost answer left, enrolls with the setup code, keeps the answer; repair keeps the keys | the identity directory removed |
| 3 | `packages` | `xfsprogs`, `nftables`, `ca-certificates`, `unattended-upgrades` and `apparmor` (whose `apparmor_parser` loads a build's profile) installed, `/etc/sysctl.d/90-fastploy.conf` as written and its values live, the security updates file present | finishes an interrupted dpkg (`dpkg --configure -a`, tried again while another process holds dpkg's lock, for up to 10 minutes) and installs what is missing, each run of dpkg or apt-get allowed 30 minutes, writes and loads the sysctls (`fs.inotify.max_user_instances = 8192`, `fs.inotify.max_user_watches = 524288`, `net.ipv4.ip_forward = 1`), and turns security updates on only where the Security tab never chose (ADR 0013) | the sysctl and updates files removed; the packages stay |
| 4 | `session` | the binary, `fastploy-agent.service` and the update's units (`fastploy-agent-update@.service`, `fastploy-agent-update-boot.service`) as written, the Agent's unit and the boot unit enabled, and a session file, which `run` writes at each welcome and removes when the session ends or an attempt fails | installs the running binary as `/usr/local/bin/fastploy-agent`, the unit (`run`, sandboxed as today's Server Agent) and the update's units, enables the boot unit, starts the Agent, restarting it when the binary or a unit changed, and waits up to 2 minutes for the session file; a timeout reports the Agent's last log lines | the units stopped, disabled and removed, the binary, `/var/lib/fastploy/agent` and FINALIZE's units removed |
| 5 | `firewall` | `firewall.Installed`: the unit and nftables' drop-in as written, the unit enabled, and the live rules the ones the Agent loaded, with the lockdown the control plane sent | `firewall.Install` ([Compute firewall](compute-firewall.md)), then waits as long as step 7 does until `firewall.Check` reads the control plane's lockdown in the live rules; without it the step fails with the reason and the Agent's last log lines, and with the lockdown off it says that the ports stay open | `firewall.Uninstall`, then `hostpolicy.Remove`: the lockdown's SSH and kernel settings removed, and OpenSSH back on where Strict had turned it off |
| 6 | `volumes` | `volumes.Installed` with the install's choice (device, wipe, Builds role) | `volumes.Install` ("The volume filesystem", below): made once, then kept with its data by repair and a second install | `volumes.Uninstall`, which first detaches every loop device whose backing file lies in the volume filesystem (the volumes' images), erases it only with `--erase-data` and says what it erased |
| 7 | `mesh` | `wg.key` exists, `fastploy-mesh.service` as written, enabled and active, `wg0` present, and a mesh document applied (`/var/lib/fastploy/mesh/state.json`) | makes `wg0`'s key (never replacing one), writes and starts `fastploy-mesh.service` (`boot mesh`, after the firewall, before `fastploy-containerd.service` and the Agent), sends the key in a signed facts report (`POST /v1/reports/facts`) so the control plane plans the mesh ("The mesh"), and waits as long as step 8 waits for the bundle (the Agent runs its work one item at a time, so the bundle's download, sent first, can hold the document back) for the Agent to apply the first `mesh.config`, which the control plane sends at once when a facts report brings a Server's first key | the unit disabled and removed, `wg0` deleted, `/var/lib/fastploy/mesh` removed |
| 8 | `runtime` | the Server bundle the Agent keeps holds the runtime's programs for the Server's architecture, each matching its pin, and `runtime.Installed` with them: the programs, the configuration and the unit as written, the unit active | waits as long as 10 minutes for the Server bundle with the runtime's programs, which the control plane sends as `bundle.apply` once the session opens ("Updates and the Server bundle"); refuses it when it expired or the clock is not synchronized (`bundle.Usable`), then `runtime.Install` from it ("The runtime") | `runtime.Uninstall`, then the kept Server bundle removed |
| 9 | `network` | fp0 holds the first two addresses of the container subnet of the applied mesh document | waits as long as step 4 does for a mesh document that carries the Server's container subnet, and gives the dummy link `fp0` its first two addresses ("The container network"); no CNI binary is installed | Fastploy's accepts removed from Docker's firewall, `fp0` and every container's veth deleted |
| 10 | `proxy` | `fastploy-proxy.service` as written | writes and enables the unit on every Server (every Server is an entrance), and starts it when the binary is already in place; otherwise the Agent starts it once the Server bundle brings the binary ("The proxy") | the unit stopped, disabled and removed, the binary, the kept document, the proxy's state and its runtime directory removed |
| 12 | `installed` | none | the last report | |

A Server that already has its identity runs install as itself, with the choices it was installed with (the command
run again carries none): the preflight expects its own state, and every report is signed. When the control plane
refuses that identity (the Server was revoked or removed), install stops before changing anything and says to run
`fastploy-agent uninstall` first. Every installer subcommand runs only as root. install.sh hands the setup code over
in `FASTPLOY_SETUP_CODE`, which the Agent reads and removes from its environment; it takes no `--code`. Given a
setup code other than the one that enrolled it (`server.json` keeps that code's SHA-256 and the Server's name), an
enrolled Server says "This Server is already enrolled as <name>; this setup code was not used", goes on as itself,
and leaves the new code unspent. Step 4 restarts the Agent when its running process started from another binary than
the installed one (`/proc/<MainPID>/exe`), as after install.sh renamed a newer one into place. `fastploy-agent repair` runs each step's repair with the choices install kept. `fastploy-agent uninstall
[--erase-data] [--keep-agent | --finalize <work ID>]` stops the Agent first (unless `--keep-agent`), so no document
it receives meanwhile puts back what the steps remove, then undoes the steps in reverse, going on past a step that fails
and returning every failure, then removes `/var/lib/fastploy` and `/etc/fastploy` when they are empty; it needs no
control plane. With `--erase-data` it then removes whatever Fastploy still left that no step owns: it unmounts what is
mounted under, and removes, `/var/lib/fastploy`, `/etc/fastploy`, `/run/fastploy`, `/run/fastploy-proxy`,
`/var/lib/fastploy-proxy`, `/usr/local/lib/fastploy` and `/opt/fastploy`, and deletes the nftables tables
`inet fastploy`, `inet fastploy_access`, `ip fastploy_vip`, `ip fastploy_policy` and `ip fastploy_ports`; with
`--keep-agent` the Agent's identity and its directory stay for `--finalize`. Step 8's undo also unloads the build's
AppArmor profile, `fastploy-buildkit`, and deletes its cache. With `--finalize` it first waits, for up to 10 minutes, until the journal shows that the control plane accepted
that FINALIZE item's result.

**The preflight** (`fastploy-agent preflight [--volume-device <by-id path> [--wipe-volume-device]] [--builds]` prints
its report as JSON and exits 1 when it refuses) checks, in this order: Ubuntu 24.04 or 26.04; amd64 or arm64; 2 CPUs,
3,800,000 KiB of memory and 30,000,000 KiB free on `/var/lib`; ufw not active; the
unified cgroup v2 hierarchy on `/sys/fs/cgroup` with the `cpu`, `io`, `memory` and `pids` controllers; the
`wireguard`, `nf_tables`, `overlay`, `veth`, `loop` and `xfs` modules loaded or loadable; other container runtimes;
a synchronized clock; the container network's addresses; the ports; and either the named device or loop mode.

- **Other container runtimes** are accepted (ADR 0034 decision 13): Docker (`/etc/docker/daemon.json` or
  `/usr/bin/dockerd`, with the flags `dockerd` gets from `docker.service` and its drop-ins, as `systemctl cat`
  prints them), the snap's Docker (`/var/snap/docker/current/config/daemon.json` or `/snap/bin/docker`) and a
  distribution's containerd (`/etc/containerd/config.toml` or `/usr/bin/containerd`, a value's trailing `#` comment
  dropped), each by its configured directories and sockets or its defaults (Docker's `data-root`, `exec-root`,
  `containerd` and `unix://` `hosts`; containerd's `root`, `state` and `[grpc]` `address`), which the report lists.
  One is refused only when one of those, `/var/run` read as `/run`, is `/var/lib/fastploy`, `/run/fastploy` or
  `/etc/fastploy`, inside one, or holds one:
  Fastploy's containerd keeps its root, state and socket there (`/var/lib/fastploy/containerd`,
  `/run/fastploy/containerd`, `/run/fastploy/containerd.sock`).
- **Addresses:** in every routing table (`ip -json -4 route show table all`), no route at `/16` or narrower, no
  route's gateway (a multipath route's included) and no address of any interface (the local table's `local` routes,
  so a VPN's or a bridge's address counts too) may lie inside the container network, `10.42.0.0/16` (the firewall's
  `ContainerRange`), and none of Docker's `bip`, `fixed-cidr` or `default-address-pools` may overlap it. A wider
  route that holds the whole range, such as a private network's `10.0.0.0/8`, passes when its gateway is outside:
  the container subnets' routes are more specific and win. A refusal names each route's device and, outside the main
  table, its table, so a route that policy routing consults before the main table shows where it is.
- **Ports** are Fastploy's own of ADR 0034 decision 5 that it binds on a Server: TCP 80, 443, 5432, 6379, 6543 and
  27017 (the proxy's web traffic and shared public database ports) and UDP 443 and 51820 (HTTP/3 and the mesh) must
  have no listening or bound socket, and 53 (the resolver, on each Server's own container address) none bound on
  every address; systemd-resolved's `127.0.0.53` passes. 22 stays the Server's SSH.
- **The volume filesystem:** the named device (a `/dev/disk/by-id/` path of 20 GiB or more holding no partition table
  or filesystem, unless `--wipe-volume-device`; never the disk the root filesystem is on, nor one it or a partition or
  holder of it is mounted from, matched by device number through lsblk and `/proc/self/mountinfo`, whatever the flag
  says) or loop mode (an ext4 or XFS root whose free space less the reserve, 10% between 10 and 50 GiB, doubled with
  the Builds role, leaves 20 GiB, rounded down to a GiB).

Every refusal reads `<check>: <value found>, <what is needed>`, for example `Loop file: root 37.3 GiB, 29.8 GiB free,
reserve 10.0 GiB, loop file 19.0 GiB, 1.0 GiB short of the 20 GiB loop mode needs: …`. A Server already installed
skips the addresses, the ports and the free space: its own routes, ports and loop file are there by design. The
volume checks are skipped only once `/etc/fastploy/volumes.json` says the volume filesystem is `made`; until then
step 6 or repair may still format the target, so it is checked on an enrolled Server too. A loop file or a named
device that holds the volume filesystem of an earlier install, uninstalled without `--erase-data`, passes: install
keeps it with its data, and a kept loop file also skips the free-space rule, its space being the volumes'. The fsync
measurement never refuses: 2,300-byte writes into a preallocated file, each followed by `fdatasync`, 1,000 times (a
write-ahead log's pattern), on `/var/lib` and inside a 1 GiB volume image through both loop layers (an XFS
filesystem with reflink on a direct-I/O loop over a file, and the image on a second loop inside it, taken apart
after), whose p99 the preflight step's detail names; the volume half needs `mkfs.xfs`, which a minimal image lacks
until step 3, and repair measures it then, and 4 GiB free, without which it is skipped with the reason. The measurements' directories,
`/var/lib/.fastploy-preflight-[volume-]<pid>-…`, name their process: each preflight first takes apart what a killed
one left, its mounts, then its loop devices, inner layer first, then the directory. The control plane's outside
probe classifies reachability; the preflight does not.

### Sessions

Each Server's Agent holds one session with the control plane: a WebSocket to `agents.<platform domain>/v1/session`
that remotedialer carries, through which the gateway dials `agent:80` on the Agent for the API and the worker. Code:
`agent/internal/session` (the Agent), `agent/internal/gateway` (`challenge.go`, `sessions.go`), `src/api/agent/v1/
sessions.ts` and `src/server/compute/agent-session.service.ts` (the API), the `AgentSession` model.

1. `GET /v1/challenge`, served by the gateway itself, answers `challenge.json`: the challenge of "Formats", valid 60
   seconds, verifiable by every gateway that shares `FP_AGENT_GATEWAY_KEY`. Each gateway allows one address 300
   challenges and 300 upgrades a minute (`CF-Connecting-IP`, or the connection's address without Cloudflare or when
   the header is not an IP address; an IPv6 address counts by its /64, as the API's own limits count it), counted in
   its own memory: it has no database, and the challenge is stateless by design. It counts at most 100,000 addresses a
   minute; past that, the addresses it has not counted yet that minute share one count of 100 times one address's.
2. The Agent upgrades `GET /v1/session` with `X-Fastploy-Server`, `X-Fastploy-Challenge`, `X-Fastploy-Hello` and
   `X-Fastploy-Signature`. The gateway answers `400` for a header out of its one form, and `401` for a challenge that
   is invalid or expired (it accepts one that expires up to 30 seconds later than its own clock would make it, for a
   gateway whose clock runs ahead).
3. The gateway picks the session's ID (a random UUID) and asks the API, with the gateway key, `POST /internal/agent/
   v1/sessions {sessionId, gateway, gatewayUrl, serverId, challenge, hello, signature, address}`, allowing it 2
   seconds, and asks about at most 256 sessions at once (`503` with `Retry-After: 3` past that, without asking the
   API); `address` is where the upgrade came from as the gateway counts it (`CF-Connecting-IP`, below), which the API
   keeps with the session (`AgentSession.address`) only when it is an IP address, for the outside probe ("The mesh");
   `gateway` is the gateway process's own ID (new at each start) and `gatewayUrl` where its internal API answers
   (`FP_AGENT_GATEWAY_INSTANCE_URL`, by default `FP_AGENT_GATEWAY_INTERNAL_URL`, by default `http://127.0.0.1:3901`;
   the gateway refuses to start unless it is a plain `http://` host and port on a loopback or private address,
   `localhost`, `fastploy-agent-gateway` or a `.internal` name, the rule the API holds it to before it sends the
   gateway key there). The API checks, writing nothing before the signature verifies: the challenge again (its HMAC,
   and its expiry within the ±120 s a signed request's time may differ), that `gatewayUrl` passes that rule (a refusal
   it logs, since only a misconfigured gateway sends another), a Server that enrolled, the identity key's signature
   over `fastploy-session-v1`, a hello that parses with its strict schema and names this Server and the keys it
   enrolled, and a challenge this Server has not spent yet (found by `AgentRequestNonce`'s primary key, since the
   signature binds the challenge to the Server). Then 30 sessions a minute per Server (`agent-session:<serverId>`, in
   PostgreSQL), so a captured upgrade replayed cannot spend it. Then, under the Server's row lock: the challenge's
   random part is spent in `AgentRequestNonce` as `challenge:<random>`, unique across every Server and API instance
   (a partial unique index), so a challenge opens one session and its replay fails on every gateway; then `fenced`
   (checked first, since fencing also revokes), `revoked`, and `protocol` when the hello's range misses the control
   plane's, each refused with its challenge spent, so the replay of a refused upgrade is refused as spent too and
   counts nothing; the Server's older open session is closed (`replaced`); the new `AgentSession` is recorded, and the
   Server's `lastSeenAt`, `protocolVersion`, `capabilities`, `agentVersion` and `bundleVersion` (the hello's
   `agent.bundle`) are updated. PostgreSQL holds at most
   one open session per Server (a partial unique index).
4. The API answers `200` with `{welcome, replaced}`: the welcome (`welcome.json`;
   `desired.securityRevision` is the Server's desired lockdown revision, `desired.meshRevision` its mesh document's,
   `null` until it has one, and `desired.bundleVersion` the Server bundle the running release pins, or `null` without
   one), and the sessions it closed to open this one. `403` with `refusal.json` for `revoked`, `fenced` and
   `protocol`, which only the holder of
   the identity key ever hears, `401` for every other refusal alike, and `429`. The gateway closes each replaced
   session it holds, or cancels it if it is still waiting on the API for it, so the API's order decides which of two
   concurrent sessions stays, not the order its answers arrive in. It hands the Agent the welcome as base64url in the
   `X-Fastploy-Welcome` header of the `101` answer, and every refusal with the same status and body. A gateway that
   stopped waiting after its 2 seconds reports the session ended in each report of the next 30 seconds, in case the
   API records it all the same, later; such a session does not wake the report loop, since anyone can make the
   gateway give up on an upgrade.
5. Through the session the gateway dials `agent:80` and nothing else; the Agent dials nothing. remotedialer numbers
   each end's connections from its own counter, so dials from both ends of one session would collide; the Agent's
   own requests are signed requests over HTTPS, which every API instance verifies. remotedialer pings every 5 seconds
   from both ends (well inside Cloudflare's 100 seconds) and drops a session that hears nothing for 60. The gateway
   also pings each session every 5 seconds itself and ends one that answered no ping for 20 (`SilentAfter`), reporting
   it ended at once, so the failure detector hears of a Server that went away within 20 seconds, not 60. Only a pong
   counts as an answer, never data that arrives, which a lost Server may have sent before. The gateway
   ends a session that sends a WebSocket message over 256 KiB, since remotedialer reads each one whole, and closes a
   connection through it that holds 16 MiB unread: remotedialer asks the Agent to pause once 2 MiB sit unread, and an
   Agent that keeps sending is cut off rather than growing the gateway's memory (`agent/third_party/remotedialer`).
   A slow link never ends a healthy session (`sender.go` there). At each end one sender writes the session: pings,
   pongs, dials and closes go before data, the streams take turns of at most 16 KiB, and no more data is under way
   than the link drains in half a second, at least 64 KiB and at most 4 MiB. The sender learns that from a ping after
   every 64 KiB at most, which the other end answers once it read the data before it. So beside a download or an image
   copy, a terminal's key, a log line or a delivered work item waits about half a second in each busy direction, and
   pongs come in time on any link that carries 4 KB a second. Heartbeats, which renew the lease, never travel
   through the session, and the Agent downloads artifacts and releases over connections of their own, since requests
   that share an HTTP/2 connection would wait behind them.
6. A newer session closes the older: the gateway closes its own older session of the Server, and the API asks the
   older's gateway `DELETE /server/{serverId}/session?session=<id>&gateway=<instance>`. The older is the open one
   and one closed as `lost` in the last ten minutes, whose gateway may still hold it. Revoking a Server closes the
   same sessions and asks each of their gateways `DELETE /server/{serverId}/session?gateway=<instance>` (a second at
   most, never following a redirect), so the session ends at once; a gateway of an open session that does not
   answer, or answers `409` because it is another instance behind the same URL, learns it from its next report, and
   the API logs it. A DELETE that arrives while the API is still deciding on a session cancels it before it goes live.
   Removing a Server, or deleting its Compute, closes its sessions the same way (`removed`) before its row is deleted.
7. Every 20 seconds each gateway reports `POST /internal/agent/v1/sessions/report {gateway, live, ended}`; as soon as
   a session ends, and once more when it stops, it reports only the ended (`live` empty), so a session's end never
   renews every other. At most 5,000 of each go in one request, each request given 10 seconds: the ended are closed
   (`disconnected`); the live are renewed (`renewedAt`, and their Server's `lastSeenAt` at most once a minute) unless
   their Server is revoked or fenced, when they are closed as `revoked` or `fenced` (a revocation that stopped before
   it closed them leaves them open); a live one closed as `lost` is reopened, in one statement under the row locks of
   the Servers an open takes too, unless its Server is revoked or fenced or has opened another since; and the API
   answers `{closed}`, those of the live it does not hold open, which the gateway closes. Only the maintenance schedule, every minute, closes a
   session its gateway stopped renewing for 90 seconds as `lost` (so within 2.5 minutes of its last renewal), and
   deletes sessions closed a week ago; one gateway's report never judges another's, and a control plane that could not
   hear its gateways for a while loses no session over it. Sessions are timed by PostgreSQL's clock, which the API
   instances and the worker share. A stopping gateway refuses new sessions, waits for those the API is still deciding
   on, then closes and reports every one.
8. The Agent opens the next session after a drop with a jittered backoff: a ceiling doubling from 2 to 30 seconds and
   a delay between half of it and all of it, so the first retry waits 1 to 2 seconds, starting again from the first
   after a session that held for 30. So a restarted gateway is reached again within 30 seconds of being back, plus the
   attempt itself. A `429` waits 30 to 45 seconds, drawn. After a refusal the Agent waits 10 minutes, and on `fenced`
   it fences itself (2.3 of the plan): its firewall switches to the fenced profile at each such refusal, through
   `fastploy-agent --fence` as a transient unit ([Compute firewall](compute-firewall.md)).

The gateway's internal API (gateway key, never published): `* /server/{serverId}/agent/{path}` to `agent:80/{path}`
on the Server's session on this gateway (`503` with `Retry-After: 3` when it has none), `DELETE /server/{serverId}/
session[?session=<id>][&gateway=<instance>]` (`409` when `gateway` names another instance) and `GET /sessions`. Its
public listener answers `404` to any path that cleans to
`/internal` or below it, so the API's gateway routes are never reached from outside.

### Work and results

The control plane's work reaches a Server's Agent as work items, and their results come back as signed requests
(ADR 0031). Code: `src/server/compute/agent-work.service.ts` and `agent-work-sources.ts`, the `AgentWork`
model, `src/api/agent/v1/{work,results,reports,artifacts}.ts` (the API); `agent/internal/work` (the journal and the
runner), `agent/internal/securitywork` and `agent/internal/agentrun` (`fastploy-agent run`).

**Where work comes from.** Rows of the control plane, each source making one item per
state it wants on the Server, found again by its kind and `source`, so an item is made once:

| Source | Kind | Item while | Its result goes to |
| --- | --- | --- | --- |
| The Compute's lockdown and firewall | `security.desired`, one per revision; deadline 7 days | the Server has not applied the revision | the Server's applied revision and kept password sign-in; a failure is kept apart, as the failed revision, its time and its error, and never counts as applied |
| A security check someone asked for | `security.report`; deadline a day after the request | the last report is older than the request | nothing: the report arrives on its own |
| The Server's system update step | `security.operation` (updates, the boot kernel), `reboot` (a restart); one per phase, deadline 6 hours | the step's phase waits for the Server, and for `reboot` also while the Server is away restarting, so the Agent that comes back reports the restart | the step ("Restarts") |
| An SSH key removal | `security.keyRemoval`; deadline its 15 minutes | the removal waits | the removal and its Security activity |
| The Server's cleanup task | `cleanup`, one per lease, at most one at a time | the task waits for a lease, once the Server's drain left nothing on it (a `DRAIN` task is the control plane's alone) and DNS sends it no visitors | the task, whose next step goes out at once |
| The Server's Agent update | `update`, one per task; deadline 6 hours | a Fastploy OS update queued the task for the Server's step (`AgentUpdateTask`, component `agent`) | the task: `SUCCEEDED` and the Server's Agent version, `FAILED`, or `ROLLED_BACK`, each with the reason ("Updates and the Server bundle") |
| The Server bundle | `bundle.apply`, one per bundle (its SHA-256), again 10 minutes after the last one ended unless the Agent lacks `bundle`; deadline 7 days | the bundle the Server installed is not the one the running release pins, and the Server installed none, runs that version, or its Fastploy OS update step updates its runtime | the Server's `bundleVersion` and `bundleSha256`; a failure fails that step |
| The proxy's step of a Fastploy OS update | `proxy.upgrade`, one per phase of the step; deadline 6 hours | the Server's step updates its proxy | nothing: the step reads the item's state |
| The runtime check after a System update restart | `runtime.check`, one per check of the step; deadline 10 minutes | the restart step checks the Server and its Agent has `runtime.check` | the step's `runtimeCheckedAt` and `runtimeCheckError` |
| The Compute's mesh plan ("The mesh") | `mesh.config`, one per revision of the Server's document; deadline 7 days | the Server has a WireGuard key and has not applied the revision | the Server's applied revision, and the plan, which reads the trials the Agent reverted from the result's data |
| The Server's Replicas ("The runtime") | `workloads.desired`, one per revision of the Server's document; deadline 7 days | the Server has not applied the revision, and holds a Replica or applied a document before | the Server's applied revision (`workloadsAppliedRevision`), only of a document it applied |
| The Compute's storage credentials ("Storage credentials") | `storage.credentials`, one per revision of the Server's document; deadline 7 days | the Server has not applied the revision, and holds a credential or applied a document before | the Server's applied revision (`storageAppliedRevision`) and, for each credential, the expiry of the one it now holds (`heldExpiresAt`) |
| A task: an App's pre-deploy step or a command someone runs ("Tasks") | `task.run`, one per task (its ID); deadline 15 minutes after it was made | the task (`Task`) has not ended; one cancelled before its item was ever sent ends without it | its `RUNNING` result's address, then its end: the task's state, exit code and flags, and the command's run (`AppJobRun`) with its output |
| A task someone cancelled, or whose App was deleted, and a Cron job's scheduled run someone cancelled | `task.cancel`, one per task or run (its ID), again ten minutes after the last one finished; deadline a day after the cancellation, a task's longest timeout | the task or run has not ended | nothing: the task's own result, or the heartbeat's run, says it was cancelled |
| A build: one Deployment's image ("Builds") | `build.run`, one per attempt of the build on this Server (`<deployment>:<attempt>`); deadline 15 minutes after the build was handed to the Server | the build queue gave the build to this Server and it has not ended | its `RUNNING` result once the clone started, then its end: the build's state, the image's digest, or why it failed; a build whose Agent stopped or never took it goes back to the queue |
| A build someone cancelled, or whose App was deleted | `build.cancel`, one per attempt; deadline an hour | the build has not ended | nothing: the build's own result says it was cancelled |
| The Compute's registry collection ("The registry") | `registry.gc`, one per request; deadline 30 minutes, the collection 8 minutes at most | a collection was asked for, the Server runs the registry and no build runs | clearing the request, whatever the outcome |

**A document that failed** is not applied, so its source still wants it and it is made again: no sooner than a minute
after the failure, then 2, 4 and 8 minutes and so on, at most an hour, the next time the Server's work is made (every 5
minutes, and whenever something wakes it), and at once when the Agent's session opened after the failure. One refused for a capability the Agent lacks is made again once a hello names it. This holds for every
document the Server's revision is kept of: `security.desired`, `mesh.config`, `net.config`, `workloads.desired`,
`proxy.config` and `storage.credentials`.

A desired state the Compute
returns to (a revision applied before, a step's phase entered again) is a new item, `<source>#<n>`; an item its source
no longer wants (a newer revision, a removal that expired) is retired, and a late result of it is acknowledged and
changes nothing. The Agent may have applied such a document all the same, so once one that was sent is retired without
an answer, its Server counts as holding none (the applied revision `lost`) until it answers for the next: a document
that changes and changes back within a moment, as when a check fails once, is sent again rather than taken for the one
the Server holds. Each document answered for has the Server's work made again, for a change back that came before the
answer.

**A document the Server lost.** The Agent keeps each of those documents on disk, written to a temporary file, synced and
renamed, with the folder synced after it (`agent/internal/statefile`). When a disk error damages one all the same, the
Agent goes on without it, as before the first: the firewall with a lockdown of its own ([Compute
firewall](compute-firewall.md#a-damaged-state)), `wg0` with its key and no peers, the containers as they are. It names
the kind in the hello's `lostDocuments`. It checks its files every 5 seconds and closes the session when it lost one
its last hello did not name, so the next hello does. The control plane then counts that document as not applied and
makes its item at once, an empty document too, since the Server may still run what an earlier one asked for. The
Agent's own files recover as well: a damaged `wg0` key comes back from the running `wg0`, or is made again and named in
the next hello; after a damaged lease, workloads another Server may hold wait for the next renewal; Cron jobs go on with
their next due time and run none twice; a damaged update's state is forgotten. Only the Agent's identity cannot be made
again: without its keys the Server has to be installed again.

**Capabilities.** An item is made only for a Server whose Agent named, in its last session's hello, every capability it
needs (`requiredCapabilities`: its kind's, and those its payload uses). Otherwise it is made `FAILED` at once, never
sent, with `This Server's Agent cannot do this: it lacks the "<capability>" capability. Update the Agent on this Server,
then try again.`, and that reason goes to its source, where the dashboard shows it: the lockdown's error, the removal's,
the Agent update's, the cleanup's (whose attempts it uses up, until Retry). An item still waiting to be sent is
refused the same way when a later hello no longer names what it needs. Until a Server's first session, its capabilities
are unknown and no item is made: its work waits at its sources. The Agent names `update` and `reboot` (a System update's
restart) once install wrote the update's units, since systemd must start it again after the boot to report the
restart ("Restarts"). The Agent names `proxy` once install step 10 put
`fastploy-proxy.service` in place, and `workloads`, `net`, `storage.credentials`, `tasks` and `registry` once install
step 8 put `fastploy-containerd.service` in place; it checks every 5 seconds whether its capabilities still match its
session's hello, and when an install step added one, closes the session so the next hello names it. A hello that
names other capabilities than the Server's last one (an update, an install step) forgets every document's applied
revision, so each document is sent again: a newer Agent may not read what an older one kept on disk.

**Delivery.**

1. New work signals `fastploy_node_work`; the worker, listening on it, makes the Server's items and hands each one
   without a final state to the Agent through its session: `POST /server/{serverId}/agent/v1/work` on the gateway
   holding the Server's open session, which sends it to `agent:80/v1/work` (5 seconds). The Agent answers `202` with
   the item's journalled state as a result (`result.json`), which the API records like any other.
2. After every welcome, when `POST agent:80/v1/wake` asks, and every 5 minutes, the Agent asks for its pending work
   (`GET /v1/work`, signed), the API makes it from its sources first and answers every item without a final state,
   oldest first, at most 1,000 (`work-list.json`). So a Server that was away gets all of it when it is back; the
   sources' own expiry (a key removal's 15 minutes) still applies.
3. Every 5 minutes the worker tells their sources the states it could not tell them before (below), fails each item no
   Agent took within 10 minutes of its deadline, two of the Agent's pulls (`The Server's Agent did not take this
   before its deadline.`, on its source too), and each one it started but did not finish within a day of its deadline
   (`The Server's Agent did not finish this within a day of its deadline.`), sends every Server with an open session
   its pending work again, raises the Alert below, and deletes items finished 30 days ago. Sending through the gateway
   stops when the Agent cannot be reached (a network failure, `502`, `503`, `504`); an item the Agent refuses, or whose
   answer cannot be read or recorded, is logged and the next is sent.

**The journal** (`/var/lib/fastploy/agent/journal/`, `0700`): one file per work ID, `0600`, written to a temporary file,
synced and renamed before the Agent answers for it or acts on it. An item delivered again, through the session or in
the work list, is answered from its file and never run twice. When the journal opens, it deletes the temporary files a
crash left and sets aside, as `<id>.corrupt`, a file it cannot read, so one bad file never keeps the Agent from
starting. An operation whose file was set aside is refused, `FAILED`, when it arrives again: it may have run. The Agent runs one item at a time, in the order the items arrived (`acceptedAt`), also those a stopped Agent
left queued:

- It refuses, `FAILED` without running, an item of a kind it does not know (`unknown work kind "<kind>"`), one whose
  executor it lacks (`work kind "<kind>" needs the capability "<capability>", which this Agent does not have`), and
  one whose deadline passed before it could start it. A deadline is when an item must start, not finish.
- It records an attempt as started before it runs it. An item it was running when it stopped is run again, as the
  next attempt, when it is a desired-state document, which applying twice does not change; any other is answered
  `FAILED`, `The Agent stopped while it ran this item, so it did not run it again.`, since the Agent cannot know how
  far it got. The control plane makes a new item if it still wants one.
- It sends each state (`RUNNING` when it starts, then the outcome) until the control plane acknowledges it, again
  after a restart. A result that could not be delivered waits its own time, from 5 seconds doubling to 5 minutes,
  which other results' changes do not cut short. A `404` drops it, and so do a `400`
  and a `413`, which sending again cannot change (logged as errors); one result the control plane cannot take now
  never holds back the others. An item the work list still holds after its result was acknowledged lacks that result,
  which the Agent sends again. An item handed over may send `RUNNING` again with new data (`work.Runner.Progress`,
  a task's address), which is acknowledged on its own.
- Entries the control plane acknowledged and no longer running are deleted after 7 days, checked every 5 minutes.

**Restarts** (`agent/internal/reboot`). A `reboot` item restarts the Server for its System update, as the last
thing the Agent does in that boot:

1. With a kernel named, the Agent pins the fallback (the named kernel when there is none) as the kernel every boot
   uses and boots the named one once with `grub-reboot` (`kernel.PrepareBoot`, [Kernels](server-security.md#kernels)).
   A Server without GRUB boots its default kernel. A kernel that cannot be chosen fails the item, and the Server
   does not restart.
2. It journals the item `RESTARTING` with the boot ID it is in, sends it, and waits up to a minute for the control
   plane to acknowledge it, so the step shows the restart while the Server is away; then it runs
   `systemctl reboot`. A refused reboot fails the item, and so does a Server that has not stopped the Agent 10
   minutes later.
3. The Agent that starts after the boot ends the item before it runs anything (`work.Config.Restarted`): `SUCCEEDED`
   with `The Server restarted on kernel <release>.` when the boot ID changed and the running kernel is the one named,
   if one was; otherwise `FAILED` with what happened (`The Server did not restart: its Agent started again in the same
   boot.`, or the kernel it came back on instead). Either end carries the kernel the Server booted as `{kernel}`. The
   journal answers a second delivery of the item with that end, so a restart never runs twice.

The control plane keeps the item while its step waits for the Server to come back, takes `FAILED` from either Agent
as the step's failure, records a named kernel the Server did not come back on as unbootable on that Server
([Maintenance](compute-maintenance.md#the-runtime-check)), and leaves the restart's phase only once the item
`SUCCEEDED`, the Server reported a new boot and its session is open; a `SUCCEEDED` that arrives before its `RESTARTING` moves the step to that phase
(`system-update.service.ts`).

**Results.** A result's first change to an item is applied: the same state of the same attempt again, an older attempt,
`RUNNING` once the attempt reported more, and anything after a final state (`SUCCEEDED`, `FAILED`, `ROLLED_BACK`) are
answered `200` and change nothing. A `RUNNING` result with data for a kind whose source listens to it (`task.run`, whose
data is the task's address, and `build.run`, whose data says its clone started) is stored on the item and told to its source each time the data changes. The API claims the change with a conditional update, which marks the item with a
claim of its own (`applyingClaim`, since `applyingSince`), before it tells the source, so two instances taking the same
result apply it once; and gives the claim back whole if the source fails, so the Agent's next try applies it. A state
whose source an instance did not finish telling (it stopped, or the claim could not be given back) is told again ten
minutes later, longer than a tell takes, by the same result arriving again or by the worker's 5-minute pass, under a
new claim; a refusal is made and told the same way. Only the holder of a claim finishes the item or gives the claim
back, so a slow tell that another instance took over changes nothing when it ends. Should a tell outlast the ten
minutes, its source hears the state twice, which no source minds: the lockdown records the same revision again, and
the step, the removal and the cleanup task each move on once, by a conditional update of the state they read. After ten tells of an
item fail, Fastploy gives up: the item fails with the source's error (`givenUpAt`), and the worker keeps an Alert,
"Server work not recorded" (`SERVER_WORK_FAILED`), open for its Server for a day. A result whose data is not its kind's,
or that names its item but cannot be read, is answered `400` and fails the item (`Fastploy could not read the Agent's
result.`, on its source too), unless it says the item still runs. `RESTARTING` goes to its source but leaves the item
pending. A source takes a result only for the state the item was made for: a system update step that moved to another
phase, or a cleanup task that left the lease, is left alone and the item finishes. An update's `ROLLED_BACK` fails its
step.

**Endpoints** (signed requests, answered like every other signed request, plus):

| Endpoint | Answers |
| --- | --- |
| `GET /v1/work` | `200` `work-list.json` |
| `POST /v1/results` | `200` `recorded.json`; `404 {"error"}` for an item this Server does not have; `400` for a body the schema refuses or data of another kind, which fails the item it names unless it says the item still runs; `413` over 320 KiB |
| `POST /v1/reports/security` | `200` `recorded.json`, stored as the latest report; `400`; `413` over 512 KiB |
| `POST /v1/reports/facts` | `200` `recorded.json`; the control plane keeps the architecture, as enrollment does, and the mesh's key and LAN addresses ("The mesh"); `413` over 16 KiB |
| `POST /v1/reports/mesh` | `200` `recorded.json`: the peers' handshakes kept for the plan, each probe nonce matched ("The mesh"); `400`; `413` over 64 KiB |
| `POST /v1/reports/storage` | `200` `recorded.json`: kept on the Server (`ComputeNode.storageReport`) for the volume model to reconcile ("Volumes"); `400`; `413` over 4 MiB |
| `GET /v1/artifacts/{id}` | `country-ranges.<hash>`: `200` `artifact.country-ranges.json`, `Content-Encoding: gzip`, while the hash is the one in the Server's desired state; `sealed.<hash>`: `200` `application/octet-stream`, a Deployment's sealed bundle (age, sealed to this Server's key, whose SHA-256 is the hash), only to the Server it was sealed to; `404` for any other ID |
| `GET /v1/releases/{version}/{file}` | `200` the file of a registered platform release: `release.json`, `release.json.sig`, `fastploy-agent-linux-{amd64,arm64}`, `bundle.json` or a runtime program `bundle.json` pins (`containerd-linux-amd64`, …), each checked against the release's pins before it is served, as `application/octet-stream`; `404` for any other file, or a release not registered; `413` with a body |
| `POST /v1/installed` | `200` `recorded.json`: the Server's Agent version is the one `installed.json` names; `400` for another body; `413` over 1 KiB |

These check the protocol themselves: a Server whose last session agreed (or whose enrollment set) a protocol the
control plane no longer serves is answered `403 {"error": "The control plane does not serve this Agent's protocol.
Update the Agent."}`, since a session's `protocol` refusal does not gate signed requests, which any API instance
verifies on its own.

The gateway's public listener sends `/v1/…` (but `/v1/challenge` and `/v1/session`, which it serves) on
`agents.<platform domain>` (from `FP_PLATFORM_DOMAIN`), or on a loopback address for a development Agent, to the API's
`/api/agent/v1/…`, the target prefixed as received and never cleaned, since the API checks the Agent's signature over
it. The dashboard's origin shares the listener and keeps its own paths; a path that cleans to `/internal` is `404` on
any host.

**`fastploy-agent run`** (`agent/internal/agentrun`) loads the identity install wrote (`/var/lib/fastploy/identity`,
or `FASTPLOY_IDENTITY_DIR`), holds the session, runs the security work (`security.desired`, `security.report`,
`security.keyRemoval`, `security.operation`, each step outside the Agent's sandbox), its own
`update` and `bundle.apply` (below), the mesh ("The mesh") and the proxy ("The proxy"), and sends a security report
after its first welcome and every 6 hours. It writes each welcomed session's ID to `/run/fastploy-agent/session` (its
runtime directory), which the install's `session` step waits for. Its hello names what this
Agent can do (`Capabilities` in [agentrun.go](../agent/internal/agentrun/agentrun.go)) and the bundle it installed. Some
of it depends on the Server: the proxy's once install step 10 wrote `fastploy-proxy.service`, the runtime's once step 8
put Fastploy's containerd in place, `update` and `reboot` once install wrote the Agent's own unit, and `mesh.hub` where
the firewall holds the hub's forwarding. The control plane sends it no work whose capability it does not name. `cleanup` runs `fastploy-agent uninstall` outside the sandbox ("Install, repair and uninstall"):
`UNINSTALL` with `--keep-agent` (and `--erase-data` when asked) in a transient unit named after the work item, once
the Agent retired: it writes `/var/lib/fastploy/agent/retired`, ends every loop that changes the Server (the runtime,
the private addresses and resolver, Docker's accepts, housekeeping, the lease, Cron jobs, the mesh, the proxy and the
registry) and from then on, after a restart too, answers every item but `cleanup` `FAILED`, "this Server is being
removed: its Agent applies no more work", and fences nothing;
`fastploy-cleanup-<work ID>`, so a second delivery waits for the first to end rather than run beside it, answered when
it is done; `FINALIZE` answered at once, after writing `fastploy-finalize.service` (`uninstall --finalize <work ID>`)
and `fastploy-finalize.timer` (30 seconds after it starts, and after the next boot), so a reboot in between still
removes the Agent, and only once its result was delivered. It runs `volumes.copy` ("Volumes", copies
between Servers). It runs the `volume.*` kinds and sends the
storage report ("Volumes").

### The runtime

`agent/internal/runtime` (ADR 0034, "The Agent runs containers") runs the Replicas of the workloads document on
Fastploy's own containerd.

**containerd.** Install step 8 (`runtime.Install`) puts containerd, `containerd-shim-runc-v2` and runc in
`/usr/local/lib/fastploy/bin` and runs them as `fastploy-containerd.service` with its own configuration
(`/etc/fastploy/containerd/config.toml`), root (`/var/lib/fastploy/containerd`), state (`/run/fastploy/containerd`)
and socket (`/run/fastploy/containerd.sock`), with only the plugins the runtime uses, and runc keeps its containers' state in
`/run/fastploy/runc` rather than the shim's default under `/run/containerd`, so a distribution's containerd or Docker
on the same Server is never touched. The unit starts after the firewall, the mesh and the volume filesystem, and only
while the firewall's rules are live, trying again every 5 seconds until they are ([Compute
firewall](compute-firewall.md#units)); `KillMode=process` stops only containerd, so its restart or upgrade keeps every
shim and container.
The programs are upstream's own builds, which the Server bundle ships; nothing else of containerd's release (`ctr`,
`containerd-stress`) reaches a Server. A new bundle reaches a running Server through `bundle.apply`, which puts changed
programs in place with `runtime.Upgrade` once step 8 installed containerd and restarts it, keeping every container.
Uninstall kills every container through the `fastploy` cgroup's `cgroup.kill`, unmounts their file systems and removes
the programs, the configuration, the images and the state. The go-integration job and the drill fetch the programs
as the release does (`node tools/server-bundle.mjs runtime DIR`).

**The hello's `runtime`** is null while containerd's socket is absent (before step 8, after uninstall), then
`{containerdVersion, healthy}`: the version containerd answered with, and `healthy: false` when it does not answer
within 5 seconds, keeping the version it last answered with (empty before the first answer). A bundle that changed the
running Server's programs ends the session once they pass the runtime check, so the next hello names their version.

**The document.** `workloads.desired` is a desired-state document: each Replica has a stable short ID (which names its
container, its logs and its terminal), its App and Environment, a role (`APP`, the App's own container, or
`POOLER`, a PostgreSQL App's PgBouncer; the container's `fastploy.com/role` label, which admits its
address with that role in the Traffic rules, and a Replica whose role is not `APP` never shares a container with
one of another role), a priority (`PRODUCTION`, `PREVIEW`, `BUILD`: the
out-of-memory killer takes builds first, then previews, by `oom_score_adj` 900, 500 and 100), a state (`RUN`; `DRAIN`,
which keeps the container running out of the proxy's rotation; `STOP`, which stops and removes it) and its runtime
spec: the image by digest only and named in full, as containerd pulls it (`docker.io/library/mysql:9.7@sha256:…` for
the `mysql:9.7` an App names), the command and arguments with a Pod's meaning, working directory, user and group,
limits, stop signal (null for the image's own: its `STOPSIGNAL`, else SIGTERM, which containerd keeps as the
container's label) and grace period, and the startup and readiness checks. The Agent refuses a document it cannot run
as written (`FAILED`, with the reason), keeps the one it accepts in `/var/lib/fastploy/workloads/desired.json` (0600,
written to a temporary file, synced and renamed), and answers `SUCCEEDED` once the document is kept: images and
containers follow on their own, and their state is read from the containers stream. At boot the document on disk runs
without the control plane; before the first document, no container is touched.

**Generations.** Each document carries `generation`, which the control plane raises whenever the Server's document
changes (`ComputeNode.workloadsGeneration`, beside the content's own hash, `workloadsContent`), and the revision covers
it. The Agent refuses, `FAILED` with the reason, a document of a lower generation than the one it applied, or of the
same generation with another revision, and keeps running the one it has (`Reconciler.current`, read from disk after a
restart). Only a control plane restored from an earlier point sends one (DR-33): it remembers the Server's
documents as they were before the time it lost, and applying one would stop what the Server started since. Each
heartbeat reports the applied document's generation (the lease's `generation`); a higher one than the control plane
holds raises its own, so its next document comes after it ("Server leases"). A document kept on disk before generations
has none (0), which never counts as older.

**The control plane's side** (`src/server/runtime/`): `runtime-spec.utils.ts` makes a Deployment's spec from its
App's settings when the Deployment is made (the checks, limits, user, stop signal and grace of today's Pods; the command
and arguments with their `$(NAME)` references left for `fastploy-init`), refusing an image not pinned to a digest;
`workload-desired.service.ts` keeps it encrypted in `RuntimeSpec`, one row per distinct spec (`specHash`, the SHA-256
of its JSON), and makes a Server's document from its `Replica` rows, each Deployment's spec and the bundle sealed to
that Server (`workload-plan.utils.ts`), the revision being `sha256:` and the SHA-256 of the document. A Replica whose
Deployment lacks either is left out. A pooler's Replica has no Deployment: its spec and its bundle (PgBouncer's
configuration) are its own (`Replica.runtimeSpecHash`, `sealed_artifact.replicaId`,
`src/server/apps/connection-pooler.service.ts`). `publish` wakes, through `fastploy_node_work`, only the Servers whose document
differs from the revision they applied.

**WAL streams** (capability `wal.streams`). A PostgreSQL database's Continuous PostgreSQL policy runs one
Replica of role `BACKUP` beside the database: the backup runner image with `--spec`, its spec and bundle its own as a
pooler's are (`src/server/backups/postgres-wal-stream.service.ts`), running as 65532, with `walStream: { policy }` set.
The Agent (`agent/internal/runtime/walstream.go`) binds the policy's spool, `/var/lib/fastploy/wal/<policy>` on the
Server, which outlives the container and any move of it, at `/wal/queue`, and writes the policy's WAL storage credential
(`storage.credentials`, consumer `WAL`, subject the policy) opened into the container's tmpfs at
`/run/fastploy/storage/credential.json`: the bucket, endpoint, region, path style, the prefix it may write, the key and
its expiry. Each new credential replaces the file by a rename, and the runner reads it before every upload pass, so a
rotation needs no restart and loses no WAL. While the credential is missing or within 30 seconds of its expiry, the
runner keeps receiving WAL into the spool and uploads nothing until a fresh one arrives. It uploads the
finished segments in order and, once none waits, the segment in progress while it grows, every
`uploadIntervalSeconds` of its spec (60, or 5 if asked) and at once when the database stops, so a restore after a Server
loss loses at most those seconds, and once a minute it overwrites the generation's `confirmed.json` with until when the archive
holds everything the database wrote ([Architecture](backup-platform/architecture.md)), the proof that outlives the
Server; it writes `.health` after each segment and each pass, paused or not. While the stream's Replica is `DRAIN` (the stream left on a Server
the database moved away from, until its handover passed), the Agent keeps an empty `/run/fastploy/storage/draining`
beside the credential, written as the state arrives, without a restart: the runner then stops `pg_receivewal`, or
never starts it, and only uploads its spool, so it never takes the replication slot from the database's new stream.
A spool whose stream left the document and that still holds WAL is
kept 7 days. The stream writes to `<walPrefix>/<generation>/`: every swap of the database's Volume (a restore, a PostgreSQL upgrade, either's Undo)
raises the policy's WAL generation and starts the generation's first base backup, and the stream of the new generation
starts only once a Replica made after the swap is ready. A stream whose database removed WAL it had not received (its slot
lost once the WAL it kept passed `max_slot_wal_keep_size`, 2 GB, while the spool was at its high mark and uploads fell
behind) ends at once with the error code `WAL_GAP`, and the next stream of that generation does too: its spool folder's
`.streamed` says the generation already streamed. The worker then stops it and raises the generation, without waiting
for a new Replica of the database; the next stream makes the slot again and streams from there, and the generation's
first base backup makes the database restorable again. No time between the gap and that Backup can be restored.

**Containers.** containerd's namespace is `fastploy`; each container carries the labels `fastploy.com/replica`, `app`,
`environment`, `spec` (the SHA-256 of its spec and priority), `restarts`, `crashes` and `address` ("The container network"). Each
Replica has a supervisor: it pulls the image by digest, makes a fresh container for each run (as a Pod's restart does)
with containerd's default capabilities less `NET_RAW`, `no_new_privs`, the default seccomp profile, a cgroup namespace
of its own with its cgroup read-only on `/sys/fs/cgroup` (as a Pod's, so it reads its own `memory.max`), the image's
own `/run` (containerd's default spec puts a tmpfs there, which CRI removes and so does the Agent: PostgreSQL's image
keeps `/run/postgresql` there for the user it runs as), `cpu.max` from
the CPU limit, `cpu.weight` from the reservation, `memory.max` and `pids.max` (4096 unless the spec says), and starts it. A
container that exits starts again after a backoff of 10 seconds doubling to 5 minutes, back to the start after
10 minutes of running; its last exit carries the code, the signal (a code over 128), whether the cgroup's `oom_kill`
count says the kernel killed it for memory, and the last 4 KiB of its log. A pull that fails is retried with the same
backoff and its reason. A new spec replaces the container; a Replica that leaves the document is stopped with its stop
signal, killed after its grace period, and removed, its logs kept ("Logs"); a container labelled as a Replica's that no
Replica owns is removed the same way. The Agent stopping stops no container: the shims outlive it, and the next Agent adopts each container
by its labels, watching a running one without restarting it and starting one that ended while it was away. A running
one goes on from the status the event journal holds of it, ready included, so an Agent that restarts for its update
reports nothing new and takes no container out of its private address; its checks then judge it as before. Each
status counts `restarts`, every restart since the Replica was made, and `crashes`, the runs in a row that ended in an
exit or a failed start as of the last one, back to the start after 10 minutes of running. After the Server restarts,
each container is there without its task (containerd's state is on `/run`): the Agent starts it again, which is no
crash, so `crashes` starts at 0 while `restarts` carries on; "Replicas keep crashing" needs two ([Alerts](alerts.md)).

**Checks.** Startup and readiness checks have the usual timing (initial delay, period, timeout, failure and success
thresholds). HTTP (a status from 200 to 399, redirects not followed; HTTPS without verifying the certificate; with the spec's headers, `Host` setting the request's host) and TCP checks reach the port inside the
container's network namespace, so they work for a container listening on its loopback only; a command check runs through
exec. A failure says what happened: the status and the first 512 bytes of the answer, the dial error with the TCP ports
the container listens on (from `/proc/<pid>/net/tcp{,6}`, so also in a distroless image), or the command's exit code and
output. While a container starts, each failed startup check sets its `message` ("The startup check fails: …"), so the
control plane can say what the check got back before the threshold; a startup check that fails its threshold stops the
container, which then starts again as after a crash. The readiness check sets `ready`, and `message` ("The readiness
check fails: …") once it fails its threshold. In a container's first 30 seconds, a check that has to pass only once also
runs every half second between its periods until it passes, so a database that answers after a second serves then; what
fails in between counts towards no threshold.

**Stop commands and image mounts.** A spec's `preStop` runs in the running container before its stop signal, for at
most half the grace period (`reconcile.go`, `runPreStop`), whatever it answers: a PostgreSQL database's is
`CHECKPOINT` through `psql`, so the stop that follows writes little. A spec's `imageMounts` (ADR 0034 decision 43)
mounts OCI images read-only into the container, each image's root filesystem at `<root>/<name>`: a database's
PostgreSQL extensions, under `/opt/fastploy/extensions`. The Agent pulls each image by digest, makes a read-only view
of it in containerd's snapshotter (`fastploy-image/<container>/<name>`) and mounts the views in the host's mount
namespace under `/run/fastploy/image-mounts/<container>/`, a shared mount the container binds at `root` with slave
propagation (`imagemounts.go`). An image added to the spec of a running container is mounted there and appears inside
it at once, without a restart: `imageMounts.images` is left out of the hash that decides whether a new spec replaces the
container. An image removed from the spec stays mounted until the container is made again. Removing the container
unmounts its directory and removes its views; those a container left behind while the Agent was down go before the
next container is made or removed. A spec with image mounts on a Server whose Agent cannot make them fails the
document.

**Served certificates.** A public MySQL's or MariaDB's spec has `certificate` (`null` on every other spec
and on tasks): the directory in the container that holds it (`/etc/fastploy/tls`), the Compute's PEM chain, its key
sealed to the Server with age, and the reload command. Before the container starts, the Agent opens the key and writes
`tls.crt` and `tls.key` (0400, owned by the spec's user) into `<secrets>/<Replica>/tls`, which it binds read-only at the
path (`certificate.go`). The control plane fills the chain and the key in from the Compute's current certificate for
the database's name when it builds the document, so a renewed certificate is a new revision of the same spec: only the
path and the reload command are in the hash that decides whether a new spec replaces the container. On a new chain,
the Agent writes the files again and runs the reload command in the running container (`ALTER INSTANCE RELOAD TLS`,
or `FLUSH SSL`, after pointing `ssl_ca` at the chain), and tries again on its next pass when it fails. A Replica whose
certificate is not issued yet is left out of the document; its deploy fails first with "The Compute's certificate is
still being issued."

**Sealed bundles.** A spec's `sealed` names the SHA-256 of its Deployment's sealed bundle (`sealed-bundle.json`: the
variables in order, the file mounts with path, mode and base64 content, and the registry credential), which the control
plane seals to each Server's X25519 key when the Deployment is made (`src/server/runtime/sealed-artifact.service.ts`,
`src/server/compute/age-seal.utils.ts`, held to `vectors/sealed.json` with the Agent) and keeps as sealed
(`SealedArtifact`). A Server that joins later gets a bundle of every Deployment that still runs in its Compute
(`src/server/deployments/deployment-sealing.service.ts`): the worker seals them as soon as its first session opens, and
looks for missing ones every 10 seconds, from the settings saved with the Deployment, never the App's later ones. No
Replica starts there before that, and nothing already sealed changes. Before the Agent keeps a document, it downloads every bundle the document names that it lacks (`GET /v1/artifacts/sealed.<hash>`),
checks the bytes against the hash, opens it once to check it, and keeps it as it arrived in
`/var/lib/fastploy/artifacts/<hash>.age` (0600); a bundle it cannot get or open fails the document, and bundles no
Replica names are deleted after it. So a reboot with the control plane away starts every App from disk. When a container
starts, its bundle is opened into tmpfs, `/run/fastploy/secrets/<replica>/` (0700; refused off tmpfs): the variables as
NUL-separated `NAME=VALUE` (0400 for the spec's user, else 0444) and each file mount, bind mounted read-only at
`/.fastploy/env` and at their paths, with `fastploy-init` (from the bundle, beside containerd) at `/.fastploy/init` as
the container's first argument. `fastploy-init` sets the variables over the image's environment, expands `$(NAME)` in
the command and arguments (`$$` is `$`, an unknown name stays as written), finds the program on
the resulting `PATH` and executes it in its place, so the App's program is PID 1 and gets its signals. Values never reach
the OCI spec, which containerd keeps on disk: only the mounts' paths do. Every exec'd process (the terminal, command
checks) gets the variables from the tmpfs in its process spec, which lives in the shim's state under `/run`; one with a
TTY also gets `TERM=xterm-256color`, what the dashboard's terminal emulates. The pull of a private image uses the
bundle's credential in memory (plain HTTP only on the loopback). The tmpfs directory goes with the container.

**Logs.** containerd's shim starts `fastploy-agent logger /var/lib/fastploy/logs` for each run (binary logging), which
writes the container's stdout and stderr as JSON lines (`log.entry.json`, lines over 16 KiB split) to
`<replica>/current.log`, rotated at 10 MiB and kept as three files; the previous run's files are kept as
`previous.log*`. Each entry's time is taken as it is written, under one lock for both streams, so the file's entries
lie in the order of their times: a reader resuming from a time (the logs stream's `since`, which also reads the
previous run) relies on it. A container logs on while the Agent restarts. Beside the log, `replica.json` names the
Replica's Environment (no secret), written at each start, so the logs stream still serves the log of a Replica that
left the document, its shutdown lines or its crash on the way down, until housekeeping deletes it ("Housekeeping");
a follow of it ends once its container is gone and the log was read to its end.

**Housekeeping.** The Agent itself collects images (ADR 0034's `image.prune`; no work item carries it) and old logs,
at start and every 5 minutes, once it knows a workloads document. An image in the `fastploy` namespace that no
container (running or not) and no Replica of the applied document uses is unused. When the root's free space falls
under one and a half times the reserve (`volumes.Reserve`, the Builds role's when the volume filesystem's record names it;
"The volume filesystem"), the Agent removes unused images, oldest pull first, each waiting for containerd to free its
content and snapshots, until the free space is back at twice the reserve; it logs each image it removes, and
warns when every unused image is gone and the root is still short. A log directory whose name is no container and no
Replica of the document, such as a Replica's that left the document or one whose container was removed while the
Agent was stopped, is deleted 24 hours after its last write.

**Streams**, served on `agent:80` and reached through the gateway's `/server/{serverId}/agent/{path}`:

| Stream | Answers |
| --- | --- |
| `GET /v1/runtime/containers` | `runtime.containers.json`: the applied revision, whether containerd answers, and each Replica's phase (`PULLING` until its process runs, `STARTING` until its startup check passes, `RUNNING`, `BACKOFF`, `STOPPED`, `FAILED`), readiness, restarts, crashes in a row, last exit, message, listening ports and address on the container network (null until its container first has one) |
| `GET /v1/runtime/stats` | `runtime.stats.json`, the usage sampler's reading (ADR 0027): the Server's boot time, CPU time (`/proc/stat`: user, nice, system, irq and softirq), memory in use (`/proc/meminfo`: `MemTotal` less `MemAvailable`), the bytes received and sent on its physical interfaces (those under `/sys/class/net` with a `device`, so not loopback, WireGuard or veth) and the used and total bytes of `/var/lib`, where a volume's loop file counts as what its volumes use; and each starting or running container's start, from its cgroup v2 directory the CPU time (`cpu.stat` `usage_usec`), memory less the reclaimable page cache (`memory.current` less `inactive_file`), memory limit (`memory.max`, null when unlimited), processes and bytes read and written (`io.stat`), the bytes its veth received and sent (null when it has none, as a host-network container), and each volume's used and total bytes (`statfs` of its staged mount). Every figure is a counter since `bootedAt` or the container's `startedAt` or a value now; the caller takes rates from two readings |
| `GET /v1/runtime/containers/{id}/logs?environment=&tail=&since=&previous=&follow=` | JSON lines of `log.entry.json`: the last `tail` entries, those since an RFC 3339 time, the previous run, and with `follow` the new ones as they come, across rotations and restarts |
| `GET /v1/runtime/containers/{id}/exec` (WebSocket) | the first frame is `exec.request.json` as text (the Environment, the command, `tty`, `stdin`, the terminal's size and a timeout); then binary frames whose first byte is the channel: 0 stdin, 1 stdout, 2 stderr (both from the process), 4 resize (`exec.resize.json`) and 5 close stdin (from the caller), at most 64 KiB each from the caller, and 3 the exit (`exec.exit.json`: the code, the signal, `oomKilled` when the kernel killed it for the container's memory, or the error that kept it from running or finishing), the last frame |
| `GET /v1/runtime/containers/{id}/forward?environment=&port=` (WebSocket) | one TCP connection to `127.0.0.1:<port>` (1 to 65535) inside the container's network namespace, made once the WebSocket is open, as `fastploy db connect` needs: each binary message from the caller is written to it as it arrives (other messages are ignored), and each read from it is sent as one binary message. When the connection ends the Agent sends a normal close frame (1000), and a close or a drop from the caller closes the connection; a port nothing answers on closes the WebSocket with 1011 and the dial error as the reason. `409` when the Replica's container is not running |
| `GET /v1/runtime/containers/{id}/archive?environment=&path=` | `application/gzip`: a tar of the file or directory at `path` as the running container sees it, read from `/proc/<pid>/root` on the host without exec, so also in a distroless image. Every symlink on the way to `path` resolves inside the container's root (`openat2` with `RESOLVE_IN_ROOT`), and the walk opens each entry relative to its directory, so nothing outside the root is ever read. It holds directories, regular files and symlinks (as links, never followed, `path` itself included) with their mode, owner and modification time, and leaves out sockets, devices and FIFOs. It is written as it is read: an error after the answer started cuts the connection before the archive's end, so the caller sees a truncated gzip. `400` for a `path` that is not absolute and clean, `404` when nothing is there, `409` when the container is not running |
| `GET /v1/runtime/volumes/{volume}/archive?path=` | `application/gzip`: the same tar of a path in a volume of this Server, read from a snapshot of it taken for the download ("Volumes"), so the App need not run. `400` for a `path` that is not absolute and clean, `409` when the volume could not be snapshotted, as with less than 20% of the volume filesystem free, `503` when the volume filesystem is not open |
| `GET /v1/runtime/tasks/{id}/logs?environment=&tail=&since=&follow=` | JSON lines of `log.entry.json` of a task ("Tasks"), as a Replica's; `follow` ends once the task ended and its log was read to its end. A finished task's log is served for 24 hours after it ended, also by an Agent started since |
| `GET /v1/runtime/builds/{id}/logs?environment=&tail=&since=&follow=` | JSON lines of `log.entry.json` of a build ("Builds"): the clone's and BuildKit's output in one log, as a task's; `follow` ends once the build ended and its log was read to its end |
| `POST /v1/runtime/images/resolve` | `image.resolved.json` for the `image.resolve.json` it is sent: the digest the image's tag names now, read from its registry as a pull reads it (the top-level digest, an index for a multi-architecture image), with the credential the request sealed to this Server, opened in memory for the request only; or the registry's `problem` (`unauthorized`, `forbidden`, `not_found`, or `unreachable` for anything else, a timeout included) and its own words. The control plane asks when it cannot reach a registry itself, as one on the customer's private network ([Registries](registries.md#the-check-before-a-deploy)). The registry gets 30 seconds. `400` for a request that is not one or a credential the Agent cannot open, `403` for an image in the Compute's own registry, `404` on a Server without the runtime |

A Replica not in the document (for logs, one whose log the Server no longer keeps), or a task the Server does not
know, is `404`; a stream that names another Environment than the Replica's is refused (`403`,
or for exec an exit with the error). At most 64 log streams, 32 exec streams, 32 forwards and 8 archives run at once,
each kind on its own, so log follows never take a terminal's or a database tunnel's room (`429`, `Retry-After: 1`).

**The event journal and `report.runtime`.** What the Agent observes reaches PostgreSQL through one report, without loss
or duplication (ADR 0034, "Desired state and the protocol"). Each time a Replica's container changes (its supervisor's
state, its supervisor coming or going), the Agent waits 250 ms for more changes, of any container, then reads the
containers once and journals the latest state of each that changed (`runtime.containers.json`'s container) as one event,
or `null` once the Replica left the document. The journal (`agent/internal/runtime/events.go`,
`/var/lib/fastploy/agent/events/`) numbers events within an epoch, chosen when the journal starts: `events.jsonl` holds
the events the control plane has not acknowledged, one per line, each synced before it is sent; `journal.json` holds the
epoch, the last acknowledged sequence and the containers' state at it. An Agent restart keeps both, so it resends what
was in flight and goes on at the next sequence. Past 50,000 unacknowledged events or 24 hours the oldest go, and the
next report is a snapshot; a journal that cannot be read starts a new epoch.

The Agent sends `POST /v1/reports/runtime`, signed, once its session's first welcome arrived:

| Kind | Sent | Carries |
| --- | --- | --- |
| `events` | as events are journalled, at most 500 a report | the events from the oldest unacknowledged, `sequence` the last one's, `digest` the state after it |
| `snapshot` | after a 409, when an answer asks for one, or when the journal dropped events | every Replica's container, `sequence` and `digest` where the journal stands |
| `heartbeat` | every 15 seconds, after comparing every container with the journal | the journal's last `sequence` and its state's `digest` |

Every report also carries the epoch, the applied workloads revision, whether containerd answers, and `pressure`: what
the Server runs short of (`memory` under 100 MiB available, `disk` when the root's free space
falls under half of its reserve, or what Volumes may fill, the root's room for them included, has under 10% free, `pids` over 90% of `pid_max` taken; a reading that fails counts as none). `digest` is the
SHA-256 of the containers' state in protocol 1's encoding, sorted by Replica. The answer (`report.runtime.answer.json`)
is the sequence the control plane holds and whether it wants a snapshot. The API (`src/api/agent/v1/reports.ts`,
`src/server/runtime/runtime-report.service.ts`) applies each report in one transaction that holds the Server's
`ServerEventCursor` row (`SELECT … FOR UPDATE`), so two API instances taking reports of one Server apply them one after
the other:

- **Events** apply only within the stored epoch and when the first follows the stored sequence; events at or below it
  are skipped, so a batch sent again after a lost answer answers 200 and changes nothing. A gap or another epoch (a
  Server's first report included) answers 409, and the Agent sends a snapshot.
- **A snapshot** replaces the cursor and sets every container's Replica; a Replica of the Server it no longer holds,
  and that was reported before and not stopped on purpose, becomes `LOST`.
- **A heartbeat** at the stored sequence whose digest differs from the one stored with it asks for a snapshot, and
  every answer asks until one arrives; one at a later sequence has events on their way. It records the heartbeat's
  time, the revision and containerd's health.

Each event sets the Replica's observed columns (phase, readiness, restarts, crashes, last exit, message, ports, `observedAt`)
and adds the `AppEvent`s its change makes (`STARTED`, `READY`, `CHECK_FAILED`, `EXITED`, `OOM_KILLED`,
`START_FAILED`, `PULLING`, `FAILED`, `STOPPED`, `LOST`); an event for a Replica without a row on that Server changes
nothing, and a container's address outside the Server's container subnet is recorded as null, a task's as well. Once
committed, the changed Replica IDs go out on `fastploy_replica` (at most 64, with `complete: false` when
more changed).

### Server leases

Every Server holds a lease, and its Agent fences the workloads another Server could take over when it can no longer
show that it is still the owner (ADR 0034, "Server leases"; its numbers: L 90 s, H 15 s, P 10 s,
G 30 s). Only fenceable workloads fence: Cron jobs with any Run in progress, Continuous PostgreSQL and volumes, each
named `cron:<id>`, `postgres:<id>` or `volume:<id>` and carrying an **ownership epoch** that the control plane raises
on every move (`workload_ownership`: the owner, the epoch, and the Server it moved from until that Server reports
having seen the move). Nothing else is ever fenced or moved by the control plane on its own.

**Renewal.** A heartbeat (`report.runtime.heartbeat.json`) carries `lease`, null in the other kinds: how long the
Agent has kept contacts (`watchingMs`), each takeover-set member's last probe or answer as an age in milliseconds
(null for none within that time), and the highest epoch it has seen of each workload, `held` when it owns it at that
epoch. The API takes it in the cursor's transaction (`src/server/runtime/server-lease.service.ts`): `server_lease`
gets `renewedAt`, T0, from `clock_timestamp()`, and each contact becomes T0 less its age, which is never earlier than
the real contact, so a member whose wall clock is skewed or stopped can only make the control plane more careful.
Only epochs of workloads of the Server's own Compute are kept, and only up to 2^30, as is a `generation`: no Compute
moves a workload that often, and a higher one would leave no epoch to move it at. A held epoch higher than the stored one (after a restore of the control plane) is adopted with its holder, except a
deleted Cron job's, which an Agent goes on holding, and a volume's, which a later restore elsewhere may have taken away,
and so is the
`generation` of the workloads document the Agent applied, when it is higher than the Server's ("The runtime"). The answer's
`lease` is null except for a heartbeat: the Server's current workloads revision (null while it would be sent no
document) and the epoch of each workload it owns. A heartbeat answered 409 renews nothing, nor does one the database's
clock finds more than 30 seconds after its `sentAt`, or one sent before the heartbeat that renewed last
(`server_lease.sentAt`): it records its Runs and is answered with `lease` null, so its contacts never stand for a time
after they were measured. The Agent counts L from the
moment the heartbeat left, on `CLOCK_BOOTTIME`, so its deadline is always before T0 + L, and no wall clock is ever
compared with T0.

**After a restore of the control plane** (DR-33; `src/server/runtime/control-plane-restore.service.ts`).
The migrate step records the PostgreSQL cluster the database runs on (`control_plane_database`: its system identifier
and the timeline of the WAL it writes). Another one at startup means the database was restored, by a point-in-time
recovery (a new timeline) or into a new cluster (a dump), and every Compute is held (`Compute.restoreHeldSince`); so is
the Compute of any Agent whose heartbeat reports a higher workloads generation than the control plane holds. While a
Compute is held, none of its Servers is sent a `workloads.desired` or `net.config` document, a renewal names no
revision and no epochs (so no fenced workload runs again), no Cron job is placed or moved, and a lost Server's jobs do
not move (verdict `wait`, `RESTORED`). Each heartbeat meanwhile adopts its Agent's held epochs and generation. Once
every Server of the Compute (neither enrolling nor being removed) renewed its lease and sent its storage report after
the hold began, the worker takes up the Volumes that moved in the lost time (below), releases the Compute within 10
seconds (`control-plane-release.service.ts`) and wakes its Servers: their first documents keep every move made in the lost
time at its epoch, tell the old owner the workload moved, and come at a generation the Agents take. A Server that does
not come back keeps its Compute held, and says so in the worker's log, until it is removed from the Compute. Volume
images the restored control plane does not know are quarantined, never deleted ("Volumes").

A Volume that moved in the lost time is on another Server than the restored database says, and its Apps went on writing
there, so starting them from the image the database names would take them back to before the move. The storage report
names, for each image a move made, the `AppVolume` it is and when its copy was complete (`moved`). Before the release,
`volume-adoption.service.ts` gives each Volume the newest of these images, queues the one it left for deletion a day
later, as a move does, and deletes any move of it the database has under way. It leaves a Volume where it is when a
container still has the image the database names mounted, when the newer image is queued for deletion (its move gave up),
and when not every Volume of its Apps has a newer image on that Server. The move is recorded in the phase `ADOPTED`, and
its Apps start once the target reported the image unmounted, so the containers of the lost time never write beside the
new ones. Only moves are taken up: after a restore of a Volume or a PostgreSQL upgrade in the lost time, the image it
made is quarantined.

**The documents.** `net.config` lists `servers`, the Compute's Servers with the Apps role and their `wg0` addresses
(every one but the Server itself is its takeover set), and `moved`, every workload moved away from a Server that has
not acknowledged the move; the control plane keeps the set each Server last applied (`ComputeNode.netTakeover`).
`workloads.desired` lists `ownership`, the workloads the Server owns at their epochs, `cronJobs`, the Cron jobs
it fires ("Cron jobs"), and `volumes`, those that grow by themselves ("Volumes").

**Probes.** Each Agent sends every member a UDP datagram every P/2 (so one lost datagram is no silence) from and to port 51821 of its `wg0` address
(`agent/internal/runtime/probe.go`), JSON `{"kind": "probe", "server", "nonce", "moved": []}`, and answers each probe
with `{"kind": "answer", "server", "nonce", "moved"}`, `moved` holding each workload the network document says moved
away from the prober, with its epoch. Only a datagram from a member's own address and port counts: WireGuard lets a
peer send only from the addresses its key is given, and containers have addresses of their own. A probe received and
an answer to a pending probe are both a contact; an answer vouches for the prober and is a round trip only when it
came back within P/2 of its probe.

**The fence rule** (`agent/internal/runtime/lease.go`): an answer saying a workload moved fences it at once, unless the
applied document gives the Server that workload at a higher epoch than the answer's (the member does not know yet that
it came back); once the lease expired, every workload the Server owns but a volume is fenced when its takeover set is
non-empty and no member answered within the last P, evaluated every second. A one-Server Compute has an empty set and never fences; with its only peer
down the Agent still fences. Until a network document is loaded the takeover set is unknown, not empty, and no
fenceable workload runs; the Agent loads its network and workloads documents from disk before its lease, Cron jobs
and probes start, and an answer taken before the workloads document is loaded vouches for nothing. A workload runs
only while it is in the applied document at an epoch no lower than any
the Agent has seen, and a Cron run needs, besides, a round trip that started at or after it fell due (`MayFire`),
for which it sends a heartbeat at once when there is none yet (`RoundTripWanted`). A
fenced workload stays fenced until a renewal that comes after the fence, while the lease it gave runs, names a revision the Agent then applied, with
the workload in it at such an epoch. The epochs seen and held and the fenced workloads are kept in
`/var/lib/fastploy/agent/lease/lease.json` (synced), so a fence outlives restarts and reboots; the deadline, the last
answer and the contacts in `lease-times.json` beside it, with the boot they count on, and are void in another boot;
an Agent restarted within the boot keeps them but reports watching only since its start, as a contact in the last P
before the restart may not have been written.
Stopping what a fence covers, within G, belongs to the workloads themselves (Cron job Runs, Continuous PostgreSQL).

**What a fence stops** (`agent/internal/runtime/fence.go`). A fenced `postgres:<app>` stops the Replica of
role `APP` of that App: the reconciler keeps it as a Replica whose state is `STOP`, so its container gets its stop
signal (PostgreSQL's fast shutdown) and at most G before `SIGKILL`, and it does not start while the fence holds; its
WAL stream goes with it. A `volume:<handle>` in an answer's `moved` means the volume is being, or was, restored on
another Server while this one was away: every Replica that binds it stops the same way, and stays stopped until a
document gives the Server that volume again (`ownership`), which happens only when the restore ended before its swap
("Volumes"). The document of a Server whose volume is kept apart leaves out every Replica that binds it, whether or not
a member told the Server yet. After a reboot the workloads document on disk may
still hold such a Replica, so a Replica that binds any volume starts only once the Server **heard** in this boot
(`Lease.Heard`): a member answered a probe (whose `moved` names every workload moved away from it), or it applied the
workloads revision a renewal named; a Server without a takeover set has heard. A fence, an unfence or hearing wakes the
reconciler at once.

**The control plane's rule** (`src/server/runtime/server-loss.utils.ts`, `serverLossVerdict`): a lost Server's
workloads move only when its takeover set is non-empty, the three signals of ADR 0031 say it is lost, no gateway
restart or mass suspicion intervened, the outage clamp holds (every Server renewed since the worker started observing,
or a full L passed), the wait (T0 + 180 s for Cron jobs, T0 + 10 minutes for PostgreSQL, T0 never earlier than the
worker's observing start) passed on the database's clock and on the worker's monotonic clock since it first saw that
T0, and every member of the acknowledged and current sets is connected and renewed after that time, watching since
T0 + L − P − P/2 (75 s) or before, with no contact at or after then. A silent member, one that was not watching or
one contacted since then blocks the move: past its deadline (never after T0 + L) the lost Server ran only while a
member answered, within P/2, a probe it sent within the last P (ADR 0034, amendment 2026-12-08). A moved Cron job's
due times start after the latest of T0 and every member's last contact and watch start, and the move is called off
when the lost Server renewed since the verdict.

**Failure detection** (`src/worker/jobs/server-health.service.ts`, the rules in
`src/server/runtime/server-health.utils.ts`). Every 5 seconds the worker judges each runtime Compute's
active Servers on the database's clock: a Server without a session whose last heartbeat is 30 seconds old is suspect,
and lost at 45 (`ComputeNode.lostAt`). Nothing is declared lost within 60 seconds of the newest gateway's first
session or of the worker starting to observe (quiet time never counts from before it), while more than half of a
Compute turned suspect within 10 seconds of each other or for 60 seconds after, nor while another Server's lease
renewal reports a contact with it under 25 seconds old: the control plane alone lost it, and nothing moves. A lost
Server leaves `proxy.config`, `net.config` and the Compute's DNS at once, and its Replicas are replaced through
`drainService.replaceLost`: each stateless one starts on another Server through `place()` and the original is
stopped (`STOP`, phase `LOST`); a volume App's and a database's stay, as do those of an App mid-rollout, which its
rollout places again. A lost Server is back once it holds a session or heartbeated since, applied the workloads
document it is sent now (which no longer holds the replaced Replicas, so its Agent stops them) and asked for no
snapshot; only then do its Replicas count again. Once all three signals of ADR 0031 hold (no session, no WireGuard
handshake with a peer in 4 minutes, and the outside probe, TCP 80 and 443 at the address Cloudflare saw, reaching
nothing; an address a connected Server shares, as behind one router, is not asked), the Alert `STUCK_ON_LOST_SERVER` opens for each App that keeps its data there and for each Cron job or
database whose move `serverLossVerdict` blocks; it resolves when the Server is back, and does not open in the first 10
minutes of a restart a system update makes. Once the verdict says "move", the
lost Server's Cron jobs go to members of its takeover set (`cronJobPlacementService.takeOverFromLost`), and so do its
Continuous PostgreSQL databases (`volumeRelocationService.relocateLost`, "Volumes", "After a Server loss"). A Server that
still owns a fenceable workload cannot be forgotten: deleting its row would drop the ownership and place the work
again at once, while the Server may still run it.

### Tasks

`agent/internal/runtime/tasks.go` runs one-shot containers (ADR 0034, "The Agent runs containers"): an App's
pre-deploy step, the commands someone runs, the backup runner's Backups, Test restores and restores, and a PostgreSQL
database's major upgrade, each a task the control plane sends as `task.run` (capability `tasks`, which the Agent names
with `workloads`). A task binds Volumes, or a snapshot of one read-only, as a Replica does (capability
`volume.snapshots`): a Volume Backup and a Volume restore bind theirs, and a PostgreSQL upgrade binds the
clone of the database's Volume. A task's spec may mount images as a Replica's does: the upgrade mounts the old major's
base image for its binaries and each enabled extension built for each major under `/opt/fastploy/extensions`.

**The item.** `task.run`'s payload (`work.task.run.json`) is the task's ID (`t` and 12 hex digits from the control plane;
it names the container, its log and its variables' tmpfs, as a Replica's ID does), its App, Environment and priority
(`PRODUCTION` or `PREVIEW`), a Replica's runtime spec without checks, `timeoutSeconds` (1 to 86,400), `cronJob`,
the Cron job a **Run now** runs, or null, `sidecars` (below; empty for most tasks), and `role`, its container's identity
in the Traffic rules: `TASK`, or `BACKUP` for the backup runner's backups, Test restores and restores, which reach
their storage on the internet and their database whatever the database's own rules ("Isolation"). The Agent refuses a task it cannot run as written, as it refuses a Replica,
one whose ID a running task has, and one of a Cron job that has a run going on or that its lease does not allow. Its executor
hands the item over (`RUNNING`, "Where work comes from"): a task runs beside the Agent's other work, never in its
queue. The task's sealed bundle is downloaded when the Server lacks it (a Deployment's pre-deploy step runs before any
of its Replicas), and kept from pruning while the task runs; the image is pulled with the bundle's credential; the
container is made as a Replica's is, with the labels `fastploy.com/task`, `app`, `environment`, `role` (`TASK`, so the
runtime admits its address with the task's role in the Traffic rules, "Isolation and Traffic rules"), `work` (the item)
and `deadline`, and without `fastploy.com/replica`, so the reconciler never takes it for a Replica's; its bundle is
opened into tmpfs and it starts through `fastploy-init`, as a Replica's container does. Once it is on the container
network, before its process runs, the Agent sends a `RUNNING` result whose data (`result.task.run.json`) carries its
address (`work.Runner.Progress`), so the control plane puts it in `net.config`, and the resolver answers it with its
Environment's names. Its process waits until this Server applied a `net.config` with that address
(`netstack.Private.Admitted`): the other Servers get the same document, and drop the packets of a container they do not
know. That usually takes a second or two. After 15 seconds, as while the control plane is away, the process runs
anyway; on a Compute of one Server it never waits. The wait does not count toward the task's timeout, unless an Agent started since adopted the task; a cancel or a fence ends it
and the task, and an Agent that stops starts the process at once.

**The end.** The task runs until it exits, its timeout passes, or a `task.cancel` (payload: the task's ID) stops it:
the stop signal, then SIGKILL after its grace period. A task that exited before any of these stopped it keeps its own end. `task.cancel` answers `SUCCEEDED` at once, also for a task that
ended or that the Server does not know. The container and its tmpfs go; its log stays. The final result is
`SUCCEEDED` for an exit code of 0, and `FAILED` otherwise, with the reason as the error ("The command exited with code
1.", "The kernel killed the task for memory (exit code 137).", "The task ran past its 30 minutes and was stopped.",
"The task was cancelled.", or why it never ran, such as an image that could not be pulled); `output` is the end of its
log (16 KiB), and the data its address, exit code (null when it never ran), whether the kernel killed it for memory,
whether it timed out, whether it was cancelled and whether its Server stopped it because the lease fenced its Cron
job (`fenced`, "Cron jobs"), and whether its Server cannot say how it ended (`lost`, below). The whole log is read through `tasks/{id}/logs` ("Streams").

**Once.** A task that may have started never starts again by itself. The journal records that it starts (`launched`)
before its process does, and how it ended (`ended`) before its container and files go; the result is sent once they are
gone. So an Agent that dies at any step, or a Server that restarts, finds either a task that never started, which starts
then unless its item's deadline passed, or one to finish.

**Across restarts.** A task's container outlives the Agent, as a Replica's does: a running `task.run` is held, not
failed, when the Agent starts (`work.Config.Held`), and the Agent adopts it by its labels: a running container is
watched to its deadline, and a stopped one finishes the item with its exit. A task that was started and has no process
any more, as after a restart of the Server, fails with `lost`: its exit is unknown, so is how much of its work it did, and
only the control plane, which knows the task, may start another. A pre-deploy step fails its deploy and the old version
keeps serving, a command or **Run now** shows as failed, a Backup starts its next attempt while its schedule allows one, a
Test restore and a Volume restore fail and change nothing, a restore that may have emptied its database puts the saved
copy back, and a PostgreSQL upgrade fails and keeps the old major. While containerd is away nothing is concluded: the Agent asks again until it answers. Every 10 minutes it
removes containers of tasks that ended. Beside each task's log, `task.json` (its App, Environment and end, no secret) lets an
Agent started since serve the log; logs of tasks that ended more than a day ago are deleted every 10 minutes.

**Sidecars.** A task may run up to four `sidecars` beside it (capability `tasks.sidecars`), each a name (lowercase
letters, digits and dashes, unique within the task; its container is `<task>-<name>`) and a runtime spec of its own
with its own sealed bundle, image mounts and Volumes (capability `tasks.sidecarVolumes`), but no check, snapshot or
stop command. The task and its sidecar may bind the same Volume, which stays mounted until neither does. A sidecar
shares the task's network namespace (`JoinNetwork /proc/<pid>/ns/net`, labels `fastploy.com/sidecar` and `network: joined`), so the task reaches
it on 127.0.0.1 and it has no address of its own; it starts once the task's container started, and goes when the task
ends, as does a task whose sidecar cannot start, which fails saying why. A Test restore runs this way: the backup
runner, with a throwaway copy of the database as its sidecar, which writes a throwaway Volume the runner binds
read-only to see it fill up. A task's own files, such as the runner's
spec at `/run/fastploy/spec.json`, are files of its sealed bundle, opened into tmpfs as a Replica's are.

Proven by `tasks_once_test.go` (T0: a crash of the Agent or the Server at every step of a task), `tasks_test.go` (T0: the hand-over, exits, the timeout, cancels, refusals, adoption, pruning, sidecars, a
task's own volume and image mounts, and the log stream) and `tasks_integration_test.go` (T1: a real task's exit code, output and timeout, and a sidecar the
task reaches on loopback).

### Cron jobs

`agent/internal/runtime/cron.go` fires the Cron jobs the Server owns (ADR 0034, "Scheduled jobs"), each a task of its
own, so the control plane is needed neither to fire one nor to watch it.

**The document.** `workloads.desired` carries `cronJobs` (`work.workloads.desired.json`): each job's ID, App,
Environment, priority, schedule (five cron fields on UTC, `schedule.go`, as `cron-schedule.utils.ts` accepts them),
command, a task spec of the App's current Deployment (the command as `["sh", "-c", command]`), `timeoutSeconds` and
`since`, the time from which its due times are this Server's. A job is listed only while its workload `cron:<id>` is
in `ownership`; a stopped App's or a suspended job's ownership stays while the job leaves `cronJobs`.

**Firing.** Each second the Agent takes the next due time of each job after the last it handled (or after `since`,
when later) and, once it is due: skips it when the job's previous run still goes on, when it is more than 5 minutes
late (consecutive late due times are one record with `skipped` counting them), or when `Lease.MayFire` refuses
("Server leases"); otherwise starts it as a local task whose ID is a new run ID, labelled `fastploy.com/cron-job`.
When `Lease.Allowed` turns false for a job with a run going on, the Agent stops that run with the stop signal and
SIGKILL after min(the spec's grace, G); the run ends `FAILED` with `fenced`. The due times, the runs not yet recorded
and the running tasks are kept in `/var/lib/fastploy/agent/cron/cron.json`, so a restart neither fires a due time again
nor loses a run: a run is saved there before it starts, and does not start when it cannot be; one whose process is gone
after a restart ends `FAILED` with `lost`, and is never started again.

**Reporting.** A heartbeat carries `cronRuns` (`report.runtime.heartbeat.json`), empty in the other kinds: up to 200
runs the control plane has not recorded, each its ID, job, App, the epoch it fired under, command, `dueAt`, state
(`RUNNING`, `SUCCEEDED`, `FAILED` or `SKIPPED`), `skipped`, its start, its container's `address` once it started, its
end, `timeoutSeconds`, exit code, whether the kernel killed it for memory, timed out, was cancelled, was fenced or was lost, and the error (why it failed or was
skipped). An Agent without `cancelled` in its reports is still read. The control plane records them by ID in the
heartbeat's transaction, those of Apps on the Server's Compute, and changes a recorded run only for the Server that
started it; once the heartbeat is answered, the Agent forgets the
ended ones and keeps running ones marked recorded until they end. A run's output is read from `tasks/{id}/logs`.

**Its address.** A run's container is admitted on its own Server before its process starts, but another Server drops
its connections until `net.config` names its address ("Isolation and Traffic rules"). So the Agent sends a heartbeat
as soon as a run's container has its address (or a restarted Agent adopted it) and again once it ended, and a heartbeat
that was not taken goes again with the retry. The run's process waits for that document, as every task's does ("The
item"). The control plane keeps the address on the run (`AppJobRun.address`, only an
address of the Server's container subnet) while it runs, lists it in `net.config` as a task of its App, and publishes
the document when a run's address arrives or its run ends, also a run it ends as lost. An Agent without
`address` in its runs reaches only its own Server's containers from them.

**Cancels.** A run is a task whose ID is the run's, so `task.cancel` with that ID stops it like any other task, also one an
Agent adopted after a restart. It ends `FAILED` with `cancelled`, and the job's next due time fires as usual.

**Moves.** The control plane moves a job only after its old Server applied a document without it, or by the lease
rule when that Server is lost; the new owner's epoch is raised and its `since` set ("Server leases"). An Agent given
a document without a job it has a run of stops that run (as fenced, within G) before it acknowledges the document,
so the acknowledgement also says no run of it goes on there.

Proven by `cron_test.go` (T0 with a fake clock: firing on time, overlap and Run now, skipping late runs, `since`, the
round trip, a one-Server Compute without the control plane, fencing within G, cancels, restarts and lost runs, paused
jobs).

### Builds

`agent/internal/runtime/builds.go` builds Apps' images on the Server (ADR 0034), each build a `build.run`
item from the Compute's build queue (`src/server/builds/build-queue.service.ts`, "How a build runs" in
[Builds and deployments](builds-and-deployments.md)), capability `builds.scoped`. The queue also requires the capability of
the Server that runs the Compute's registry, whose proxy checks the build's credential.

**The item.** `build.run`'s payload (`work.build.run.json`) is the build's ID (`b` and 12 hex digits; it names the
build's containers, its log and its workspace, and is the image's tag), its App and Environment, the Git URL, branch and
full commit to clone, the clone's image (`alpine/git`) and BuildKit's (`moby/buildkit:*-rootless`), both by digest, the
script BuildKit runs and the one that prepares an automatic build, null for a Dockerfile (`script` and `prepare`, at
most 256 KiB each, `src/server/builds/build-script.utils.ts`), the Compute's registry
(`address:port` on wg0), the build's resources (CPU limit and reservation, memory limit; null for none), its timeout
(1 second to 4 hours: what the four-hour limit leaves after the build's wait in the queue) and `sealed`: the build's
secrets sealed to the Server's key (`build-secrets.json`): the build variables, the Git credential (a user and token, or
a deploy key and the known hosts), and a registry credential for this build alone ("The registry") that ends 15 minutes
after the build must have. The Agent refuses a build it cannot run as written, and one whose ID a running build has. Its
executor hands the item over (`RUNNING`, "Where work comes from"): a build runs beside the Agent's other work.

**The build.** The Agent opens the secrets, makes the workspace (`/var/lib/fastploy/builds/<id>`, owned by uid 1000),
and writes the variables, the Git credential and BuildKit's registry login to the build's tmpfs. It then sends a
`RUNNING` result with empty data (`work.Runner.Progress`), and the control plane follows the build's log from then on.
Up to three containers run in turn, each labelled `fastploy.com/build` and with the role `BUILD`, so the Traffic rules give them
the `build_out` chain: DNS, the Compute's registry and the internet, nothing private ("Isolation and Traffic rules"):

- The clone, as uid 1000, with the Git credential mounted read-only from tmpfs: a shallow clone of the branch, then the
  commit itself when the branch moved on, checked out detached, `.git` removed so every build of the commit has the same
  context. The URL, branch and commit reach it as environment variables, never script text; a token through
  `GIT_ASKPASS`, a deploy key with `StrictHostKeyChecking=yes` against the known hosts given.
- The preparation, when the item has a `prepare` script: Railpack reads the repository's files and writes its plan beside
  them, as uid 1000 in a container confined as any Replica's, with the variables and without the registry login. What it
  leaves at `/workspace/metadata.json` is removed.
- BuildKit, rootless, with the workspace, the variables read-only at `/build-variables`, its registry login, and a
  `buildkitd.toml` that allows Docker's and Railpack's frontends only. It runs `sh -c` with the script, which starts
  `buildkitd`, builds, pushes the image and the App's layer cache, and writes `/workspace/metadata.json`. BuildKit gives
  each step a process namespace with its own `/proc`, which the kernel allows only where nothing of the container's own
  `/proc` is hidden, so this container alone has no masked or read-only paths. Rootless BuildKit needs user namespaces: its container
  runs with seccomp unconfined and may gain privileges (for `newuidmap`), and `XDG_RUNTIME_DIR` is `/tmp/run`, which
  its user may write. Its runc needs the cgroup v2 hierarchy on `/sys/fs/cgroup`, which every
  container has, to run a `RUN` step. Where AppArmor restricts unprivileged user namespaces
  (`kernel.apparmor_restrict_unprivileged_userns=1`, Ubuntu's default), the Agent first loads the profile
  `fastploy-buildkit`, unconfined but allowed `userns`, with `apparmor_parser`, and runs the container under it. It
  never sees the Git credential.

**The end.** The build runs until BuildKit exits, its timeout passes, or a `build.cancel` (payload: the build's ID) stops
it: SIGTERM, then SIGKILL after 10 seconds. `build.cancel` answers `SUCCEEDED` at once, also for a build that ended or
that the Server does not know. The final result is `SUCCEEDED` with the image's digest from the metadata file, or
`FAILED` with the reason as the error ("The clone exited with code 128.", "The build ran out of memory (exit code
137).", "The build ran past its 2 hours and was stopped.", "The build was cancelled.", or why it never ran); its data
(`result.build.run.json`) is the digest, the step that ended it (`clone` or `build`, the preparation included), that step's exit code and whether
the kernel killed it for memory, it timed out or it was cancelled. The result carries no output: the log may hold
values the control plane masks when it copies it. Before it reports a build, the Agent ends its registry credential with
`DELETE http://<registry>/v1/build-credential`, signed in with it. The workspace, the tmpfs and the containers go; the log stays, read
through `builds/{id}/logs` ("Streams"), with `build.json` beside it (the App, Environment and end, no secret), and is
deleted a day after its last write.

**Across restarts.** A build does not outlive the Agent: its item fails as interrupted, the next Agent removes the
containers, tmpfs and workspace it left (`Builds.Resume`), and the control plane's queue hands the build out again, three
attempts in all.

Proven by `builds_test.go` (T0: the payload checks, the containers each step makes and the secrets each gets, cancels, timeouts,
the digest and the clean-up) and `builds_integration_test.go` (T1: a real rootless BuildKit under containerd clones over
SSH from a local Git server, pushes to a local registry, logs no secret, removes its workspace, and its second build
reads the first's cache).

### The mesh

`agent/internal/mesh` runs the encrypted private network between a Compute's Servers: kernel WireGuard on `wg0`, UDP
51820, MTU 1,280. It applies the mesh document (`mesh.config`), which names this Server's address and container subnet,
each peer's path, endpoint and allowed networks, and on a hub the networks it forwards. The document is kept on disk,
so `fastploy-agent boot mesh` brings `wg0` up before the containers start while the control plane is unreachable. A
revision changes only the peers it changes, so the other sessions go on.

The control plane plans each pair's path (`src/server/compute/mesh-planner.service.ts`), the first that fits: `LAN` when
both share a private network, proven by a trial; `DIRECT` when the outside probe reaches either side; `HUB`, through
another Server of the Compute, when both are behind NAT; `RELAY` otherwise. It never drops a working path for one that
is not proven yet: a changed endpoint or path is a trial with `revertAfter`, which the Agent checks with a ping over
`wg0` and undoes on its own, naming it in the result's `reverted`.

**The outside probe.** The control plane announces nonces with `mesh.probe` and then sends them as UDP datagrams to the
Server's address. The firewall logs them, the Agent reads them there and names the nonces that arrived in its mesh report
(`POST /v1/reports/mesh`), beside each peer's last handshake. A Server whose nonces do not arrive counts as behind NAT.

### The container network

`agent/internal/netstack` (ADR 0034, "The network") gives every container its own address with no bridge and no CNI
binary. The control plane allocates each Server a `/23` of `10.42.0.0/16` at enrollment
(`src/server/compute/container-cidr.utils.ts`, `ComputeNode.containerSubnet`, the lowest free one, 128 per Compute),
and the mesh document carries it as `self.containerSubnet`. The mesh routes every peer's allowed network outside the
mesh's own `/24` into `wg0` (`proto static`), the other Servers' container subnets among them, and refuses a peer's
network that overlaps the Server's own subnet; the hub's `AllowedIPs` carry the subnets of the Servers it forwards for.
The mesh also hands the subnet and a hub's forwarding to the firewall ([Compute firewall](compute-firewall.md)).

The dummy link `fp0` holds the subnet's first address (`.1`, every container's gateway and resolver) and
its second (`.2`, the proxy's source). When containerd has created a task and before its process runs, the runtime
attaches the task's network namespace: a veth pair, `eth0` in the container and `fpc` with 12 hex digits of the SHA-256
of the Replica's ID on the host, both at MTU 1,280. The container gets its address as a `/32`, a route to `.1` on `eth0`
and its default route through it, with `.1` pinned to the host end's MAC address; the host routes the address to the
host end with `.1` as its source and pins the container's MAC address, so no ARP crosses the pair. Both MAC addresses
are fixed when the pair is made (locally administered, from the Replica's ID): udev replaces a new link's random
address, which would leave the container's pinned entry stale. The kernel's routes are the allocation: the addresses
routed to `fpc*` links are taken, a container's veth goes with its namespace, and a restarted Agent finds every address
its containers hold. Each run of a Replica asks for its previous address (the container label `fastploy.com/address`),
which it keeps while it is free; a host end its previous run left is deleted first. Every other container gets the next
free address after the one given last, and never one the applied network document still names while another is free: when
its container just ended, the document that drops it would cut off a new container there. A Server whose mesh document has no
subnet yet starts no container: the start fails with that reason and is retried with the backoff. The address is
reported as `address` in the containers stream and `report.runtime`, and the control plane keeps it as
`Replica.address`, which the proxy's targets read. A Replica told to stop keeps it until its container is gone, so its
private names and its Traffic rules hold while it finishes its work. A container whose Replica left the document as it
stops, such as a pooler that has drained, keeps its private names only.

Containers reach containers on other Servers over `wg0` with their own addresses, through the hub when the mesh plans
a pair that way; the firewall drops a container's packet from any address but its own and masquerades only what
leaves the Compute. Proven on the kernel by `agent/internal/netstack/netstack_integration_test.go` (T1: three
namespaces joined by `wg0`, one pair through the hub, a 1,280-byte packet unfragmented over a 1,340-byte underlay,
spoofed sources dropped, the internet seeing the Server's address, a container reaching itself through a virtual
address, Docker's bridges kept out) and on the test bed by `tools/drills/dr-network.sh`.

### Private addresses and names

`agent/internal/netstack` (ADR 0034, "The network") gives every App a stable private address and answers its names,
from the network document `net.config`, with the control plane away as with it.

**The document.** The control plane gives each App a private address in `10.43.0.0/16`, the lowest free one of its
Compute, the first time the Compute's document is made (`PrivateAddress`, `src/server/runtime/net-config.service.ts`),
and keeps it for the App's life. `net.config` (`work.net.config.json`, capability `net`) is the same for every Server of
the Compute (`network-plan.utils.ts`): each App's address, App, Environment, names and endpoints, ordered by address,
with its isolation ("Isolation and Traffic rules") and its public ports ("TCP and UDP ports"), its revision `sha256:` and the SHA-256 of the document. An App's names are `svc-<appId>`, its Stack aliases (a Stack
service's name) and then its own name, when it is a DNS label no alias of the Environment took; an alias another App of the Environment holds stays with the Stack member made first. Its endpoints
are the addresses of its Replicas that are ready and meant to run (`RUN`; a draining one takes no new connection). A
new Replica state from `report.runtime`, a deploy and a Stack change publish it; `fastploy_node_work` wakes only the
Servers whose applied revision differs. The Agent refuses a document with an address outside `10.43.0.0/16` or given
twice, an endpoint outside `10.42.0.0/16`, a name that is not a DNS label, or a name given twice in one Environment
(`FAILED`, and the control plane sends it again, as any document that failed); it keeps the one it accepts in
`/var/lib/fastploy/net/config.json` (0600, written to a temporary file, synced and renamed) and applies it again at
every start, so a reboot without the control plane keeps both the names and the addresses.

**Private addresses** are the Agent's own nftables table, `ip fastploy_vip`, apart from the firewall's `inet fastploy`
and loaded whole with `nft -f` (the table deleted and declared again in one transaction). A packet to a private
address, from a container (`prerouting`) or from a process on the Server (`output`), jumps through the `addresses`
verdict map to its address's chain, which picks an endpoint with `numgen random` and translates the destination to it,
keeping the port: every port of the App is reachable at its private address, on any Server of the Compute, over `wg0`
for another Server's endpoint. Connection tracking keeps the choice for the connection's life, so a new table leaves
established TCP connections where they are; for UDP, the Agent deletes the flows translated to an endpoint the document
dropped (`ti-mo/conntrack`), so a client that keeps its port reaches a live endpoint with its next datagram. A container that
may reach itself is marked `0x4000` when the endpoint is the sender (only this Server's endpoints can be), so the
firewall's `container_nat` gives the packet fp0's address and the reply comes back through the host. A private address
without endpoints, and any other address of the range, is refused at once (a TCP reset, otherwise ICMP) rather than
routed to the internet. The table is loaded again when the Server's subnet changes it, and uninstall deletes it. Every
10 seconds the Agent compares this table, `ip fastploy_policy` and `ip fastploy_ports` with what `nft` listed after it
loaded them, and loads them again when one is gone or changed, as after `nft flush ruleset`.

**The resolver** (`miekg/dns`) listens on the gateway, `.1:53`, over UDP and TCP, from the moment the mesh document
gives the Server a subnet (bound with `IP_FREEBIND`, so before fp0 holds the address). Each container's
`/etc/resolv.conf` is `/run/fastploy/net/resolv.conf`, bind mounted read-only: `nameserver` the gateway, `options
ndots:1 timeout:2 attempts:3`, no search domain. It answers only this Server's containers (sources in its subnet;
anything else is `REFUSED`). A single-label name is a private name: the resolver finds the asking container's
Environment from the running Replica that holds its address (waiting up to 2 seconds for a container whose start is
not recorded yet) and answers the name's private address in that Environment with a TTL of 5 seconds, no AAAA record,
and NXDOMAIN for a name the Environment does not have, so a preview never resolves production's names. Every other
name is forwarded to the host's resolvers (`/etc/resolv.conf`, systemd-resolved's stub on most Servers), the first that
answers, over UDP and again over TCP for a truncated answer; answers are cached for their lowest TTL up to 5 minutes,
names that do not exist for their SOA's negative TTL up to 30 seconds, at most 4,096 answers, and no resolver answering
is `SERVFAIL`. The variables Apps already use keep working: `${{web.HOST}}` is the App's Stack alias, else
`svc-<appId>`, and `db:5432` a Stack alias with the App's port, each a name of the same App's private address.

Proven on the kernel by `agent/internal/netstack/private_integration_test.go` (T1: a private address spread over
Replicas on three Servers, one behind the hub, from a container and from a process on the Server; an endpoint removed
keeping an established TCP connection and leaving no UDP black hole; the resolver answering each container with its
Environment) and on the test bed by `tools/drills/dr-network.sh`.

### Isolation and Traffic rules

`agent/internal/netstack/policy.go` holds ADR 0012's promise with ADR 0034's decision 4: nothing crosses Environments,
and each App's Traffic rules narrow what it admits and reaches within its own.

**The document.** `net.config`'s `isolation` (`network-plan.utils.ts`) carries every App's rules (`inbound` and
`outbound`, each `ALLOW_ALL`, `ENVIRONMENT_ONLY`, `INTERNET_ONLY` or `DENY_ALL`, from `App.inboundTraffic` and
`App.outboundTraffic`; `peers`, the App IDs of `networkPolicyPeerAppIds` in its own Environment, or null for the whole
Environment; its TCP and UDP ports; a public database's port for the proxy; and a pooled PostgreSQL's pooler), every
container of the Compute with its App, Environment and role (`APP` for a Replica, `TASK` for a task or a Cron job's
running run ("Cron jobs"), `POOLER`, `BACKUP` or `BUILD`), the Servers' gateways, and the registry builds push to. A
Replica's address counts from its report, one meant to run over a stopped one at the same address. Saving the rules, the peers, a TCP or UDP port, pooling or public access
publishes the document; the rules apply without a deploy. A PostgreSQL App with pooling on gets a second private
address, its pooler's (`PrivateAddress.role` `POOLER`), named `svc-pgb-<appId>`, which its pooled connection URLs use.
The Agent refuses a document whose IDs cannot name a set (letters, digits, `_` and `-`), with an unknown rule or role,
a port out of range, an App or a container given twice, or a container outside `10.42.0.0/16`.

**The table** is `ip fastploy_policy`, loaded with `ip fastploy_vip` and `ip fastploy_ports` in one `nft -f`
transaction. Identity sets per App
(`a_<app>` its Replicas, `t_<app>` its tasks, `p_<app>` its pooler) and per Environment (`e_<env>` every container
but builds, `c_<env>` its poolers and backups); two verdict maps from each container's address to its chains. A new
connection from a container jumps to its App's `out_<app>` on the Server it leaves (`forward` to another container,
`input` to the Server itself); a new connection to a container jumps to its App's `in_<app>` on the Server it reaches
(`forward` from a container, `output` from a process on the Server, the proxy). Both ends hold the rule, so a preview's
container is refused by its own Server and by production's. A chain returns to admit and drops otherwise; established
connections pass, a container reaching itself through its private address too (`0x4000`), and a container in no set
sends and receives nothing. Tasks reach what their App reaches and admit nothing, but the backup runner's are backups; a pooler admits on its ports what its
database admits and reaches the database's port only; a backup reaches the internet and its database; a build reaches
the resolver, the internet and the registry only. The internet is every IPv4 address but `0.0.0.0/8`, `10.0.0.0/8`,
`100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16` (the metadata address), `172.16.0.0/12`, `192.168.0.0/16`,
`224.0.0.0/4` and `240.0.0.0/4`; the proxy is a source outside `10.42.0.0/16` or a Server's gateway. What each rule
admits and reaches:

| Rule | Admits | Reaches (and the resolver on `.1:53`, but `DENY_ALL`) |
| --- | --- | --- |
| `ALLOW_ALL` | the proxy, the Environment | the internet, the Environment |
| `INTERNET_ONLY` | the proxy, the Environment's poolers and backups | the internet |
| `ENVIRONMENT_ONLY` | the Environment | the Environment |
| `DENY_ALL` | the Environment's poolers and backups | nothing |

With peers, the Environment is those Apps and their tasks as sources (and the poolers and backups are admitted too),
and those Apps and their poolers as destinations. TCP and UDP ports admit anyone; a public database's port, the proxy.

**Before the first packet.** The runtime gives a container's address its Replica's App and Environment
(`Private.Admit`) after attaching it and before its process starts, and loads the table at once, so a new Replica's
rules hold on its own Server before the next document; other Servers know it from the document its report brings. The
process waits for that document, a Replica's as a task's ("Tasks"), so an App that connects to its database as it starts
reaches it on any Server. A Replica that starts again at the address it had, after a crash or its Server's restart, does
not wait. One that is stopped while it waits never runs, and one whose Agent stops is made again by the next Agent.
Without any document the Agent loads no table. Uninstall deletes the table.

Proven by `policy_test.go` (T0: the matrix case for case, peers, ports, builds), `policy_integration_test.go` (T1: the
matrix with real packets on three Servers, one through the hub) and DR-17 in `tools/drills/dr-network.sh`.

### TCP and UDP ports

`agent/internal/netstack/ports.go` publishes App public ports (ADR 0034 decision 5) on every entrance.

**The document.** `net.config`'s `ports` (`network-plan.utils.ts`) lists each public port, sorted by number and protocol:
its public `port`, `protocol` (`TCP` or `UDP`), the App's private `address` in the same document, the App's `target`
port, and `keepClientAddress`. The target is among the App's TCP and UDP ports in `isolation`, which admit anyone. The
Agent refuses a document with a public port below 1024, above 65535 or one of Fastploy's own (22, 53, 80, 443, 5432,
6379, 6543, 27017, 51820), a number given twice for one protocol, an address the document lacks, or a target out of
range.

**The table** is `ip fastploy_ports`, loaded with `ip fastploy_vip` and `ip fastploy_policy` in one `nft -f`
transaction. A new connection to one of the Server's own addresses (`fib daddr type local`) on a public port jumps
through the `tcp_ports` or `udp_ports` verdict map to the port's chain, which picks an endpoint of the App's private
address with `numgen random` and translates the destination to it and the target port. A port that keeps the client's
address picks only this Server's endpoints, so the Replica sees the visitor and answers through this Server, and a
Server without one leaves the port out (closed there; the control plane lists only the Servers with a Replica). Any
other port picks any endpoint and marks the packet `0x8000`; leaving over `wg0` for another Server's Replica, it takes
this Server's gateway (`.1`) as its source, which every Server and a hub route back over `wg0`, so the reply is
translated back here. A port without an endpoint is left out. UDP flows translated to an endpoint the document
dropped, through a private address or a public port, are deleted (`ti-mo/conntrack`), so a visitor that keeps its port
reaches a live Replica with its next datagram. The firewall's lockdown and allowed addresses see the public number
(they run before the translation); a fenced Server drops every translated packet that arrived on neither `wg0` nor a
container's veth. Uninstall deletes the table.

Proven by `ports_test.go` (T0: the table on a Server with and without a Replica, refusals) and
`ports_integration_test.go` (T1: a TCP port on one Server reaching the only Replica on another through the hub, seen
from the gateway; a kept-address TCP and UDP port answering with the visitor's own address only where a Replica runs;
a UDP visitor moving to a live Replica at once).

### The proxy

`agent/internal/proxy` runs `fastploy-proxy` (`proxy/`, ADR 0034 "The proxy") on every Server.

**The unit.** Install step 10 writes `fastploy-proxy.service`: `Type=notify` with `NotifyAccess=all`, so a reload
(`ExecReload`, SIGHUP) re-executes the binary with every listener handed over and the new process names itself the
main one; HTTP on 80 (a redirect to HTTPS), HTTPS on 443, its control socket at `/run/fastploy-proxy/control.sock`, its
saved document at `/var/lib/fastploy-proxy/proxy.json`, and `/metrics` and `/stats` on `127.0.0.1:9180`. It keeps root
only for `CAP_NET_BIND_SERVICE` and writes only its state and runtime directories. The Agent names the `proxy`
capability once the unit is there.

**The binary** comes with the Server bundle: `bundle.apply` downloads `fastploy-proxy-linux-<architecture>` with the
bundle's other programs and keeps it in the bundle store. Every 5 seconds the Agent compares
`/usr/local/lib/fastploy/bin/fastploy-proxy` with the installed bundle's pin for its architecture; when they differ
and no proxy runs, as on a new Server, it checks the kept copy's SHA-256 and size, writes it and starts the proxy. A
running proxy keeps its binary until `proxy.upgrade` (`Proxy.Upgrade`), which the control plane sends to one drained
Server at a time in a Fastploy OS update ([Compute maintenance](compute-maintenance.md)): the item names the Server
bundle's version, which must be the one installed; the Agent keeps the running binary, writes the new one and reloads
the unit, and the item `SUCCEEDED` (`fastploy-proxy <version> took over every listener.`) once the process that
answers the control socket reports the pinned binary's SHA-256 in its status (`binarySHA256`, the SHA-256 of
`/proc/self/exe`). A proxy that does not within 30 seconds gets the previous binary back and is reloaded again, and
the item fails (`fastploy-proxy <version> did not take over: …, so the previous fastploy-proxy runs again`). An item
for a proxy that already runs the pin succeeds at once.

**The document.** `proxy.config` is a desired-state document per Server: Cloudflare's ranges (the only sources whose
forwarded headers the proxy believes), the certificates (each its PEM chain and its key sealed to the Server with
age), the default certificate (the Compute's wildcard), the Compute's blocking of visitors Cloudflare forwards, the
drain window, the HTTP routes (hostname, path prefix, whether Cloudflare proxies it, `stopped` when its App is
stopped, targets on any Server, health check, traffic protection) and the TCP routes of public databases: each with its `protocol`, `tls` (the
proxy terminates TLS for the hostname on a shared port, PostgreSQL's `SSLRequest` included, and passes the plain stream
on) or `mysql` (the gate on the database's own public port, which relays the greeting and lets through only a client
that asks for TLS, answering the others with error 3159), its targets and its allowed addresses, checked before
anything reaches a target. A stopped App's route answers every request with a 503 page that says the App is stopped
and its owner can start it again in Fastploy; a route with no healthy target answers one that asks to try again in a
moment. `stopped` is optional and sent only as `true`, only to an Agent whose hello names `proxy.stopped`: an Agent
released before it decodes routes strictly and would refuse the key, so its documents, and their revisions, stay as
they were. A new document ends the open connections of a route it removes or whose allowed addresses
no longer admit them. The Agent refuses a document the proxy could not serve (a duplicate or
missing certificate, a key it cannot open, a range that is not one), keeps the one it accepts at
`/var/lib/fastploy/proxy/desired.json` (0600, keys still sealed), opens each key into
`/run/fastploy-proxy/certs/<hash of its ID>.{crt,key}` (0600), and answers `SUCCEEDED` once the proxy applied it over
its control socket (`PUT /config`; the proxy loads the certificates, waits for new targets' health checks, saves the
document atomically and swaps it in). Every 5 seconds the Agent hands the kept document over again when the proxy
serves another revision, or when a certificate file is gone, as after a reboot clears `/run`: the proxy restores its
saved state at once, and serves a domain on 443 again once its certificate is back.

**The control plane** (`src/server/runtime/proxy-config.service.ts`, `proxy-plan.utils.ts`) builds each Server's
document from the Compute's verified App domains, the App's ready Replicas on every Server, its traffic
protection, its public databases (`publicDatabaseRoutes`: the database's Replicas, a pooled PostgreSQL's pooler on
6543, the allowed addresses with the Compute's own Apps and Servers), the Compute's blocking and Cloudflare's ranges. An App domain no issued certificate covers is left
out, so a domain is served on 443 only once its own certificate reached the Server. The revision is the SHA-256 of
the document with each certificate named by its chain's SHA-256, since a key sealed again differs each time; a
`SUCCEEDED` result records the revision and those SHA-256s on the Server (`proxyAppliedRevision`,
`proxyCertificates`).

**The traffic switch** (`src/server/runtime/endpoints.port.ts`). When a rollout takes a Replica out of
rotation (`DRAIN`), a new one is accepted, or a Replica stops, the worker wakes the Compute's Servers and waits until
every ACTIVE Server that takes `proxy.config` or `net.config` applied a revision of each made after the change, bounded
at 10 seconds; a Server marked OFFLINE is out of the Compute's DNS and is not waited for. Only then does a drained
Replica's drain time (5 seconds) start, and it stops once that passed: no entrance sends it a new request by then, and
the proxy keeps its WebSockets until the drain window ends. An entrance that did not apply in time, which the
Deployment's log names, keeps routing to the old Replica until it does; once that Replica stops, the proxy's passive
check takes the target out on the first refused connection and sends an idempotent request without a body (GET, HEAD,
OPTIONS) once more to another target.

**Certificates** (`src/server/domains/certificate.service.ts`; ADR 0034, decision 3) are ordered by the worker every 5
minutes from Let's Encrypt (`FP_ACME_DIRECTORY_URL` for another directory) with `acme-client`: the Compute's wildcard
`*.<compute domain>`, each verified Domain's `d` and `*.d`, and each hostname deeper than its Domain's wildcard, each
answered at the Compute's or the Domain's acme-dns delegation. Before answering, the worker waits for
`_acme-challenge.<name>` to reach the delegation through its CNAME chain, asked of each name's own nameservers, then
for the value to reach every authoritative nameserver of the platform zone. The key is kept encrypted, renewal starts
30 days before expiry, and a failure is tried again after 5 minutes, doubling to 6 hours; an issued certificate keeps
serving meanwhile. A new certificate wakes the Compute's Servers for their new document.

**Statistics.** `GET agent:80/v1/proxy/stats`, through the gateway like the runtime's streams, answers the proxy's
`/stats` (`proxy.stats.json`): the proxy's start, the latency buckets' bounds in seconds and, per App, the request
rate, latency percentiles, open requests and refusals over the last minute, and the totals since the start that the
usage sampler reads (ADR 0027): requests, responses by class (`2xx` to `5xx`), seconds spent answering, the count of
each latency bucket (the last above every bound) and the requests refused by rate limits or blocked by Traffic
protection. A request the proxy answered itself (a refusal, the redirect to HTTPS) and a WebSocket upgrade are not
the App's requests; refusals count only as refusals.

### The volume filesystem

`agent/internal/volumes` (ADR 0031, ADR 0034 "Data") is install step 6: one XFS filesystem, `mkfs.xfs -K -m
crc=1,reflink=1 -L fastploy-vol` (`-K`: no discard, which would punch holes in a loop file), mounted at
`/var/lib/fastploy/volumes` with `noatime,inode64,nodev,nosuid`, its root mode 0711, which holds every volume's image.
The bare mount point is made immutable before the first mount, so nothing writes into it while the filesystem is not
mounted. The installer calls it as step 6 with the install's choice: `volumes.Installed` is the check,
`volumes.Install` the apply and repair, `volumes.Uninstall` the uninstall.

**Where it lives.** On a named device (`--volume-device`, a link directly in `/dev/disk/by-id/`, so no `..` leaves
it) or on the loop file `/var/lib/fastploy/volumes.img`, created at the root's free space less the
reserve, rounded down to a GiB (as `volumes.img.new`, synced and renamed, so an interrupted allocation is never
adopted; a make that fails removes the file it created). The reserve `R` is 10% of the root, between 10 and
50 GiB, or twice that with the Builds role, and under 20 GiB left loop mode is refused with the figures, for example
`root 37.3 GiB, 29.8 GiB free, reserve 10.0 GiB, loop file 19.0 GiB, 1.0 GiB short of the 20 GiB loop mode needs`. The
reserve is what the root keeps beside the loop file for the system, container logs, BuildKit's cache with the Builds
role, and containerd's image store (`/var/lib/fastploy/containerd`), which grows with every pull; the Agent's image
collection follows it, and Volumes never grow into it.

**The keeper.** The loop file takes of the root only what the volume filesystem uses, and a write inside it still never
finds the root full, which XFS would see as an I/O error. The Agent's keeper (`volumes.Keeper`, a pass every second)
holds the blocks nothing uses in one file of the volume filesystem, `held`, allocated there and never written, and
punches those blocks, and no others, out of the loop file: every block a Volume could be given is allocated on the root
first. It keeps between 2 and 8 GiB of such blocks free (a thirty-second of the filesystem) and up to twice that after a
release, more while Volumes fill fast, takes them from `held` before they run out, and gives them back above three times
the mark. It releases into the root's reserve only half way. When everything held is released and the root still has
room, it makes the loop file larger under the mounted filesystem (`fallocate`, `losetup --set-capacity`, `xfs_growfs`),
up to the root's size less the reserve, so a larger disk is used without anyone asking; a named device's filesystem grows
to its device the same way. Holes are made only after `held`'s allocation is on disk, and a release fills the hole before
`held` lets go of it, so a crash at any point leaves a block allocated twice at most, never one missing; the first pass
after a start and one an hour compare the two and settle the rest. What the Agent reports as the filesystem's size and
free space (`volumes.Space`) is what Volumes may fill: `held` and the room the root could still give count as free.

**Attaching.** `losetup --nooverlap --direct-io=on --sector-size 4096`; losetup falls back to buffered I/O without
saying so, so step 6 and boot read `/sys/block/loopN/loop/dio` and `queue/logical_block_size` after attaching and
refuse, detaching it, a loop device without direct I/O or 4,096-byte sectors. They also set its
`queue/discard_max_bytes` to 0, so a trim never punches holes in the loop file: the keeper alone does. The loop device is found by `losetup --associated`, which matches the file's device and
inode, never another container's file at the same path; where two loop devices back the file, the mounted one is used.

**Never formatted twice.** `/etc/fastploy/volumes.json` records the device, the Builds role and a phase: `making`
before anything is written to the target, `made` once it is mounted, `kept` after an uninstall without
`--erase-data`. Step 6 formats only a target with no signature at all (`wipefs --json`) and only while there is no
record or it says `making`: a target that holds the filesystem (XFS labelled `fastploy-vol`) is kept with its data;
one that holds anything else is refused, or, a named device with `--wipe-volume-device` while it may be formatted,
erased with `wipefs --all`; a made or kept target that lost it, or a loop file that is gone, is refused rather than
made again empty under its volumes, and moving it to another device needs an uninstall with `--erase-data`, which
erases the target the record names and says what it erased (or that nothing was). A kept loop file installed again
with the Builds role newly chosen is refused while the root has less free than that role's reserve.

**A damaged record** is put together again from the install's choices (`/var/lib/fastploy/agent/install.json`), or from
the loop file where those cannot be read either, and counts as `made`: nothing is formatted, and a target that does not
hold the filesystem is refused. The boot writes the record again once the filesystem is mounted. Repair reads its
choices from the record in turn when `install.json` is the damaged one, and writes them again. With both damaged and no
loop file, nothing on the Server names the device: repair asks to run the install's command again with
`--volume-device`, which keeps the volumes.

**At boot.** `fastploy-volumes.service` (oneshot, `fastploy-agent boot volumes`, `Before=fastploy-agent.service
fastploy-containerd.service`, which require nothing of it, so a storage fault stops only volume Apps and the hello
reports it) waits up to 90 seconds for a named device's link, attaches it, turns its discards off and mounts the filesystem. It never formats anything. Step 6 writes this unit and
nothing else outside its record; uninstall removes it, unmounts the filesystem and detaches its loop device, and erases
it only with `--erase-data`. A boot that could not mount it tries again every 10 seconds, as `fastploy-mesh.service` does
for `wg0`. The Agent waits on the kernel's mount table (`poll` on `/proc/self/mountinfo`, `Images.Watch`): as soon as
the filesystem is mounted, every Replica with a Volume whose start failed is started at once, whatever its wait had
grown to, and a storage report follows. It also reads the table every 5 seconds, since some kernels raise no event for
some of the mounts made outside the Agent's own mount namespace.

**fsync.** Each fdatasync inside a volume crosses both loop layers: spike S3 measured its p99 at 4 to 10 times the
root's on the test bed's virtual disks, whatever the loop settings, so on such a disk a Server that holds databases'
primaries is better given a named device.

**The hello's `volumeFs`** is null before step 6 and after an uninstall that kept it, then the kind, size, free space
and reflink, with `error` when the filesystem is not mounted as it must be (`fastploy-volumes.service failed: <the last
line boot volumes wrote>` when the unit did not mount it), or when the root does not wholly hold the loop file.

### Volumes

`agent/internal/volumes` (`images.go`) and `agent/internal/volumes/image` keep each volume as an image on the volume
filesystem (ADR 0034, "Data"): `v/<volume>.img`, a sparse file with its own XFS (`mkfs.xfs -K -m reflink=1 -s
size=4096`), and its record `meta/v/<volume>.json`. A volume's name is its handle: 1 to 128 letters, digits, dots,
dashes and underscores, starting with neither a dot nor a dash. The image store opens once the volume filesystem is
mounted as it must be; before install step 6, or when boot could not mount it, every operation fails with the reason.

**The kinds** (capability `volume.images`), each run in the session's Agent:

- `volume.create` makes the image: its extent size hint set while it is empty (the payload's, else the Agent's
  default), then its length, rounded up to a MiB and to XFS's 300 MiB minimum, then its XFS, whose root the payload's
  owner owns through a proto file (`mkfs.xfs -p`), so nothing mounts it to change the owner. The sizes of every volume
  and quarantined image never pass the filesystem's (no overcommit). Asked again with the same size, it answers the
  volume it made; with another, it fails.
- `volume.resize` grows the image (`truncate`), never shrinks it; when the volume is attached, its loop device
  (`losetup --set-capacity`), and when it is mounted, its XFS (`xfs_growfs`) while the containers keep writing. A
  volume not attached grows its XFS the next time it is staged.
- `volume.delete` removes the image and its record; a mounted volume is refused, a loop device a crash left attached
  without a mount is detached first, and a volume that does not exist is already deleted.
- `volume.quarantine` moves an image the control plane does not know, with its record, to `orphan/` and
  `meta/orphan/`, where it is kept and reported, never deleted: a control plane restored from an older backup cannot
  destroy newer data. A mounted one is refused; a name `orphan/` already holds gets the time as a suffix. A quarantined
  image still counts against the filesystem.
- `volume.return` moves a volume restored on another Server while this one was away to `returned/`, kept for download
  and never mounted ("After a Server loss" below).

**Growth** (capability `volume.growth`). `workloads.desired` lists `volumes`, the Server's that may grow by themselves,
each with its largest size (`AppVolume.maxSize`). The Agent grows them, not the control plane: an import fills a small
volume in seconds. Five times a second it reads how full each staged one is (`volumes.Growth`), and grows it as
`volume.resize` does, by half its size and at least a GiB, once under a fifth of it or 512 MiB is free or it fills so
fast that the rest would last under four seconds. Its speed is measured over a second, so a burst does not promise it
several times what it holds. Where the Server has less room than the step, it takes what is left; with none left, it is
tried again a minute later.
The storage report that follows each growth carries the new size, which the control plane keeps
(`volumeService.recordGrowth`) with an event on the App.

**Space given back.** An hourly pass trims (`FITRIM`) each staged volume whose image takes 512 MiB, or a quarter of what
the volume holds when that is more, beyond what its files use, so what a database deleted returns to the volume
filesystem and, through the keeper, to the root.

**Snapshots** (capability `volume.snapshots`) are copies of a volume's image kept beside it,
`s/<snapshot>.img` with its record:

- `volume.snapshot` copies the image in one `FICLONE`: when the volume is mounted, a `syncfs` first writes its dirty
  data out while the containers keep writing, then a transient systemd service (`fastploy-frozen-<volume>`) whose stop
  thaws the filesystem is started, and a transient timer (`fastploy-thaw-<volume>`, `--on-active=15s`) that stops it
  if the Agent dies; the service also stops first thing when the Server shuts down (`Conflicts=` and
  `Before=shutdown.target`, `RequiresMountsFor=` the volume), so a shutdown within those 15 seconds does not hang on
  writers blocked by the freeze. Units of that name an earlier attempt left (an Agent killed between starting and
  stopping them) are stopped first, and the Agent stops every Volume's when it starts; stopping the service unfreezes
  the filesystem, which is harmless when it is not frozen. Then the filesystem is frozen (`FIFREEZE`), the copy made, and thawed (`FITHAW`), with an
  in-process watchdog thawing after 10 seconds and discarding the copy. The copy is fsynced and renamed into place
  after the thaw. Its result (`result.volume.snapshot.json`) holds the snapshot's size and the microseconds the
  volume's writes were blocked. A volume keeps at most 10, and none is taken while less than 20% of the volume
  filesystem is free. Asked again for the same name, it answers the snapshot it made.
- `volume.snapshotDelete` removes a snapshot; one a task still has staged is refused, one that does not exist is
  already deleted.
- `volume.clone` makes a new volume from a snapshot of this Server, as `volume.create` would, at least the snapshot's
  size: a restore's new image from a restore point or from the copy a restore saved first, or a database update's.
  With `replaces` (capability `volume.cloneReplaces`) it takes that volume's place, and only one of the two is written
  at a time: they count as the larger of the two until one is deleted, so an update or its Undo needs no second room. A
  volume shares its room with one clone, and a clone that shares it with none of its own. The clone shares the
  snapshot's blocks until it writes them, so it is refused when what the snapshot holds could not be written once more
  in the filesystem's free space, even where the room promised to the Volumes would allow it.

A task binds a snapshot read-only (`snapshot` on the task spec's volume): it is mounted `ro` at
`/run/fastploy/volumes/<snapshot>` and never changes. `GET /v1/runtime/volumes/{volume}/archive?path=` serves a
volume's files when no container binds it: the Agent takes a snapshot of its own (`<volume>.archive-<time>`), stages it
read-only, streams it as the container archive does, and deletes it after; an Agent restart deletes those a download
left behind.

**Unfinished images** (`agent/internal/volumes/image/leftovers.go`). An image is written as `<image>.tmp`, then renamed,
then recorded, and its file stays locked (`flock`) until the record is on disk. The kernel drops a killed process's
lock, so an unlocked temporary file, or an unlocked snapshot without a record, is what a killed Agent left: it is
removed when the Agent starts, before each storage report and before the room for a volume or a snapshot is judged. One
still locked belongs to another process, such as `fastploy-agent repair`: it stays and counts against the filesystem at
its full size, as does a volume or a returned copy whose record is still to be written.

**Copies between Servers** (`volumes.copy`, capability `volume.copy`; `copy.go`, `copy_images.go` and the package
`blocks`) send a volume's image from one Server to another over `wg0` for a move, block by block. The control plane
sends both sides at once, each with the same one-time token sealed to its Server, and answers each item's end. The
receiver listens on its `wg0` address at the copy port (9850, inbound `wg0` is trusted) and takes one connection from
the peer's address only whose first line is the token (compared in constant time) within 10 minutes; the sender dials
it until it takes the token. What follows is in rounds, through zstd:

- `live` sends the volume while its containers keep writing. The sender writes out what is still in memory (`syncfs`),
  takes a reflink snapshot of the image without freezing it, and sends every written block. Then it takes the next
  snapshot and sends only the blocks the two do not share, which their extents say (`FIEMAP`: a write to a shared block
  goes to a new one), until a round carries at most 64 MiB or hardly less than the one before, at most 12 rounds. After
  the second round both sides read their whole image and compare a SHA-256 of it. Its last snapshot
  (`<copy>.move-<round>`) stays on the sender. It needs 5% of the volume filesystem free, and gives up below 2%.
- `final` waits until nothing mounts the volume (1 minute), sends the blocks that differ from that snapshot, and deletes
  it. The receiver reads what it wrote back from its disk, mounts the volume once, read-only, and only then lets it be
  mounted: until then its record says `incoming` and everything that would mount it is refused. Then the record names the
  Volume (`appVolume`, capability `volume.copyAppVolume`), which the storage report repeats as `moved`.
- `whole` is one round of every written block, for a volume whose containers are stopped throughout.

The receiver writes each round out before it answers it. A frame outside the volume, a round whose SHA-256 differs, a
round that does not follow the one the image holds, and an image deleted meanwhile (its move was cancelled) end the
copy, on both sides with the reason. Both results (`result.volumes.copy.json`) name the same SHA-256 over the rounds,
their number, and the bytes of all and of the last; the control plane goes on only when both are the same. The item
answers `RUNNING` at once and its end later; a copy is bounded to 24 hours, and an Agent restart answers one under way
`FAILED`, "interrupted". A live copy that starts again starts from an empty image. `volume.snapshotDelete` with the
copy's name deletes the snapshots of a move that ended otherwise, and the Agent deletes those older than 26 hours.
During a copy the receiver sends a storage report every 5 seconds, which the dashboard's progress reads.

**Staging.** A container's volumes (`volumes` in its runtime spec: the volume, the path in the container, read-only or
not) are mounted once each at `/run/fastploy/volumes/<volume>`: the image attached to a loop device with `losetup
--direct-io=on --sector-size 4096` and its XFS mounted with `nouuid,noatime` (a clone has its source's UUID). The
Agent's sandbox (`PrivateTmp`) gives it a mount namespace of its own that receives the host's mounts but sends none
back, so `mount`, `umount` and `xfs_growfs` run in the host's (`nsenter --mount=/proc/1/ns/mnt`), where containerd sees
them. Each container binds its staging directory (`rbind`, `nosuid`, `nodev`; `ro` when read-only), and its label
`fastploy.com/volumes` names its volumes, so the users of each volume are counted by container and, after an Agent
restart, counted again from the labels before anything is mounted or removed: a volume is unmounted (and its loop
device detached) only when the last container that binds it is removed, and a staged volume no container binds is
unmounted then. An Agent restart unmounts nothing in use; a reboot leaves nothing mounted, and each container's restart
stages its volumes again. With the spec's user, a new volume's empty root still owned by root becomes the user's, as a
Pod's `fsGroup` does; one that holds files is left alone. Nothing copies the image's files into an empty volume: the
bind hides what the image has at that path. A Server whose Agent cannot open the volume filesystem fails every
container that binds a volume, with the reason.

**The storage report** (`POST /v1/reports/storage`, `report.storage.json`) is sent after each welcome, every 5
minutes, and soon after each volume operation, each time a volume is staged or unstaged and when a copy lets go of
its volume, whether it failed or not: the volume filesystem (loop file or device, the device, size, used and
free bytes, reflink, and a loop device's direct I/O), every image with its size, the bytes it takes, its snapshots and
whether it is mounted, every quarantined image with when, and `leftoverBytes`, the full size of the unfinished images
that cannot be removed yet ("Unfinished images" below); `error` instead when the filesystem is not mounted as it
must be. None is sent before install step 6.

The control plane sends the volume work through one source (`src/server/backups/volume-work.service.ts`): the
Volumes' images (`volume.service.ts`), their snapshots (`volume-snapshot.service.ts`, `VolumeSnapshot` rows: restore
points, a Volume Backup's source, the copy a restore saves first), the new images restores make
(`volume-restore.service.ts`), the throwaway images Volume Backups' Test restores write and then delete
(`volume-verification.service.ts`) and the copies of the Volumes moving between its Servers (`volume-move.service.ts`). It deletes a Server's oldest restore point while less than 10% of its volume filesystem
is free, one per storage report.

The control plane keeps the report on the Server and reconciles it with its Volumes (`src/server/runtime/volume.service.ts`):
each `AppVolume` names its image by `handle` and holds its Server, and a deleted Volume leaves a `VolumeDeletion` row
until `volume.delete` succeeds (a moved Volume's old image waits a day first, `notBefore`, unless the Server needs its
room). The Agent refuses to delete a mounted image, such as a deleted App's while its Replica still stops, so no
`volume.delete` goes out while the report lists the image mounted; one refused as in use anyway (`inUseAt`) goes again
as a new item once a report recorded since lists it unmounted, and each report that frees work sends it at once. An
image the report lists
that neither names, nor a restore, move, PostgreSQL upgrade or Test restore under way, gets `volume.quarantine` at once, and
the Server's quarantined images raise "Volume at risk". The room a Server still has for Volumes is the filesystem's
size less `leftoverBytes` and all of these images but those queued for deletion, so an image a restore replaced or a
move left never stands in the way of an Undo restore or another Volume. The Agent counts an image until it is deleted,
so while the room a Server has left is smaller than its queued deletions, it gets those deletions and no
`volume.create` or `volume.resize` until they succeeded.

Images are sparse, so that room says nothing of how full the filesystem is: restore points and other files take room
beside them. A restore and a Volume move therefore also need the bytes they write free beyond a tenth of the
filesystem (`sparesOn`), less what Test restores and other moves to the Server still write. A move writes what its
Volumes' images take on their Server. One that does not fit is refused, saying so, before any App stops, and so is a
PostgreSQL upgrade whose Server has no room for the snapshot it takes first or for its copy of the Volume.

**After a Server loss** (`src/server/runtime/volume-relocation.service.ts`). The control plane restores a
lost Server's Volumes on another Server only in two ways: by itself, for a Continuous PostgreSQL database (`postgres:`
owned by the lost Server) once `serverLossVerdict` says "move" at T0 + 10 minutes, restored to the usable end of its
archive, and only when the archive was confirmed to hold every commit less than 5 minutes before T0 (its stream's
signed `confirmed.json`, checked against the WAL before the first missing segment, or the newest Backup's start without
one; [Architecture](backup-platform/architecture.md)), however old its last commit is, waiting while the storage cannot
be read; and when someone confirms **Restore on another Server**, offered once
all three signals declared the Server lost (`ComputeNode.lossConfirmedAt`). Either way it records a
`ServerLossRecovery` and, for each Volume of the App's group (every Volume its Apps keep or attach), a `RestoreRun`
with `targetServerId`: `volume.create` makes the new image on the target and the backup runner's task, placed there,
writes the Volume Backup or the archive into it (a Volume whose newest source is a logical database Backup starts
empty, and the Backup is restored once the database runs; one without any Backup starts empty). When every image is
written, one transaction gives each Volume its new image and Server, moves `postgres:` to the target at a raised epoch
with `movedFrom` the lost Server, and starts a new WAL generation, so the old timeline is never written to again; the
Apps then deploy there. The old images are set apart at confirmation (`ReturnedVolume`): `net.config`'s `moved` names
each as `volume:<handle>` from the lost Server, so its peers answer it "moved" and it fences them, and the control
plane neither mounts nor deletes nor quarantines them. A recovery begins only while the lost Server has no session and
has not renewed since T0, checked in the transaction that sets the images apart, which holds the Server's lease row: a
renewal either comes first and calls the recovery off, or is answered with the images already apart.

Once the Server is back and the recovery has swapped, it is sent `volume.return` for each (capability `volume.images`):
the Agent moves the image to `returned/<volume>.img` with its record `meta/returned/<volume>.json` (its size, when it
was made and returned, and the SHA-256 of the image), refused while mounted (asked again 10 minutes later), and answers
`{found, sizeBytes, sha256}` (`result.volume.return.json`), `found` false when the Server holds neither the volume nor a
returned copy of it. The storage report lists the returned copies under `returned`, and they count against the
filesystem. `GET /v1/runtime/volumes/{volume}/returned` serves a returned copy's image, gzip-compressed, with its
SHA-256 in `X-Fastploy-Image-Sha256`; nothing mounts it. The control plane offers it for download for 7 days, then
sends `volume.delete`, which removes a returned copy when no live image has that name.

A recovery that failed before its swap changed nothing, so it gives the old images back (`giveBack`): one transaction,
holding the same lease row, deletes their `ReturnedVolume` rows and gives the lost Server each `volume:<handle>` in
`workload_ownership` at an epoch above the one its peers answered. The Server runs its Apps from them as soon as it is
back, or already is; until then the database may be tried elsewhere again, which takes the images away again at a higher
epoch. Work the recovery's target took before the failure only ever writes the replacement image, which no Volume names
and which is deleted. A control plane that stopped in between finishes on its next pass (every 10 seconds). Once a
recovery swapped, the old images are never given back, even when it fails later.

### Storage credentials

Each consumer of a Compute's object storage gets a credential that reaches only its own prefix, sealed to the Server
that uses it. Code: `src/server/compute/compute-credentials.service.ts`,
`compute-storage.service.ts`, `compute-storage.utils.ts` and `compute-storage-usage.service.ts`; the
`ComputeCredential` and `ComputeStorageUsage` models; `agent/internal/runtime/credentials.go`.

**Consumers.** The registry (`REGISTRY`, subject `registry`) writes `organizations/<org>/computes/<compute>/registry/`
of the Compute's image storage: the Organization's bucket its image storage setting names, else Fastploy's storage. Its
credential goes to the Server that runs the registry ("The registry"). Each Continuous PostgreSQL policy's WAL stream
(`WAL`, subject the policy) writes its policy's WAL prefix in the policy's Storage Connection, and its credential goes
to every Server a stream of the policy runs on: the database's, and, after the database moved, the Server whose stream
still uploads its spool until its handover passed. A credential is one consumer's on one Server. Placing or moving a
stream mints its credential at once, not at the next hourly rotation, which mints what that could not and drops the
credential of a stream that went.

**Scoping.** How a bucket limits a credential to a prefix (`StorageScoping`):

| Storage | Credential | Life |
| --- | --- | --- |
| Fastploy's storage and R2 | signed locally from the parent key, limited to the bucket, the prefix and the consumer's actions | 72 hours |
| Amazon S3 | `GetFederationToken` with a session policy | 36 hours |
| A connection that names a role (MinIO, an Amazon role) | `AssumeRole` with a session policy; the role must allow 12-hour sessions, which saving the connection checks | 12 hours |
| Any other S3 | the bucket's own key, which reaches the whole bucket; given only to the registry and to production databases (their WAL streams and Backup runs) | none |

Integrations says so on a connection whose key reaches the whole bucket (`scopingOf` in
`src/shared/utils/storage-scoping.utils.ts`).

Only the registry deletes, copies and lists multipart uploads; a WAL stream adds segments and deletes nothing.

**Renewal.** The worker's `compute-credentials` job (hourly) mints a credential again once a third of its life, at
most 12 hours, has passed, or when its Server, bucket, key or prefix changed; a saved Storage Connection renews at
once. The control plane keeps each minted key encrypted (`encryptedCredential`) and seals it to the Server's age key
only in the document, whose revision is a hash of the credentials without their keys, so sealing again sends nothing
new. While less than half the life of the credential a Server holds is left, which means it missed renewals, the
Alert "Storage credentials expiring" is open on the Compute.

**On the Server.** The Agent keeps the document in `/var/lib/fastploy/storage/credentials.json` (0600) with its keys
still sealed, refuses one whose keys it cannot open or whose credentials repeat a consumer and subject, and opens a key
when its consumer asks for it (`Credentials.Credential`). An expired credential is an error naming it: "The image
registry's storage credential expired at … and no new one has arrived: Fastploy's control plane has not reached this
Server since. It sends a new one once it does." `Credentials.Wait` blocks until a fresh one arrives, for the WAL
stream to keep its segments on the Server meanwhile.

**Metering.** The worker's `compute-storage-usage` job lists every consumer prefix of every runtime Compute daily
(04:29 UTC) into `ComputeStorageUsage`, kept 90 days. Integrations shows each Compute's images and WAL under the bucket
that keeps them; the public API's Storage Connection and `fastploy backups` show the same. On Fastploy Backups, WAL
counts toward the allowance; images do not.

### The registry

Each Compute has one image registry, run by the Agent of one of its Servers (ADR 0034 decision 12). Code:
`agent/internal/registry` (the container, the auth proxy, garbage collection),
`agent/internal/runtime/compute_registry.go` (pulls), `src/server/compute/compute-registry.service.ts`,
`compute-credentials.service.ts` (placement), `src/server/builds/registry.service.ts` and
`src/server/adapters/registry-api.adapter.ts` (the control plane's admin calls),
`src/server/utils/registry-credentials.utils.ts` (the credentials of ADR 0026).

**Where it runs.** The Server holding the Compute's `REGISTRY` storage credential runs it. The control plane keeps
that Server unless it is lost: no open session and a lease last renewed more than 90 seconds ago. Then the credential
goes to a connected Server whose Agent names the `registry` capability, a Server with the Build role first, else a
schedulable Apps Server; a Server without the capability never gets it. The worker's `compute-registry` job (every
minute) moves it. Each delivery writes the registry Server's mesh address with port 5000 to `Compute.registryHost`,
which the net config carries as the Compute's registry (`Isolation.Registry`).

**The container.** The `storage.credentials` document of the registry Server carries a `registry` block: the pinned
Distribution image, the Compute's registry key sealed to the Server, and when an operator last asked to redeploy it
(`redeployedAt`, the Platform console's "Restart image storage"); the document's revision covers all three. The Agent
runs `fastploy-registry` in Fastploy's containerd, on the host network, configured from the block in
`/run/fastploy/registry` (tmpfs): Distribution stores in the Compute's object storage under the `REGISTRY` prefix and
reads its key through `credential_process`, so no key is written to disk, and serves HTTP on a Unix socket only the
Agent reaches. A block that changes the configuration replaces the container; a document without the block stops it.

**The proxy.** The Agent listens on its wg0 address, port 5000, and checks every request before Distribution sees it:

| Username | Password | May |
| --- | --- | --- |
| `pull` | HMAC-SHA256 of the username under the registry key | read any repository |
| `build/<appId>/<build>/<attempt>/<fingerprint>/<expiry>` | the same | until the expiry or the build's end, in its App's repository: read, upload blobs, make the tag `<build>` once, and write the tags `buildcache` and `buildcache-<fingerprint>` |
| `admin` | the same | anything, through `agent:80` only |
| none, or any of the above | | read (`GET`, `HEAD`) the manifests and blobs of the shared repositories, `fastploy/…` |

A build's tag is made once: the proxy asks Distribution whether the tag exists before it passes the push on, takes one
push of a tag at a time, and answers `403` ("This build pushed another image already.") unless the manifest is the one
already there, so a push that lost its answer can be repeated. It reads a manifest into memory for that, at most 4 MiB
(`413` above). A build deletes nothing. The end of a build's credential ends that attempt's only: a build that runs
again, as after its Agent crashed, keeps its tag and gets the next attempt's. A layer whose push was cut is sent again by
BuildKit, with the credential the attempt already has.

The shared repositories hold Fastploy's own images, which every Server pulls without a credential and only the control
plane pushes: `fastploy/postgres` holds the release's PostgreSQL bases and extension images, copied from ghcr.io by
digest, each tagged `sha256-<hex>` so collection keeps it (`src/server/apps/postgres-image-mirror.service.ts`,
`src/server/builds/image-copy.utils.ts`). The worker's `postgres-images` job (every ten minutes) copies
a new release's set into every Compute's registry, and a deploy or an extension copies what it needs first. One copy
runs at a time for each Compute, beside its builds; a layer is sent again after a cut, and gives up only once no byte
moved for five minutes.

The control plane reaches it as admin through the gateway at
`/server/{serverId}/agent/v1/system/registry/v2/…`, which `agent:80` serves; the credential travels in
`X-Fastploy-Registry-Authorization`, since the gateway keeps `Authorization`. A Server that runs no registry answers
`503`.

**Pulls.** Images are named `registry.fastploy.internal/<appId>@sha256:…`, and the shared ones
`registry.fastploy.internal/fastploy/<name>:<tag>@sha256:…`. Each Deployment's sealed bundle carries the pull
credential for an App's builds, and every Agent's containerd resolves the name to the Compute's registry from the net
config, over wg0. A layer whose connection breaks, or that receives nothing for two minutes, goes on from the byte it
reached (`agent/internal/runtime/pull.go`); no pull has a limit on its time, and a task's `timeoutSeconds` starts once
its images are present.

**Freeing space.** The worker's `registry-cleanup` job (hourly, at :37) keeps each App's five newest images, its build
cache and every image a Replica runs, and the shared repositories whole, deletes the rest, and asks for a collection
(`Compute.registryCollectRequestedAt`). The `registry.gc` work item runs Distribution's garbage collection while no
build is on a Server of the Compute and no image is copied into its registry; the build queue hands out no build while
one is asked for, and queued builds wait for its end. The parts of a layer whose upload was cut are no object and stay
out of every listing, so the daily `compute-storage-usage` job ends the registry's uploads begun more than a day before
(`computeStorageUsageService`).

### Updates and the Server bundle

Code: `agent/internal/{release,update,bundle}`, `src/api/agent/v1/releases.ts`,
`src/server/compute/{server-agent-update,server-bundle}.service.ts`, `tools/{server-bundle,release-manifest}.mjs`,
`setup/server-bundle/`.

**The signed release.** `release.json` lists every binary and pins the Server bundle's `bundle.json` by its SHA-256;
the Release workflow signs it with `RELEASE_SIGNING_KEY` ([Release signing](release-workflow.md#release-signing)), so
one signature covers the Agent and the bundle. The Agent checks the signature with the keys it embeds
(`agent/internal/release`, the same list as every running Agent), and reads nothing of a release, its binary or its bundle
before it verifies. The control plane never holds the key.

**An update** (`update`, from the task a Fastploy OS update queues for one drained Server at a time,
[Compute maintenance](compute-maintenance.md)):

1. The Agent verifies the release, finds its binary (`fastploy-agent-linux-<arch>`) with exactly the item's version,
   SHA-256 and size, and refuses an Agent older than itself, all before it downloads anything: `FAILED`, ending
   `so this Server refused it`. The same version as its own is `SUCCEEDED` at once.
2. It downloads the binary, `GET /v1/releases/{version}/fastploy-agent-linux-<arch>` (three tries), checks its size
   and SHA-256, writes it as `/var/lib/fastploy/agent/fastploy-agent.next` and copies the live one to
   `fastploy-agent.previous`, deletes any `confirmed-<version>` an earlier update left, records the update (with the
   new binary's SHA-256) in `update.json`, and starts `fastploy-agent-update@<version>.service`. The item stays
   `RUNNING`: the Agent that runs after the swap finishes it, and the journal holds it across the restart.
3. The supervisor runs from the previous binary, apart from `fastploy-agent.service`: it copies the new binary beside
   `/usr/local/bin/fastploy-agent`, syncs it and renames it over the live one (`/var` may be another filesystem),
   restarts `fastploy-agent.service` alone (containerd, its shims and `fastploy-proxy` run under units of their own, so
   an Agent update restarts no container; ADR 0034), then waits 90 seconds for this update's `confirmed-<version>`.
4. The new Agent confirms when its session's welcome arrives, or, when none arrived within 20 seconds, with
   `POST /v1/installed` (every 10 seconds until one is accepted); a confirmation that fails is tried again every 10
   seconds. It writes `confirmed-<version>` and the item `SUCCEEDED` with `Agent <version> confirmed through the
   session.` or `…through HTTPS.`.
5. Without a confirmation in 90 seconds, once the new Agent crashed four times (systemd's `NRestarts`, about 25 seconds,
   before the control plane would declare the Server lost), or when it could not be started at all, the supervisor copies the
   previous binary back, records why and restarts it; that Agent reports `ROLLED_BACK` with the reason (`Agent <v> did
   not confirm within 90 seconds, so Agent <previous> was restored.`). The confirmation and this decision take one
   lock (`update.lock`), so a confirmation lands before the rollback, or after it and is refused: a confirmation is
   refused whenever the rollback was recorded or the live binary is not the new one.
6. Nothing strands an update. The supervisor may run again at any point: a run after the swap waits 90 seconds
   anew, and a run after the rollback starts the restored Agent again (`systemctl reset-failed`, then `restart`), since
   the run before it failed to. Its unit restarts it after a failure (at most 5 times in 15 minutes), the Agent that
   starts after a reboot or a power loss starts it for any update not rolled back, and
   `fastploy-agent-update-boot.service` (`ConditionPathExists=update.json`, enabled by install) starts it at boot even
   when the new Agent cannot start at all. The running Agent fails, every minute, an update still staged 5 minutes
   after staging, and a starting Agent forgets an update whose item its journal no longer holds.

The Agent names `update` only once `/etc/systemd/system/fastploy-agent-update@.service` exists. Install step 4 writes
both units (`update.Unit`, `update.BootUnit`) and enables the boot unit, so every Server installed with `install.sh`
takes updates. An update replaces only the binary, so the Agent that starts rewrites the firewall's, the mesh's and the
volume filesystem's units where they differ from its own (`install.KeepUnits`), for the next boot; containerd's unit
comes with the Server bundle.

**The Server bundle** (ADR 0034, decision 18; `bundle.json`, schema 1) pins what a Server runs: the Agent and the
runtime, `containerd`, `containerd-shim-runc-v2`, `runc`, `fastploy-proxy` and `fastploy-init`. Each is
`{version, binaries}`, the binaries by architecture (`amd64`, `arm64`) as the SHA-256 and size of the release file
`<name>-linux-<architecture>`. The bundle, the Agent, `fastploy-proxy` and `fastploy-init` take the Agent's version;
containerd and its shim take containerd's release tag, runc its own. `setup/server-bundle/bundle.base.json` is the
source. containerd, the shim and runc are upstream's builds: for each, it names the download (containerd's archive,
which also carries the shim, and runc's program) with `{architecture}` in its address and pins each architecture's
download by SHA-256. The release (`tools/release.mjs manifest`, in the image's build) downloads them, refuses a
download whose SHA-256 differs, takes the three programs out and keeps them beside the Agent's binaries in its
`artifacts`, where `bundle.json` pins them; the control plane copies and serves them, each checked against
`bundle.json`, and `bundle.json` against `release.json`. A component marked `"shipped": false` is pinned by version
with empty `binaries` until the release builds it; the Agent's and
`fastploy-proxy`'s binaries are always there. The Agent refuses a bundle with an unknown field, a component
missing, one without a version, or binaries other than exactly one per architecture with a SHA-256 and a size.

`bundle.apply` is a desired-state document per bundle: the Agent verifies the release, takes the bundle it pins,
downloads `bundle.json` from `GET /v1/releases/{version}/bundle.json` (or reads the one it installed, downloading it
again when the stored file changed), checks its bytes against the pin, and refuses an expired bundle (180 days from
its issue), one whose expiry it cannot check because the clock is not synchronized, and one issued before the bundle
it installed. One version may be issued again by a later release with a later expiry: the control plane tells bundles
by their SHA-256, records the one a Server installed (`ComputeNode.bundleSha256`), and sends it again for a bundle
issued again. A refusal changes nothing on the Server: the bundle it installed keeps running. The control plane sends
the bundle again 10 minutes after an item that failed (a clock not yet synchronized, a download that failed), and after
a hello that names another bundle than the one recorded, or none, which forgets the recorded SHA-256. Otherwise the
Agent downloads each runtime program the bundle pins for its own architecture
(`GET /v1/releases/{version}/<name>-linux-<architecture>`, at most its pinned size), refuses one whose size or SHA-256
differs, which changes nothing on the Server, and keeps the bundle in `/var/lib/fastploy/bundle/<version>/` (a version
only, never a path), `bundle.json` with each program beside it under its component's name, and names it in
`current.json` and in its next hello; a program kept for the same version that still matches its pin is not
downloaded again, and one that changed on disk is. Each install keeps the bundle installed before it, to go back to,
and deletes the other versions and what an install a crash cut short left. Install step 8 puts the kept programs in
place, and checks the same expiry (`bundle.Usable`) first, as repair, a role change and joining do.

A newer bundle reaches a running Server only in its step of a Fastploy OS update: the control plane sends
`bundle.apply` at once to a Server that installed none and for a bundle of the version it runs issued again, and a
newer version only while the Server's step updates its runtime ([Compute maintenance](compute-maintenance.md)).
Once installed, the Agent upgrades containerd, its shim, runc and `fastploy-init` in place when they changed
(containerd restarts and keeps every container and its shim), then runs the runtime check below. When the upgrade or
the check fails, the Agent restores the bundle it ran before (`current.json` names it again), puts its runtime back
and checks that, and the item fails with the reason: `the Server bundle <new> is installed, but its runtime is not:
<reason>, so the Server bundle <previous> was restored`, or, when going back failed too, what did not come back.

**The runtime check** (`agent/internal/runtime/check.go`) proves the runtime can start a database: containerd answers
within a minute, then a check container, `fastploy-runtime-check`, starts from an empty root filesystem with
`fastploy-init --check-privilege-drop` bound read-only, as root with the defaults every App gets (no `NET_RAW`,
`no_new_privs`, the default seccomp profile, 64 processes, 64 MiB), and must drop to user and group 65534 the way
`gosu` does in every database image's entrypoint (`setgroups`, `setgid`, `setuid`, then reading its IDs back) and exit
0 within a minute. It runs in the Agent after a bundle changed the runtime, and as the provisional kind `runtime.check`
when the control plane asks, after a System update restart ([Server security](server-security.md#system-updates)): a
failure fails the item with the reason (`the runtime check failed: a container could not drop to an unprivileged
user, as every database image does when it starts: …`). Agents name the `runtime.check` capability once Fastploy's
containerd is installed.

### Trust boundary

Server keys never leave their Server, and the control plane stores only their public halves, so a leak of
Fastploy's database discloses no key: sealed values are age ciphertext. An **active** control plane is still trusted:
it seals every secret a Server receives and names the sealing key each Server enrolled with, so a compromised one could
seal to a key of its own. A later option is to anchor each Server's keys to a key its owner holds, so that Servers
check one another's keys without trusting the control plane.

