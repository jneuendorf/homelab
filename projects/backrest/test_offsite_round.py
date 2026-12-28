#!/usr/bin/env python3
"""Runs offsite-round.sh against a drive image with a real restic repository, answering its questions.

Needs root on the Proxmox host: `unshare -m python3 test_offsite_round.py`. The mounts stay invisible to the
host. Container, SMART values and kernel messages are simulated, so nothing real is stopped or changed.
"""

import hashlib
import json
import os
import pty
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

if sys.platform != "linux" or os.geteuid() != 0 or not Path("/etc/pve").exists():
    raise SystemExit("skipped: needs root on the Proxmox host")
if os.readlink("/proc/self/ns/mnt") == os.readlink("/proc/1/ns/mnt"):
    raise SystemExit("run it in its own mount namespace: unshare -m python3 test_offsite_round.py")

here = Path(__file__).resolve().parent
tmp = Path(tempfile.mkdtemp(prefix="offsite-test.", dir="/var/tmp"))
drive, image, fake, source = tmp / "drive", tmp / "image", tmp / "bin", tmp / "src"
view = tmp / "view"  # where the simulated container sees the drive
PASSWORD = "test"
HEALTHY = {"smart_status": {"passed": True}}


def sh(*cmd, **more):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **more).stdout.strip()


def restic(*args, repo=drive / "restic"):
    env = os.environ | {"RESTIC_PASSWORD": PASSWORD}
    return sh("restic", "-q", "--no-cache", "-r", str(repo), *args, env=env)


def program(name, body):
    (fake / name).write_text(f"#!/bin/bash\n{body}\n")
    (fake / name).chmod(0o755)


def digest():
    os.sync()
    return hashlib.sha256(image.read_bytes()).hexdigest()


def fakes():
    return os.environ | {"PATH": f"{fake}:{os.environ['PATH']}"}


def put(name, text):
    (tmp / name).write_text(text)


def reset():
    """A connected, unmounted drive with one old backup, and a running container without the drive."""
    while os.path.ismount(drive):
        sh("umount", str(drive))
    for loop in sh("losetup", "-n", "-O", "NAME", "-j", str(image)).split():
        sh("losetup", "-d", loop)
    shutil.copy(tmp / "pristine", image)
    loop = sh("losetup", "-f", "--show", str(image))
    sh("udevadm", "settle")
    for folder in ("round", "state"):
        shutil.rmtree(tmp / folder, ignore_errors=True)
    put("reality", "drive")
    sh("pct", "shutdown", "100", env=fakes())
    sh("pct", "start", "100", env=fakes())
    put("smart", json.dumps(HEALTHY))
    put("kernel", "")
    put("busy", "1")
    return loop


def play(*args, answers="y", password=PASSWORD, backup=("a", "b"), stop_at=None, **variables):
    """→ (exit code, output). Answers each question; `backup` is what "Backrest" backs up when asked."""
    env = (
        fakes()
        | {
            "DRIVE": str(drive),
            "FSTAB": str(tmp / "fstab"),
            "STATE": str(tmp / "round"),
            "CHECK_PERCENT": "100",
            "TERM": "dumb",
        }
        | variables
    )
    pid, fd = pty.fork()
    if pid == 0:
        os.execve(here / "offsite-round.sh", ["offsite-round.sh", *args], env)
    out, handled, prompts = "", 0, 0
    while True:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk.decode(errors="replace")
        question = re.search(
            r"\[y/N\] $|Password of the backup repository: $|finished\. $", out[handled:]
        )
        if not question:
            continue
        handled, text = len(out), question[0]
        if stop_at and stop_at in out:
            os.write(fd, b"\x03")
        elif "y/N" in text:
            os.write(fd, answers.encode() + b"\n")
        elif "Password" in text:
            os.write(fd, password.encode() + b"\n")
        else:
            prompts += 1
            assert prompts < 4, out
            if backup:
                time.sleep(1.1)  # restic's times are compared in seconds
                restic("backup", *(str(source / name) for name in backup))
            os.write(fd, b"\n")
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), out


def refused(why, *, unchanged=True, **options):
    """The round must stop, say why, and not have written to the drive."""
    before = digest()
    code, out = play(**options)
    assert code != 0 and why in out and "SAFE TO UNPLUG" not in out, out
    assert "unexpected error" not in out, out
    assert "Stopped." in out, "it always says in which state things are"
    if unchanged:
        assert digest() == before, f"wrote to the drive although: {why}"
        assert not os.path.ismount(drive) or "MOUNTED (ro)" in out, out
    print(f"ok: {why}")
    return out


