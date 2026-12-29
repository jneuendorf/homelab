#!/usr/bin/env python3
"""Web page of the backup overview. Runs in the "status" container and only shows what the host sends:
no action, no file system access and no password to guess. Actions need HTTPS first: over plain HTTP, others in
the network could read the session cookie.

    web.py serve                 the page (OVERVIEW_PORT, default 8080)
    web.py login [--qr]          print a link that signs one browser in: works once, for 60 seconds
    web.py logout --all          end every session
    web.py receive < report      save `overview.py report --json` and tell Uptime Kuma about it
"""

import argparse
import base64
import hashlib
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import ProxyHandler, build_opener

STATE = Path(os.environ.get("OVERVIEW_STATE", "/var/lib/backup-overview-web"))
PORT = int(os.environ.get("OVERVIEW_PORT", "8080"))
KUMA = os.environ.get("KUMA_URL", "http://127.0.0.1:3001")
KUMA_PAGE = os.environ.get("KUMA_PAGE", "")  # slug of the status page with the service checks
KUMA_PUSH = os.environ.get(
    "KUMA_PUSH", ""
)  # "collector=<token> docs=<token>": monitor → push token
LINK_SECONDS = 60
SESSION_SECONDS = 30 * 86400
COOKIE = "backup_overview"
PAGE = (Path(__file__).parent / "page.html").read_bytes()
# the page runs exactly this script and style, and loads nothing from elsewhere
SCRIPT, STYLE = (
    base64.b64encode(
        hashlib.sha256(PAGE.split(b"<%b>" % tag)[1].split(b"</%b>" % tag)[0]).digest()
    ).decode()
    for tag in (b"script", b"style")
)
POLICY = (
    f"default-src 'none'; script-src 'sha256-{SCRIPT}'; style-src 'sha256-{STYLE}'; connect-src 'self'; "
    "img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)


# --- login --------------------------------------------------------------------------------------


def database():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(STATE / "login.sqlite", timeout=10)
    db.execute(
        "CREATE TABLE IF NOT EXISTS login (hash TEXT PRIMARY KEY, kind TEXT, expires INTEGER)"
    )
    return db


def digest(token):
    return hashlib.sha256(token.encode("utf8", "replace")).hexdigest()


def issue(kind, seconds, now=None):
    """A new random token. Only its hash is stored, so a copy of the database signs nobody in."""
    now = now or time.time()
    token = secrets.token_urlsafe(32)
    with closing(database()) as db, db:
        db.execute("DELETE FROM login WHERE expires <= ?", (now,))
        db.execute("INSERT INTO login VALUES (?, ?, ?)", (digest(token), kind, int(now + seconds)))
    return token


def redeem(link_token, now=None):
    """A session for a login link, or None. Deleting is what checks it, so a link can't work twice."""
    now = now or time.time()
    query = "DELETE FROM login WHERE hash = ? AND kind = 'link' AND expires > ?"
    with closing(database()) as db, db:
        found = db.execute(query, (digest(link_token), now)).rowcount
    return issue("session", SESSION_SECONDS, now) if found else None


def signed_in(session, now=None):
    query = "SELECT 1 FROM login WHERE hash = ? AND kind = 'session' AND expires > ?"
    with closing(database()) as db:
        return bool(session and db.execute(query, (digest(session), now or time.time())).fetchone())


def logout(session=None):
    with closing(database()) as db, db:
        if session is None:
            db.execute("DELETE FROM login")
        else:
            db.execute("DELETE FROM login WHERE hash = ?", (digest(session),))


def own_address():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect(("192.0.2.1", 9))  # sends nothing, only picks the outgoing address
        return s.getsockname()[0]


# --- report and Uptime Kuma ---------------------------------------------------------------------


def fetch_json(path):
    # no proxy: Kuma runs right here, and the address contains tokens
    with build_opener(ProxyHandler({})).open(f"{KUMA}{path}", timeout=5) as r:
        return json.load(r)


def verdict_for(monitor, report):
    """(is up, message) for one push monitor. No file or folder names: Kuma's page needs no login."""
    if monitor == "collector":
        return True, "report received"
    source = report["sources"].get(monitor)
    if source is None:
        return False, "no source with this name"
    return source["state"] in ("safe", "accepted", "behind"), source["state"]


def push(report):
    """Tell Kuma the state of every configured monitor → names of those that didn't get through."""
    failed = []
    for pair in KUMA_PUSH.split():
        monitor, _, token = pair.partition("=")
        up, message = verdict_for(monitor, report)
        query = urlencode({"status": "up" if up else "down", "msg": message})
        try:
            if not fetch_json(f"/api/push/{token}?{query}").get("ok"):
                failed.append(monitor)
        except (OSError, ValueError):
            failed.append(monitor)
    return failed


def receive(text):
    report = json.loads(text)
    if (
        not isinstance(report, dict)
        or not isinstance(report.get("sources"), dict)
        or "time" not in report
    ):
        raise ValueError("this doesn't look like the output of `overview.py report --json`")
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = STATE / "report.tmp"
    tmp.write_text(json.dumps(report))
    os.replace(tmp, STATE / "report.json")
    return push(report)


def service_states(page, beats):
    """Kuma's public status page → {monitor name: "up" | "down" | "pending" | "maintenance"}"""
    states = {}
    for group in page.get("publicGroupList", []):
        for monitor in group["monitorList"]:
            history = beats.get("heartbeatList", {}).get(str(monitor["id"]))
            if history:
                states[monitor["name"]] = ("down", "up", "pending", "maintenance")[
                    history[-1]["status"]
                ]
    return states


def services():
    """None if Kuma isn't set up or doesn't answer: "unknown", never "up"."""
    if not KUMA_PAGE:
        return None
    try:
        page = fetch_json(f"/api/status-page/{KUMA_PAGE}")
        return service_states(page, fetch_json(f"/api/status-page/heartbeat/{KUMA_PAGE}"))
    except (OSError, ValueError, LookupError, TypeError):
        return None


# --- server -------------------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    timeout = 10  # seconds a client may take to send its request
    server_version, sys_version = "overview", ""

    def answer(self, status, body=b"", kind="application/json", cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", POLICY)
        if cookie is not None:
            # ponytail: no Secure flag while the page is plain HTTP; add it with HTTPS (phase 4)
            age = SESSION_SECONDS if cookie else 0
            self.send_header(
                "Set-Cookie", f"{COOKIE}={cookie}; Path=/; Max-Age={age}; HttpOnly; SameSite=Strict"
            )
        self.end_headers()
        self.wfile.write(body)

    def session(self):
        try:
            morsel = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
        except CookieError:
            return None
        return morsel and morsel.value

    def do_GET(self):
        if self.path == "/":
            return self.answer(200, PAGE, "text/html; charset=utf-8")
        if self.path != "/api/report":
            return self.answer(404)
        if not signed_in(self.session()):
            return self.answer(401)
        try:
            report = json.loads((STATE / "report.json").read_text())
        except FileNotFoundError:
            return self.answer(503)
        self.answer(
            200,
            json.dumps(
                {
                    "report": report,
                    "services": services(),
                    "kuma": bool(KUMA_PAGE),
                    "now": int(time.time()),
                }
            ).encode(),
        )

    def do_POST(self):
        # other websites can't send this type without asking first, which this server never allows
        length = self.headers.get("Content-Length", "")
        if (
            self.headers.get("Content-Type") != "application/json"
            or not length.isdecimal()
            or int(length) > 1000
        ):
            return self.answer(400)
        body = self.rfile.read(int(length))
        if self.path == "/api/login":
            try:
                token = json.loads(body)["token"]
            except (ValueError, LookupError, TypeError):
                return self.answer(400)
            session = redeem(token) if isinstance(token, str) else None
            return self.answer(200, b"{}", cookie=session) if session else self.answer(401)
        if self.path == "/api/logout":
            if session := self.session():
                logout(session)
            return self.answer(200, b"{}", cookie="")
        self.answer(404)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve")
    commands.add_parser("login").add_argument("--qr", action="store_true")
    commands.add_parser("logout").add_argument("--all", action="store_true", required=True)
    commands.add_parser("receive")
    args = parser.parse_args()
    os.umask(0o077)
    if args.command == "serve":
        ThreadingHTTPServer(("", PORT), Handler).serve_forever()
    elif args.command == "login":
        base = os.environ.get("OVERVIEW_URL") or f"http://{own_address()}:{PORT}"
        link = f"{base}/#{issue('link', LINK_SECONDS)}"
        if args.qr:
            subprocess.run(["qrencode", "-t", "ANSIUTF8"], input=link, text=True, check=True)
        else:
            print(link)
    elif args.command == "logout":
        logout()
        print("every session has ended", file=sys.stderr)
    elif failed := receive(sys.stdin.read()):
        raise SystemExit(f"report saved, but Uptime Kuma didn't accept: {', '.join(failed)}")


if __name__ == "__main__":
    main()
