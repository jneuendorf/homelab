#!/usr/bin/env python3
# /// script
# requires-python = ">=3.13"
# ///
"""Set the tado X heating schedules from schedule.py (see schedule.example.py)."""
import argparse
import ast
import json
import os
import re
import runpy
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CLIENT_ID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46"  # tado's public client for the device flow
OAUTH = "https://login.tado.com/oauth2"
TOKEN = Path.home() / ".config/tado/refresh_token"  # outside the repo: grants account access
DATA = Path(__file__).parent / "data"
SCHEDULE = Path(__file__).parent / "schedule.py"
EXAMPLE = Path(__file__).parent / "schedule.example.py"
DAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"]
SHORT = [day[:3].lower() for day in DAYS]


ENTRYPOINTS = []


def entrypoint(function):
    """Make a function a command: ./tado.py <name>, with its docstring as the help text."""
    ENTRYPOINTS.append(function)
    return function


def oauth(path, **params):
    body = urllib.parse.urlencode({"client_id": CLIENT_ID, **params}).encode()
    with urllib.request.urlopen(f"{OAUTH}/{path}", body, timeout=30) as r:
        return json.load(r)


def save_token(tokens):
    # Refresh tokens are single-use, so replace the file atomically or we'd be locked out.
    TOKEN.parent.mkdir(parents=True, exist_ok=True)
    tmp = TOKEN.with_suffix(".tmp")
    tmp.unlink(missing_ok=True)
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        f.write(tokens["refresh_token"])
    tmp.replace(TOKEN)
    return tokens["access_token"]


@entrypoint
def login():
    """Log in to tado in the browser; needed once, and again if unused for 30 days."""
    d = oauth("device_authorize", scope="offline_access")
    print(f"Open and approve within {d['expires_in'] // 60} minutes:\n{d['verification_uri_complete']}", flush=True)
    interval, deadline = d["interval"], time.time() + d["expires_in"]
    while time.time() < deadline:
        time.sleep(interval)
        try:
            save_token(oauth("token", device_code=d["device_code"],
                             grant_type="urn:ietf:params:oauth:grant-type:device_code"))
            print("Logged in.")
            return
        except urllib.error.HTTPError as e:
            error = json.loads(e.read() or b"{}").get("error")
            if error == "slow_down":
                interval += 5
            elif error != "authorization_pending":
                sys.exit(f"Login failed: {error or e}")
    sys.exit("Login expired, run it again.")


def api(url, token, body=None):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
    if body is not None:
        req.data = json.dumps(body).encode()  # makes it a POST
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        sys.exit(f"tado refused {req.get_method()} {url}: {e} {e.read().decode(errors='replace')[:500]}")


# A schedule is {day: [(start, temperature or None for off), ...]}; `rooms` maps room name to one.


def from_blocks(blocks):
    days = {}
    for b in sorted(blocks, key=lambda b: (DAYS.index(b["dayType"]), b["start"])):
        s = b["setting"]
        days.setdefault(b["dayType"], []).append((b["start"], s["temperature"]["value"] if s["power"] == "ON" else None))
    return days


def to_body(day, entries):
    ends = [start for start, _ in entries[1:]] + ["24:00"]
    return {"dayType": day, "daySchedule": [
        {"dayType": day, "start": start, "end": end, "setting": {
            "power": "OFF" if temp is None else "ON", "temperature": None if temp is None else {"value": temp}}}
        for (start, temp), end in zip(entries, ends)]}


def show_day(entries):
    return "{" + ", ".join(f'"{start}": ' + ('"off"' if temp is None else f"{temp:g}") for start, temp in entries) + "}"


def to_python(rooms):
    lines = ["rooms = {"]
    for name, days in rooms.items():
        lines.append(f"    {json.dumps(name, ensure_ascii=False)}: {{")
        runs = []  # [first day, last day, entries]
        for i, day in enumerate(DAYS):
            if runs and runs[-1][2] == days[day]:
                runs[-1][1] = i
            else:
                runs.append([i, i, days[day]])
        for a, b, entries in runs:
            lines.append(f'        "{SHORT[a] if a == b else f"{SHORT[a]}-{SHORT[b]}"}": {show_day(entries)},')
        lines.append("    },")
    return "\n".join([*lines, "}", ""])


