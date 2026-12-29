"""Self-check for the verdicts of the backup overview. Run: python3 test_overview.py"""

import copy
import json
import os
import shutil
import sys
import tempfile
import tomllib
from pathlib import Path

here = Path(__file__).parent
sys.path.insert(0, str(here))
import overview as o

NOW = 1_800_000_000
FILES = {f"a/{i}": (100, NOW - 10 * o.DAY) for i in range(30)}


def status(files=FILES, backup=FILES, age=1, checked: int | None = NOW, planned=False, every=30):
    saved = None if backup is None else {"time": NOW - age * o.DAY, "files": backup}
    return o.destination_status(
        files, saved, planned=planned, checked=checked, every=every, now=NOW
    )


def target(name, device, offsite=False, **kw):
    return status(**kw) | {"name": name, "device": device, "offsite": offsite}


def state(*targets, files=FILES, accept=None, errors=(), backups=()):
    return o.source_state(
        o.source_problem(files, list(errors), backups), files is not None, "pool", targets, accept
    )[0]


# --- one destination: compared by content list, not by "the job succeeded"
assert status()["status"] == "current"
newer = FILES | {"a/1": (100, NOW), "b/new": (50, NOW)}
s = status(files=newer)
assert (s["status"], s["missing"], s["changed"], s["bytes"]) == ("behind", 1, 1, 150)
assert status(files=newer, age=31)["status"] == "overdue"
assert status(age=300)["status"] == "current", "an old backup of unchanged files is complete"
assert status(backup={})["status"] == "absent"
assert status(backup={}, checked=None)["status"] == "absent", (
    "a missing check must not hide a missing backup"
)
assert status(backup=None)["status"] == "unknown"
assert status(files=None)["status"] == "unknown"
assert status(checked=None)["status"] == "unknown"
assert status(checked=NOW - 46 * o.DAY)["status"] == "unknown"
assert status(planned=True)["status"] == "planned"
fewer = {k: v for k, v in FILES.items() if k != "a/1"}
s = status(files=fewer)
assert (s["status"], s["deleted_at_source"]) == ("current", 1), (
    "files kept after deletion aren't a problem"
)

# --- 3-2-1 over all destinations
onsite, away = target("onsite", "ssd-a"), target("offsite", "ssd-b", offsite=True)
assert state(onsite, away) == "safe"
assert state(onsite, target("offsite", "ssd-b")) == "at risk", (
    "a drive that is at home isn't off-site"
)
assert state(away) == "at risk", "2 of 3 copies"
assert state(away, accept="replaceable") == "accepted", "never 'safe'"
assert state(accept="replaceable") == "at risk", "accepting needs at least one backup"
assert state(target("same", "pool"), away) == "at risk", "two folders on one device are one copy"
assert state(target("onsite", "ssd-a", planned=True), away) == "at risk"
assert state(onsite, target("offsite", "ssd-b", offsite=True, files=newer)) == "behind"
assert state(onsite, target("offsite", "ssd-b", offsite=True, files=newer, age=31)) == "at risk"
assert state(onsite, target("offsite", "ssd-b", offsite=True, checked=None)) == "unknown"
assert state(target("offsite", "ssd-b", backup={}), accept="replaceable") == "at risk", (
    "accept doesn't cover absent"
)
assert state(onsite, away, files=None) == "unknown"
unproven = target("offsite", "ssd-b", backup=None)
why = o.source_state(None, True, "pool", [unproven], None)[1][0]
assert why.startswith("1 of 3 copies confirmed"), "an unproven backup isn't a copy"
partial = target("offsite", "ssd-b", files=newer)
assert o.source_state(None, True, "pool", [partial], None)[1][0].startswith("1 of 3"), (
    "nor is an incomplete one"
)

# --- a broken source is an alarm, not "nothing to back up"
assert state(onsite, away, files={}) == "at risk"
assert state(onsite, away, errors=["x: Permission denied"]) == "at risk"
few = dict(list(FILES.items())[:10])
assert state(onsite, away, files=few, backups=[{"files": FILES}]) == "at risk"

# --- empty folders in a container: datasets nested in a bind mount, and a drive mounted too late
host = [
    ("root", "/"),
    ("bulk", "/rpool/bulk"),
    ("docs", "/rpool/bulk/docs"),
    ("photos", "/rpool/bulk/photos"),
]
inside = [("ct", "/"), ("bulk", "/rpool/bulk")]
bind = [("/rpool/bulk", "/rpool/bulk")]
assert [p.split(":")[0] for p in o.mount_problems(bind, host, inside)] == [
    "/rpool/bulk/docs",
    "/rpool/bulk/photos",
]
assert o.mount_problems(bind, host, [*inside, *host[2:]]) == []
assert o.mount_problems([("/rpool/bulk/docs", "/srv")], host, [("ct", "/"), ("docs", "/srv")]) == []
late = [("root", "/"), ("usb", "/mnt/off")]
assert o.mount_problems([("/mnt/off", "/mnt/off")], late, [("ct", "/"), ("root", "/mnt/off")])
plugged_in = [("ct", "/"), ("root", "/mnt/off"), ("usb", "/mnt/off")]
assert o.mount_problems([("/mnt/off", "/mnt/off")], late, plugged_in) == [], "the last mount counts"

assert o.uses([("/d/docs/uni", "/x")], "/d/docs") and o.uses([("/d", "/x")], "/d/docs")
assert not o.uses([("/d/photos", "/x")], "/d/docs")

