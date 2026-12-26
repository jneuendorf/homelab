#!/usr/bin/env bash
# Create the jellyfin LXC if missing, mount the film folder into it read-only, install Jellyfin from
# its official apt repo and wait until it answers on :8096. Re-run to update. Run as root on the
# Proxmox HOST after deploy.sh. Users, libraries and watch progress live in the CT's
# /var/lib/jellyfin + /etc/jellyfin, so they survive re-runs.
# usage: install.sh [ctid] [film_dir]   film_dir: host folder with the films — needed the first time,
#                                       later runs keep the CT's current one unless you pass another
set -euo pipefail
container_id="${1:-106}"
film_dir="${2:-}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
media_dir=/media/film # what you pick as the library folder in Jellyfin
jellyfin_key=4918AABC486CA052358D778D49023CD01DE21A7B # public fingerprint, gitleaks:allow
log(){ printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
die(){ printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "must run as root on the Proxmox host"
in_ct(){ pct exec "$container_id" -- "$@"; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

exists=
if pct status "$container_id" &>/dev/null; then
  exists=1
  # a mistyped ID must not install into another service's CT
  hostname="$(pct config "$container_id" | awk '/^hostname:/ {print $2}')"
  [ "$hostname" = jellyfin ] || die "CT $container_id is '$hostname', not jellyfin"
  # the CT's own config remembers the folder
  [ -n "$film_dir" ] || film_dir="$(pct config "$container_id" | sed -n 's/^mp0: \([^,]*\),.*/\1/p')"
fi
[ -n "$film_dir" ] || die "which folder has the films? usage: install.sh $container_id /path/to/films"
[[ "$film_dir" = /* && "$film_dir" != *,* ]] || die "film folder must be an absolute path without commas"
[ -d "$film_dir" ] || die "$film_dir doesn't exist — is its drive mounted?"

# unprivileged Debian, 4 cores / 2 GB / 16 G — idles low, the cores are for converting video on the CPU
# ponytail: no GPU passthrough; add `pct set <ctid> --dev0 /dev/dri/renderD128,gid=<render gid in the CT>`
# and VAAPI in Jellyfin's playback settings if converting ever stutters
[ -n "$exists" ] ||
  "$script_dir/../../scripts/phase3-services/create-lxc.sh" "$container_id" jellyfin 4 2048 16

# Pass only the film folder, not a whole drive with photos and documents. Mounting the subfolder also means that
# with the drive missing the CT refuses to start, instead of Jellyfin seeing an empty library.
mount="$film_dir,mp=$media_dir,ro=1"
if ! grep -qxF "mp0: $mount" < <(pct config "$container_id"); then
  log "mounting $film_dir → CT $container_id:$media_dir (read-only)"
  if grep -q running < <(pct status "$container_id"); then pct shutdown "$container_id"; fi
  pct set "$container_id" --mp0 "$mount"
fi
grep -q running < <(pct status "$container_id") || pct start "$container_id"
for _ in $(seq 30); do in_ct getent hosts deb.debian.org >/dev/null && break; sleep 1; done
in_ct getent hosts deb.debian.org >/dev/null || die "CT $container_id can't resolve deb.debian.org"

curl -fsSL https://repo.jellyfin.org/jellyfin_team.gpg.key -o "$work/jellyfin.asc"
grep -q "^fpr:*$jellyfin_key:" < <(gpg --homedir "$work" --show-keys --with-colons "$work/jellyfin.asc" 2>/dev/null) ||
  die "Jellyfin's key doesn't match $jellyfin_key"
in_ct install -d /etc/apt/keyrings
pct push "$container_id" "$work/jellyfin.asc" /etc/apt/keyrings/jellyfin.asc
log "installing/updating Jellyfin"
in_ct sh -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8
  apt-get update -qq && apt-get install -y -qq ca-certificates >/dev/null
  . /etc/os-release
  printf "Types: deb\nURIs: https://repo.jellyfin.org/debian\nSuites: %s\nComponents: main\nSigned-By: /etc/apt/keyrings/jellyfin.asc\n" \
    "$VERSION_CODENAME" > /etc/apt/sources.list.d/jellyfin.sources
  apt-get update -qq
  # by name: upgrading the "jellyfin" metapackage alone can leave the parts behind
  apt-get install -y -qq jellyfin jellyfin-server jellyfin-web >/dev/null
  systemctl enable --quiet --now jellyfin'

# the service user, not root, is who has to be able to read the films
in_ct runuser -u jellyfin -- ls "$media_dir" >/dev/null || die "user jellyfin can't read $media_dir"
[ -n "$(in_ct ls "$media_dir")" ] || die "$media_dir is empty in CT $container_id"

ip="$(in_ct hostname -I | awk '{print $1}')"
healthy(){ grep -q Healthy < <(curl -fsS -m 3 "http://$ip:8096/health" 2>/dev/null); }
# the first start and updates migrate the database, which takes a while
for _ in $(seq 60); do healthy && break; sleep 2; done
healthy || die "Jellyfin doesn't answer — pct exec $container_id -- journalctl -u jellyfin -n 50"
log "Jellyfin running in CT $container_id on http://$ip:8096 — films in $media_dir"
log "first time: open that URL, create the admin user, add a Movies library with folder $media_dir"
grep -qs 'x-systemd.before=pve-guests.service' /etc/fstab ||
  log "if the films are on an external drive, make guests wait for it at boot: add the x-systemd options from config/fstab.example to /etc/fstab"
