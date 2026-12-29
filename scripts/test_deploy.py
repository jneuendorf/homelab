"""Checks that deploy.sh never copies or deletes anything unasked. Run: python3 scripts/test_deploy.py

Uses a throwaway repo and a folder as the "host": a fake ssh runs the remote commands right here.
"""

import os
import pty
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).with_name("deploy.sh")
failed = 0


def check(name, change, *projects, keys=None, piped="", copied, says="", config=()):
    """keys: typed in a terminal (None = no terminal); copied: whether the host may change; says: in the output"""
    global failed
    with tempfile.TemporaryDirectory() as tmp:
        repo, host, bin_ = (Path(tmp, n) for n in ("repo", "host", "bin"))
        for file in (
            "scripts/x/a.sh",
            "config/c",
            "projects/one/f",
            "projects/two/f",
            ".gitignore",
        ):
            (repo / file).parent.mkdir(parents=True, exist_ok=True)
            (repo / file).write_text("*.local\n" if file == ".gitignore" else "old")
        shutil.copy(SCRIPT, repo / "scripts/deploy.sh")
        env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "DEST": str(host)}
        git = ["git", "-c", "user.name=t", "-c", "user.email=t@example.com"]
        for args in (["init", "-q"], ["add", "."], ["commit", "-qm", "x"], *config):
            subprocess.run([*git, *args], cwd=repo, env=env, check=True)
        shutil.copytree(repo / "projects", host / "projects")
        (host / "projects/one/f").write_text("on the host")
        change(repo, host)
        before = [f.relative_to(host) for f in host.rglob("*") if f.is_file()]
        bin_.mkdir()
        (bin_ / "ssh").write_text(
            '#!/bin/sh\nwhile [ "$1" != h ]; do shift; done\nshift\nexec sh -c "$*"\n'
        )
        (bin_ / "ssh").chmod(0o755)
        env["PATH"] = f"{bin_}:{env['PATH']}"
        command = ["bash", str(repo / "scripts/deploy.sh"), "h", *projects]
        if keys is None:
            p = subprocess.run(
                command,
                env=env,
                input=piped,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        else:
            ours, theirs = pty.openpty()
            os.write(ours, keys.encode())
            p = subprocess.run(
                command,
                env=env,
                stdin=theirs,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
            os.close(ours)
            os.close(theirs)
        did_copy = (host / "projects/one/f").read_text() != "on the host"
        lost = [f for f in before if not (host / f).exists()]
        may_delete = copied and keys is not None
        output = p.stdout + p.stderr
        ok = (
            did_copy == copied
            and (may_delete or not lost)
            and (p.returncode == 0) == copied
            and says in output
        )
        failed += not ok
        print(
            "ok  " if ok else "FAIL",
            name,
            "" if ok else f"→ exit {p.returncode}, copied {did_copy}, lost {lost}\n{output}",
        )


def clean(repo, host): ...
def modified(repo, host):
    (repo / "projects/one/f").write_text("new")


def untracked(repo, host):
    (repo / "projects/one/new").write_text("new")


def removed(repo, host):
    (repo / "projects/one/f").unlink()


def script(repo, host):
    (repo / "scripts/x/a.sh").write_text("new")


def other(repo, host):
    (repo / "projects/two/f").write_text("new")


def no_git(repo, host):
    shutil.rmtree(repo / ".git")


def host_project(repo, host):
    (host / "projects/only-host").mkdir()
    (host / "projects/only-host/f").write_text("x")


def host_file(repo, host):
    (host / "projects/one/settings.local").write_text("only on the host")


def host_file_and_modified(repo, host):
    host_file(repo, host)
    modified(repo, host)


check("clean", clean, copied=True)
check("clean, one project", clean, "one", copied=True)
check("modified, no terminal", modified, "one", copied=False)
check("modified, piped yes isn't an answer", modified, "one", piped="y\n", copied=False)
check("modified, Enter", modified, "one", keys="\n", copied=False)
check("modified, n", modified, "one", keys="n\n", copied=False)
check("modified, y", modified, "one", keys="y\n", copied=True)
check("untracked file", untracked, "one", copied=False)
check(
    "untracked, hidden by git's settings",
    untracked,
    "one",
    copied=False,
    config=[["config", "status.showUntrackedFiles", "no"]],
)
check("deleted here", removed, "one", copied=False)
check("changed script goes along with a project", script, "one", copied=False)
check("another project is dirty", other, "one", copied=True)
check("another project is dirty, deploy all", other, copied=False)
check("not a git repo", no_git, "one", copied=False)
check(
    "host has a project unknown here, deploy all",
    host_project,
    copied=False,
    says="projects/only-host/f",
)
check("… one project leaves it alone", host_project, "one", copied=True)
check("… deploy all, y", host_project, keys="y\n", copied=True)
check(
    "host has a file unknown here",
    host_file,
    "one",
    copied=False,
    says="projects/one/settings.local",
)
check("… y", host_file, "one", keys="y\n", copied=True)
check(
    "dirty and a host-only file: y, then n",
    host_file_and_modified,
    "one",
    keys="y\nn\n",
    copied=False,
)
check("no such project", clean, "three", copied=False)
check("path instead of a project", clean, "../config", copied=False)
sys.exit(failed > 0)
