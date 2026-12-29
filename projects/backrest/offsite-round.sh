#!/usr/bin/env bash
# One off-site round: check the drive → back up → prove that it can be restored → safe to unplug.
# Run as root in a terminal on the Proxmox HOST, with the drive connected:
#
#   ssh -t pve /opt/homelab/projects/backrest/offsite-round.sh
#
#   offsite-round.sh          the whole round. Asks before every step that changes something
#   offsite-round.sh unplug   only release the drive safely, e.g. after giving up halfway
#
# Safe to stop at any time (Ctrl-C) and to run again: it looks at the current state and continues. The long
# repository check isn't repeated as long as the drive stays connected. Nothing is written to the drive
# before all checks have passed, and nothing on it is ever deleted or repaired from here.
# The backup itself is started in Backrest, so that it appears in its history. Its container keeps running:
# it sees the drive as soon as the host mounts it, and lets go of it when the host unmounts it.
set -Eeuo pipefail

CONTAINER="${CONTAINER:-100}"                 # runs Backrest
DRIVE="${DRIVE:-/mnt/ssd-offsite}"            # its UUID comes from fstab, so no other drive is accepted
FSTAB="${FSTAB:-/etc/fstab}"
DESTINATION="${DESTINATION:-offsite-repo}"    # name in /etc/backup-overview.toml
CHECK_PERCENT="${CHECK_PERCENT:-10}"          # share of the stored data to read back
STATE="${STATE:-/run/offsite-round}"          # what already passed; gone after a reboot or reconnecting
REPO="$DRIVE/restic"

log(){  printf '\033[1;32m[+]\033[0m %s\n' "$*"; }
warn(){ printf '\033[1;33m[!]\033[0m %s\n' "$*" >&2; }
step(){ printf '\n\033[1m== %s\033[0m\n' "$*"; }
# die <what is wrong> <expected> <found> <what to do>
die(){
  printf '\n\033[1;31m[x] %s\033[0m\n' "$1" >&2
  [ -z "${2:-}" ] || printf '    expected: %s\n' "$2" >&2
  [ -z "${3:-}" ] || printf '    found:    %s\n' "${3//$'\n'/$'\n'              }" >&2
  [ -z "${4:-}" ] || printf '    next:     %s\n' "$4" >&2
  exit 1
}
confirm(){ local answer; read -rp "$1 [y/N] " answer; [[ "$answer" = [yY]* ]]; }

# --- looking at the current state ----------------------------------------------------------------

mounted(){ mountpoint -q "$DRIVE"; }
mount_mode(){ findmnt -n -o OPTIONS --mountpoint "$DRIVE" | tail -1 | cut -d, -f1; }   # ro or rw
ct_status(){ pct status "$CONTAINER" | awk '{print $2}'; }
# file system that the container sees at the drive's path; "zfs" would be the empty folder on the pool
ct_sees(){ pct exec "$CONTAINER" -- cat /proc/mounts | awk -v at="$DRIVE" '$2 == at {t = $3} END {print t}'; }

# Printed whenever the script ends early, so that nobody has to guess what state things are in.
work=""; finished=""
on_exit(){
  local code=$?
  if [ -n "$work" ]; then rm -rf -- "$work"; fi
  [ -z "$finished" ] || return 0
  {
    echo
    if mounted; then echo "Stopped. The drive is still MOUNTED ($(mount_mode)): don't unplug it yet."
    else echo "Stopped. The drive isn't mounted."; fi
    echo "Container $CONTAINER: $(ct_status)."
    echo "Continue: run $0 again.  Give up: $0 unplug"
  } >&2
  exit "$code"
}
preconditions(){
  [ "$(id -u)" -eq 0 ] || { echo "must run as root on the Proxmox host" >&2; exit 1; }
  [ -t 0 ] || { echo "needs a terminal to ask questions: ssh -t <host> $0" >&2; exit 1; }
  local tool
  for tool in pct restic smartctl dumpe2fs e2fsck findmnt lsblk python3 backup-overview flock; do
    command -v "$tool" >/dev/null || { echo "$tool is missing" >&2; exit 1; }
  done
  exec 9>"$STATE.lock"
  flock -n 9 || { echo "another round is already running" >&2; exit 1; }
  trap on_exit EXIT
  trap 'warn "unexpected error in line $LINENO: $BASH_COMMAND"' ERR
  trap 'exit 130' INT TERM HUP

  local name; name="$(pct config "$CONTAINER" | awk '/^hostname:/ {print $2}')"
  [ "$name" = backrest ] || die "container $CONTAINER isn't the backup container" backrest "${name:-nothing}"
  grep -qE "^mp[0-9]+: $DRIVE,mp=$DRIVE(,|$)" < <(pct config "$CONTAINER") ||
    die "container $CONTAINER doesn't get the drive" "a mount point $DRIVE,mp=$DRIVE" "none in its config"
}

