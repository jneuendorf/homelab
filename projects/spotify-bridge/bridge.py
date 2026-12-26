#!/usr/bin/env python3
"""Spotify bridge for the wall-dashboard radio: plays a Spotify URI in the official desktop app
(controlled over MPRIS with playerctl) and streams the app's sound card as MP3.

GET /stream?uri=spotify:playlist:…  starts the URI (or resumes it where it was paused) and streams
                                     until the client leaves; the last listener leaving pauses it.
            …&restart=1             starts it from its first track instead: through Spotify's Web
                                     API if signed in (`bridge.py webapi-login`), else by skipping
                                     back track by track.
GET /now                            {"artist", "title", "art", "rewinding", "eta"}: the current
                                     track, and whether (and for about how many seconds) a restart
                                     is still skipping back.
Every request needs "Authorization: Bearer $BRIDGE_TOKEN".
"""

import base64
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen

TOKEN = os.environ.get("BRIDGE_TOKEN", "")
SINK = "wall"  # the null sink session.sh gives the app as its sound card
SOURCE = f"{SINK}.monitor"
URI = re.compile(r"spotify:(playlist|album|artist|show|episode|track):[A-Za-z0-9]{22}")

# The Web API sign-in (client ID + refresh token), written by `bridge.py webapi-login`
WEBAPI_FILE = Path.home() / ".config" / "spotify-bridge" / "webapi.json"
WEBAPI_REDIRECT = "http://127.0.0.1:8888/callback"
STEP = 0.4  # seconds per skipped track when rewinding, measured on the bridge CT

lock = threading.Lock()
listeners = 0
last_uri = None
# {"eta": seconds or None} while a restart is still on its way to track 1
rewinding: dict[str, float | None] | None = None
access = {"token": "", "until": 0.0}


def player(*args):
    run = ["playerctl", "-p", "spotify", *args]
    done = subprocess.run(run, capture_output=True, text=True, timeout=5, check=False)
    return done.stdout.strip()


def start_command(uri, last, status):
    """playerctl arguments that get `uri` playing: resume it where it was paused, else start it."""
    if uri == last and status == "Playing":
        return None
    if uri == last and status == "Paused":
        return ["play"]
    return ["open", uri]


def track_changed(before, seconds=2.0):
    """Waits until the app shows another track than `before`; False if it doesn't."""
    for _ in range(int(seconds * 10)):
        time.sleep(0.1)
        if player("metadata", "xesam:url") != before:
            return True
    return False


def token_request(form):
    data = urlencode(form).encode()
    with urlopen(Request("https://accounts.spotify.com/api/token", data), timeout=10) as res:
        return json.load(res)


def webapi(method, path, body=None):
    """A Spotify Web API call as the signed-in account; refreshes (and keeps) its token."""
    if time.time() > access["until"]:
        saved = json.loads(WEBAPI_FILE.read_text())
        got = token_request(
            {
                "grant_type": "refresh_token",
                "refresh_token": saved["refresh_token"],
                "client_id": saved["client_id"],
            }
        )
        if got.get("refresh_token"):  # Spotify may rotate it; the old one then stops working
            saved["refresh_token"] = got["refresh_token"]
            WEBAPI_FILE.write_text(json.dumps(saved))
        access.update(token=got["access_token"], until=time.time() + got["expires_in"] - 60)
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": f"Bearer {access['token']}", "Content-Type": "application/json"}
    url = f"https://api.spotify.com/v1{path}"
    with urlopen(Request(url, data, headers, method=method), timeout=10) as res:
        return json.loads(res.read() or b"null")


def play_body(uri):
    """Web API body that plays `uri` from its start (artists have no first track to point at)."""
    kind = uri.split(":")[1]
    if kind in ("track", "episode"):
        return {"uris": [uri], "position_ms": 0}
    body = {"context_uri": uri, "position_ms": 0}
    if kind != "artist":
        body["offset"] = {"position": 0}
    return body


def restart_webapi(uri):
    devices = webapi("GET", "/me/player/devices")["devices"]
    # ponytail: the wall account's only computer is this app; pick by name if it ever has more
    device = next(d for d in devices if d["type"] == "Computer")
    webapi("PUT", f"/me/player/play?device_id={device['id']}", play_body(uri))


def rewind(uri, last):
    """Starts `uri` from its first track without the Web API. The app opens an album or playlist
    where it last was and has no "go to track 1", so skip back until 'previous' stays on the same
    track. Muted meanwhile: 'previous' plays a moment of each track."""
    subprocess.run(["pactl", "set-sink-mute", SINK, "1"], timeout=5, check=False)
    try:
        if uri != last:
            before = player("metadata", "xesam:url")
            player("open", uri)
            track_changed(before, 5)
        # ponytail: ~0.4 s per track, so a 100-chapter audiobook takes 40 s
        for _ in range(500):
            # a playlist's tracks carry their album's number, so only albums can be estimated
            # ponytail: each disc counts from 1, so a later disc underestimates; fine for kids' CDs
            if rewinding is not None and uri.startswith("spotify:album:"):
                number = player("metadata", "xesam:trackNumber")
                rewinding["eta"] = max(0, int(number) - 1) * STEP if number.isdigit() else None
            before = player("metadata", "xesam:url")
            player("position", "0")  # past 3 s, 'previous' only restarts the track
            player("previous")
            if not track_changed(before):
                break
        player("position", "0")
        player("play")
    finally:
        subprocess.run(["pactl", "set-sink-mute", SINK, "0"], timeout=5, check=False)


