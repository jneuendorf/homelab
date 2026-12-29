#!/usr/bin/env python3
"""Backup overview: where data lives, what is safe (3-2-1), and what is missing where.
Guide: src/content/docs/en/projects/backup-overview.mdx

Runs as root on the Proxmox host. Never changes data, backups or containers; `scan`, `import` and `mark`
only write to the state folder.

    overview.py report [--json]                        the report
    overview.py scan [<source>]                        save the file list of the sources marked `slow`
    restic ls --json latest | overview.py import <destination>    save what is really in a backup
    overview.py mark <destination> checked|away|home   repository check passed / drive left / is back
"""

import argparse
import gzip
import io
import json
import os
import re
import shlex
import subprocess
import sys
import time
import tomllib
from datetime import datetime
from pathlib import Path

DAY = 86400
CHECK_MAX_DAYS = 45  # an older repository check no longer counts
RESERVE = 0.05  # of a destination's size stays free
POOL_FULL = 80  # percent; ZFS gets slow above
JUNK = {
    "$RECYCLE.BIN",
    ".DS_Store",
    ".Spotlight-V100",
    ".Trashes",
    ".fseventsd",
    "System Volume Information",
}
KEYS = {
    "device": {"mount", "roots", "offsite"},
    "source": {"device", "path", "strategy", "slow", "migrating_to"},
    "destination": {"device", "backrest_repo", "planned"},
    "strategy": {"to", "accept"},
    "container": {"stateless"},
}
TOP = {*KEYS, "system", "ignore", "backrest_container", "exports"}


# --- config -------------------------------------------------------------------------------------


def load_config(path):
    with open(path, "rb") as f:
        return check_config(tomllib.load(f))


def check_config(cfg):
    """Fail on typos and dangling names: a misspelled `offsite` must not silently change the verdict."""
    errors = [f"unknown entry '{k}'" for k in cfg if k not in TOP]
    for kind, keys in KEYS.items():
        for name, item in cfg.setdefault(kind, {}).items():
            errors += [f"{kind}.{name}: unknown key '{k}'" for k in item if k not in keys]
    for name, s in cfg["source"].items():
        errors += [
            f"source.{name}: '{k}' is missing" for k in ("device", "path", "strategy") if k not in s
        ]
        if s.get("device") not in cfg["device"]:
            errors.append(f"source.{name}: unknown device '{s.get('device')}'")
        if s.get("strategy") not in cfg["strategy"]:
            errors.append(f"source.{name}: unknown strategy '{s.get('strategy')}'")
    for name, d in cfg["destination"].items():
        if d.get("device") not in cfg["device"]:
            errors.append(f"destination.{name}: unknown device '{d.get('device')}'")
    for name, s in cfg["strategy"].items():
        if not s.get("to"):
            errors.append(f"strategy.{name}: 'to' is missing or empty")
        for step in s.get("to", []):
            if step.get("destination") not in cfg["destination"]:
                errors.append(f"strategy.{name}: unknown destination '{step.get('destination')}'")
            if not re.fullmatch(r"\d+d", str(step.get("every"))):
                errors.append(f"strategy.{name}: 'every' must look like \"30d\"")
    paths = sorted((s["path"].rstrip("/"), n) for n, s in cfg["source"].items() if "path" in s)
    for i, (a, name) in enumerate(paths):
        for b, other in paths[i + 1 :]:
            if within(b, a):
                errors.append(
                    f"source.{other} is inside source.{name}: data has exactly one source"
                )
    if errors:
        raise SystemExit("config:\n  " + "\n  ".join(errors))
    return cfg


def within(path, parent):
    return path == parent or path.startswith(parent.rstrip("/") + "/")


# --- file lists ---------------------------------------------------------------------------------


