#!/bin/bash
# The spotify-bridge service, as the spotify user inside one D-Bus session (playerctl reaches the
# app over it): a virtual screen and sound card, the official Spotify app, and the bridge. When any
# of them exits, so does this script, and systemd restarts the lot.
set -u
here="$(dirname "$0")"
export DISPLAY=:1

rm -f /tmp/.X1-lock /tmp/.X11-unix/X1 # left behind if the last run was killed
Xvfb :1 -screen 0 1280x800x24 -nolisten tcp &
until [ -e /tmp/.X11-unix/X1 ]; do sleep 0.2; done

pulseaudio --daemonize=no --exit-idle-time=-1 &
until pactl info >/dev/null 2>&1; do sleep 0.2; done
pactl load-module module-null-sink sink_name=wall >/dev/null # the app plays into it, ffmpeg records its monitor
pactl set-default-sink wall

openbox &
# Chromium's sandbox needs user namespaces an unprivileged LXC doesn't give
spotify --no-zygote --no-sandbox >/dev/null 2>&1 &
python3 "$here/bridge.py" &

wait -n
exit 1
