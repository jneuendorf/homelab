#!/bin/bash
# One-time Spotify sign-in: a view-only VNC view of the app for 10 minutes, to scan its QR code.
# Run as root in the CT:  pct exec <ctid> -- /opt/spotify-bridge/login.sh
set -euo pipefail
# shellcheck source=/dev/null
. /etc/spotify-bridge.env
auth="$(mktemp)"
trap 'rm -f "$auth"' EXIT
x11vnc -storepasswd "$VNC_PASSWORD" "$auth" >/dev/null 2>&1
chown spotify "$auth"
echo "Open vnc://$(hostname -I | awk '{print $1}'):5900 (password: VNC_PASSWORD in /etc/spotify-bridge.env),"
echo "scan the QR code with your phone's camera and open its link in a private browser tab (the"
echo "Spotify app would sign in the phone's account). Sign in there with the wall's own account (not"
echo "a kid's managed account: those can't sign in to the desktop app). Ends after 10 min or Ctrl-C."
runuser -u spotify -- timeout 600 x11vnc -display :1 -viewonly -forever -shared -quiet \
  -rfbauth "$auth" -rfbport 5900 >/dev/null 2>&1 || true
