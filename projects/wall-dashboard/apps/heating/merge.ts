// Brings values from tado into a plan's text, and finds where the two differ. The text keeps its
// names, comments and layout wherever its values still fit. A 21 from tado is never turned into a
// name.
import { type Entry, type Room, sameEntries, type Week } from './logic.ts';
import {
  type DayLine,
  daysText,
  entriesText,
  type Names,
  type Problem,
  parse,
  type TextEntry,
  type TextRoom,
  tempText,
} from './text.ts';

/** Which tado room a heading stands for, so a room renamed in tado keeps its lines. */
export type RoomIds = Record<string, number>;
export type Merged = { text: string; ids: RoomIds };
/** What a plan gets from the one it builds on. */
export type Inherited = { names: Names; rooms: Room[] };

const fromTado = '# aus tado';
const allDays = [0, 1, 2, 3, 4, 5, 6];

/** Days grouped by `key`, in day order. */
const groupBy = <K>(days: number[], key: (day: number) => K, same: (a: K, b: K) => boolean) => {
  const groups: { key: K; days: number[] }[] = [];
  for (const day of days) {
    const group = groups.find((g) => same(g.key, key(day)));
    if (group) {
      group.days.push(day);
    } else {
      groups.push({ key: key(day), days: [day] });
    }
  }
  return groups;
};

const dayLines = (week: Week, days: number[]) =>
  groupBy(days, (day) => week[day], sameEntries).map(
    ({ key, days }) => `${daysText(days)} = ${entriesText(key)}`,
  );

/** Plain text for these times, without names or comments; only what differs from `below`. */
export const generate = (rooms: Room[], below?: Room[]) =>
  rooms
    .flatMap(({ id, name, week }) => {
      const other = below?.find((r) => r.id === id)?.week;
      const days = allDays.filter((day) => !other || !sameEntries(week[day], other[day]));
      return days.length ? [`${[`[${name}]`, ...dayLines(week, days)].join('\n')}\n`] : [];
    })
    .join('\n');

export const idsOf = (rooms: Room[]): RoomIds =>
  Object.fromEntries(rooms.map((r) => [r.name, r.id]));

/** `target` written with what the old entries can still lend: a value whose time is unchanged, or
 *  one whose time moved while the temperature stayed. */
const rewrite = (old: TextEntry[], target: Entry[]) =>
  target.map(({ start, temp }, i) => {
    const sameTime = old.find((e) => e.start === start);
    const moved =
      old.length === target.length && !target.some((e) => e.start === old[i].start) && old[i];
    const source = sameTime ?? (moved || null);
    return { start, value: source?.temp === temp ? source.rawValue : tempText(temp) };
  });

/** The line with other entries; spacing and comment stay where the number of times does. */
const patchLine = (full: string, line: DayLine, target: Entry[]) => {
  const next = rewrite(line.entries, target);
  const first = line.entries[0].time.from;
  const last = line.entries[line.entries.length - 1].value.to;
  if (next.length !== line.entries.length) {
    const entries = next.map((e) => `${e.start} ${e.value}`).join(', ');
    return full.slice(0, first) + entries + full.slice(last);
  }
  let out = full;
  for (let i = next.length - 1; i >= 0; i--) {
    const { time, value, start } = line.entries[i];
    const newTime = next[i].start === start ? out.slice(time.from, time.to) : next[i].start;
    out =
      out.slice(0, time.from) +
      newTime +
      out.slice(time.to, value.from) +
      next[i].value +
      out.slice(value.to);
  }
  return out;
};

const patchRoom = (lines: string[][], room: TextRoom, target: Week, below?: Week) => {
  for (const line of room.lines) {
    const active = allDays.filter((day) => room.source[day] === line);
    const changed = active.filter((day) => !sameEntries(room.week[day], target[day]));
    const groups = groupBy(changed, (day) => target[day], sameEntries);
    const added = groups.map(({ key, days }) => {
      const entries = rewrite(line.entries, key).map((e) => `${e.start} ${e.value}`);
      return `${daysText(days)} = ${entries.join(', ')}  ${fromTado}`;
    });
    // all its days changed: the line itself takes the first change, else it would never apply
    if (groups.length && changed.length === active.length) {
      lines[line.line][0] = patchLine(lines[line.line][0], line, groups[0].key);
      added.shift();
    }
    // right below its line: nothing further down covers these days
    lines[line.line].push(...added);
  }
  const added = allDays.filter(
    (day) => !room.source[day] && below && !sameEntries(target[day], below[day]),
  );
  const last = room.lines.at(-1)?.line ?? room.line;
  lines[last].push(...dayLines(target, added).map((line) => `${line}  ${fromTado}`));
};