# --- undeclared data is reported, also next to a source in a partly covered folder
tree = {"/d": ["docs", "new", ".DS_Store", "tmp"], "/d/docs": ["a", "b"]}
assert o.unassigned(["/d"], ["/d/docs/a", "/d/tmp"], tree.__getitem__) == ["/d/docs/b", "/d/new"]
assert o.within("/d/docs2", "/d/docs") is False and o.within("/d", "/") is True

# --- space, with 5 % reserve
assert o.space(100, 1000, 1000) == "fits"
assert o.space(900, 1000, 1000) == "tight"
assert o.space(960, 1000, 1000) == "may not fit"
assert o.space(1, None, None) == "unknown"

# --- container configs: only bind mounts, without the config's old snapshots
ct = o.parse_container(
    "#x: y\nhostname: web\nmp0: /a/b,mp=/b,ro=1\nmp2: /a/c,mp=/e\nmp1: local-zfs:subvol-1-disk-1,mp=/c\n"
    "rootfs: local-zfs:subvol-1-disk-0,size=8G\n\n[old]\nhostname: old\nmp5: /z,mp=/z\n"
)
assert ct == {
    "name": "web",
    "binds": [("/a/b", "/b"), ("/a/c", "/e")],
    "read_only": ["/b"],
    "disk": "subvol-1-disk-0",
}

# --- the storage map draws the nesting, and a mount belongs to the innermost dataset around it
assert o.tree(["p", "p/a", "p/a/x", "p/a/y", "p/b", "p/b/z", "q"]) == [
    *("", "├─ ", "│  ├─ ", "│  └─ ", "└─ ", "   └─ ", "")
]
nested = [{"mount": m} for m in ("/", "/d", "/d/docs", "none")]
assert o.roots_of({"path": "/d/docs/uni"}, nested) == ["/d/docs"]
assert o.roots_of({"path": "/d/docs2"}, nested) == ["/d"]
assert o.roots_of({"path": "/mnt/usb"}, nested) == [], "a folder on a drive isn't on ZFS"
checks = [c["command"] for c in o.manual_checks({"name": "p/a b", "mount": "/d/a b"}, 7)]
assert "findmnt -T '/d/a b'" in checks and "zfs list -t snapshot 'p/a b'" in checks
assert len(o.manual_checks(None, None)) == len(checks) - 3, "works without a source or container"

# --- reading `restic ls --json`, compared with a scan of the same folder
with tempfile.TemporaryDirectory() as tmp:
    root = os.path.realpath(tmp) + "/src"
    os.makedirs(root + "/ä b/.Trashes")
    for name in ("ä b/f.txt", "empty", ".DS_Store", "ä b/.Trashes/x"):
        Path(root, name).write_text("" if name == "empty" else "hi")
    os.symlink("empty", root + "/link")
    found, errors = o.scan(root)
    for name, tag in (("cache", b"Signature: 8a477f597d28d172789f06886806bc55\n"), ("fake", b"no")):
        os.makedirs(f"{root}/{name}/sub")
        Path(root, name, "CACHEDIR.TAG").write_bytes(tag)
        Path(root, name, "sub/x").write_text("x")
    cached = {p for p in o.scan(root)[0] if p.startswith(("cache/", "fake/"))}
    assert cached == {"cache/CACHEDIR.TAG", "fake/CACHEDIR.TAG", "fake/sub/x"}, "like restic"
    shutil.rmtree(root + "/cache")
    shutil.rmtree(root + "/fake")
    found, errors = o.scan(root)
    assert set(found) == {"ä b/f.txt", "empty"} and not errors
    iso = "2026-12-26T01:34:50.482775998+01:00"
    lines = [{"time": iso, "paths": [root]}, {"type": "dir", "path": root}]
    lines += [{"type": "file", "path": f"{root}/ä b/f.txt", "size": 2, "mtime": iso}]
    lines += [{"type": "file", "path": f"{root}/empty", "mtime": iso}]  # restic leaves out size 0
    lines += [{"type": "file", "path": f"{root}/.DS_Store", "size": 2, "mtime": iso}]
    backup = o.parse_restic_ls(json.dumps(x) for x in lines)
    assert o.below(backup["files"], root) == {
        "ä b/f.txt": (2, 1798245290),
        "empty": (0, 1798245290),
    }
    assert o.scan(root + "/nope")[1], "an unreadable folder is an error"

    st = o.State(tmp + "/state")
    st.save_list("backup", "x", backup)
    assert o.below((st.list("backup", "x") or {})["files"], root) == o.below(backup["files"], root)
    st.mark("x", checked=5)
    st.mark("x", away=6)
    assert st.marks("x") == {"checked": 5, "away": 6} and st.marks("y") == {}
    assert os.stat(tmp + "/state").st_mode & 0o077 == 0, "file names are private"
for junk in ([], ["{}"], ['{"time": "2026-12-26T01:34:50+01:00", "paths": []}']):
    try:
        o.parse_restic_ls(junk)
    except ValueError:
        continue
    raise AssertionError(f"accepted {junk}")

# --- the example config is valid, and typos in it are caught
example = tomllib.loads((here / "overview.example.toml").read_text())
o.check_config(copy.deepcopy(example))
for table, name, change in (
    ("device", "ssd-offsite", {"offiste": True}),
    ("source", "docs", {"strategy": "importand"}),
    ("source", "films", {"path": "/rpool/bulk/docs/films"}),  # inside another source
    ("strategy", "important", {"to": [{"destination": "offsite-repo", "every": "monthly"}]}),
    ("strategy", "important", {"to": []}),
):
    broken = copy.deepcopy(example)
    broken[table][name] |= change
    try:
        o.check_config(broken)
    except SystemExit:
        continue
    raise AssertionError(f"accepted {change}")

print("ok")
