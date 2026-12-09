#!/usr/bin/env bash
# Sets up a fresh Ubuntu VPS as the Fastploy control-plane host from an operator's machine, over the
# VPS's public SSH. The SSH user needs root or passwordless sudo.
#
#   tools/provision-host.sh [--name TAILSCALE_NAME] USER@PUBLIC_IP
#
# For an unattended Tailscale login, keep a tagged auth key in the vault and run it under
#   zeeli-vault run production --only TAILSCALE_AUTH_KEY -- tools/provision-host.sh ...
# Without one, the output shows a Tailscale login URL to open once.
set -euo pipefail

name=''
if [ "${1:-}" = --name ]; then
  name="${2:-}"
  shift 2 || true
fi
target="${1:-}"
if ! [[ "$target" =~ ^[a-z_][a-z0-9_-]*@[A-Za-z0-9.:-]+$ ]] || [[ -n "$name" && ! "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo 'Usage: tools/provision-host.sh [--name TAILSCALE_NAME] USER@PUBLIC_IP' >&2
  exit 1
fi

setup="$(dirname "$0")/../deploy/host-setup.sh"
# Settings travel on standard input ahead of the script, so they never appear in a process list.
# A fresh VPS has an unknown host key; accept-new trusts it once and rejects a later change.
{
  if [ -n "$name" ]; then printf 'export TAILSCALE_HOSTNAME=%q\n' "$name"; fi
  if [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then printf 'export TAILSCALE_AUTH_KEY=%q\n' "$TAILSCALE_AUTH_KEY"; fi
  cat "$setup"
} | ssh -o StrictHostKeyChecking=accept-new "$target" 'sudo bash -s'

host="${name:-HOST_TAILSCALE_NAME}"
echo "Next: gh variable set DEPLOY_HOST --body $host"
echo 'Then run the Release workflow with mode initialize (a new installation) or restore (moving production):'
echo '  gh workflow run build-release.yml --ref main -f mode=initialize'