# --- the drive -----------------------------------------------------------------------------------

find_drive(){
  local source; source="$(findmnt --tab-file "$FSTAB" -n -o SOURCE --target "$DRIVE" || true)"
  [[ "$source" = UUID=* ]] || die "$FSTAB doesn't say which drive belongs to $DRIVE" "UUID=…" "${source:-no entry}"
  device="/dev/disk/by-uuid/${source#UUID=}"
  if [ ! -b "$device" ] && mounted; then
    die "the drive was disconnected while it was mounted" "$device" "gone" \
      "umount $DRIVE, reconnect it and run this again: it looks for damage before writing anything"
  fi
  [ -b "$device" ] || die "the off-site drive isn't connected" "a drive with $source" "none" \
    "connect it, wait a few seconds and run this again"
  device="$(realpath "$device")"
  local type; type="$(lsblk -dno FSTYPE "$device")"
  [ "$type" = ext4 ] || die "unexpected file system on $device" ext4 "$type"
  if mounted; then
    local current; current="$(findmnt -n -o SOURCE --mountpoint "$DRIVE" | tail -1)"
    [ "$(realpath "$current")" = "$device" ] ||
      die "something else is mounted at $DRIVE" "$device" "$current"
  fi
  disk="$(lsblk -no PKNAME "$device" | head -1)"; disk="${disk:-$(basename "$device")}"
  # the kernel numbers every connection of a disk, so a reconnected drive is checked again
  local connection; connection="$(cat "/sys/block/$disk/diskseq")"
  if [ "$(cat "$STATE/connection" 2>/dev/null)" != "$connection" ]; then
    rm -rf -- "${STATE:?}"; mkdir -m 700 "$STATE"
    date +%s > "$STATE/started"; echo "$connection" > "$STATE/connection"
  fi
  log "found the drive: $device on $disk"
}

# SMART: what the drive knows about its own defects.
check_health(){
  local json verdict type
  for type in auto sntasmedia sat; do # smartctl doesn't recognize every USB adapter by itself
    json="$(smartctl -j -a -d "$type" "/dev/$disk" 2>/dev/null || true)"
    ! grep -q '"smart_status"' <<<"$json" || break
  done
  verdict="$(python3 -c '
import json, sys
try: d = json.load(sys.stdin)
except ValueError: d = {}
bad, warn = [], []
if d.get("smart_status", {}).get("passed") is False: bad.append("the drive itself reports that it is failing")
nvme = d.get("nvme_smart_health_information_log", {})
for key in ("critical_warning", "media_errors"):
    if nvme.get(key): bad.append(f"{key}: {nvme[key]}")
for a in d.get("ata_smart_attributes", {}).get("table", []):
    value = a["raw"]["value"]
    if a["id"] in (5, 187, 197, 198) and value: bad.append("{}: {}".format(a["name"], value))
    if a["id"] == 199 and value: warn.append(f"{value} transfer errors so far, usually caused by the cable")
if "smart_status" not in d: print("unknown")
elif bad: print("bad " + ", ".join(bad))
else: print("good " + ", ".join(warn))' <<<"$json")"
  case "$verdict" in
    good*) log "the drive reports no defects"; [ "$verdict" = "good " ] || warn "${verdict#good }" ;;
    bad*) die "the drive reports defects" "no defects" "${verdict#bad }" \
      "don't write to it. Copy what is readable to a new drive" ;;
    *) warn "the drive's health can't be read (common with USB adapters)."
      confirm "Continue without knowing its health?" || exit 1 ;;
  esac
}

