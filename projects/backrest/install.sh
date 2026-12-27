#!/usr/bin/env bash
# Backup overview: put the collector on this host (hourly report, nightly scan of slow sources) and its
# web page (:8080) + Uptime Kuma (:3001) into the "status" LXC, created if missing. Re-run to update.
# Run as root on the Proxmox HOST after deploy.sh. Nothing here changes data, backups or other CTs.
# usage: install.sh [ctid]
set -euo pipefail
container_id="${1:-108}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
config=/etc/backup-overview.toml
app_dir=/opt/backup-overview
env_file=/etc/backup-overview-web.env # in the CT
# to update Kuma: the release's version, the commit of its tag and the sha256 GitHub shows for dist.tar.gz
kuma_version=2.5.13
kuma_commit=949f45d0deb5a2d16631e8b4cf1c3e0ac25a8b05
kuma_dist=1b31b32c0973ddab317f1cad577bc4a24f5de836b325c1679cfdedb84ef1bc55
nodesource_key=6F71F525282841EEDAF851B42F59B5F99B1BE0B4 # public fingerprint, gitleaks:allow
log(){ printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
die(){ printf '\033[1;31m[x]\033[0m %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "must run as root on the Proxmox host"
[[ "$container_id" =~ ^[0-9]+$ ]] || die "usage: install.sh [ctid]"
in_ct(){ pct exec "$container_id" -- "$@"; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# --- the collector, first: without a valid config nothing else makes sense
if [ ! -e "$config" ]; then
  [ -e "$script_dir/overview.toml" ] || die "no $config — copy overview.example.toml there and adapt it"
  install -m 600 "$script_dir/overview.toml" "$config"
  log "created $config from overview.toml; later runs never overwrite it"
fi
"$script_dir/overview.py" --config "$config" report >"$work/report" || die "the report doesn't work, nothing installed"

# --- the container
if pct status "$container_id" &>/dev/null; then
  hostname="$(pct config "$container_id" | awk '/^hostname:/ {print $2}')"
  [ "$hostname" = status ] || die "CT $container_id is '$hostname', not status"
else
  "$script_dir/../../scripts/phase3-services/create-lxc.sh" "$container_id" status 1 1024 6
fi
grep -q running < <(pct status "$container_id") || pct start "$container_id"
for _ in $(seq 30); do in_ct getent hosts deb.debian.org >/dev/null && break; sleep 1; done
in_ct getent hosts deb.debian.org >/dev/null || die "CT $container_id can't resolve deb.debian.org"

curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o "$work/nodesource.asc"
grep -q "^fpr:*$nodesource_key:" < <(gpg --homedir "$work" --show-keys --with-colons "$work/nodesource.asc" 2>/dev/null) ||
  die "NodeSource key doesn't match $nodesource_key"
in_ct install -d /etc/apt/keyrings "$app_dir"
pct push "$container_id" "$work/nodesource.asc" /etc/apt/keyrings/nodesource.asc
log "installing Python, Node 24 (NodeSource), git, qrencode"
in_ct sh -c '
  set -e
  export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8
  apt-get update -qq && apt-get install -y -qq ca-certificates curl git python3 qrencode iputils-ping >/dev/null
  printf "Types: deb\nURIs: https://deb.nodesource.com/node_24.x\nSuites: nodistro\nComponents: main\nSigned-By: /etc/apt/keyrings/nodesource.asc\n" \
    > /etc/apt/sources.list.d/nodesource.sources
  apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
  id overview >/dev/null 2>&1 || useradd --system --shell /usr/sbin/nologin overview
  id kuma >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/uptime-kuma --shell /usr/sbin/nologin kuma'

# --- Uptime Kuma: built next to the running version, so a failed update leaves that one untouched
if [ "$(in_ct sh -c 'cat /opt/uptime-kuma/.commit 2>/dev/null' || true)" != "$kuma_commit" ]; then
  log "installing Uptime Kuma $kuma_version"
  in_ct bash -c '
    set -euo pipefail
    version="$1" commit="$2" dist="$3" new=/opt/uptime-kuma.new
    rm -rf "$new"
    git -c advice.detachedHead=false clone -q --depth 1 --branch "$version" https://github.com/louislam/uptime-kuma.git "$new"
    cd "$new"
    [ "$(git rev-parse HEAD)" = "$commit" ] || { echo "tag $version is not commit $commit" >&2; exit 1; }
    curl -fsSL "https://github.com/louislam/uptime-kuma/releases/download/$version/dist.tar.gz" -o dist.tar.gz
    echo "$dist  dist.tar.gz" | sha256sum -c --quiet
    tar -xzf dist.tar.gz --no-same-owner && rm dist.tar.gz && test -f dist/index.html
    # package install scripts must not run as root
    chown -R kuma: "$new"
    runuser -u kuma -- env HOME=/var/lib/uptime-kuma npm ci --omit=dev --no-audit --no-fund --loglevel=error
    chown -R root: "$new"
    echo "$commit" > .commit
    systemctl stop uptime-kuma 2>/dev/null || true
    # an update migrates the database, which an older version could not read again
    [ ! -e /var/lib/uptime-kuma/data ] || cp -a /var/lib/uptime-kuma/data "/var/lib/uptime-kuma/data-before-$version"
    rm -rf /opt/uptime-kuma && mv "$new" /opt/uptime-kuma
  ' - "$kuma_version" "$kuma_commit" "$kuma_dist"
fi
in_ct sh -c 'cat > /etc/systemd/system/uptime-kuma.service' <<'EOF'
[Unit]
Description=Uptime Kuma
After=network-online.target
Wants=network-online.target

[Service]
User=kuma
WorkingDirectory=/opt/uptime-kuma
Environment=NODE_ENV=production DATA_DIR=/var/lib/uptime-kuma/data/ UPTIME_KUMA_DB_TYPE=sqlite
ExecStart=/usr/bin/node server/server.js
Restart=always
RestartSec=5
UMask=0077
ProtectSystem=strict
ReadWritePaths=/var/lib/uptime-kuma
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

# --- the web page
for f in web.py page.html; do pct push "$container_id" "$script_dir/$f" "$app_dir/$f"; done
in_ct test -e "$env_file" || in_ct sh -c "cat > $env_file && chown root:overview $env_file && chmod 640 $env_file" <<'EOF'
# Uptime Kuma, all optional. The page works without it.
# KUMA_PAGE: slug of the status page with the service checks, whose monitors are named like the containers
KUMA_PAGE=""
# KUMA_PUSH: push monitors as "name=token": collector (silence = the report stopped) and any source
KUMA_PUSH=""
EOF
# what the host calls through `pct exec`, as the page's own user instead of root
in_ct sh -c "cat > /usr/local/bin/overview-web && chmod 755 /usr/local/bin/overview-web" <<EOF
#!/bin/sh
set -a
. $env_file
exec runuser -u overview -- /usr/bin/python3 -B $app_dir/web.py "\$@"
EOF
in_ct sh -c 'cat > /etc/systemd/system/backup-overview-web.service' <<EOF
[Unit]
Description=Backup overview (web page)
After=network-online.target
Wants=network-online.target

[Service]
User=overview
EnvironmentFile=$env_file
ExecStart=/usr/bin/python3 -B $app_dir/web.py serve
Restart=always
RestartSec=5
StateDirectory=backup-overview-web
StateDirectoryMode=0700
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
in_ct systemctl daemon-reload
in_ct systemctl enable --quiet uptime-kuma backup-overview-web
in_ct systemctl restart uptime-kuma backup-overview-web

# --- the host's command and timers
install -D -m 755 "$script_dir/overview.py" "$app_dir/overview.py"
cat >"$work/backup-overview" <<EOF
#!/bin/bash
# written by projects/backrest/install.sh
set -euo pipefail
case "\${1:-report}" in
  login | logout) exec pct exec $container_id -- /usr/local/bin/overview-web "\$@" ;;
  publish) $app_dir/overview.py report --json | pct exec $container_id -- /usr/local/bin/overview-web receive ;;
  *) exec $app_dir/overview.py "\${@:-report}" ;;
