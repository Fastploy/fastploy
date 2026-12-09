#!/usr/bin/env bash
# Keeps a copy of the control-plane backup repository on the release runner VM, which the production host cannot
# reach. The host's R2 key can delete objects, so a compromised host could delete every backup in R2; it cannot
# delete this copy. The copy reads R2 with its own read-only token.
#   offsite-copy.sh                 pull new backups (fastploy-offsite-copy.timer, every 6 hours)
#   offsite-copy.sh install REMOTE  as root: install rclone and restic, this script and its timer. REMOTE is the
#                                   repository's path in the rclone configuration read from standard input, for
#                                   example source:fastploy-checkpoints/control-plane/restic
# restic stores every object under its content's hash and never changes one, so the copy refuses a changed object
# (--immutable) and stops after a few deletions (--max-delete): a wiped or rewritten repository in R2 leaves the
# copy as it was and fails the run. Objects retention removes in R2 move to removed/ and are kept for 30 days.
set -euo pipefail

root=/opt/fastploy-offsite
copy=/srv/fastploy-offsite
# Retention removes a few snapshots and packs per run; many more at once is not retention.
max_delete=40
keep_removed_days=30

install_copy() {
  local remote="${1:?Usage: offsite-copy.sh install REMOTE}"
  [ "$(id -u)" -eq 0 ] || { echo 'Run this as root.' >&2; exit 1; }
  apt-get update -qq && apt-get install -y -qq rclone restic
  install -d -m 0700 "$root"
  # The release job runs as the runner user and checks the copy, so that group may read it.
  install -d -m 0750 -g runner "$copy" "$copy/restic" "$copy/removed"
  (umask 077 && cat >"$root/rclone.conf")
  printf '%s\n' "$remote" >"$root/remote"
  install -m 0700 "$0" "$root/offsite-copy.sh"
  cat >/etc/systemd/system/fastploy-offsite-copy.service <<UNIT
[Unit]
Description=Copy the Fastploy control-plane backups off R2
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=$root/offsite-copy.sh
UNIT
  cat >/etc/systemd/system/fastploy-offsite-copy.timer <<'UNIT'
[Unit]
Description=Copy the Fastploy control-plane backups off R2 after each scheduled backup

[Timer]
# An hour after each scheduled backup on the host (deploy/fastploy-backup.timer).
OnCalendar=*-*-* 05,11,17,23:00:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
UNIT
  systemctl daemon-reload
  systemctl enable --now fastploy-offsite-copy.timer
  systemctl start fastploy-offsite-copy.service
}

pull() {
  # Lock files come and go with every restic run and are not needed to restore.
  rclone sync --config "$root/rclone.conf" "$(cat "$root/remote")" "$copy/restic" \
    --exclude '/locks/**' --immutable --max-delete "$max_delete" \
    --backup-dir "$copy/removed/$(date -u +%Y-%m-%dT%H%M%SZ)"
  find "$copy/removed" -mindepth 1 -maxdepth 1 -type d -mtime +"$keep_removed_days" -exec rm -rf -- {} +
  chgrp -R runner "$copy"
  chmod -R g+rX,o-rwx "$copy"
  date -u +%s >"$copy/copied-at"
}

case "${1:-}" in
  '') pull ;;
  install) install_copy "${2:-}" ;;
  *)
    echo 'Usage: offsite-copy.sh [install REMOTE]' >&2
    exit 2
    ;;
esac