# After unplugging without unmounting, the last changes are still in the file system's journal. Mounting would
# write them back, even read-only. So the checks use "noload", which leaves the journal alone, and it is only
# recovered when the drive becomes writable anyway.
needs_recovery(){ grep -qE '^Filesystem features:.*needs_recovery' < <(dumpe2fs -h "$device" 2>/dev/null); }
check_filesystem(){
  local info; info="$(dumpe2fs -h "$device" 2>/dev/null)"
  local state; state="$(sed -n 's/^Filesystem state: *//p' <<<"$info")"
  if [ "$state" != clean ] || grep -qE '^FS Error count: *[1-9]' <<<"$info"; then
    die "the drive's file system has problems" "clean, no recorded errors" \
      "$(grep -E '^Filesystem (state|features)|^FS Error|^(First|Last) error' <<<"$info")" \
      "look at it without changing anything: e2fsck -fn $device"
  fi
  e2fsck -fn "$device" >"$work/fsck" 2>&1 || # only reads
    die "the drive's file system is damaged" "e2fsck finds nothing serious" "$(tail -15 "$work/fsck")" \
      "don't write to it. Copy what is readable to another drive first"
  if needs_recovery; then warn "it was last unplugged without unmounting. Its structure is intact, continuing read-only"
  else log "the file system is clean"; fi
}

# Read errors and lost USB connections since this round began. The drive had I/O errors in September.
check_kernel(){
  local messages; messages="$(journalctl -k -o cat --since "@$(cat "$STATE/started")")"
  local errors; errors="$(grep -E "(I/O|medium) error.* dev $disk|EXT4-fs (error|warning).*$(basename "$device")" <<<"$messages" | tail -5 || true)"
  [ -z "$errors" ] || die "the kernel reported errors for this drive" "none" "$errors" \
    "don't write to it. Try another cable and port, then check it again"
  local resets; resets="$(grep -cE 'usb .*(reset|disconnect)' <<<"$messages" || true)"
  if [ "$resets" -gt 0 ]; then
    warn "USB connections were reset or lost $resets time(s) since this round began"
    confirm "Continue anyway? If it was this drive, change the cable first" || exit 1
  fi
}

# --- the container ---------------------------------------------------------------------------------

require_idle(){
  [ "$(ct_status)" = running ] || return 0
  local code=0; pct exec "$CONTAINER" -- pgrep -x restic >/dev/null || code=$?
  case "$code" in
    0) die "Backrest is working right now" "no running restic" "a backup, check or prune" \
      "wait until it has finished (see Backrest), then run this again" ;;
    1) ;;
    *) die "can't tell whether Backrest is working" "pgrep exits with 0 or 1" "$code" ;;
  esac
}
start_container(){
  [ "$(ct_status)" = running ] || pct start "$CONTAINER" 9>&- # or the container would keep our lock
  local _; for _ in $(seq 30); do pct exec "$CONTAINER" -- systemctl is-active --quiet backrest && return; sleep 1; done
  die "Backrest doesn't start in container $CONTAINER" active "not active after 30 s" \
    "pct exec $CONTAINER -- journalctl -u backrest -n 30"
}
# Whether any process still sees the drive, e.g. in a container that was started while it was mounted.
# Such a container keeps the drive in use although it looks unmounted on the host.
held(){
  local number; number="$(lsblk -dno MAJ:MIN "$device" | tr -d ' ')"
  grep -qsE "^[0-9]+ [0-9]+ $number " /proc/[0-9]*/mountinfo
}
unmount(){
  if mounted; then
    require_idle
    umount "$DRIVE" || die "the drive is still in use" "" "$(fuser -vm "$DRIVE" 2>&1 || true)" "close these programs"
    ! mounted || die "something is still mounted at $DRIVE" "nothing" "$(findmnt -n --mountpoint "$DRIVE")"
  fi
  if held && [ "$(ct_status)" = running ]; then
    require_idle
    log "container $CONTAINER still holds the drive, restarting it"
    pct shutdown "$CONTAINER" --timeout 120
    start_container
  fi
  ! held || die "something still holds the drive" "nothing" "$(grep -lsE " $(lsblk -dno MAJ:MIN "$device" | tr -d ' ') " /proc/[0-9]*/mountinfo | head -5)" \
    "find out which program this is, or shut the host down before unplugging"
}
mount_drive(){ # ro or rw
  local options="$1"; [ "$1" = rw ] || options=ro,noload
  mount -t ext4 -o "$options" "$device" "$DRIVE"
  [ "$(mount_mode)" = "$1" ] || die "the drive is mounted differently than requested" "$1" "$(mount_mode)"
}

# --- the repository --------------------------------------------------------------------------------

