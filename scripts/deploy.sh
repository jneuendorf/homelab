#!/usr/bin/env bash
# Copy the homelab scripts + config + projects to the Proxmox host; you then run them there
# (run-phase.sh, projects/<name>/install*.sh). Run from your workstation. Re-runnable.
# Name projects to deploy only those — the others stay as they are on the host. Without names,
# projects/ is mirrored completely, which also removes projects from the host that are gone here.
# Asks first if anything it would copy is uncommitted or untracked; without a terminal it stops.
# usage: [DEST=/opt/homelab] deploy.sh [user@host] [project...]
#   deploy.sh root@192.168.1.10 jellyfin spotify-bridge
set -euo pipefail
HOST="${1:-root@192.168.1.10}"     # example host IP — replace with yours
shift || true
DEST="${DEST:-/opt/homelab}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
log(){ printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
cd "$ROOT"

paths=(scripts config)
for project in "$@"; do
  [[ "$project" =~ ^[A-Za-z0-9_-]+$ && -d "projects/$project" ]] || {
    echo "no project '$project' — there are: $(cd projects && echo *)" >&2; exit 1; }
  paths+=("projects/$project")
done
[ $# -gt 0 ] || paths+=(projects)

# only what's about to be copied counts; gitignored files (.env, *.local.ts) are copied but not listed
dirty="$(git status --short -- "${paths[@]}")"
if [ -n "$dirty" ]; then
  printf '\033[1;33m[!]\033[0m not committed, but would be deployed:\n%s\n' "$dirty" >&2
  answer=
  read -r -p "deploy anyway? [y/N] " answer || true
  [[ "$answer" = [yY] ]] || { echo "nothing deployed" >&2; exit 1; }
fi

# One rsync per folder, folder/ → folder/, so --delete can't reach anything else on the host.
# (Not rsync -R with several paths: macOS's openrsync then deletes the siblings too.)
sync(){ # <folder> [rsync options]
  local folder="$1"; shift
  log "syncing $folder/ → $HOST:$DEST/$folder/"
  rsync -a --delete --exclude='*.test.js' --exclude=node_modules "$@" "$folder/" "$HOST:$DEST/$folder/"
}
ssh "$HOST" "mkdir -p '$DEST/projects'"
# scripts/ + config/ always go along: the projects' installers call scripts/phase3-services/
sync scripts
sync config
if [ $# -eq 0 ]; then
  sync projects --exclude='/*/dist' --exclude='/*/data'
else
  for project in "$@"; do sync "projects/$project" --exclude=/dist --exclude=/data; done
fi
ssh "$HOST" "chmod +x '$DEST'/scripts/*.sh '$DEST'/scripts/*/*.sh '$DEST'/projects/*/*.sh 2>/dev/null || true"
log "done — on the host, run what you need:"
printf '      %s\n' "$DEST/scripts/run-phase.sh <1|2|3|all>"
for project in "$@"; do
  for installer in "projects/$project"/install*.sh; do
    [ ! -f "$installer" ] || printf '      %s\n' "$DEST/$installer"
  done
done
