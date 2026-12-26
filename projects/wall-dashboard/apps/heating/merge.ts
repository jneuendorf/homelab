// Keeps the text and tado in step. tado's values always win; the text keeps its names, comments
// and layout wherever its values still fit. A 21 from tado is never turned into a name.
import { type Entry, type Room, sameEntries, type Week } from './logic.ts';
import {
  type DayLine,
  daysText,
  entriesText,
  type Problem,
  parse,
  type TextEntry,
  type TextRoom,
  tempText,
} from './text.ts';

/** Which tado room a heading stands for, so a room renamed in tado keeps its lines. */
export type RoomIds = Record<string, number>;
export type Merged = { text: string; ids: RoomIds };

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

const roomText = ({ name, week }: Room) =>
  [
    `[${name}]`,
    ...groupBy(allDays, (day) => week[day], sameEntries).map(
      ({ key, days }) => `${daysText(days)} = ${entriesText(key)}`,
    ),
  ].join('\n');

/** Plain text for tado's schedule, without names or comments. */
export const generate = (rooms: Room[]) => `${rooms.map(roomText).join('\n\n')}\n`;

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

const patchRoom = (lines: string[][], room: TextRoom, target: Week) => {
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

/** The text after tado's schedule became `rooms`. Returns the same (tidy) text if the values match. */
export const merge = (written: string, ids: RoomIds, rooms: Room[]): Merged => {
  const text = tidy(written);
  const parsed = parse(text);
  if (!parsed.rooms.length || parsed.problems.length) {
    return { text: generate(rooms), ids: idsOf(rooms) };
  }
  // by id first, then by name: after a factory reset the same rooms come back with new ids
  const match = new Map<TextRoom, Room>();
  const free = new Set(rooms);
  for (const find of [
    (t: TextRoom, r: Room) => ids[t.name] === r.id,
    (t: TextRoom, r: Room) => t.name === r.name,
  ]) {
    for (const textRoom of parsed.rooms.filter((r) => !match.has(r))) {
      const room = [...free].find((r) => find(textRoom, r));
      if (room) {
        match.set(textRoom, room);
        free.delete(room);
      }
    }
  }

  // one list per line: the line itself, then lines added below it
  const lines = text.split('\n').map((line) => [line]);
  parsed.rooms.forEach((textRoom, i) => {
    const room = match.get(textRoom);
    if (room) {
      patchRoom(lines, textRoom, room.week);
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
  if (free.size) {
    merged = `${merged.trimEnd()}\n\n${generate([...free])}`;
  }

  // plain numbers rather than anything that doesn't say exactly what tado has
  return matches(merged, rooms)
    ? { text: merged, ids: idsOf(rooms) }
    : { text: generate(rooms), ids: idsOf(rooms) };
};

const matches = (text: string, rooms: Room[]) => {
  const { rooms: written, problems } = parse(text);
  return (
    !problems.length &&
    written.length === rooms.length &&
    rooms.every((room) => {
      const found = written.find((w) => w.name === room.name);
      return found && allDays.every((day) => sameEntries(found.week[day], room.week[day]));
    })
  );
};

/** What's wrong with the text, including rooms tado doesn't have. */
export const check = (text: string, rooms: Room[]): Problem[] => {
  const { rooms: written, problems } = parse(text);
  const unknown = written
    .filter((w) => w.name && !rooms.some((r) => r.name === w.name))
    .map(({ name, line, heading }) => ({
      line,
      ...heading,
      message: `Zeile ${line + 1}: tado hat keinen Raum [${name}] (nur ${rooms.map((r) => r.name).join(', ')})`,
    }));
  return [...problems, ...unknown].sort((a, b) => a.line - b.line);
};

export type Change = { room: Room; day: number; before: Entry[]; after: Entry[] };
/** The days to send so that tado matches a text without problems. Rooms it leaves out stay. */
export const changes = (text: string, rooms: Room[]): Change[] =>
  parse(text).rooms.flatMap((written) => {
    const room = rooms.find((r) => r.name === written.name);
    return room
      ? allDays
          .filter((day) => !sameEntries(written.week[day], room.week[day]))
          .map((day) => ({ room, day, before: room.week[day], after: written.week[day] }))
      : [];
  });

export type Conflict = { room: string; day: number; mine: Entry[]; tado: Entry[] };
/** tado changed from `base` to `now` while someone edited: brings its changes into the edited text.
 *  Days changed on both sides are returned for a person to decide; `prefer` says which one wins. */
export const rebase = (
  text: string,
  base: Room[],
  now: Room[],
  prefer: 'mine' | 'tado' = 'mine',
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
        conflicts.push({ room: room.name, day, mine: mine[day], tado: room.week[day] });
        return prefer === 'mine' ? mine[day] : room.week[day];
      }
      return mine[day];
    });
    return { ...room, week };
  });
  return { text: merge(text, idsOf(base), target).text, conflicts };
};
