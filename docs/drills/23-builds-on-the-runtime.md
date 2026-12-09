# Drill: Builds on the runtime

Proves on real Servers what the specs prove in containers: the Agent
clones a commit and builds it with rootless BuildKit under the Server's own containerd, pushes the image and its cache
to the Compute's registry, keeps every secret out of the BuildKit container and the logs, and the control plane's queue
hands builds to Servers one slot at a time and recovers a build whose Agent stopped. How it works: "Builds" in
[the Agent protocol](../agent-protocol.md) and "How a build runs" in [Builds and deployments](../builds-and-deployments.md).

Status: written, not yet run. Record a run in `results/YYYY-MM-DD-23.md` from [the template](results/TEMPLATE.md).

## Needs

- The two bare test-bed Servers `test-bed-1` and `test-bed-2` (Ubuntu 26.04, root, wg0 between them), free
  of other drills: check no `dr-*` transient unit runs on either (`systemctl list-units 'dr-*'`).
- For part B: a drill Compute on a current release, two Servers on it (`test-bed-2` with the Build
  role), and three Apps from the lab repositories: one with a Dockerfile, one Railpack (Node.js) without one, and one
  from a private GitHub repository through the GitHub App. The Dockerfile App has a build variable
  `NPM_TOKEN=drill-secret-value-123` marked Used at build, and a `RUN` step that echoes it.

## Part A: T1 on the test bed

1. Build the test binary for the Servers' architecture from the branch or release:

   ```sh
   cd agent && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go test -c -tags integration -o /tmp/runtime.test ./internal/runtime/
   ```
2. Fetch containerd, its shim, runc and `fastploy-init` with `node tools/server-bundle.mjs runtime /tmp/builds-bin amd64`,
   as the release does (it fetches the first three; build `fastploy-init` with
   `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o /tmp/builds-bin/fastploy-init ./cmd/fastploy-init`), and copy them
   with the binary to `/var/lib/dr-builds` on `test-bed-1`: not under `/root`, which `ProtectHome` hides from the unit.
3. Run the build test as a transient unit with the Agent unit's `PrivateTmp` and `ProtectHome`, with AppArmor's default
   for unprivileged user namespaces left as Ubuntu ships it (`sysctl kernel.apparmor_restrict_unprivileged_userns`
   prints 1). Leave out the Agent unit's `NoNewPrivileges`: the test starts containerd itself, which on a Server runs in
   its own unit without it, and under it BuildKit's `newuidmap` fails with "Could not set caps".

   ```sh
   systemd-run --unit dr-builds -p PrivateTmp=true -p ProtectHome=true -p WorkingDirectory=/var/lib/dr-builds \
     -E FASTPLOY_RUNTIME_BINARIES=/var/lib/dr-builds/bin \
     --wait --pipe /var/lib/dr-builds/runtime.test -test.v -test.run TestABuildClonesOverSSH
   ```
4. That `apparmor_parser` loads the profile under the Agent unit's `NoNewPrivileges` shows in part B: after the first
   build on a Server, `grep fastploy-buildkit /sys/kernel/security/apparmor/profiles` lists it.

Passes when:

| Check | Evidence |
| --- | --- |
| Rootless BuildKit starts under containerd with `apparmor_restrict_unprivileged_userns=1`: the test loads `fastploy-buildkit` with `apparmor_parser`, runs BuildKit under it, and the Dockerfile's `RUN` step runs | the test passes and logs the restriction as on; `aa-status` lists `fastploy-buildkit`. If it fails with `newuidmap`, `unshare` or `/proc/self/exe` permission errors, record them in the results |
| The clone over SSH from the test's Git server and the push to the test's registry succeed, and the manifest is in the registry | the test's log |
| No build variable, Git key or registry password appears in the build's log | `current.log` checked by the test |
| The workspace under the test's builds directory is gone after each build | the test's log |
| The second build imports the first's cache and its steps are `CACHED` | the test's log |

## Part B: end to end on the drill Compute

1. Leave the Build Server setting unset. Deploy the Dockerfile App: the Deployment log shows `Build b… queued.`,
   `Building on Server test-bed-2.`, the clone, BuildKit's steps, and the App runs. `ctr -n fastploy c ls` on
   `test-bed-2` shows the build's containers while it runs and none after; `/var/lib/fastploy/builds` is empty
   after.
2. The log shows `***` where the `RUN` step echoed `NPM_TOKEN`; `grep -r drill-secret-value-123` over the control
   plane's Deployment logs finds nothing. `AgentWork.output` of the `build.run` item is null.
3. Deploy the Dockerfile App again without changes: the build's steps are `CACHED`. Deploy the Railpack App and the
   private GitHub App: both build and run.
4. Deploy all three Apps at once: one builds on `test-bed-2` at a time, the others wait `QUEUED`
   (`AppDeployment.buildState`) and start as each ends. Set the Build Server setting to `test-bed-1` and deploy:
   the build runs there, within the Compute's build memory limit (`ctr -n fastploy c info` shows the limit).
5. Start a deploy and, during BuildKit's steps, press Stop on the build: the build's containers go within 15 seconds,
   the Deployment ends cancelled, and the next queued build starts.
6. Start a deploy and, during BuildKit's steps, run `systemctl restart fastploy-agent` on the build's Server: the
   build goes back to the queue (`buildAttempts` 2), builds again and the App runs; nothing of the first attempt is
   left in `ctr -n fastploy c ls` or `/var/lib/fastploy/builds`.
7. From a build, try what it must not reach: a Dockerfile `RUN` step with `curl -m 5 http://169.254.169.254/`, one to
   a private address of the Compute (an App's private address) and one to another Environment's App: each fails, and
   `curl -m 5 https://registry.npmjs.org/` succeeds.
8. Ask the registry for a collection (Platform console, Maintenance, "Delete all stored images") and deploy at once:
   the build stays `QUEUED` until the `registry.gc` item ended, then builds.

## Cleanup

Delete the drill Compute's Apps, and `/var/lib/dr-builds` on `test-bed-1`;
`systemctl reset-failed 'dr-builds*'`.