esac
EOF
install -m 755 "$work/backup-overview" /usr/local/bin/backup-overview
unit(){ # <name> <description> <command> <when>
  cat >"/etc/systemd/system/$1.service" <<EOF
[Unit]
Description=$2

[Service]
Type=oneshot
ExecStart=/usr/local/bin/backup-overview $3
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=4h
EOF
  cat >"/etc/systemd/system/$1.timer" <<EOF
[Unit]
Description=$2

[Timer]
OnCalendar=$4
Persistent=true

[Install]
WantedBy=timers.target
EOF
}
unit backup-overview "Backup overview: hourly report" publish '*-*-* *:05:00'
unit backup-overview-scan "Backup overview: nightly file lists of slow sources" scan '*-*-* 01:30:00'
systemctl daemon-reload
systemctl enable --quiet --now backup-overview.timer backup-overview-scan.timer
/usr/local/bin/backup-overview publish || die "the report didn't reach the page"

ip="$(in_ct hostname -I | awk '{print $1}')"
answers(){ for _ in $(seq 60); do curl -fsS -o /dev/null -m 3 "$1" 2>/dev/null && return; sleep 2; done; return 1; }
answers "http://$ip:8080/" || die "the page doesn't answer — pct exec $container_id -- journalctl -u backup-overview-web -n 50"
answers "http://$ip:3001/" || die "Uptime Kuma doesn't answer — pct exec $container_id -- journalctl -u uptime-kuma -n 50"
log "overview running, sign in from your workstation: open \"\$(ssh <this host> backup-overview login)\""
log "Uptime Kuma running on http://$ip:3001 — on the first install, create its admin right away: until then anyone in your network could"
log "then connect both in CT $container_id:$env_file and: pct exec $container_id -- systemctl restart backup-overview-web"
