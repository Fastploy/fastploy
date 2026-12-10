# Drill: The registry, one per Compute

Proves on real Servers what the specs prove in containers: one
Server's Agent runs the Compute's registry over its object storage, every Server pulls from it over wg0 with a
credential that never reaches disk, a lost registry Server hands the registry on, and garbage collection frees space
without racing a build. How it works: "The registry" in [the Agent protocol](../agent-protocol.md).

Status: written, not yet run. Record a run in `results/YYYY-MM-DD-22.md` from [the template](results/TEMPLATE.md).

## Needs

- The two bare test-bed Servers `test-bed-1` and `test-bed-2` (Ubuntu 26.04, root, wg0 between them), free
  of other drills: check no `dr-*` transient unit runs on either (`systemctl list-units 'dr-*'`).
- A throwaway bucket on a MinIO or R2 account the drill owns. Never a production bucket, never Fastploy's storage
  bucket, never the bucket of a Compute that runs real workloads. Its key comes from Zeeli Vault; check it by length only.
- For part B: a drill Compute on a current release, two Servers on it (one with the Build role), and an App
  built from the lab repository.

## Part A: T1 on the test bed

1. Build the test binary for the Servers' architecture from the branch or release:

   ```sh
   cd agent && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go test -c -tags integration -o /tmp/registry.test ./internal/registry/
   ```
2. Fetch containerd, its shim and runc with `node tools/server-bundle.mjs runtime`, as the release does, and copy them
   with the binary to `/var/lib/dr-registry/` on `test-bed-1` (not under `/root`: `ProtectHome=true` hides it from the
   unit, which then fails with "Unable to locate executable").
3. Run it as a transient unit under the Agent unit's sandbox, pointed at those runtime binaries. Skip
   `TestPasswordsMatchTheControlPlanes`: it reads the protocol's test vectors from the checkout, so it only runs there.

   ```sh
   systemd-run --unit dr-registry -p PrivateTmp=true -p NoNewPrivileges=true -p ProtectHome=true \
     -p WorkingDirectory=/var/lib/dr-registry -E FASTPLOY_RUNTIME_BINARIES=/var/lib/dr-registry --wait \
     /var/lib/dr-registry/registry.test -test.v -test.skip TestPasswordsMatchTheControlPlanes
   ```

Passes when:

| Check | Evidence |
| --- | --- |
| `fastploy-registry` starts from the pinned Distribution image, stores in the bucket under the prefix, and serves only on its Unix socket | the test's log; `ss -xlp` shows the socket, `ss -tlnp` nothing of Distribution's |
| A push with a build credential to its own App passes; to another App's repository gets 403; an expired one 401 | the test's log |
| containerd pulls by digest through the proxy on wg0 port 5000 from `test-bed-2` | `ctr -n fastploy images ls` on `test-bed-2` |
| No credential on disk: neither the storage key nor the registry key appears under `/run/fastploy`, `/var/lib/fastploy` or containerd's root | `secretsOnDisk` in the test, which reports a find without printing it |
| Garbage collection frees deleted blobs from the bucket | the bucket's object count before and after |

## Part B: end to end on the drill Compute

1. Deploy the lab App. The build pushes to the registry; the Replica's Server pulls
   `registry.fastploy.internal/<appId>@sha256:…`. Record which Server the Compute page says serves the image storage.
2. Deploy 7 more times. Within the hour (`registry-cleanup` at :37) the App keeps its 5 newest images, its build
   cache and the running image; the `registry.gc` work item finishes; the bucket's object count drops.
3. Start a deploy while a `registry.gc` item runs: the build waits in the Compute's build queue until the
   item ended, then builds.
4. Stop the Agent on the registry Server (`systemctl stop fastploy-agent`). Within 3 minutes the other Server serves
   the image storage, `Compute.registryHost` and the net config name it, and a new deploy builds and runs.
5. The Platform console's Maintenance settings: "Restart image storage" replaces the container (a new
   start time in `ctr -n fastploy c info fastploy-registry`); "Delete all stored images" empties the repositories
   and the next deploy rebuilds.
6. Switch the Compute's image storage to an own Storage Connection and back to Fastploy's storage: each save delivers
   a new `storage.credentials` revision and the next deploy pushes to the chosen bucket.

## Cleanup

Delete the throwaway bucket's objects and key, the drill Compute's Apps, and `/var/lib/dr-registry` and
`/run/fastploy/registry` on the test-bed Servers; `systemctl reset-failed 'dr-registry*'`.
