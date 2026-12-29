"""Self-check for the web page's login, limits and Uptime Kuma messages. Run: python3 test_web.py"""

import http.client
import json
import os
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

tmp = tempfile.TemporaryDirectory()
os.environ["OVERVIEW_STATE"] = tmp.name + "/state"
sys.path.insert(0, str(Path(__file__).parent))
import web as w

# --- login: links work once and for a minute, sessions for 30 days, and neither replaces the other
link = w.issue("link", 60, now=1000)
assert not w.signed_in(link, now=1001), "a link isn't a session"
session = w.redeem(link, now=1059)
assert session and w.signed_in(session, now=1060)
assert w.redeem(link, now=1059) is None, "a link works once"
assert w.redeem(session, now=1060) is None, "a session isn't a link"
assert not w.signed_in(session, now=1059 + 31 * 86400)
assert w.redeem(w.issue("link", 60, now=1000), now=1060) is None, "expired"
assert not w.signed_in(None) and not w.signed_in("") and w.redeem("\udcff") is None
race, results = w.issue("link", 60), []
threads = [threading.Thread(target=lambda: results.append(w.redeem(race))) for _ in range(8)]
for t in threads:
    t.start()
for t in threads:
    t.join()
assert len([r for r in results if r]) == 1, "eight browsers at once: one gets in"
stored = (w.STATE / "login.sqlite").read_bytes()
assert session.encode() not in stored, "only hashes are stored"

# --- a small Uptime Kuma, answering like version 2.5.13's api-router.js and status-page-router.js
pushed = []


class Kuma(BaseHTTPRequestHandler):
    def do_GET(self):
        answers = {
            "/api/status-page/home": {
                "publicGroupList": [{"monitorList": [{"id": 3, "name": "immich"}]}]
            },
            "/api/status-page/heartbeat/home": {
                "heartbeatList": {"3": [{"status": 1}, {"status": 0}]}
            },
        }
        if self.path.startswith("/api/push/"):
            pushed.append(self.path)
            answers[self.path] = {"ok": True}
        ok = self.path in answers and "/bad?" not in self.path
        body = json.dumps(answers[self.path] if ok else {"ok": False}).encode()
        self.send_response(200 if ok else 404)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


def start(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server.server_port


states = ("safe", "accepted", "behind", "at risk", "unknown")
report = {
    "time": 1,
    "sources": {s.replace(" ", "-"): {"state": s, "path": "/secret"} for s in states},
}
w.KUMA, w.KUMA_PAGE = f"http://127.0.0.1:{start(Kuma)}", "home"
w.KUMA_PUSH = "collector=c safe=s accepted=a behind=b at-risk=r unknown=u typo=t broken=bad"
assert w.receive(json.dumps(report)) == ["broken"], "a failed push is reported"
sent = {p.split("/")[3].split("?")[0]: p for p in pushed}
assert [k for k, p in sent.items() if "status=up" in p] == ["c", "s", "a", "b"]
assert [k for k, p in sent.items() if "status=down" in p] == ["r", "u", "t", "bad"]
assert "secret" not in "".join(pushed), "Kuma's page needs no login, so it gets no paths"
assert w.services() == {"immich": "down"}, "the newest heartbeat counts"
good, w.KUMA = w.KUMA, "http://127.0.0.1:1"
assert w.services() is None, "no answer is unknown, not up"
w.KUMA = good
for junk in ("", "[]", "{}", '{"time": 1, "sources": []}'):
    try:
        w.receive(junk)
    except ValueError:
        continue
    raise AssertionError(f"accepted {junk}")
assert json.loads((w.STATE / "report.json").read_text()) == report, (
    "junk doesn't replace a good report"
)


# --- over HTTP
class Quiet(w.Handler):
    def log_message(self, format, *args):
        pass


port = start(Quiet)


def ask(method, path, body=None, cookie=None, kind="application/json"):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    headers = {"Content-Type": kind} | ({"Cookie": f"{w.COOKIE}={cookie}"} if cookie else {})
    c.request(method, path, body, headers)
    r = c.getresponse()
    return r.status, r.headers, r.read()


assert ask("GET", "/api/report")[0] == 401
assert ask("GET", "/api/report", cookie="x" * 43)[0] == 401
for path in ("/../web.py", "/report.json", "/login.sqlite", "/api/"):
    assert ask("GET", path)[0] == 404, path
status, headers, body = ask("GET", "/")
assert status == 200 and b"/secret" not in body, "the page itself holds no data"
assert (
    "default-src 'none'" in headers["Content-Security-Policy"]
    and headers["Cache-Control"] == "no-store"
)
login = json.dumps({"token": w.issue("link", 60)})
assert ask("POST", "/api/login", login, kind="text/plain")[0] == 400, (
    "other websites could send this"
)
assert ask("POST", "/api/login", "x" * 1001)[0] == 400
for bad in ("[]", "{}", "x", '{"token": 1}', '{"token": null}'):
    assert ask("POST", "/api/login", bad)[0] in (400, 401), bad
status, headers, _ = ask("POST", "/api/login", login)
assert status == 200 and "HttpOnly; SameSite=Strict" in headers["Set-Cookie"]
cookie = headers["Set-Cookie"].split(";")[0].split("=", 1)[1]
assert ask("POST", "/api/login", login)[0] == 401
status, _, body = ask("GET", "/api/report", cookie=cookie)
answer = json.loads(body)
assert status == 200 and answer["report"] == report and answer["services"] == {"immich": "down"}
assert answer["kuma"] is True, "the page tells 'not set up' from 'doesn't answer'"
assert abs(answer["now"] - time.time()) < 5
other = w.redeem(w.issue("link", 60))
assert ask("POST", "/api/logout", "{}", cookie)[0] == 200
assert ask("GET", "/api/report", cookie=cookie)[0] == 401, "a copied cookie is dead too"
assert ask("GET", "/api/report", cookie=other)[0] == 200, "other browsers stay signed in"
w.logout()
assert ask("GET", "/api/report", cookie=other)[0] == 401
assert os.stat(w.STATE).st_mode & 0o077 == 0
print("ok")