def unplugged(loop):
    """Like pulling the plug: the drive's content while it is mounted and just changed."""
    sh("mount", loop, str(drive))
    (drive / "restic" / "left-over").write_text("x")
    os.sync()
    shutil.copy(image, tmp / "pulled")
    sh("umount", str(drive))
    sh("losetup", "-d", loop)
    shutil.copy(tmp / "pulled", image)
    sh("losetup", "-f", str(image))
    sh("udevadm", "settle")
    assert "needs_recovery" in sh("dumpe2fs", "-h", str(image))


def prepare():
    for folder in (drive, view, fake, source / "a", source / "b"):
        folder.mkdir(parents=True)
    for i in range(30):
        (source / "a" / f"ä {i}").write_bytes(os.urandom(3000))
        (source / "b" / f"b'\"{i}").write_bytes(os.urandom(3000))
    sh("truncate", "-s", "200M", str(image))
    sh("mkfs.ext4", "-q", str(image))
    uuid = sh("blkid", "-p", "-o", "value", "-s", "UUID", str(image))
    put("fstab", f"UUID={uuid} {drive} ext4 noauto 0 2\n")
    sh("mount", "-o", "loop", str(image), str(drive))
    restic("init")
    restic("backup", str(source / "a"))
    sh("umount", str(drive))
    sh("udevadm", "settle")
    shutil.copy(image, tmp / "pristine")

    put(
        "overview.toml",
        f"""
[device.pool]
[device.drive]
mount = "{drive}"
offsite = true
[destination.offsite-repo]
device = "drive"
[strategy.all]
to = [{{ destination = "offsite-repo", every = "30d" }}]
[source.a]
device = "pool"
path = "{source}/a"
strategy = "all"
[source.b]
device = "pool"
path = "{source}/b"
strategy = "all"
""",
    )
    program(
        "backup-overview",
        f'[ ! -e {tmp}/problem ] || [ "$1" != report ] || {{ cat {tmp}/problem; exit; }}\n'
        f'[ "$1" = publish ] || exec python3 -B {here}/overview.py --config {tmp}/overview.toml --state {tmp}/state "$@"',
    )
    program("smartctl", f"cat {tmp}/smart")
    program("journalctl", f"cat {tmp}/kernel")
    # The container is a process with its own mounts, connected to ours like Proxmox does it. Like the
    # real one, it keeps running with every file it inherited.
    sh("mount", "--make-rshared", "/")  # only within this test's own namespace
    program(
        "container",
        f"""[ "$(cat {tmp}/reality)" = drive ] || mount --make-rprivate /
mount --bind {drive} {view}
touch {tmp}/up
exec sleep 98765""",
    )
    program(
        "pct",
        f"""pid="$(pgrep -xf 'sleep 98765' || true)"
case "$1 $3 $4" in
  config*) echo "hostname: backrest"; echo "mp2: {drive},mp={drive}" ;;
  status*) [ -n "$pid" ] && echo "status: running" || echo "status: stopped" ;;
  shutdown*) [ -z "$pid" ] || kill "$pid"; while pgrep -xf 'sleep 98765' >/dev/null; do sleep 0.05; done
    echo x >> {tmp}/shutdowns ;;
  start*) rm -f {tmp}/up
    setsid unshare -m --propagation slave {fake}/container >/dev/null 2>&1 </dev/null &
    until [ -e {tmp}/up ]; do sleep 0.05; done; sleep 0.1 ;;
  "exec -- cat") nsenter -t "$pid" -m cat /proc/self/mounts | awk '$2 == "{view}" {{$2 = "{drive}"; print}}' ;;
  "exec -- pgrep") exit "$(cat {tmp}/busy)" ;;
  "exec -- hostname") echo 192.0.2.1 ;;
esac""",
    )