/** An empty line above every room; comments right above a heading stay with it. */
export const tidy = (text: string) => {
  const lines = text.split('\n');
  for (const { line } of parse(text).rooms.reverse()) {
    let top = line;
    while (top > 0 && /^\s*[#;]/.test(lines[top - 1])) {
      top--;
    }
    if (top > 0 && lines[top - 1].trim()) {
      lines.splice(top, 0, '');
    }
  }
  return lines.join('\n');
};

/** Which of `rooms` each room of a text stands for. By id first, then by name: after a factory
 *  reset the same rooms come back with new ids. */
const matchRooms = (written: TextRoom[], ids: RoomIds, rooms: Room[]) => {
  const match = new Map<TextRoom, Room>();
  const free = new Set(rooms);
  for (const find of [
    (t: TextRoom, r: Room) => ids[t.name] === r.id,
    (t: TextRoom, r: Room) => t.name === r.name,
  ]) {
    for (const textRoom of written.filter((r) => !match.has(r))) {
      const room = [...free].find((r) => find(textRoom, r));
      if (room) {
        match.set(textRoom, room);
        free.delete(room);
      }
    }
  }
  return { match, free };
};

/** `rooms` with the times a text wants; what it doesn't mention stays: tado's times for a room that
 *  is new, or those of the plan this one builds on (then with its `names`). */
export const planned = (text: string, rooms: Room[], ids = idsOf(rooms), names?: Names): Room[] => {
  const parsed = parse(text, names);
  if (parsed.problems.length) {
    return rooms;
  }
  const { match } = matchRooms(parsed.rooms, ids, rooms);
  const weeks = new Map([...match].map(([written, room]) => [room, written.week]));
  return rooms.map((room) => ({
    ...room,
    week: room.week.map((entries, day) => weeks.get(room)?.[day] ?? entries),
  }));
};

/** The text changed to say `rooms`. Returns the same (tidy) text if the values match. With `from`
 *  it gets only what that doesn't say already. */
export const merge = (written: string, ids: RoomIds, rooms: Room[], from?: Inherited): Merged => {
  const text = tidy(written);
  const parsed = parse(text, from?.names);
  const plain = { text: generate(rooms, from?.rooms), ids: idsOf(rooms) };
  if ((!parsed.rooms.length && !from) || parsed.problems.length) {
    return plain;
  }
  const { match, free } = matchRooms(parsed.rooms, ids, rooms);

  // one list per line: the line itself, then lines added below it
  const lines = text.split('\n').map((line) => [line]);
  parsed.rooms.forEach((textRoom, i) => {
    const room = match.get(textRoom);
    if (room) {
      patchRoom(lines, textRoom, room.week, from?.rooms.find((r) => r.id === room.id)?.week);
      if (room.name !== textRoom.name) {
        const { from, to } = textRoom.heading;
        const [full] = lines[textRoom.line];
        lines[textRoom.line][0] = full.slice(0, from) + room.name + full.slice(to);
      }
      return;
    }
    // gone in tado: keep it as a comment
    const end = parsed.rooms[i + 1]?.line ?? lines.length;
    for (let line = textRoom.line; line < end; line++) {
      if (lines[line][0].trim()) {
        lines[line][0] = `# ${lines[line][0]}`;
      }
    }
    lines[textRoom.line][0] += '  # nicht mehr in tado';
  });
  let merged = lines.flat().join('\n');
  const more = generate([...free], from?.rooms);
  if (more) {
    merged = [merged.trimEnd(), more].filter(Boolean).join('\n\n');
  }

  // plain numbers rather than anything that doesn't say exactly what tado has
  return matches(merged, rooms, from) ? { text: merged, ids: idsOf(rooms) } : plain;
};

const matches = (text: string, rooms: Room[], from?: Inherited) => {
  const { rooms: written, problems } = parse(text, from?.names);
  return (
    !problems.length &&
    (from || written.length === rooms.length) &&
    rooms.every((room) => {
      const found = written.find((w) => w.name === room.name)?.week;
      const below = from?.rooms.find((r) => r.id === room.id)?.week;
      return allDays.every((day) => {
        const entries = found?.[day] ?? below?.[day];
        return entries && sameEntries(entries, room.week[day]);
      });
    })
  );
};

/** What's wrong with the text, including rooms tado doesn't have. */
export const check = (text: string, rooms: string[], inherited?: Names): Problem[] => {
  const { rooms: written, problems } = parse(text, inherited);
  const unknown = written
    .filter((w) => w.name && !rooms.includes(w.name))
    .map(({ name, line, heading }) => ({
      line,
      ...heading,
      message: `Zeile ${line + 1}: tado hat keinen Raum [${name}] (nur ${rooms.join(', ')})`,
    }));
  return [...problems, ...unknown].sort((a, b) => a.line - b.line);
};

export type Change = { room: Room; day: number; before: Entry[]; after: Entry[] };
/** The days to send so that `rooms` become what is `wanted`. */
export const changes = (wanted: Room[], rooms: Room[]): Change[] =>
  rooms.flatMap((room) => {
    const week = wanted.find((r) => r.id === room.id)?.week;
    return week
      ? allDays
          .filter((day) => !sameEntries(week[day], room.week[day]))
          .map((day) => ({ room, day, before: room.week[day], after: week[day] }))
      : [];
  });

const sameDay = (a: Change, b: Change) => a.room.id === b.room.id && a.day === b.day;

/** What tado has (`after`) where it differs from the plan (`before`). */
export const drift = (wanted: Room[], rooms: Room[]): Change[] =>
  changes(wanted, rooms).map((c) => ({ ...c, before: c.after, after: c.before }));

/** The days to send when a plan goes from `old` to `wanted`. Days that differ in tado but weren't
 *  edited are left alone: a parent still has to decide about them. */
export const edits = (wanted: Room[], old: Room[], rooms: Room[]): Change[] => {
  const edited = changes(wanted, old);
  return changes(wanted, rooms).filter((c) => edited.some((e) => sameDay(c, e)));
};

/** The text with some days as tado has them; returned unchanged if there are none. */
export const adopt = (text: string, days: Change[], rooms: Room[], from?: Inherited) =>
  merge(
    text,
    idsOf(rooms),
    planned(text, from?.rooms ?? rooms, idsOf(rooms), from?.names).map((room) => ({
      ...room,
      week: room.week.map(
        (entries, day) =>
          days.find((c) => c.room.id === room.id && c.day === day)?.after ?? entries,
      ),
    })),
    from,
  ).text;

export type Conflict = { room: string; day: number; mine: Entry[]; saved: Entry[] };
/** The plan went from `base` to `now` while someone edited: brings its changes into the edited
 *  text. Days changed on both sides are returned for a person to decide; `prefer` says which wins. */
export const rebase = (
  text: string,
  base: Room[],
  now: Room[],
  prefer: 'mine' | 'saved' = 'mine',
) => {
  const conflicts: Conflict[] = [];
  const written = parse(text).rooms;
  const target = now.map((room) => {
    const mine = written.find((w) => w.name === room.name)?.week;
    const old = base.find((r) => r.id === room.id)?.week;
    if (!mine || !old) {
      return room;
    }
    const week = allDays.map((day) => {
      if (sameEntries(mine[day], old[day])) {
        return room.week[day];
      }
      if (!sameEntries(room.week[day], old[day]) && !sameEntries(room.week[day], mine[day])) {
        conflicts.push({ room: room.name, day, mine: mine[day], saved: room.week[day] });
        return prefer === 'mine' ? mine[day] : room.week[day];
      }
      return mine[day];
    });
    return { ...room, week };
  });
  return { text: merge(text, idsOf(base), target).text, conflicts };
};
