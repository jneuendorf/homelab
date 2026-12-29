"""Self-check for the bridge's decisions: which URIs pass, resume vs. restart. Run: python3 test_bridge.py"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import bridge

playlist = "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M"
assert bridge.URI.fullmatch(playlist)
assert bridge.URI.fullmatch("spotify:album:4aawyAB9vmqN3uQ7FjRGTy")
for bad in ("spotify:playlist:short", "spotify:user:abc", f"{playlist};rm -rf /", "", "x"):
    assert not bridge.URI.fullmatch(bad), bad

other = "spotify:album:4aawyAB9vmqN3uQ7FjRGTy"
assert bridge.start_command(playlist, playlist, "Playing") is None
assert bridge.start_command(playlist, playlist, "Paused") == ["play"]
assert bridge.start_command(playlist, playlist, "Stopped") == ["open", playlist]
assert bridge.start_command(playlist, other, "Paused") == ["open", playlist]
assert bridge.start_command(playlist, None, "") == ["open", playlist]
album = "spotify:album:4aawyAB9vmqN3uQ7FjRGTy"
assert bridge.play_body(album) == {
    "context_uri": album,
    "position_ms": 0,
    "offset": {"position": 0},
}
artist = "spotify:artist:0TnOYISbd1XYRBk9myaseg"
assert bridge.play_body(artist) == {"context_uri": artist, "position_ms": 0}
track = "spotify:track:4cOdK2wGLETKBW3PvgPWqT"
assert bridge.play_body(track) == {"uris": [track], "position_ms": 0}
print("ok")