def parse_days(key):
    """Turn "tue", "mon-fri" or a list like "mon-wed,sat" into full day names."""
    days = []
    for part in str(key).split(","):
        ends = part.strip().split("-")
        if len(ends) > 2 or not all(end in SHORT for end in ends):
            raise ValueError(f'unknown day "{part}", use {", ".join(SHORT)}, "mon-fri" or "tue,thu"')
        a, b = SHORT.index(ends[0]), SHORT.index(ends[-1])
        if a > b:
            raise ValueError(f"{part} runs backwards")
        days += DAYS[a:b + 1]
    return days


def temperature(value):
    if value == "off":
        return None
    if type(value) not in (int, float) or not 5 <= value <= 30:
        raise ValueError(f'temperature {value!r} must be 5-30 or "off"')
    return round(value, 2)


def load(path):
    return parse(runpy.run_path(str(path))["rooms"])


def parse(data):
    # ponytail: Python silently keeps the last of two identical keys; ruff's F601 reports them
    rooms = {}
    for name, lines in data.items():
        where = name
        try:
            days = rooms[name] = {}
            source = {}  # day: the entry that sets it; later entries override earlier ones
            for which, times in lines.items():
                where = f"{name}, {which}"
                if not isinstance(times, dict) or "00:00" not in times:
                    raise ValueError('expected {"00:00": 18, ...}, starting at 00:00')
                if bad := [t for t in times if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", t)]:
                    raise ValueError(f'{bad[0]} must look like "06:30"')
                entries = [(start, temperature(t)) for start, t in sorted(times.items())]
                for day in parse_days(which):
                    days[day], source[day] = entries, which
            where = name
            if unused := [f'"{which}"' for which in lines if which not in source.values()]:
                raise ValueError(f"{', '.join(unused)} has no effect, later entries override it")
            if missing := [day.lower() for day in DAYS if day not in days]:
                raise ValueError(f"missing {', '.join(missing)}")
        except ValueError as e:
            sys.exit(f"{SCHEDULE.name}: {where}: {e}")
    return rooms


def changes(have, want):
    if unknown := want.keys() - have.keys():
        sys.exit(f"{SCHEDULE.name}: tado has no room {', '.join(sorted(unknown))} (it has {', '.join(have)})")
    return [(name, day) for name in want for day in DAYS if have[name].get(day) != want[name][day]]


def fetch():
    """Back up all schedules to data/; return (rooms, {room: schedule url}, access token)."""
    if not TOKEN.exists():
        sys.exit("Not logged in, run: ./tado.py login")
    try:
        token = save_token(oauth("token", grant_type="refresh_token", refresh_token=TOKEN.read_text()))
    except urllib.error.HTTPError as e:
        sys.exit(f"Token refresh failed ({e}). If this persists, run: ./tado.py login")
    raw, rooms, urls = [], {}, {}
    for home in api("https://my.tado.com/api/v2/me", token)["homes"]:
        base = f"https://hops.tado.com/homes/{home['id']}/rooms"
        for room in api(base, token):
            name, url = room["name"], f"{base}/{room['id']}/schedule"
            if name in rooms:
                sys.exit(f"Two rooms are called {name}, rename one in the tado app")
            raw.append(api(url, token))
            rooms[name], urls[name] = from_blocks(raw[-1]["schedule"]), url
    DATA.mkdir(exist_ok=True)
    backup = DATA / time.strftime("schedules-%Y%m%d-%H%M%S.json")
    backup.write_text(json.dumps(raw, indent=2, ensure_ascii=False))
    print(f"Backup: {backup}")
    return rooms, urls, token


@entrypoint
def export():
    """Back up the schedules in tado to data/, and create schedule.py if there is none."""
    rooms, _, _ = fetch()
    if SCHEDULE.exists():
        print(f"Kept your {SCHEDULE.name}. In tado now:\n\n{to_python(rooms)}")
    else:
        SCHEDULE.write_text(to_python(rooms))
        print(f"Created {SCHEDULE}")


def load_schedule():
    if not SCHEDULE.exists():
        sys.exit(f"No {SCHEDULE.name}, run: ./tado.py export")
    return load(SCHEDULE)


@entrypoint
def show():
    """Print schedule.py resolved to times per day, without contacting tado."""
    for name, days in load_schedule().items():
        print(name)
        for day, short in zip(DAYS, SHORT):
            print(f"  {short}  " + "  ".join(
                f"{start} {'off' if temp is None else f'{temp:g}':<4}" for start, temp in days[day]).rstrip())


@entrypoint
def preview():
    """Show what differs between schedule.py and tado."""
    want = load_schedule()
    have, urls, token = fetch()
    todo = changes(have, want)
    for name, day in todo:
        print(f"{name} {day.lower()}\n  - {show_day(have[name].get(day, []))}\n  + {show_day(want[name][day])}")
    print(f"{len(todo)} day(s) to change" if todo else "tado already matches")
    return want, urls, token, todo


@entrypoint
def apply():
    """Preview, then ask, send the changed days and read them back."""
    want, urls, token, todo = preview()
    if not todo or input("Send to tado? [y/N] ").strip().lower() != "y":
        return
    for name, day in todo:
        api(urls[name], token, to_body(day, want[name][day]))
    after = {name: from_blocks(api(urls[name], token)["schedule"]) for name in dict.fromkeys(n for n, _ in todo)}
    if wrong := [f"{name} {day.lower()}" for name, day in todo if after[name].get(day) != want[name][day]]:
        sys.exit(f"Sent, but tado still shows something else for: {', '.join(wrong)}")
    print("Done, tado now matches.")


@entrypoint
def test():
    """Run the offline self-check."""
    week, weekend = {"00:00": 18, "06:30": 21.5}, {"00:00": 18, "23:00": "off"}
    data = {"Bad": {"mon-fri": week, "sat-sun": weekend}}
    rooms = parse(data)
    assert ast.literal_eval(to_python(rooms).removeprefix("rooms = ")) == data
    assert parse({"Bad": {"mon-sun": week, "sat,sun": weekend}}) == rooms
    assert parse({"Bad": {"mon-sun": weekend, "mon-wed, thu": week, "fri": week}}) == rooms
    assert load(EXAMPLE)
    blocks = [b for day in DAYS for b in to_body(day, rooms["Bad"][day])["daySchedule"]]
    assert from_blocks(blocks) == rooms["Bad"]
    assert blocks[0]["end"] == "06:30" and blocks[1]["end"] == "24:00"
    assert blocks[-1]["setting"] == {"power": "OFF", "temperature": None}
    cooler = parse({"Bad": {"mon-fri": week | {"06:30": 20}, "sat-sun": weekend}})
    assert changes(rooms, cooler) == [("Bad", day) for day in DAYS[:5]]
    bad_days = [{days: weekend} for days in ("sat", "sun-sat", "foo", "mon-sun", "", "sat,", "sat-sun-", ("sat", "sun"))]
    bad_times = [{"sat-sun": times} for times in (
        {"01:00": 18}, {"00:00": 18, "6:30": 20}, {}, 18,
        *({"00:00": t} for t in (50, float("nan"), True, "20", None)))]
    for bad in bad_days + bad_times:
        try:
            parse({"Bad": {"mon-fri": week} | bad})
        except SystemExit:
            continue
        raise AssertionError(f"accepted {bad}")
    print("ok")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(metavar="command", required=True)
    for command in ENTRYPOINTS:
        commands.add_parser(command.__name__, help=command.__doc__, description=command.__doc__).set_defaults(run=command)
    parser.parse_args().run()


if __name__ == "__main__":
    main()