def tests():
    # --- everything that must stop the round before anything is written
    loop = reset()
    sh("losetup", "-d", loop)
    sh("udevadm", "settle")
    refused("the off-site drive isn't connected")
    reset()
    put("smart", json.dumps({"smart_status": {"passed": False}}))
    refused("the drive itself reports that it is failing")
    ata = [{"id": 197, "name": "Current_Pending_Sector", "raw": {"value": 8}}]
    put("smart", json.dumps(HEALTHY | {"ata_smart_attributes": {"table": ata}}))
    refused("Current_Pending_Sector: 8")
    put("smart", json.dumps(HEALTHY | {"nvme_smart_health_information_log": {"media_errors": 3}}))
    refused("media_errors: 3")
    put("smart", "")
    refused("Continue without knowing its health?", answers="n")
    loop = reset()
    sh("debugfs", "-w", "-R", "ssv state 2", loop)
    refused("the drive's file system has problems")
    loop = reset()
    sh("debugfs", "-w", "-R", "clri <2>", loop)  # the root folder is gone
    refused("the drive's file system is damaged")
    unplugged(reset())
    refused(
        "Continue: run", answers="n"
    )  # everything was checked, but nothing written without a yes
    loop = reset()
    sh("mount", "-o", "ro", loop, str(drive))
    put("busy", "0")
    refused("Backrest is working right now")
    reset()
    refused("no access to the repository", password="wrong")
    reset()
    name = Path(reset()).name
    put("kernel", f"I/O error, dev {name}, sector 5 op 0x0\n")
    refused("the kernel reported errors for this drive")

    loop = reset()
    sh("mount", "-o", "ro", loop, str(drive))
    put("fstab.gone", (tmp / "fstab").read_text().replace("UUID=", "UUID=0"))
    refused("disconnected while it was mounted", FSTAB=str(tmp / "fstab.gone"))

    # --- a damaged repository
    loop = reset()
    sh("mount", loop, str(drive))
    pack = max((drive / "restic" / "data").rglob("*"), key=lambda p: p.stat().st_size * p.is_file())
    pack.chmod(0o600)
    pack.write_bytes(os.urandom(pack.stat().st_size))
    sh("umount", str(drive))
    refused("the repository is damaged")

    # --- problems after the checks
    reset()
    put("reality", "separate")
    sh("pct", "shutdown", "100", env=fakes())
    sh("pct", "start", "100", env=fakes())
    refused("the container doesn't see the drive", unchanged=False)
    reset()
    out = refused("the backup is incomplete", unchanged=False, backup=("a",))
    assert "✗ b: 0 files stored" in out, out

    reset()
    play(stop_at="Backup Now")
    put(
        "problem",
        json.dumps(
            {
                "containers": [{"id": 100, "problems": ["/x: sees nothing"]}],
                "destinations": {"offsite-repo": {"needed": 1, "free": 9, "space": "fits"}},
            }
        ),
    )
    for _ in range(2):
        refused("/x: sees nothing", unchanged=False)
    (tmp / "problem").unlink()

    # --- interrupted while the backup runs, then continued without repeating the check
    reset()
    put("shutdowns", "")
    code, out = play(stop_at="Backup Now")
    assert code == 130 and "still MOUNTED (rw)" in out, out
    code, out = play()
    assert "already checked since it was connected" in out and "reading back" not in out, out
    assert code == 0 and "SAFE TO UNPLUG" in out and not os.path.ismount(drive), out
    assert "restored 2 random files, all identical" in out and "unexpected error" not in out, out
    assert "running" in sh("pct", "status", "100", env=fakes())
    assert (tmp / "shutdowns").read_text() == "", "the container keeps running all the time"
    print("ok: interrupted, continued and finished")
    code, out = play(stop_at="Password")
    assert "already running" not in out and "Checking the drive" in out, out
    print("ok: a released drive is checked again")

    # --- last unplugged without unmounting: check, recover, check again, back up
    unplugged(reset())
    code, out = play()
    assert code == 0 and "SAFE TO UNPLUG" in out and out.count("reading back") == 2, out
    assert "needs_recovery" not in sh("dumpe2fs", "-h", str(image))
    print("ok: recovered after unplugging without unmounting")

    # --- giving up
    reset()
    code, out = play(answers="n")
    assert code != 0 and "MOUNTED (ro)" in out, "without a yes, the drive never becomes writable"
    play(stop_at="Backup Now")
    code, out = play("unplug")
    assert code == 0 and "SAFE TO UNPLUG" in out and not os.path.ismount(drive), out
    code, out = play("unplug")
    assert code == 0 and "SAFE TO UNPLUG" in out, "can be repeated"
    loop = reset()
    sh("pct", "shutdown", "100", env=fakes())
    sh("mount", loop, str(drive))
    sh("pct", "start", "100", env=fakes())
    code, out = play("unplug")
    assert code == 0 and "still holds the drive, restarting it" in out, out
    print("ok: unplug")


try:
    prepare()
    tests()
finally:
    subprocess.run(["pkill", "-xf", "sleep 98765"], check=False)
    while os.path.ismount(drive):
        sh("umount", str(drive))
    for left in sh("losetup", "-n", "-O", "NAME", "-j", str(image)).split():
        sh("losetup", "-d", left)
    shutil.rmtree(tmp)
print("ok")
