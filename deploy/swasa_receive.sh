#!/usr/bin/env bash
# Runs inside WSL (Ubuntu-24.04) on the Swasa server whenever CI connects with its deploy key.
# The key is restricted in C:\ProgramData\ssh\administrators_authorized_keys to exactly this command:
#   command="wsl.exe -d Ubuntu-24.04 -u root -- bash /opt/srinivas-crm-ci/receive.sh",no-pty,... ssh-ed25519 ...
# so the key can do nothing but deploy. Installed copy: /opt/srinivas-crm-ci/receive.sh (outside the app
# folder, so a deploy can never overwrite it). After changing this file, copy it there again by hand.
#
# Input on stdin: first line the git SHA, then a base64-encoded `git archive` tar.gz of that commit.
# Windows OpenSSH hands stdin through PowerShell, which is only safe for text, hence base64.
set -euo pipefail
APP=/opt/srinivas-crm

exec 9>/run/lock/srinivas-crm-deploy.lock
flock -n 9 || { echo "Another deploy is already running" >&2; exit 1; }

IFS= read -r SHA || true
SHA="${SHA%$'\r'}"
[[ "$SHA" =~ ^[0-9a-f]{7,40}$ ]] || { echo "Expected a git SHA on the first line" >&2; exit 1; }

STAGE=$(mktemp -d /tmp/srinivas-crm-release.XXXXXX)
trap 'rm -rf "$STAGE"' EXIT
base64 -d -i | tar -xz -C "$STAGE"
[ -f "$STAGE/deploy/remote_deploy.sh" ] || { echo "Upload is incomplete (no deploy/remote_deploy.sh)" >&2; exit 1; }
echo "==> Received $SHA ($(du -sh "$STAGE" | cut -f1))"

# Server-only files (.env, secrets/, backups/, data, docker-compose.override.yml) are excluded, so never touched.
rsync -a --delete --exclude-from="$STAGE/deploy/rsync-exclude.txt" "$STAGE/" "$APP/"
bash "$APP/deploy/remote_deploy.sh" "$SHA"
