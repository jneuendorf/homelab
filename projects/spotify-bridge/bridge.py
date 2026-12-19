#!/usr/bin/env python3
"""Spotify bridge for the wall-dashboard radio: plays a Spotify URI in the official desktop app
(controlled over MPRIS with playerctl) and streams the app's sound card as MP3.

GET /stream?uri=spotify:playlist:…  starts the URI (or resumes it where it was paused) and streams
                                     until the client leaves; the last listener leaving pauses it.
GET /now                            {"artist", "title", "art"} of the current track.
Every request needs "Authorization: Bearer $BRIDGE_TOKEN".
"""

import hmac
import json
import os
import re
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

TOKEN = os.environ.get("BRIDGE_TOKEN", "")
SOURCE = "wall.monitor"  # the null sink session.sh gives the app as its sound card
URI = re.compile(r"spotify:(playlist|album|artist|show|episode|track):[A-Za-z0-9]{22}")

lock = threading.Lock()
listeners = 0
last_uri = None


def player(*args):
    run = ["playerctl", "-p", "spotify", *args]
    return subprocess.run(run, capture_output=True, text=True, timeout=5).stdout.strip()


def start_command(uri, last, status):
    """playerctl arguments that get `uri` playing: resume it where it was paused, else start it."""
    if uri == last and status == "Playing":
        return None
    if uri == last and status == "Paused":
        return ["play"]
    return ["open", uri]


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        auth = self.headers.get("Authorization", "")
        if not TOKEN or not hmac.compare_digest(auth, f"Bearer {TOKEN}"):
            return self.send_error(401)
        url = urlparse(self.path)
        if url.path == "/now":
            return self.now()
        if url.path == "/stream":
            return self.stream(parse_qs(url.query).get("uri", [""])[0])
        self.send_error(404)

    def now(self):
        fields = player("metadata", "--format", "{{artist}}\t{{title}}\t{{mpris:artUrl}}")
        artist, title, art = (fields.split("\t") + ["", "", ""])[:3]
        body = json.dumps({"artist": artist, "title": title, "art": art}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def stream(self, uri):
        global listeners, last_uri
        if not URI.fullmatch(uri):
            return self.send_error(400, "bad uri")
        with lock:
            command = start_command(uri, last_uri, player("status"))
            if command:
                player(*command)
            last_uri = uri
            listeners += 1
        encode = ["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "pulse", "-i", SOURCE]
        encode += ["-ac", "2", "-b:a", "128k", "-f", "mp3", "-"]
        ffmpeg = subprocess.Popen(encode, stdout=subprocess.PIPE)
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
    server = ThreadingHTTPServer(("", int(os.environ.get("PORT", "8080"))), Handler)
    server.daemon_threads = True
    server.serve_forever()
