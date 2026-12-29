#!/usr/bin/env bash
# Copy the homelab scripts + config + projects to the Proxmox host; you then run them there
# (run-phase.sh, projects/<name>/install*.sh). Run from your workstation. Re-runnable.
# Name projects to deploy only those — the others stay as they are on the host. Without names,
# projects/ is mirrored completely, which also removes projects from the host that are gone here.
# Asks first if anything it would copy is uncommitted or untracked, and before deleting files that
# only the host has; without a terminal it stops instead. Self-check: python3 scripts/test_deploy.py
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

confirm(){ # only a person at a terminal can answer, a piped "y" can't
  local answer=
  [ -t 0 ] || { echo "nothing deployed — this needs your OK, run it in a terminal" >&2; exit 1; }
  read -r -p "$1 [y/N] " answer || true
  [[ "$answer" = [yY] ]] || { echo "nothing deployed" >&2; exit 1; }
}

# only what's about to be copied counts; gitignored files (.env, *.local.ts) are copied but not listed
dirty="$(git status --short --untracked-files=normal -- "${paths[@]}")"
if [ -n "$dirty" ]; then
  printf '\033[1;33m[!]\033[0m not committed, but would be deployed:\n%s\n' "$dirty" >&2
  confirm "deploy anyway?"
fi

# One rsync per folder, folder/ → folder/, so --delete can't reach anything else on the host.
# (Not rsync -R with several paths: macOS's openrsync then deletes the siblings too.)
sync(){ # <folder> [rsync options]
  local folder="$1" keep=(); shift
  case "$folder" in
    projects) keep=(--exclude='/*/dist' --exclude='/*/data') ;;
    projects/*) keep=(--exclude=/dist --exclude=/data) ;;
  esac
  rsync -a --delete --exclude='*.test.js' --exclude=node_modules ${keep[@]+"${keep[@]}"} "$@" \
    "$folder/" "$HOST:$DEST/$folder/"
}
# shellcheck disable=SC2029 # $DEST is ours, so it has to be filled in here
ssh "$HOST" "mkdir -p '$DEST/projects'"
# files that only the host has: removed from the repo, or never in it and then gone for good
deletions="$(for path in "${paths[@]}"; do
  sync "$path" --dry-run --itemize-changes | sed -n "s|^\*deleting *|  $path/|p" || exit 1
done)"
if [ -n "$deletions" ]; then
  printf '\033[1;33m[!]\033[0m not here, would be deleted on %s:\n%s\n' "$HOST" "$deletions" >&2
  confirm "delete them?"
fi
# scripts/ + config/ always go along: the projects' installers call scripts/phase3-services/
for path in "${paths[@]}"; do
  log "syncing $path/ → $HOST:$DEST/$path/"
  sync "$path"
done
# shellcheck disable=SC2029
ssh "$HOST" "chmod +x '$DEST'/scripts/*.sh '$DEST'/scripts/*/*.sh '$DEST'/projects/*/*.sh 2>/dev/null || true"
log "done — on the host, run what you need:"
printf '      %s\n' "$DEST/scripts/run-phase.sh <1|2|3|all>"
for project in "$@"; do
  for installer in "projects/$project"/install*.sh; do
    [ ! -f "$installer" ] || printf '      %s\n' "$DEST/$installer"
  done
done