def scan(root):
    """({relative path: (size, mtime)}, errors). Unreadable folders are errors, never 'no files'."""
    files, errors, todo = {}, [], [root]
    while todo:
        folder = todo.pop()
        try:
            with os.scandir(folder) as entries:
                entries = list(entries)
                tag = [e for e in entries if e.name == "CACHEDIR.TAG" and is_cache_tag(e.path)]
                for e in tag or entries:  # like restic --exclude-caches, which Backrest always uses
                    if is_junk(e.name):
                        continue
                    if e.is_dir(follow_symlinks=False):
                        todo.append(e.path)
                    elif e.is_file(follow_symlinks=False):  # ponytail: symlinks aren't compared
                        st = e.stat(follow_symlinks=False)
                        files[os.path.relpath(e.path, root)] = (st.st_size, int(st.st_mtime // 1))
        except OSError as err:
            errors.append(f"{folder}: {err.strerror}")
    return files, errors


def is_cache_tag(path):
    """Programs mark folders like this that they can recreate, https://bford.info/cachedir/"""
    with open(path, "rb") as f:
        return f.read(43) == b"Signature: 8a477f597d28d172789f06886806bc55"


def is_junk(name):
    return name in JUNK or name.startswith("._")


def parse_restic_ls(lines):
    """`restic ls --json` → {"time": of the snapshot, "files": {absolute path: (size, mtime)}}"""
    lines = iter(lines)
    head = json.loads(next(lines, "{}"))
    if "time" not in head or "paths" not in head:
        raise ValueError("this doesn't look like the output of `restic ls --json <snapshot>`")
    files = {}
    for line in lines:
        node = json.loads(line)
        if node.get("type") == "file" and not any(is_junk(p) for p in node["path"].split("/")):
            files[node["path"]] = (node.get("size", 0), timestamp(node["mtime"]))
    if not files:
        raise ValueError("the list contains no files")
    return {"time": timestamp(head["time"]), "files": files}


def timestamp(iso):
    return int(datetime.fromisoformat(iso).timestamp() // 1)


def below(files, root):
    """The part of an absolute file list inside `root`, with relative paths."""
    prefix = root.rstrip("/") + "/"
    return {p[len(prefix) :]: tuple(v) for p, v in files.items() if p.startswith(prefix)}


# --- verdicts (pure, see test_overview.py) ------------------------------------------------------


def compare(source, backup):
    missing = [p for p in source if p not in backup]
    changed = [p for p in source if p in backup and tuple(backup[p]) != tuple(source[p])]
    return {
        "missing": len(missing),
        "changed": len(changed),
        "bytes": sum(source[p][0] for p in missing + changed),
        "deleted_at_source": sum(1 for p in backup if p not in source),
        "folders": folders(missing + changed),
    }


def folders(paths):
    counts = {}
    for p in paths:
        top = p.split("/")[0] if "/" in p else "."
        counts[top] = counts.get(top, 0) + 1
    return dict(sorted(counts.items(), key=lambda x: -x[1])[:5])


def destination_status(source, backup, *, planned, checked, every, now):
    """One arrow of the 1:N view. `source` and `backup` hold relative paths; None = no list."""
    if planned:
        return {"status": "planned", "why": "doesn't exist yet"}
    if backup is None:
        return {"status": "unknown", "why": "no file list from this backup yet"}
    if source is None:
        return {"status": "unknown", "why": "source not listed yet"}
    result = {"backup_time": backup["time"], **compare(source, backup["files"])}
    differs = result["missing"] or result["changed"]
    age = (now - backup["time"]) / DAY
    if source and not backup["files"]:
        return result | {"status": "absent", "why": "not in the backup at all"}
    if differs and age > every:
        return result | {
            "status": "overdue",
            "why": f"last backup {age:.0f} days ago, due every {every}",
        }
    if checked is None or now - checked > CHECK_MAX_DAYS * DAY:
        why = "repository never checked" if checked is None else "last repository check is too old"
        return result | {"status": "unknown", "why": why}
    if differs:
        return result | {"status": "behind", "why": "changed since the last backup"}
    return result | {"status": "current", "why": ""}


def source_problem(files, errors, backups):
    """Reasons to distrust the source itself. An empty source is never 'nothing to back up'."""
    if errors:
        return f"{len(errors)} folder(s) can't be read, e.g. {errors[0]}"
    if files is None:
        return None
    if not files:
        return "source is empty"
    most = max((len(b["files"]) for b in backups if b), default=0)
    if most >= 20 and len(files) < most / 2:
        return f"source lost many files: {len(files)} now, {most} in a backup"
    return None


def source_state(problem, listed, device, targets, accept):
    """→ (state, reasons). `targets`: [{"status", "device", "offsite" (and away right now), "name"}]"""
    if problem:
        return "at risk", [problem]
    bad = [f"{t['name']}: {t['why']}" for t in targets if t["status"] in ("absent", "overdue")]
    if bad:
        return "at risk", bad
    real = [t for t in targets if t["status"] != "planned"]
    copies = len(
        {device, *(t["device"] for t in real)}
    )  # one copy per device, however many folders
    confirmed = len({device, *(t["device"] for t in real if t["status"] == "current")})
    lacks = []
    if copies < 3:
        lacks.append(f"{confirmed} of 3 copies confirmed, {copies} possible with this strategy")
    if not any(t["offsite"] for t in real):
        lacks.append("none confirmed off-site")
    if lacks and not (accept and real and copies >= 2):
        return "at risk", lacks
    if not listed:
        return "unknown", ["source not listed yet"]
    if unknown := [f"{t['name']}: {t['why']}" for t in real if t["status"] == "unknown"]:
        return "unknown", unknown
    if any(t["status"] == "behind" for t in real):
        return "behind", [f"{t['name']}: {t['why']}" for t in real if t["status"] == "behind"]
    return ("accepted", [accept]) if lacks else ("safe", [])


def space(needed, free, size):
    if free is None:
        return "unknown"
    available = free - RESERVE * size
    if needed > available:
        return "may not fit"
    return "tight" if needed > 0.8 * available else "fits"


def filesystem_of(mounts, path):
    """The device of the innermost mount that contains `path`. `mounts`: [(device, mount point)]"""
    # of several mounts at the same place, the last one covers the others, and `max` takes the first
    around = [m for m in reversed(mounts) if within(path, m[1])]
    best = max(around, key=lambda m: len(m[1].rstrip("/")), default=None)
    return best and best[0]


def mount_problems(binds, host, inside):
    """Folders where a container sees another file system than the host does: datasets nested in a
    bind mount, which Proxmox leaves out, or a drive connected after the container started."""
    problems = []
    for source, target in binds:
        nested = [m for _, m in host if within(m, source) and m != source]
        for path in [source, *nested]:
            seen_at = target.rstrip("/") + path[len(source.rstrip("/")) :]
            expected, actual = filesystem_of(host, path), filesystem_of(inside, seen_at)
            if expected != actual:
                problems.append(f"{path}: sees {actual} instead of {expected}")
    return problems


def uses(binds, path):
    """Whether a container gets the folder, a folder around it or one inside it."""
    return any(within(path, b) or within(b, path) for b, _ in binds)


def unassigned(roots, claimed, listdir):
    """Entries below the roots that no source or `ignore` covers."""
    found, todo = [], list(roots)
    while todo:
        folder = todo.pop()
        for name in listdir(folder):
            path = f"{folder.rstrip('/')}/{name}"
            if is_junk(name) or any(within(path, c) for c in claimed):
                continue
            if any(within(c, path) for c in claimed):
                todo.append(path)  # partly covered: look inside
            else:
                found.append(path)
    return sorted(found)


# --- reading the host ---------------------------------------------------------------------------


def run(*cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=30, cwd="/", check=False)
    if p.returncode:
        raise OSError(f"{cmd[0]} failed: {p.stderr.strip()[:200]}")
    return p.stdout


def read_mounts(path):
    def unescape(s):
        return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), s)

    with open(path) as f:
        return [(a, unescape(b)) for a, b in (line.split(" ")[:2] for line in f)]


def read_pools():
    pools = []
    for line in run("zpool", "list", "-Hp", "-o", "name,size,free,cap,health").splitlines():
        name, size, free, cap, health = line.split("\t")
        status = json.loads(run("zpool", "status", "-j", "--json-int", name))["pools"][name]
        vdevs = list(status["vdevs"][name]["vdevs"].values())
        layout = [
            f"{v['vdev_type']} of {len(v['vdevs'])} disks" if "vdevs" in v else "1 disk"
            for v in vdevs
        ]
        disks = [d for v in vdevs for d in v.get("vdevs", {v["name"]: v}).values()]
        scrub = status.get("scan_stats", {})
        pools.append(
            {"name": name, "size": int(size), "free": int(free), "full": int(cap), "health": health}
            | {
                "layout": ", ".join(layout),
                "disks": [{"name": d["name"], "state": d["state"]} for d in disks],
                "scrub": scrub.get("end_time"),
                "errors": scrub.get("errors"),
            }
        )
    return pools


def read_datasets():
    snapshots = {}
    for line in run("zfs", "list", "-Hp", "-t", "snapshot", "-o", "name,creation").splitlines():
        name, created = line.split("\t")
        dataset = name.split("@")[0]
        snapshots[dataset] = max(snapshots.get(dataset, 0), int(created))
    columns = "name,used,refer,mountpoint,mounted,homelab:purpose"
    result = []
    for line in run("zfs", "list", "-Hp", "-t", "filesystem,volume", "-o", columns).splitlines():
        name, used, refer, mount, mounted, purpose = line.split("\t")
        result.append(
            {"name": name, "used": int(used), "refer": int(refer), "mount": mount}
            | {"purpose": None if purpose == "-" else purpose, "last_snapshot": snapshots.get(name)}
            | {"mounted": mounted == "yes"}
        )
    result.sort(key=lambda d: d["name"].split("/"))  # children directly below their parent
    for d, lines in zip(result, tree([d["name"] for d in result]), strict=True):
        d["tree"] = lines
    return result


def tree(names):
    """The lines in front of each name that show the nesting. Expects children below their parent."""
    last = {name.rpartition("/")[0]: name for name in names}
    result = []
    for name in names:
        parts = name.split("/")
        paths = ["/".join(parts[:i]) for i in range(2, len(parts) + 1)]
        ends = [last[p.rpartition("/")[0]] == p for p in paths]
        lines = ["   " if end else "│  " for end in ends[:-1]]
        lines += ["└─ " if end else "├─ " for end in ends[-1:]]
        result.append("".join(lines))
    return result


def manual_checks(dataset, container):
    """Read-only commands that show the same as the storage map, to look it up without this tool."""
    checks = [
        ("Which pools exist, and are they healthy?", "zpool list"),
        ("Which disks is a pool made of?", "zpool status"),
        ("Is there a pool on a connected drive that isn't in use yet?", "zpool import"),
        (
            "Which datasets exist, and where are they mounted?",
            "zfs list -o name,used,refer,mounted,mountpoint",
        ),
    ]
    if dataset:
        checks += [
            (
                "Which dataset or drive is a folder stored on?",
                f"findmnt -T {shlex.quote(dataset['mount'])}",
            ),
            (
                "Which snapshots does a dataset have?",
                f"zfs list -t snapshot {shlex.quote(dataset['name'])}",
            ),
        ]
    checks.append(
        (
            "Which folders do the containers get?",
            "grep -E '^(rootfs|mp[0-9]+):' /etc/pve/lxc/*.conf",
        )
    )
    if container:
        checks.append(
            (
                "What does a container really see?",
                f"pct exec {container} -- findmnt -l -o TARGET,SOURCE,OPTIONS -t zfs,exfat,ext4",
            )
        )
    checks.append(("Which drives are connected?", "lsblk -o NAME,SIZE,FSTYPE,LABEL,MOUNTPOINT"))
    return [{"question": q, "command": c} for q, c in checks]


def parse_container(text):
    """hostname, bind mounts and root disk out of a Proxmox container config (without its snapshots)."""
    conf = dict(re.findall(r"^(\w+): (.*)$", text.split("\n[")[0], re.MULTILINE))
    binds, read_only = [], []
    for key, value in conf.items():
        target = re.search(r",mp=([^,]+)", value)
        if target and re.fullmatch(r"mp\d+", key) and value.startswith("/"):
            binds.append((value.split(",")[0], target[1]))
            if "ro=1" in value.split(","):
                read_only.append(target[1])
    disk = conf.get("rootfs", "").split(",")[0].split(":")[-1]
    name = conf.get("hostname", "?")
    return {"name": name, "binds": binds, "read_only": read_only, "disk": disk}


def read_containers(host_mounts):
    result = []
    for file in sorted(Path("/etc/pve/lxc").glob("*.conf")):
        ct = {"id": int(file.stem), **parse_container(file.read_text())}
        try:
            pid = run("lxc-info", "-n", file.stem, "-p", "-H").strip()
            ct["problems"] = mount_problems(
                ct["binds"], host_mounts, read_mounts(f"/proc/{int(pid)}/mounts")
            )
            ct["running"] = True
        except (OSError, ValueError):
            ct |= {"problems": [], "running": False}
        result.append(ct)
    return result


def read_backrest_plans(container):
    """[(repository, [paths])]. The config also holds the password: only plans leave this function."""
    config = json.loads(
        run("pct", "exec", str(container), "--", "cat", "/opt/backrest/config/config.json")
    )
    return [(p["repo"], p["paths"]) for p in config.get("plans", [])]


# --- saved state --------------------------------------------------------------------------------


class State:
    def __init__(self, folder):
        self.folder = Path(folder)

    def _read(self, name, default):
        path = self.folder / name
        if not path.exists():
            return default
        with gzip.open(path, "rt", encoding="utf8", errors="surrogateescape") as f:
            return json.load(f)

    def _write(self, name, data):
        self.folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = self.folder / f"{name}.tmp"
        with gzip.open(tmp, "wt", encoding="utf8", errors="surrogateescape") as f:
            json.dump(data, f)
        os.replace(tmp, self.folder / name)

    def marks(self, destination):
        return self._read("marks.json.gz", {}).get(destination, {})

    def mark(self, destination, **values):
        data = self._read("marks.json.gz", {})
        data[destination] = data.get(destination, {}) | values
        self._write("marks.json.gz", data)

    def list(self, kind, name):
        return self._read(f"{kind}-{name}.json.gz", None)

    def save_list(self, kind, name, data):
        self._write(f"{kind}-{name}.json.gz", data)


# --- report -------------------------------------------------------------------------------------


def collect_destinations(cfg, state, now, connected):
    destinations = {}
    for name, d in cfg["destination"].items():
        marks, device = state.marks(name), cfg["device"][d["device"]]
        free, size, seen = marks.get("free"), marks.get("size"), marks.get("free_at")
        if connected[d["device"]] and "mount" in device:
            fs = os.statvfs(device["mount"])
            free, size, seen = fs.f_bavail * fs.f_frsize, fs.f_blocks * fs.f_frsize, now
        backup = state.list("backup", name)
        destinations[name] = {
            "device": d["device"],
            "planned": d.get("planned", False),
            "connected": connected[d["device"]],
            "offsite": device.get("offsite", False)
            and not connected[d["device"]]
            and bool(marks.get("away")),
            "checked": marks.get("checked"),
            "backup_time": backup and backup["time"],
            "free": free,
            "size": size,
            "free_at": seen,
            "needed": 0,
            "unlisted": [],
            "backup": backup,
        }
    return destinations


def collect_sources(cfg, state, now, connected, destinations, plans, warnings):
    """Compares every source with its backups. Adds up in `destinations` what is still to be copied."""
    sources = {}
    for name, s in cfg["source"].items():
        path, strategy = s["path"].rstrip("/"), cfg["strategy"][s["strategy"]]
        files, errors, listed_at = None, [], now
        if not connected[s["device"]]:
            errors = [f"{s['device']}: not connected"]
        elif s.get("slow"):
            if saved := state.list("source", name):
                files, errors, listed_at = (
                    below(saved["files"], path),
                    saved["errors"],
                    saved["time"],
                )
        elif os.path.isdir(path):
            files, errors = scan(path)
        else:
            errors = [f"{path}: doesn't exist"]
        targets, backups = [], []
        for step in strategy["to"]:
            d = destinations[step["destination"]]
            backup = d["backup"] and {
                "time": d["backup"]["time"],
                "files": below(d["backup"]["files"], path),
            }
            backups.append(backup)
            status = destination_status(
                files,
                backup,
                planned=d["planned"],
                checked=d["checked"],
                every=int(step["every"][:-1]),
                now=now,
            )
            targets.append(
                status
                | {"name": step["destination"], "device": d["device"], "offsite": d["offsite"]}
            )
            # without a list from the backup, assume that everything still has to be copied
            total = sum(size for size, _ in (files or {}).values())
            d["needed"] += status.get("bytes", total)
            if files is None:
                d["unlisted"].append(name)
            repo = cfg["destination"][step["destination"]].get("backrest_repo")
            if plans is not None and repo and not d["planned"]:
                covered = any(r == repo and any(within(path, p) for p in ps) for r, ps in plans)
                if not covered:
                    warnings.append(f"{name}: no Backrest plan copies it to {step['destination']}")
        problem = source_problem(files, errors, backups)
        verdict, reasons = source_state(
            problem, files is not None, s["device"], targets, strategy.get("accept")
        )
        sources[name] = {
            "path": path,
            "device": s["device"],
            "files": None if files is None else len(files),
            "bytes": None if files is None else sum(size for size, _ in files.values()),
            "listed_at": listed_at,
            "state": verdict,
            "reasons": reasons,
            "targets": targets,
        }
        if (target := s.get("migrating_to")) and files is not None:
            arrived, _ = scan(target) if os.path.isdir(target) else ({}, [])
            sources[name]["migration"] = {"to": target, "not_arrived": compare(files, arrived)}

    for s in sources.values():
        if m := s.get("migration"):
            m["target_safe"] = any(
                o["state"] == "safe" and within(m["to"], o["path"]) for o in sources.values()
            )
    return sources


def describe_datasets(cfg, datasets, containers, sources, roots, warnings):
    """Adds who uses a dataset and what for, and warns if nobody knows."""
    disks = {ct["disk"]: ct["name"] for ct in containers}
    for d in datasets:
        d["seen_by"] = [
            {"container": c["name"], "path": b, "at": at, "read_only": at in c["read_only"]}
            for c in containers
            for b, at in c["binds"]
            if roots_of({"path": b}, datasets) == [d["mount"]]
        ]
        d["source"] = [n for n, s in sources.items() if d["mount"] in roots_of(s, datasets)]
        d["container"] = disks.get(d["name"].split("/")[-1])
        d["purpose"] = d["purpose"] or cfg.get("system", {}).get(d["name"])
        in_roots = any(within(d["mount"], r) for r in roots)
        if (
            not (d["source"] or d["container"] or d["purpose"] or in_roots)
            and d["refer"] > 1_000_000
        ):
            warnings.append(f"dataset {d['name']}: no source, container or purpose")


def collect(cfg, state, now):
    host_mounts = read_mounts("/proc/mounts")
    warnings = []
    containers = read_containers(host_mounts)
    datasets = read_datasets()
    try:
        plans = (
            read_backrest_plans(cfg["backrest_container"]) if "backrest_container" in cfg else None
        )
    except (OSError, ValueError, KeyError) as err:
        plans = None
        warnings.append(f"Backrest's plans can't be read: {err}")

    connected = {
        n: "mount" not in d or os.path.ismount(d["mount"]) for n, d in cfg["device"].items()
    }
    destinations = collect_destinations(cfg, state, now, connected)
    sources = collect_sources(cfg, state, now, connected, destinations, plans, warnings)
    for d in destinations.values():
        del d["backup"]
        d["space"] = space(d["needed"], d["free"], d["size"])
        if d["unlisted"] and d["space"] != "may not fit":
            d["space"] = "unknown"

    ignored = list(cfg.get("ignore", {}))
    claimed = [s["path"] for s in sources.values()] + ignored
    if "exports" in cfg:
        claimed.append(cfg["exports"])
    roots = [r for n, d in cfg["device"].items() if connected[n] for r in d.get("roots", [])]
    for s in sources.values():
        s["used_by"] = [c["name"] for c in containers if uses(c["binds"], s["path"])]
    describe_datasets(cfg, datasets, containers, sources, roots, warnings)
    for ct in containers:
        exports = (
            sorted(Path(cfg["exports"]).glob(f"{ct['name']}-*.tar.zst")) if "exports" in cfg else []
        )
        ct["export"] = int(exports[-1].stat().st_mtime) if exports else None
        ct["stateless"] = cfg["container"].get(ct["name"], {}).get("stateless")
        warnings += [f"container {ct['name']}: {p}" for p in ct["problems"]]
    pools = read_pools()
    for p in pools:
        if p["health"] != "ONLINE" or p["errors"]:
            warnings.append(
                f"pool {p['name']}: {p['health']}, {p['errors']} errors in the last scrub"
            )
        if p["full"] >= POOL_FULL:
            warnings.append(
                f"pool {p['name']} is {p['full']} % full, should stay below {POOL_FULL} %"
            )
    return {
        "time": now,
        "pools": pools,
        "datasets": datasets,
        "checks": manual_checks(
            next((d for d in datasets if d["source"]), None),
            next((c["id"] for c in containers if c["running"] and c["binds"]), None),
        ),
        "devices": {n: {**d, "connected": connected[n]} for n, d in cfg["device"].items()},
        "sources": sources,
        "destinations": destinations,
        "containers": containers,
        "unassigned": unassigned(roots, claimed, os.listdir),
        "warnings": warnings,
    }


def roots_of(source, datasets):
    """The mount point of the dataset a source is stored in (as a list, empty if it isn't on ZFS)."""
    mounts = [
        d["mount"]
        for d in datasets
        if d["mount"].startswith("/") and within(source["path"], d["mount"])
    ]
    best = max(mounts, key=len, default=None)
    return [best] if best and best != "/" else []


def gb(n):
    if n is None:
        return "?"
    return (
        f"{n / 1e9:.0f} GB"
        if n >= 10e9
        else f"{n / 1e9:.1f} GB"
        if n >= 1e8
        else f"{n / 1e6:.0f} MB"
    )


def day(t):
    return time.strftime("%Y-%m-%d", time.localtime(t)) if t else "never"


def seen(s, mount):
    """'samba gets the folder Studium as /srv/Studium'"""
    part = "" if s["path"] == mount else f" the folder {os.path.relpath(s['path'], mount)}"
    return f"{s['container']} gets{part or ' it'} as {s['at']}{', read-only' if s['read_only'] else ''}"


SIGN = {"safe": "✓", "accepted": "~", "behind": "↻", "at risk": "✗", "unknown": "?"}


def render(r):
    out = [f"Backup overview, {time.strftime('%Y-%m-%d %H:%M', time.localtime(r['time']))}", ""]
    out.append("STORAGE MAP")
    for p in r["pools"]:
        out.append(
            f"pool {p['name']}: {p['layout']}, {p['health']}, {p['full']} % full, last scrub {day(p['scrub'])}"
        )
        out += [f"  disk {d['name']}: {d['state']}" for d in p["disks"]]
        out.append("  datasets (sizes include snapshots and everything nested below):")
        for d in r["datasets"]:
            if d["name"].split("/")[0] != p["name"]:
                continue
            what = ", ".join(f"SOURCE {s}" for s in d["source"]) or (
                d["container"] and f"container {d['container']}"
            )
            unknown = "parent folder" if d["refer"] < 1e6 else "purpose not set"
            what = " · ".join(x for x in (what, d["purpose"]) if x) or unknown
            snap = f"snapshot {day(d['last_snapshot'])}" if d["last_snapshot"] else "no snapshots"
            name = d["tree"] + d["name"].split("/")[-1]
            mount = d["mount"] if d["mounted"] else "NOT MOUNTED"
            out.append(f"  {name:25} {gb(d['used']):>7}  {mount}: {what}, {snap}")
            out += [f"{'':37}→ {seen(s, d['mount'])}" for s in d["seen_by"]]
    for name, d in r["devices"].items():
        if "mount" not in d:
            continue
        out.append(
            f"drive {name}: {d['mount']}, {'connected' if d['connected'] else 'NOT CONNECTED'}"
        )
        for n, s in r["sources"].items():
            if s["device"] == name:
                used = f", used by {', '.join(s['used_by'])}" if s["used_by"] else ""
                out.append(
                    f"  {os.path.relpath(s['path'], d['mount']):22} {gb(s['bytes']):>7}  SOURCE {n}{used}"
                )

    out.append("check it by hand, on the host (all of these only read):")
    for c in r["checks"]:
        out += [f"  {c['question']}", f"    {c['command']}"]

    out += ["", "SOURCES → DESTINATIONS"]
    for name, s in r["sources"].items():
        count = (
            "not listed yet" if s["files"] is None else f"{gb(s['bytes'])}, {s['files']:,} files"
        )
        out.append(f"{SIGN[s['state']]} {name} ({s['device']}, {count}): {s['state'].upper()}")
        out += [f"    {reason}" for reason in s["reasons"]]
        for i, t in enumerate(s["targets"]):
            line = f"  {'└' if i == len(s['targets']) - 1 else '├'}─▶ {t['name']}: {t['status']}"
            line += f", {t['why']}" if t["why"] else ""
            if t.get("missing") or t.get("changed"):
                line += (
                    f" ({t['missing']:,} files missing, {t['changed']:,} changed, {gb(t['bytes'])}"
                )
                line += f"; most in {', '.join(t['folders'])})"
            if t.get("deleted_at_source"):
                line += f" [{t['deleted_at_source']:,} kept that were deleted at the source]"
            out.append(line)
        if m := s.get("migration"):
            n = m["not_arrived"]["missing"] + m["not_arrived"]["changed"]
            done = f"{n:,} files missing or different there" if n else "everything has arrived"
            if not n:
                done += (
                    ", can be retired"
                    if m["target_safe"]
                    else ", but KEEP IT until the new place is safe"
                )
            out.append(f"    moving to {m['to']}: {done}")

    out += ["", "DESTINATIONS"]
    for name, d in r["destinations"].items():
        where = "planned" if d["planned"] else "connected" if d["connected"] else "not connected"
        out.append(
            f"{name}: {where}, last known backup {day(d['backup_time'])}, last check {day(d['checked'])}\n"
            f"    space: {d['space']}, needs up to {gb(d['needed'])}, {gb(d['free'])} free"
            + (
                f", not counting {', '.join(d['unlisted'])} (not listed yet)"
                if d["unlisted"]
                else ""
            )
            + (f" (seen {day(d['free_at'])})" if d["free_at"] else "")
        )

    out += ["", "CONTAINERS"]
    for c in r["containers"]:
        export = f"export {day(c['export'])}" if c["export"] else c["stateless"] or "✗ NO EXPORT"
        out.append(
            f"{c['id']} {c['name']:16} {export}{'' if c['running'] else ' (stopped, mounts not checked)'}"
        )

    out += ["", "NOT ASSIGNED TO ANY SOURCE"] + (
        [f"  {p}" for p in r["unassigned"]] or ["  nothing"]
    )
    out += ["", "WARNINGS"] + ([f"  {w}" for w in r["warnings"]] or ["  none"])
    return "\n".join(out)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--config", default="/etc/backup-overview.toml")
    parser.add_argument("--state", default="/var/lib/backup-overview")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("report").add_argument("--json", action="store_true")
    commands.add_parser("scan").add_argument("source", nargs="?")
    commands.add_parser("import").add_argument("destination")
    mark = commands.add_parser("mark")
    mark.add_argument("destination")
    mark.add_argument("what", choices=["checked", "away", "home"])
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stdin):
        assert isinstance(stream, io.TextIOWrapper)
        stream.reconfigure(encoding="utf8", errors="surrogateescape")
    cfg, state, now = load_config(args.config), State(args.state), int(time.time())
    if args.command in ("import", "mark") and args.destination not in cfg["destination"]:
        raise SystemExit(f"unknown destination '{args.destination}'")

    if args.command == "report":
        report = collect(cfg, state, now)
        print(json.dumps(report, indent=2) if args.json else render(report))
    elif args.command == "scan":
        if args.source and args.source not in cfg["source"]:
            raise SystemExit(f"unknown source '{args.source}'")
        for name in (
            [args.source] if args.source else [n for n, s in cfg["source"].items() if s.get("slow")]
        ):
            root, started = cfg["source"][name]["path"].rstrip("/"), int(time.time())
            files, errors = scan(root)
            absolute = {f"{root}/{p}": v for p, v in files.items()}
            state.save_list("source", name, {"time": started, "files": absolute, "errors": errors})
            print(f"{name}: {len(files):,} files, {len(errors)} errors")
    elif args.command == "import":
        backup = parse_restic_ls(sys.stdin)
        state.save_list("backup", args.destination, backup)
        mount = cfg["device"][cfg["destination"][args.destination]["device"]].get("mount")
        if mount and os.path.ismount(mount):  # remembered for the time the drive is away
            fs = os.statvfs(mount)
            sizes = {
                "free": fs.f_bavail * fs.f_frsize,
                "size": fs.f_blocks * fs.f_frsize,
                "free_at": now,
            }
            state.mark(args.destination, **sizes)
        print(
            f"{args.destination}: {len(backup['files']):,} files, backup of {day(backup['time'])}"
        )
    elif args.what == "checked":
        state.mark(args.destination, checked=now)
    else:
        state.mark(args.destination, away=now if args.what == "away" else None)


if __name__ == "__main__":
    main()