# --no-lock: only reads, also from a read-only drive
repo(){ restic -r "$REPO" --no-lock "$@"; }
ask_password(){
  [ -z "${RESTIC_PASSWORD:-}" ] || return 0
  [ -f "$REPO/config" ] || die "there is no repository on the drive" "$REPO/config" "$(ls -A "$DRIVE")"
  local try
  for try in 1 2 3; do
    read -rsp "Password of the backup repository: " RESTIC_PASSWORD; echo
    export RESTIC_PASSWORD
    if [ -n "$RESTIC_PASSWORD" ] && repo cat config >/dev/null 2>"$work/error"; then return; fi
    grep -q 'wrong password' "$work/error" || [ -z "$RESTIC_PASSWORD" ] ||
      die "the repository can't be opened" "" "$(tail -3 "$work/error")"
    warn "wrong password ($try of 3)"
  done
  die "no access to the repository" "the right password" "3 wrong ones"
}
# sets snapshot, snapshot_time (seconds) and snapshot_day of the newest backup
newest_backup(){
  repo snapshots --json > "$work/snapshots"
  read -r snapshot snapshot_time snapshot_day < <(python3 -c '
import datetime, json, sys
found = [(datetime.datetime.fromisoformat(s["time"]), s["id"]) for s in json.load(open(sys.argv[1])) or []]
if found: print(max(found)[1], int(max(found)[0].timestamp()), max(found)[0].strftime("%Y-%m-%d"))
else: print("none 0 never")' "$work/snapshots")
}
save_list(){ # tells the overview what the newest backup really contains
  repo ls --json "$snapshot" > "$work/list"
  backup-overview import "$DESTINATION" < "$work/list"
}

# --- the round -------------------------------------------------------------------------------------

check_before_writing(){
  if [ -e "$STATE/checked" ]; then log "drive and repository were already checked since it was connected"; return; fi
  step "Checking the drive, without writing to it"
  check_health
  unmount
  check_filesystem
  start_container # before mounting, so that it doesn't hold the drive later
  mount_drive ro
  ask_password
  newest_backup
  [ "$snapshot" != none ] || die "the repository contains no backups" "at least one" none
  log "newest backup: $snapshot_day"
  log "reading back $CHECK_PERCENT % of the stored data, this takes a while"
  repo check --read-data-subset="$CHECK_PERCENT%" ||
    die "the repository is damaged" "no errors were found" "see above" \
      "don't back up, prune or repair. Copy what is readable to another drive first"
  check_kernel
  touch "$STATE/checked"
}

check_space(){
  step "Checking the space"
  newest_backup
  [ "$snapshot" = none ] || save_list # so that only what is missing counts as needed
  local verdict needed free
  read -r needed free verdict < <(backup-overview report --json | python3 -c '
import json, sys
d = json.load(sys.stdin)["destinations"][sys.argv[1]]
print(round(d["needed"] / 1e9), round((d["free"] or 0) / 1e9), d["space"])' "$DESTINATION")
  case "$verdict" in
    fits) log "fits: needs about $needed GB, $free GB are free" ;;
    "may not fit") die "the backup may not fit" "about $needed GB plus a reserve" "$free GB free" "free some space, or use a larger drive" ;;
    *) warn "space is $verdict: needs about $needed GB, $free GB are free"
      confirm "Back up anyway?" || exit 1 ;;
  esac
}

attach(){
  if mounted && [ "$(mount_mode)" = rw ] && [ "$(ct_status)" = running ] && [ "$(ct_sees)" = ext4 ]; then
    log "the container already sees the drive"
  else hand_over; fi
  # Always, also when continuing. Folders can be empty in the container
  # although the host has files there
  local problems; problems="$(backup-overview report --json | python3 -c '
import json, sys
for c in json.load(sys.stdin)["containers"]:
    if c["id"] == int(sys.argv[1]): print("\n".join(c["problems"]))' "$CONTAINER")"
  [ -z "$problems" ] || die "the container doesn't see the same files as the host" "no differences" "$problems" \
    "bind mounts leave out nested datasets. Add one for each: pct set $CONTAINER --mpN <folder>,mp=<folder>,ro=1"
  log "the container sees the drive and all folders"
}
hand_over(){
  step "Handing the drive to Backrest"
  confirm "All checks passed. Make the drive writable?" || exit 1
  unmount
  if needs_recovery; then
    confirm "Write back the changes that were left when it was unplugged? This is needed before using it" || exit 1
    local code=0; e2fsck -fp "$device" || code=$? # -p only makes safe repairs; 1 = done, more = it needs a decision
    [ "$code" -le 1 ] || die "the file system can't be recovered safely" "e2fsck exits with 0 or 1" "$code" \
      "don't run e2fsck -y. Copy what is readable to another drive first"
    rm -f "$STATE/checked" # the files may have changed, so check them once more
    log "recovered, checking the backups again"
    check_before_writing
    unmount
  fi
  start_container
  mount_drive rw
  [ "$(ct_sees)" = ext4 ] || die "the container doesn't see the drive" ext4 "$(ct_sees)" "don't back up now"
}

