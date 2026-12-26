#!/usr/bin/env bash
# Create the spotify LXC if missing, install the official Spotify Linux app on a virtual screen and
# sound card, and (re)start the bridge (:8080) that plays Spotify URIs for the wall-dashboard radio
# and streams the sound as MP3. Re-run to update. Run as root on the Proxmox HOST after deploy.sh.
# usage: install.sh [ctid]
set -euo pipefail
container_id="${1:-105}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
app_dir=/opt/spotify-bridge
env_file=/etc/spotify-bridge.env
# Spotify's apt signing key, pinned to its fingerprint. It expires in Feb 2027: when this check
# fails, take the new key file name from spotify.com/download/linux and its fingerprint from
# `gpg --show-keys`.
spotify_key_url=https://download.spotify.com/debian/pubkey_5384CE82BA52C83A.asc
spotify_key=E1096BCBFF6D418796DE78515384CE82BA52C83A # public fingerprint, gitleaks:allow
log(){ printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
die(){ printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "must run as root on the Proxmox host"
in_ct(){ pct exec "$container_id" -- "$@"; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# unprivileged Debian, 2 cores / 1.5 GB / 6 G — the Spotify app (Chromium inside) idles at ~400 MB
if pct status "$container_id" &>/dev/null; then
  hostname="$(pct config "$container_id" | awk '/^hostname:/ {print $2}')"
  [ "$hostname" = spotify ] || die "CT $container_id is '$hostname', not spotify"
else
  "$script_dir/../../scripts/phase3-services/create-lxc.sh" "$container_id" spotify 2 1536 6
fi
grep -q running < <(pct status "$container_id") || pct start "$container_id"
for _ in $(seq 30); do in_ct getent hosts deb.debian.org >/dev/null && break; sleep 1; done
in_ct getent hosts deb.debian.org >/dev/null || die "CT $container_id can't resolve deb.debian.org"

curl -fsSL "$spotify_key_url" -o "$work/spotify.asc"
grep -q "^fpr:*$spotify_key:" < <(gpg --homedir "$work" --show-keys --with-colons "$work/spotify.asc" 2>/dev/null) ||
  die "Spotify's key doesn't match $spotify_key"
in_ct install -d /etc/apt/keyrings
pct push "$container_id" "$work/spotify.asc" /etc/apt/keyrings/spotify.asc
log "installing the Spotify app, virtual screen + sound, ffmpeg, playerctl, x11vnc"
in_ct sh -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8
  printf "Types: deb\nURIs: https://repository.spotify.com\nSuites: stable\nComponents: non-free\nSigned-By: /etc/apt/keyrings/spotify.asc\n" \
    > /etc/apt/sources.list.d/spotify.sources
  # the package adds its own unpinned source unless this file exists (empty = opt-out)
  : > /etc/apt/sources.list.d/spotify.list
  apt-get update -qq
  apt-get install -y -qq spotify-client xvfb openbox pulseaudio pulseaudio-utils ffmpeg playerctl \
    dbus-daemon x11vnc python3 >/dev/null
  # ...and trusts its key for every repo; only the pinned keyring above should sign Spotify
  # ponytail: the package re-adds it on upgrade, so upgrade by re-running this script
  rm -f /etc/apt/trusted.gpg.d/spotify-*.gpg'

# the app's sign-in lives in /home/spotify/.config/spotify, so it survives re-runs
in_ct sh -c "id spotify >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin spotify
  install -d $app_dir"
for f in bridge.py session.sh login.sh; do pct push "$container_id" "$script_dir/$f" "$app_dir/$f"; done
in_ct chmod 755 "$app_dir/session.sh" "$app_dir/login.sh"
in_ct test -e "$env_file" || {
  secret(){ head -c 18 /dev/urandom | base64 | tr -d '/+='; }
  in_ct sh -c "umask 077; printf '%s\n' 'BRIDGE_TOKEN=$(secret)' 'VNC_PASSWORD=$(secret | cut -c1-8)' > $env_file"
  log "created $env_file in CT $container_id (bridge token + VNC password)"
}

pct exec "$container_id" -- sh -c "cat > /etc/systemd/system/spotify-bridge.service" <<EOF
[Unit]
Description=Spotify app + bridge for the wall-dashboard radio
After=network-online.target
Wants=network-online.target

[Service]
User=spotify
WorkingDirectory=/home/spotify
# bridge token + VNC password — root-readable only; systemd reads it before dropping privileges
EnvironmentFile=$env_file
Environment=PORT=8080 XDG_RUNTIME_DIR=/run/spotify-bridge
RuntimeDirectory=spotify-bridge
RuntimeDirectoryMode=0700
ExecStart=/usr/bin/dbus-run-session -- $app_dir/session.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
in_ct systemctl daemon-reload
in_ct systemctl enable --quiet spotify-bridge
in_ct systemctl restart spotify-bridge
ip="$(in_ct hostname -I | awk '{print $1}')"
log "spotify-bridge running in CT $container_id on http://$ip:8080"
in_ct test -d /home/spotify/.config/spotify/Users ||
  log "not signed in yet: pct exec $container_id -- $app_dir/login.sh"
in_ct test -e /home/spotify/.config/spotify-bridge/webapi.json ||
  log "optional, for an instant ⏮: pct exec $container_id -- runuser -u spotify -- python3 $app_dir/bridge.py webapi-login"
log "wall-dashboard: SPOTIFY_BRIDGE_TOKEN=<BRIDGE_TOKEN from CT $container_id:$env_file> in its .env, and"
log "  radio({ spotify: { url: 'http://$ip:8080', token: secret('SPOTIFY_BRIDGE_TOKEN') } }) in dashboard.local.ts"
