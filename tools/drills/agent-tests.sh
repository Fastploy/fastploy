#!/usr/bin/env bash
# Tier T1 (docs/runtime-ux-invariants.md): the Agent's tests behind the integration build tag, as root in a drill
# guest, a container or a virtual machine that guest.mjs created on this test bed.
#
#   tools/drills/agent-tests.sh <guest>
#
# The test binaries build here and run in the guest through go test -exec. The source tree goes to the same path in the
# guest, since the runtime's tests replay the rollout corpus from it; the guest gets the tools the tests run (the
# Volumes' tests make and grow XFS file systems, the firewall's, the mesh's and the container network's build network
# namespaces with ip and load their rules with nft) and the runtime's programs install step 8 puts in place,
# fastploy-init built as the release builds it. tests.yml's go-integration and distros.yml run it.
set -euo pipefail

guest="${1:?usage: agent-tests.sh <guest>}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
guest_mjs="$root/tools/drills/guest.mjs"
bin="$(mktemp -d)"
trap 'rm -rf "$bin"' EXIT

node "$guest_mjs" push "$guest" "$root/agent" "$root/agent"
node "$guest_mjs" push "$guest" "$root/src/__tests__/fixtures/runtime-rollouts" \
  "$root/src/__tests__/fixtures/runtime-rollouts"
node "$guest_mjs" exec "$guest" -- sh -c \
  'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends xfsprogs nftables iproute2 apparmor >/dev/null'
node "$root/tools/server-bundle.mjs" runtime "$bin"
(cd "$root/agent" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o "$bin/fastploy-init" ./cmd/fastploy-init)
node "$guest_mjs" push "$guest" "$bin" /usr/local/lib/fastploy/bin
# One package at a time: the packages share the guest's systemd and mounts (install and volumes both write
# fastploy-volumes.service), so parallel packages race.
cd "$root/agent"
go test -p 1 -tags integration -exec "node '$guest_mjs' exec-test $guest" ./...
