"""Example heating schedule. Copy it to schedule.py, or let `./tado.py export` create one from tado.

How to
- `rooms` maps each room, named exactly as in the tado app, to its days.
  Rooms you leave out are not touched.
- Days: "mon", "tue", "wed", "thu", "fri", "sat", "sun",
  a range like "mon-fri", or a list like "tue,thu" or "mon-wed,sat".
- Later entries override earlier ones, so put the general rule first and exceptions below it.
  An entry that is completely overridden is an error. All seven days must be covered.
- Times: when a temperature starts, as "HH:MM". It holds until the next time, or midnight.
  Every day starts at "00:00".
- Temperatures: 5 to 30 in °C, or "off".
- Everything else is plain Python: use variables, sums or shared day plans as you like.

Then run `./tado.py preview` to see the changes and `./tado.py apply` to send them.
"""

low = 18
high = 21

normal = {"00:00": low, "06:30": high, "22:00": low}

rooms = {
    "Living room": {
        "mon-sun": normal,
    },
    "Kids room": {
        "mon-sun": {"00:00": low + 1, "06:30": high, "20:00": low + 1},
        # training: nobody is home in the afternoon
        "tue,thu": {"00:00": low + 1, "06:30": high, "14:00": low, "18:00": high, "21:00": low + 1},
    },
    "Bathroom": {
        "mon-fri": {"00:00": low, "06:00": high + 1.5, "08:00": low},
        "sat-sun": {"00:00": low, "08:00": high + 1.5, "11:00": "off"},
    },
}
