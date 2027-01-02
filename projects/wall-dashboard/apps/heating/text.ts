// The schedule as text, in INI syntax:
//
//   LOW = 16                                  names for temperatures, above the first room
//   KIDS = LOW+1
//
//   [Bad]                                     a room, named as in tado
//   mo-fr = 00:00 LOW, 06:30 21.5, 22:00 aus  # later lines override earlier ones
//   di,do = 00:00 LOW, 08:00 KIDS
//
// A plan that builds on another one has the same syntax but says only what is different: it may
// leave out rooms and days, and it knows the other plan's names.
//
// Our own reader instead of an INI package: `ini` accepts typos silently (a missing "=" or "]",
// repeated keys), has no line numbers and drops comments. Shared by server and browser.
import { type Entry, maxTemp, minTemp, type Week } from './logic.ts';

export type Kind = 'comment' | 'room' | 'name' | 'day' | 'time' | 'temp' | 'error';
/** Characters [from, to) of a line (0-based), for highlighting. */
export type Token = { line: number; from: number; to: number; kind: Kind };
/** `line` counts from 0; the message carries the number people see. */
export type Problem = { line: number; from: number; to: number; message: string };
type Span = { from: number; to: number };
export type TextEntry = Entry & { time: Span; value: Span; rawValue: string };
export type DayLine = { line: number; days: number[]; entries: TextEntry[] };
export type TextRoom = {
  name: string;
  line: number;
  heading: Span;
  lines: DayLine[];
  /** Has gaps if the plan builds on another one. */
  week: Week;
  /** The line that decides each day. */
  source: DayLine[];
};
/** Temperatures by name, in capitals. */
export type Names = ReadonlyMap<string, number>;
export type Parsed = { rooms: TextRoom[]; problems: Problem[]; tokens: Token[]; names: Names };

export const dayNames = ['mo', 'di', 'mi', 'do', 'fr', 'sa', 'so'];
const longDays = 'Montag Dienstag Mittwoch Donnerstag Freitag Samstag Sonntag'.split(' ');
const off = 'aus';
const isName = (text: string) => /^[\p{L}_][\p{L}\d_]*$/u.test(text);

/** 'mo-mi,fr' for [0, 1, 2, 4] */
export const daysText = (days: number[]) => {
  const runs: number[][] = [];
  for (const day of [...days].sort((a, b) => a - b)) {
    const run = runs.at(-1);
    if (run && run[1] === day - 1) {
      run[1] = day;
    } else {
      runs.push([day, day]);
    }
  }
  return runs.map(([a, b]) => (a === b ? dayNames[a] : `${dayNames[a]}-${dayNames[b]}`)).join(',');
};
export const tempText = (temp: number | null) => (temp === null ? off : String(temp));
export const entriesText = (entries: Entry[]) =>
  entries.map(({ start, temp }) => `${start} ${tempText(temp)}`).join(', ');

const parseDays = (key: string) => {
  const days = new Set<number>();
  for (const part of key.toLowerCase().replace(/\s/g, '').split(',')) {
    const ends = part.split('-').map((day) => dayNames.indexOf(day));
    if (ends.length > 2 || ends.includes(-1)) {
      return null;
    }
    // may wrap: sa-mo
    for (let day = ends[0]; ; day = (day + 1) % 7) {
      days.add(day);
      if (day === ends.at(-1)) {
        break;
      }
    }
  }
  return [...days].sort((a, b) => a - b);
};

/** Degrees, null for off, or what's wrong. */
const parseTemp = (text: string, names: Names): number | null | string => {
  if (text.toLowerCase() === off) {
    return null;
  }
  let temp: number;
  if (/^\d+(\.\d+)?$/.test(text)) {
    temp = Number(text);
  } else {
    const [, name, sign, shift] = /^([^\s+-]+)\s*(?:([+-])\s*(\d+(?:\.\d+)?))?$/.exec(text) ?? [];
    if (!name || !isName(name)) {
      return `"${text}" ist keine Temperatur (z. B. 21, 20.5, HIGH, LOW+1 oder ${off})`;
    }
    const base = names.get(name.toUpperCase());
    if (base === undefined) {
      const known = [...names.keys()].join(', ');
      return `"${name}" ist nicht definiert${known ? ` (bekannt: ${known})` : ''}`;
    }
    temp = base + (sign === '-' ? -1 : 1) * Number(shift ?? 0);
  }
  temp = Math.round(temp * 100) / 100;
  return temp >= minTemp && temp <= maxTemp
    ? temp
    : `${temp}° geht nicht, möglich sind ${minTemp} bis ${maxTemp} oder ${off}`;
};