def start(uri, restart):
    """Gets `uri` playing, unless every listener left meanwhile."""
    global last_uri, rewinding
    with lock:
        try:
            if listeners == 0:
                return
            if restart:
                try:
                    restart_webapi(uri)
                # not signed in, offline, Spotify said no: skip back
                except Exception as error:  # noqa: BLE001
                    if WEBAPI_FILE.exists():
                        print(f"web api restart failed, skipping back: {error}", file=sys.stderr)
                    rewind(uri, last_uri)
            elif command := start_command(uri, last_uri, player("status")):
                player(*command)
            last_uri = uri
        finally:
            if restart:
                rewinding = None


def webapi_login():
    """One-time sign-in for the Web API (PKCE: no client secret to keep)."""
    print("Spotify Web API sign-in: a developer app of the wall account (developer.spotify.com,")
    print(f"redirect URI {WEBAPI_REDIRECT}, Web API) gives the client ID.")
    client_id = input("Client ID: ").strip()
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
    state = secrets.token_urlsafe(16)
    query = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": WEBAPI_REDIRECT,
        "code_challenge_method": "S256",
        "code_challenge": challenge.decode().rstrip("="),
        "state": state,
        "scope": "user-read-playback-state user-modify-playback-state",
    }
    print("\nOpen this in a private browser tab, sign in with the wall's account and agree:\n")
    print(f"https://accounts.spotify.com/authorize?{urlencode(query)}\n")
    print("The browser then fails to load 127.0.0.1 - that's expected. Copy that page's address.")
    answer = parse_qs(urlparse(input("Address: ").strip()).query)
    if answer.get("state") != [state] or "code" not in answer:
        sys.exit(f"sign-in failed: {answer.get('error', ['wrong or incomplete address'])[0]}")
    got = token_request(
        {
            "grant_type": "authorization_code",
            "code": answer["code"][0],
            "redirect_uri": WEBAPI_REDIRECT,
            "client_id": client_id,
            "code_verifier": verifier,
        }
    )
    WEBAPI_FILE.parent.mkdir(parents=True, exist_ok=True)
    WEBAPI_FILE.touch(mode=0o600)
    saved = {"client_id": client_id, "refresh_token": got["refresh_token"]}
    WEBAPI_FILE.write_text(json.dumps(saved))
    names = [d["name"] for d in webapi("GET", "/me/player/devices")["devices"]]
    print(f"Signed in. Spotify devices of this account: {', '.join(names) or 'none'}")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        auth = self.headers.get("Authorization", "")
        if not TOKEN or not hmac.compare_digest(auth, f"Bearer {TOKEN}"):
            return self.send_error(401)
        url = urlparse(self.path)
        if url.path == "/now":
            return self.now()
        if url.path == "/stream":
            query = parse_qs(url.query)
            return self.stream(query.get("uri", [""])[0], query.get("restart") == ["1"])
        self.send_error(404)

    def now(self):
        fields = player("metadata", "--format", "{{artist}}\t{{title}}\t{{mpris:artUrl}}")
        artist, title, art = (fields.split("\t") + ["", "", ""])[:3]
        now = {"artist": artist, "title": title, "art": art}
        now |= {"rewinding": rewinding is not None, "eta": (rewinding or {}).get("eta")}
        body = json.dumps(now).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def stream(self, uri, restart=False):
        global listeners, rewinding
        if not URI.fullmatch(uri):
            return self.send_error(400, "bad uri")
        encode = ["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "pulse", "-i", SOURCE]
        encode += ["-ac", "2", "-b:a", "128k", "-f", "mp3", "-"]
        ffmpeg = subprocess.Popen(encode, stdout=subprocess.PIPE)
        assert isinstance(ffmpeg.stdout, io.BufferedReader)
        with lock:
            listeners += 1
        if restart:
            rewinding = {"eta": None}  # at once, so a screen asking right after the tap sees it
        # started beside the stream: a long rewind sends silence, not nothing (the radio would
        # give up on a silent connection)
        threading.Thread(target=start, args=(uri, restart), daemon=True).start()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            while chunk := ffmpeg.stdout.read1(16384):
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass  # the listener left
        finally:
            ffmpeg.kill()
            ffmpeg.wait()
            with lock:
                listeners -= 1
                if listeners == 0:
                    player("pause")

    def log_message(self, format, *args):
        pass  # one line per stream chunk would flood the journal


if __name__ == "__main__":
    if sys.argv[1:] == ["webapi-login"]:
        sys.exit(webapi_login())
    server = ThreadingHTTPServer(("", int(os.environ.get("PORT", "8080"))), Handler)
    server.daemon_threads = True
    server.serve_forever()