back_up(){
  step "Backing up"
  while newest_backup; [ "$snapshot_time" -lt "$(cat "$STATE/started")" ]; do
    echo "Open Backrest (http://$(pct exec "$CONTAINER" -- hostname -I | awk '{print $1}'):9898), select the plan and click \"Backup Now\"."
    echo "This can take hours. You can also leave with Ctrl-C and run this script again afterwards."
    read -rp "Press Enter when Backrest says that the backup has finished. "
    newest_backup
    [ "$snapshot_time" -ge "$(cat "$STATE/started")" ] || warn "no new backup yet, the newest is from $snapshot_day"
  done
  log "new backup: ${snapshot:0:8}"
}

# "Backup succeeded" only means that restic saved what it could see. So compare with the originals.
prove(){
  step "Comparing the backup with the originals"
  save_list
  backup-overview report --json > "$work/report"
  # one unchanged random file per source; complains about sources that are missing in the backup
  python3 - "$work/list" "$work/report" "$DESTINATION" > "$work/samples" <<'PY' || die "the backup is incomplete" "" "see above" "keep all originals. Compare the plan's paths and excludes in Backrest with the sources above, then back up again"
import json, os, random, sys

files, failed = [], False
with open(sys.argv[1]) as f:
    for line in f:
        node = json.loads(line)
        if node.get("type") == "file":
            files.append((node["path"], node.get("size", 0)))
for name, source in json.load(open(sys.argv[2]))["sources"].items():
    target = next((t for t in source["targets"] if t["name"] == sys.argv[3]), None)
    if not target:
        continue
    root = source["path"].rstrip("/") + "/"
    stored = [(p, size) for p, size in files if p.startswith(root)]
    differs = target.get("missing", 0) + target.get("changed", 0)
    total = source["files"] or 0
    if not stored or "missing" not in target or differs > max(50, total / 100):
        print(f"    ✗ {name}: {len(stored):,} files stored, {differs:,} of {total:,} missing or changed", file=sys.stderr)
        failed = True
        continue
    print(f"    ✓ {name}: {len(stored):,} files stored, {differs:,} new or changed since", file=sys.stderr)
    random.shuffle(stored)
    stored.sort(key=lambda s: s[1] if s[1] > 20e6 else 0)  # large files only if there are no others
    same = (p for p, size in stored if size and os.path.isfile(p) and os.path.getsize(p) == size)
    print(next(same, ""), end="\0")
sys.exit(failed)
PY
  local file count=0
  while IFS= read -r -d '' file <&3; do
    [ -n "$file" ] || { warn "no suitable file for a test in one of the sources"; continue; }
    repo dump "$snapshot" "$file" 2>"$work/error" | cmp -s - "$file" ||
      die "a restored file differs from the original" "$file" "$(cat "$work/error")" \
        "if you just changed that file, run this again. Otherwise don't trust this backup"
    count=$((count + 1))
  done 3< "$work/samples"
  [ "$count" -gt 0 ] || die "nothing was restored for the test" "at least one file" 0
  log "restored $count random files, all identical to the originals"
  repo check || die "the repository is damaged after the backup" "no errors were found" "see above" "don't delete any originals"
  check_kernel
  backup-overview mark "$DESTINATION" checked
}

release(){
  step "Releasing the drive"
  unmount
  start_container
  rm -rf -- "${STATE:?}"
  log "SAFE TO UNPLUG"
}

preconditions
work="$(mktemp -d /var/tmp/offsite-round.XXXXXX)" # only readable for root: the lists contain file names
export RESTIC_CACHE_DIR="$work/cache"
unset RESTIC_PASSWORD
case "${1:-}" in
  "")
    find_drive
    backup-overview mark "$DESTINATION" home
    check_before_writing
    ask_password
    newest_backup
    if [ "$snapshot_time" -lt "$(cat "$STATE/started")" ]; then check_space; attach; fi
    back_up
    prove
    confirm "Everything passed. Release the drive now?" || exit 0
    release
    backup-overview publish
    log "once the drive has left the house: backup-overview mark $DESTINATION away && backup-overview publish"
    ;;
  unplug) find_drive; release ;;
  *) echo "usage: $0 [unplug]" >&2; exit 2 ;;
esac
finished=1