const parseTime = (text: string): { start: string } | string => {
  const [, h, separator, m] = /^(\d{1,2})([:.])(\d{2})$/.exec(text) ?? [];
  const start = `${h?.padStart(2, '0')}:${m}`;
  if (!h || Number(h) > 23 || Number(m) > 59) {
    return `"${text}" ist keine Uhrzeit (z. B. 06:30)`;
  }
  return separator === '.' ? `"${text}" ist keine Uhrzeit, meintest du ${start}?` : { start };
};

/** `inherited`: names of the plan this one builds on; only then may days be missing. */
export const parse = (text: string, inherited?: Names): Parsed => {
  const rooms: TextRoom[] = [];
  const problems: Problem[] = [];
  const tokens: Token[] = [];
  const names = new Map(inherited);
  const ownNames = new Set<string>();
  const broken = new Set<TextRoom | undefined>(); // has wrong lines: don't also report gaps

  text.split('\n').forEach((full, line) => {
    const room = rooms.at(-1);
    const token = (kind: Kind, from: number, to: number) => tokens.push({ line, from, to, kind });
    const problem = (message: string, from: number, to: number) => {
      problems.push({ line, from, to, message: `Zeile ${line + 1}: ${message}` });
      token('error', from, to);
      broken.add(room);
    };
    /** The trimmed part of [from, to). */
    const trim = (from: number, to: number) => {
      const part = full.slice(from, to);
      const start = from + part.length - part.trimStart().length;
      return { text: part.trim(), from: start, to: start + part.trim().length };
    };

    const heading = /^(\s*\[)(.*?)\]\s*([#;].*)?$/.exec(full);
    if (heading) {
      const name = trim(heading[1].length, heading[1].length + heading[2].length);
      const twin = rooms.find((r) => r.name === name.text);
      rooms.push({
        name: name.text,
        line,
        heading: { from: name.from, to: name.to },
        lines: [],
        week: [],
        source: [],
      });
      const open = heading[1].length - 1;
      const close = heading[1].length + heading[2].length + 1;
      if (!name.text) {
        problem('der Raumname fehlt', open, close);
      } else if (twin) {
        problem(`[${name.text}] gibt es schon in Zeile ${twin.line + 1}`, open, close);
      } else {
        token('room', open, close);
      }
      if (heading[3]) {
        token('comment', full.lastIndexOf(heading[3]), full.length);
      }
      return;
    }

    const comment = full.search(/[#;]/);
    const end = comment < 0 ? full.length : comment;
    const content = trim(0, end);
    const read = () => {
      if (content.text.startsWith('[')) {
        // still opens a room, so the lines below aren't blamed on the previous one
        const name = content.text.slice(1).trim();
        const at = { from: content.from, to: content.to };
        rooms.push({ name, line, heading: at, lines: [], week: [], source: [] });
        broken.add(rooms.at(-1));
        problem('hier fehlt ein "]"', content.from, content.to);
        return;
      }
      const equals = full.indexOf('=');
      if (equals < 0 || equals >= end) {
        problem('hier fehlt ein "=" (z. B. mo-fr = 00:00 16, 06:30 21)', content.from, content.to);
        return;
      }
      const key = trim(0, equals);
      const value = trim(equals + 1, end);
      const days = parseDays(key.text);
      if (!room) {
        const temp = parseTemp(value.text, names);
        if (days) {
          problem('Tage gehören unter einen [Raum]', key.from, key.to);
        } else if (!isName(key.text) || key.text.toLowerCase() === off) {
          problem(`"${key.text}" geht nicht als Name`, key.from, Math.max(key.to, equals + 1));
        } else if (ownNames.has(key.text.toUpperCase())) {
          problem(`${key.text} ist schon definiert`, key.from, key.to);
        } else if (typeof temp !== 'number') {
          const message = temp ?? `${key.text} braucht eine Temperatur`;
          problem(message, value.from, Math.max(value.to, value.from + 1));
        } else {
          names.set(key.text.toUpperCase(), temp);
          ownNames.add(key.text.toUpperCase());
          token('name', key.from, key.to);
          token('temp', value.from, value.to);
        }
        return;
      }
      if (!days) {
        const hint = isName(key.text) && key.text.length > 2 ? '; Namen stehen ganz oben' : '';
        problem(
          `"${key.text}" ist kein Tag (${dayNames.join(', ')}, mo-fr oder di,do${hint})`,
          key.from,
          Math.max(key.to, equals + 1),
        );
        return;
      }
      token('day', key.from, key.to);

      const entries: TextEntry[] = [];
      let ok = true;
      const wrong = (message: string, at: Span) => {
        ok = false;
        problem(message, at.from, Math.max(at.to, at.from + 1));
      };
      let from = equals + 1;
      const pieces = full.slice(from, end).split(',');
      for (const [i, piece] of pieces.entries()) {
        const at = trim(from, from + piece.length);
        from += piece.length + 1;
        if (!at.text) {
          if (i < pieces.length - 1 || !entries.length) {
            wrong('hier fehlt eine Uhrzeit mit Temperatur', at);
          }
          continue; // a comma at the end is fine
        }
        if (/^\d$/.test(at.text)) {
          wrong('Kommazahlen bitte mit Punkt schreiben (21.5)', at);
          continue;
        }
        const space = at.text.search(/\s/);
        const timeEnd = space < 0 ? at.to : at.from + space;
        const time = { from: at.from, to: timeEnd };
        const parsed = parseTime(full.slice(time.from, time.to));
        if (typeof parsed === 'string') {
          wrong(parsed, time);
          continue;
        }
        const temp = trim(timeEnd, at.to);
        if (!temp.text) {
          wrong(`nach ${parsed.start} fehlt die Temperatur`, time);
          continue;
        }
        if (/\s\d{1,2}[:.]\d{2}(\s|$)/.test(temp.text)) {
          wrong('zwischen zwei Zeiten fehlt ein Komma', temp);
          continue;
        }
        const degrees = parseTemp(temp.text, names);
        if (typeof degrees === 'string') {
          wrong(degrees, temp);
          continue;
        }
        const last = entries.at(-1);
        if (!last && parsed.start !== '00:00') {
          wrong('der Tag muss um 00:00 beginnen', time);
          continue;
        }
        if (last && parsed.start <= last.start) {
          wrong(`${parsed.start} muss nach ${last.start} kommen`, time);
          continue;
        }
        token('time', time.from, time.to);
        token('temp', temp.from, temp.to);
        const value = { from: temp.from, to: temp.to };
        entries.push({ ...parsed, temp: degrees, time, value, rawValue: temp.text });
      }
      if (ok) {
        const dayLine = { line, days, entries };
        room.lines.push(dayLine);
        for (const day of days) {
          room.source[day] = dayLine;
          room.week[day] = entries.map(({ start, temp }) => ({ start, temp }));
        }
      }
    };
    if (content.text) {
      read();
    }
    if (comment >= 0) {
      token('comment', comment, full.length);
    }
  });

  const lines = text.split('\n');
  for (const room of rooms.filter((r) => !broken.has(r))) {
    const report = (line: number, message: string) => {
      const at = { line, from: 0, to: lines[line].trimEnd().length };
      problems.push({ ...at, message: `Zeile ${line + 1}: ${message}` });
      tokens.push({ ...at, kind: 'error' });
    };
    for (const dead of room.lines.filter((l) => !room.source.includes(l))) {
      report(dead.line, 'gilt nie, spätere Zeilen überschreiben alle Tage');
    }
    const missing = longDays.filter((_, day) => !room.source[day]);
    if (missing.length && !inherited) {
      const verb = missing.length === 1 ? 'fehlt' : 'fehlen';
      report(room.line, `in [${room.name}] ${verb} ${missing.join(', ')}`);
    }
  }
  problems.sort((a, b) => a.line - b.line || a.from - b.from);
  return { rooms, problems, tokens, names };
};

/** The text cut into pieces of one kind each, for colouring; joined, they are the text again. */
export const pieces = (text: string, tokens: Token[]) => {
  const lines = text.split('\n').map((line) => ({
    line: `${line}\n`,
    kinds: Array.from({ length: line.length + 1 }, () => new Set<Kind>()),
  }));
  for (const { line, from, to, kind } of tokens) {
    for (const kinds of lines[line].kinds.slice(from, to)) {
      kinds.add(kind);
    }
  }
  const out: { text: string; kinds: string }[] = [];
  for (const { line, kinds } of lines) {
    kinds.forEach((set, i) => {
      const key = [...set].sort().join(' ');
      if (out.at(-1)?.kinds === key) {
        out[out.length - 1].text += line[i];
      } else {
        out.push({ text: line[i], kinds: key });
      }
    });
  }
  return out;
};
