# Compute maintenance

Fastploy OS updates reach every Server through the Fastploy OS update runs in **Platform console > Maintenance**. Fastploy OS is the Server bundle (ADR 0034, decision 18): the Agent and the runtime it runs, containerd with its runc shim, runc, `fastploy-proxy` and `fastploy-init`. Deploying a platform release whose bundle is newer than what a Server runs starts the update on its own, the canary Compute first. For how a release is built and deployed, see the [release workflow](release-workflow.md#release-fastploy-os-changes).

Code: `src/server/compute/maintenance.service.ts` (the runs), `maintenance.utils.ts` (the plan), the worker's `system-update-runner.service.ts` (every 30 seconds, after the System updates), and on the Server `agent/internal/{update,bundle,runtime,proxy}`.

## What an update installs

Each Server takes, one component at a time and in this order:

1. **Agent**: the release's Agent, when the Server's is older. The Agent goes first because it is the one that knows how to install the rest.
2. **Runtime**: the release's Server bundle, when the bundle the Server installed is an older version. The Agent installs it and upgrades containerd, its shim, runc and `fastploy-init` in place where they changed; containerd keeps every container and its shim while it restarts.
3. **Proxy**: on a Server that runs `fastploy-proxy`, after its runtime: the bundle's proxy takes over every listener with the re-exec that hands them over, so no connection drops.

Nothing is ever downgraded, and a version that cannot be read is left alone. The bundle's version is the Agent's ([Agent versions](#agent-versions)), so one version covers all three; a release that changes none of them starts nothing. A Server that never installed a bundle (a new one) gets it at once, outside any run, and so does a bundle of the version a Server runs issued again by a later release: it ships the same programs. A newer bundle reaches a running Server only in its step.

## Runs

Each Compute gets one run per Fastploy OS version, with a step for each of its active Servers that is behind, in the order of their names. A run takes its Servers one at a time. Each step:

1. **Waits** (`Waiting`) until its Server's Agent is connected and no System update runs on the Compute ([Server security](server-security.md#system-updates)); a System update waits in turn while a Server is in the middle of its step.
2. **Drains the Server** (`Moving Apps`) when another Apps Server exists and every other Server is connected, as a System update restart does (`drain.service.ts`): each stateless Replica starts on another Server and stops here once every entrance routes to its replacement, and its Cron jobs move. Apps keeping data on the Server stay and keep running, since nothing the update does stops a container. Without another Apps Server the Server updates in place.
3. **Updates** (`Updating`) its Agent, its runtime and its proxy, as far as each is behind:
   - the Agent through an `AgentUpdateTask` that reaches the Server as protocol 1's `update` work: the Agent checks the signed release, swaps itself in and confirms, or its supervisor puts the previous Agent back after 90 seconds ([Agent protocol](agent-protocol.md#updates-and-the-server-bundle));
   - the runtime through `bundle.apply`: the Agent installs the bundle, upgrades the runtime and runs the runtime check below; when either fails it restores the bundle and the runtime it ran before;
   - the proxy through `proxy.upgrade`: the proxy reloads into the bundle's binary, and one that does not take over within 30 seconds gets the previous binary back ([The proxy](agent-protocol.md#the-proxy)).
4. **Takes Apps again**: the drain ends, and the step is `Done`. What moved stays where it went.

A step whose Server left the Compute, or that has nothing left to take, is `Not needed`. The run completes once every step is done or not needed.

### When a step fails

A step fails when its Server refused or rolled back an update, when its drain cannot finish (with the drain's reason), or when a phase runs out of time:

| Phase | Limit |
| --- | --- |
| Waiting | 60 minutes from the end of the step before |
| Moving Apps | 15 minutes |
| Updating, per component | 30 minutes |

The Agent has already put back what it changed: the previous Agent, bundle and runtime, or proxy. Fastploy then ends the Server's drain, so it takes Apps again on what it ran before, marks the step `Failed` with the Agent's reason, and stops the run with `<Server>: <reason>`; the Servers after it keep what they run and are shown as `Did not run`. Fastploy tries a failed run again from the Server it failed on: after 30 minutes, 2 hours and 12 hours, then once a day, until it completes or a release with a newer bundle replaces it.

### The runtime check

After a bundle changed the runtime, and after every System update restart, the Agent checks the runtime the way a database starts (`agent/internal/runtime/check.go`): containerd answers within a minute, then a container started as root with the defaults every App gets runs `fastploy-init --check-privilege-drop`, which drops to an unprivileged user and group with `setgroups`, `setgid` and `setuid`, as `gosu` does in every database image's entrypoint, and must exit 0 within a minute. Ubuntu's 7.0.0-42 kernel was the case it catches: containers started, yet `gosu` hung and no database could start.

- **After a runtime upgrade** the Agent runs it itself, before it reports the bundle installed; a failure restores the previous bundle and runtime and fails the step with the check's reason.
- **After a System update restart** the control plane sends `runtime.check` once the Agent that came back reported the restart and the restarted Server's runtime answers, and the Server takes Apps only after it passed. Each step of the restart follows the report or result it waits for at once; the worker's pass every 30 seconds takes the steps whose signal was lost. The Agent restarts the Server as `reboot` work and reports, after the boot, whether it came back on the kernel it was to boot; a restart that failed ends the step's drain at once ([Agent protocol](agent-protocol.md), "Restarts"). A failure counts as the new kernel's: the Server restarts into the kernel it ran before, as every failed restart check does ([Kernels](server-security.md#kernels)). An Agent without the `runtime.check` capability is checked by its heartbeat alone.
- **A kernel that did not boot** is the one case the runtime check never sees: the Server came back, on the fallback kernel, so GRUB could not start the named one. The Agent reports the kernel it booted with the restart's result, and Fastploy records the named kernel as unbootable on that Server alone (`ComputeNode.unbootableKernel`): the step fails with `Kernel <named> didn't boot on this Server; it keeps running kernel <running>.`, the Server takes Apps again, and its restarts, restart notices and Security findings skip that kernel, so the next restart window neither tries it nor asks for a restart toward it. The Updates tab says it in plain words while it is still the kernel a restart would boot. A newer kernel installed later is chosen over it and ends the note on its own; a Restart started by hand on the Server (or on every Server) clears the record and tries the kernel again. Other Servers are not affected: unlike a kernel that failed the runtime check, which counts for the whole Compute ([Kernels](server-security.md#kernels)), a kernel that did not boot is often the Server's own boot setup.

## The canary Compute

`FP_CANARY_COMPUTE_ID` names the internal Compute that takes every Fastploy OS version first. Its run starts as soon as the control plane runs the release; every other Compute's run of that version starts once the canary's run completed, at most four runs at a time. The Maintenance page says what the fleet waits for:

- "The canary Compute <name> updates to <version> first." while its run goes;
- "The canary Compute <name> failed to update to <version>." once it failed: no other Compute starts that version until a retry of the canary completes, and a release with a newer bundle starts again with the canary;
- "The canary Compute <name> is not ready." or "The canary Compute in FP_CANARY_COMPUTE_ID does not exist.", which hold the fleet until it is fixed.

A canary with nothing to take lets the fleet start. Without `FP_CANARY_COMPUTE_ID`, every Compute starts at once.

## A newer release during a run

A run of an older version than the one the control plane runs ends as `Replaced by a newer version` between two steps: a Server in the middle of its step finishes it first, and a drained Server waiting for its step takes Apps again. The run of the newer version takes over. A later release that issues the same version again only moves the run to that release's files.

## Agent versions

The Agent carries its own semantic version, not necessarily the platform version. The release build compiles it into the Agent and records it in the release manifest, and a Fastploy OS update compares each Server's Agent and bundle with it. A platform release that changes nothing a Server runs therefore leaves every Server current.

Nobody raises the version by hand. `agent/version.json` records the version the last release gave the Agents and a SHA-256 of their inputs: every tracked file under `agent/` except Go tests, `testdata` fixtures and the Agent gateway, which runs in the control plane, plus `fastploy-proxy`'s sources under `proxy/` without its tests, the whole `agent-builder` stage of the `Dockerfile`, whose Go image and build flags shape both Agents, and every tracked file of `setup/server-bundle/`, the Server bundle of [ADR 0034](adr/0034-fastploy-runtime.md), which each release builds under the Agent's version. One version line covers a Server's Agent and its bundle. When a push to `main` releases, `tools/bump-release.mjs` runs `node tools/agent-version.mjs next <release version>` on that commit, whose record is the last release's. When the sources differ from the recorded hash, the release commit carries the file with the release's platform version and the new hash; otherwise the Agents keep their version. The version therefore only rises, and it rises only when something a Server runs changed.

`node tools/agent-version.mjs check` guards the release: the build of a new release runs it and fails when the sources differ from the record, so new binaries never ship under an old version. A manual run that redeploys or restores a release that already shipped only warns, so recovery never depends on it.

## Server Agent update protocol

A Server's Agent takes updates as work, never by polling. The control plane queues an `update` work item over the Agent's session, carrying the release manifest in base64, Fastploy's signature over it, the version, SHA-256 and size ([Release signing](release-workflow.md#release-signing)). The Agent downloads the pinned binary from the control plane, which serves it at `GET /v1/releases/{version}/...`. An updated Agent that cannot open a session confirms with the signed `POST /v1/installed`.

The messages are frozen by the Agent protocol: one JSON fixture per message in `agent/protocol/v1/testdata`, held by `agent/internal/proto/v1/fixtures_test.go` in Go and `src/shared/agent-protocol/v1/fixtures.unit.spec.ts` in TypeScript, so an incompatible change fails CI in both languages. [The Agent protocol](agent-protocol.md) ("Updates and the Server bundle") describes the exchange. Never edit a published fixture; a change is a new protocol version.

While an update step runs, such as a download, the Server Agent checks in every 30 seconds, so a long step does not make it look offline. A download that fails for a transient reason, such as a dropped connection or a control plane restart, is retried. Only a binary whose checksum, size, or version does not match the pinned one fails the update, and so does a release the Agent refuses.

## What maintenance does not cover

- The operating system's packages and kernels: those are [System updates](server-security.md#system-updates).
- The Compute's registry: a platform release that pins a new registry image reaches it with the next storage credentials document, and **Restart image storage** in the Platform console makes its container anew at once (see [Builds and deployments](builds-and-deployments.md#registry-cleanup)).
- Customers are not told before an update: nothing it does stops their Apps.

[Drill 17](drills/17-runtime-upgrades.md) (DR-11) proves an update on real Servers under load.
