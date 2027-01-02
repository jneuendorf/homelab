import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remember, type Version } from './history.ts';
import { type Entry, fromBlocks, type Room, toBody, type Week } from './logic.ts';
import {
  adopt,
  changes,
  check,
  drift,
  edits,
  generate,
  merge,
  planned,
  rebase,
  tidy,
} from './merge.ts';
import { inherited, type Plan, resolved, takeOver } from './plans.ts';
import { daysText, parse } from './text.ts';

const text = `LOW = 16
HIGH = 21
KIDS = LOW + 1   ; builds on LOW

[Bad]  # upstairs
mo-fr = 00:00 LOW,  06:00 HIGH, 07:20 LOW   # school
di,do = 00:00 LOW, 08:00 high-0.5, 22:00 aus
sa-so = 00:00 KIDS, 6:45 20.5

[Büro]
mo-so = 00:00 LOW, 08:00 HIGH
`;
const ids = { Bad: 1, Büro: 2 };
/** tado's rooms if it had exactly this text. */
const roomsOf = (source: string): Room[] =>
  parse(source).rooms.map(({ name, week }, i) => ({ id: i + 1, name, week }));
const withDays = (
  rooms: Room[],
  room: number,
  days: number[],
  entries: [string, number | null][],
) =>
  rooms.map((r, i) =>
    i === room
      ? {
          ...r,
          week: r.week.map((old, day) =>
            days.includes(day) ? entries.map(([start, temp]) => ({ start, temp })) : old,
          ),
        }
      : r,
  );
const lines = (out: string) => out.split('\n');

test('parse: names, offsets, overrides, spacing', () => {
  const { rooms, problems } = parse(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    rooms.map((r) => r.name),
    ['Bad', 'Büro'],
  );
  assert.deepEqual(rooms[0].week[0], [
    { start: '00:00', temp: 16 },
    { start: '06:00', temp: 21 },
    { start: '07:20', temp: 16 },
  ]);
  assert.deepEqual(rooms[0].week[1], [
    { start: '00:00', temp: 16 },
    { start: '08:00', temp: 20.5 },
    { start: '22:00', temp: null },
  ]);
  assert.deepEqual(rooms[0].week[6][1], { start: '06:45', temp: 20.5 });
  const messy = '  low=16\n\n [ Bad ] \n  MO - so  =00:00   low ,12:00 Low + 1 ,\n';
  assert.deepEqual(parse(messy).problems, []);
  assert.equal(parse('[A] # see [B]\nmo-so = 00:00 20').rooms[0].name, 'A');
  assert.equal(daysText([0, 1, 2, 4]), 'mo-mi,fr');
});

test('parse: mistakes are reported with their line, all at once', () => {
  const cases: [string, RegExp][] = [
    ['mo-so 00:00 16', /Zeile 3: hier fehlt ein "="/],
    ['mo-so = 00:00 16, 16.20 21', /"16\.20" ist keine Uhrzeit, meintest du 16:20/],
    ['mo-so = 00:00 HIHG', /"HIHG" ist nicht definiert \(bekannt: LOW\)/],
    ['mo-so = 00:00 16, 25:00 21', /"25:00" ist keine Uhrzeit/],
    ['mo-so = 00:00 16, 08:00 21,5', /mit Punkt/],
    ['mo-so = 00:00 16 08:00 21', /fehlt ein Komma/],
    ['mo-so = 00:00 16, 08:00', /fehlt die Temperatur/],
    ['mo-so = 00:00 16, 08:00 99', /99° geht nicht/],
    ['mo-so = 00:00 LOW-15', /1° geht nicht/],
    ['mo-so = 00:00 LOW*2', /keine Temperatur/],
    ['mo-so = 06:00 16', /um 00:00 beginnen/],
    ['mo-so = 00:00 16, 09:00 17, 08:00 18', /08:00 muss nach 09:00/],
    ['mo-so = 00:00 16,, 09:00 17', /fehlt eine Uhrzeit/],
    ['mo-so =', /fehlt eine Uhrzeit/],
    ['xx = 00:00 16', /"xx" ist kein Tag/],
    ['HIGH = 21', /Namen stehen ganz oben/],
    ['mo-sa = 00:00 16', /Zeile 2: in \[Bad\] fehlt Sonntag/],
    ['mo = 00:00 16\nmo-so = 00:00 17', /Zeile 3: gilt nie/],
    ['mo-so = 00:00 16\n[Bad]\nmo-so = 00:00 16', /gibt es schon in Zeile 2/],
    ['mo-so = 00:00 16\n[Flur\nmo-so = 00:00 16', /Zeile 4: hier fehlt ein "\]"/],
  ];
  for (const [body, expected] of cases) {
    const { problems } = parse(`LOW = 16\n[Bad]\n${body}\n`);
    assert.equal(problems.length, 1, `${body}: ${problems.map((p) => p.message).join(' | ')}`);
    assert.match(problems[0].message, expected);
  }
  assert.match(parse('mo = 00:00 16').problems[0].message, /unter einen \[Raum\]/);
  assert.match(parse('LOW = 99').problems[0].message, /99° geht nicht/);
  assert.match(parse('A = 16\na = 17').problems[0].message, /schon definiert/);
  assert.equal(parse('[A]\nmo = 1\ndi = 2\n[B]\nmo 00:00 16').problems.length, 3);
  assert.match(check('[Keller]\nmo-so = 00:00 16', ['Bad', 'Büro'])[0].message, /nur Bad, Büro/);
});

test('tidy: an empty line above every room', () => {
  const body = 'mo-so = 00:00 16';
  assert.equal(
    tidy(`A = 16\n[X]\n${body}\n# about Y\n[Y]\n${body}\n\n\n[Z]\n${body}`),
    `A = 16\n\n[X]\n${body}\n\n# about Y\n[Y]\n${body}\n\n\n[Z]\n${body}`,
  );
  assert.equal(tidy(`[X]\n${body}`), `[X]\n${body}`);
  assert.equal(tidy(text), text);
});

test('merge: nothing changed in tado, the text stays as written', () => {
  assert.equal(merge(text, ids, roomsOf(text)).text, text);
});

test('merge: the smallest edit that fits, names only where nothing changed', () => {
  const rooms = roomsOf(text);
  const diff = (now: Room[]) => {
    const out = lines(merge(text, ids, now).text);
    assert.deepEqual(changes(roomsOf(out.join('\n')), now), []);
    return out.filter((line) => !lines(text).includes(line));
  };
  // a value on all days of a line, spacing and comment kept
  assert.deepEqual(
    diff(
      withDays(
        rooms,
        0,
        [0, 2, 4],
        [
          ['00:00', 16],
          ['06:00', 20],
          ['07:20', 16],
        ],
      ),
    ),
    ['mo-fr = 00:00 LOW,  06:00 20, 07:20 LOW   # school'],
  );
  // a moved time keeps its name
  assert.deepEqual(
    diff(
      withDays(
        rooms,
        0,
        [0, 2, 4],
        [
          ['00:00', 16],
          ['06:30', 21],
          ['07:20', 16],
        ],
      ),
    ),
    ['mo-fr = 00:00 LOW,  06:30 HIGH, 07:20 LOW   # school'],
  );
  // some days of a line: an override below it
  assert.deepEqual(
    diff(
      withDays(
        rooms,
        1,
        [2],
        [
          ['00:00', 16],
          ['09:00', 19],
          ['12:00', 21],
        ],
      ),
    ),
    ['mi = 00:00 LOW, 09:00 19, 12:00 21  # aus tado'],
  );
  // the same number somewhere new is not taken for HIGH
  assert.deepEqual(diff(withDays(rooms, 1, [0, 1, 2, 3, 4, 5, 6], [['00:00', 21]])), [
    'mo-so = 00:00 21',
  ]);
});

test('merge: a new time next to an unchanged one never takes over its name', () => {
  const before = 'HIGH = 21\n[A]\nmo-so = 00:00 16, 08:00 HIGH, 10:00 16\n';
  const now = withDays(
    roomsOf(before),
    0,
    [0, 1, 2, 3, 4, 5, 6],
    [
      ['00:00', 16],
      ['07:00', 21],
      ['08:00', 21],
    ],
  );
  assert.match(merge(before, { A: 1 }, now).text, /= 00:00 16, 07:00 21, 08:00 HIGH$/m);
});

test('merge: renamed, new, removed and reset rooms', () => {
  const [bad, office] = roomsOf(text);
  const renamed = merge(text, ids, [{ ...bad, name: 'WC' }, office]);
  assert.equal(renamed.text, text.replace('[Bad]', '[WC]'));
  assert.deepEqual(renamed.ids, { WC: 1, Büro: 2 });
  // new ids, same names
  assert.equal(
    merge(text, ids, [
      { ...bad, id: 8 },
      { ...office, id: 9 },
    ]).text,
    text,
  );
  const added = merge(text, ids, [bad, office, { id: 3, name: 'Flur', week: office.week }]).text;
  assert.equal(added, `${text}\n[Flur]\nmo-so = 00:00 16, 08:00 21\n`);
  const removed = merge(text, ids, [bad]).text;
  assert.match(removed, /^# \[Büro\] {2}# nicht mehr in tado\n# mo-so = 00:00 LOW/m);
  assert.equal(merge('', {}, [office]).text, '[Büro]\nmo-so = 00:00 16, 08:00 21\n');
});

test('rebase: both sides changed', () => {
  const base = roomsOf(text);
  const edited = text.replace('08:00 HIGH', '09:00 HIGH');
  const other = withDays(base, 0, [5, 6], [['00:00', 18]]);
  const clean = rebase(edited, base, other);
  assert.deepEqual(clean.conflicts, []);
  assert.match(clean.text, /09:00 HIGH/);
  assert.match(clean.text, /sa-so = 00:00 18/);
  const same = rebase(edited, base, withDays(base, 1, [3], [['00:00', 18]]));
  assert.deepEqual(
    same.conflicts.map((c) => [c.room, c.day]),
    [['Büro', 3]],
  );
  assert.equal(same.text, edited);
  const theirs = rebase(edited, base, withDays(base, 1, [3], [['00:00', 18]]), 'saved').text;
  assert.match(theirs, /09:00 HIGH\ndo = 00:00 18 /);
});

test('drift: goes into any plan, and editing leaves undecided days alone', () => {
  const rooms = withDays(roomsOf(text), 1, [0, 1], [['00:00', 18]]);
  const found = drift(roomsOf(text), rooms);
  assert.deepEqual(
    found.map((c) => [c.room.name, c.day, c.before.length, c.after]),
    [0, 1].map((day) => ['Büro', day, 2, [{ start: '00:00', temp: 18 }]]),
  );
  const vacation = 'AWAY = 15\n\n[Bad]\nmo-so = 00:00 AWAY\n\n[Büro]\nmo-so = 00:00 AWAY # leer\n';
  assert.equal(
    adopt(vacation, found.slice(0, 1), rooms),
    vacation.replace('# leer\n', '# leer\nmo = 00:00 18  # aus tado\n'),
  );
  assert.equal(adopt(vacation, [], rooms), vacation);
  // only the edited day is sent; monday stays a question, tuesday is edited on top of it
  const edited = `${text}di = 00:00 19\nmi = 00:00 19\n`;
  assert.deepEqual(
    edits(roomsOf(edited), roomsOf(text), rooms).map((c) => [c.day, c.before[0].temp]),
    [
      [1, 18],
      [2, 16],
    ],
  );
  // a room the plan doesn't have yet takes tado's times
  const flur = { id: 3, name: 'Flur', week: rooms[1].week };
  assert.deepEqual(planned(text, [...rooms, flur]), [...roomsOf(text), flur]);
});

test('history keeps the last versions, without repeats', () => {
  const version = (n: number): Version => ({ at: n, by: 'tado', text: `v${n}` });
  let versions: Version[] = [];
  for (const n of [1, 2, 2, 3, 4]) {
    versions = remember(versions, version(n), 3);
  }
  assert.deepEqual(
    versions.map((v) => v.text),
    ['v4', 'v3', 'v2'],
  );
});

test('blocks round trip', () => {
  const [{ week }] = roomsOf(text);
  assert.deepEqual(
    fromBlocks(week.flatMap((entries, day) => toBody(day, entries).daySchedule)),
    week,
  );
  assert.equal(toBody(0, week[0]).daySchedule.at(-1)?.end, '24:00');
});

// Seeded, so a failure can be repeated.
const random = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const mutate = (week: Week, rand: () => number): Week => {
  const pick = (n: number) => Math.floor(rand() * n);
  const entry = (): Entry => ({
    start: `${String(1 + pick(23)).padStart(2, '0')}:${String(pick(60)).padStart(2, '0')}`,
    temp: rand() < 0.1 ? null : [16, 17, 20.5, 21, 5 + pick(50) / 2][pick(5)],
  });
  const next = week.map((entries) => entries.map((e) => ({ ...e })));
  for (let n = 1 + pick(4); n > 0; n--) {
    const target = next[pick(7)];
    const i = pick(target.length);
    const kind = pick(4);
    if (kind === 0) {
      target[i].temp = entry().temp;
    } else if (kind === 1 && i) {
      target[i].start = entry().start;
    } else if (kind === 2 && i) {
      target.splice(i, 1);
    } else {
      target.push(entry());
    }
    // the same change on several days, as in tado's app
    if (rand() < 0.5) {
      next[pick(7)] = target.map((e) => ({ ...e }));
    }
  }
  return next.map((entries) =>
    entries
      .sort((a, b) => a.start.localeCompare(b.start))
      .filter((e, i, all) => e.start !== all[i - 1]?.start),
  );
};

test('random tado changes: the text always says what tado has, and keeps its names', () => {
  let plain = 0;
  const runs = 3000;
  for (let seed = 1; seed <= runs; seed++) {
    const rand = random(seed);
    let current = text;
    let rooms = roomsOf(text);
    let currentIds: Record<string, number> = ids;
    for (let step = 0; step < 4; step++) {
      rooms = rooms.map((r) => (rand() < 0.7 ? { ...r, week: mutate(r.week, rand) } : r));
      const merged = merge(current, currentIds, rooms);
      assert.deepEqual(parse(merged.text).problems, [], `seed ${seed}\n${merged.text}`);
      assert.deepEqual(roomsOf(merged.text), rooms, `seed ${seed}\n${merged.text}`);
      assert.equal(merge(merged.text, merged.ids, rooms).text, merged.text, `seed ${seed}`);
      plain += merged.text === generate(rooms) ? 1 : 0;
      ({ text: current, ids: currentIds } = merged);
    }
    assert.match(current, /# upstairs/);
  }
  assert.equal(plain, 0, 'fell back to plain numbers');
});

const plan = (name: string, body: string, parent?: string): Plan => ({
  name,
  parent,
  versions: [{ at: 0, by: 'eltern', text: body }],
});
const textOf = (plans: Plan[], name: string) =>
  plans.find((p) => p.name === name)?.versions[0].text;

test('a child plan says only what is different and follows its parent', () => {
  const child = 'COLD = HIGH - 5\nLOW = 15\n\n[Büro]\nsa-so = 00:00 COLD, 10:00 LOW\n';
  const plans = [plan('Normal', text), plan('Oma', child, 'Normal')];
  const rooms = roomsOf(text);
  const names = inherited(plans, 'Oma', rooms)?.names;
  assert.deepEqual(check(child, ['Bad', 'Büro'], names), []);
  assert.match(check(child, ['Bad', 'Büro'])[0].message, /"HIGH" ist nicht definiert/);
  assert.match(check('A = 9\nA = 8', [], names)[0].message, /schon definiert/);
  const expected = withDays(
    rooms,
    1,
    [5, 6],
    [
      ['00:00', 16],
      ['10:00', 15],
    ],
  );
  // its own LOW counts only for its own lines
  assert.deepEqual(resolved(plans, 'Oma', rooms), expected);
  const warmer = [plan('Normal', text.replace('HIGH = 21', 'HIGH = 22')), plans[1]];
  const after = resolved(warmer, 'Oma', rooms);
  assert.deepEqual(after[1].week[0][1].temp, 22);
  assert.deepEqual(after[1].week[6][0].temp, 17);
  // a child of the child
  const deep = [...plans, plan('Tief', '[Büro]\nso = 00:00 COLD\n', 'Oma')];
  assert.deepEqual(resolved(deep, 'Tief', rooms)[1].week.slice(5), [
    expected[1].week[5],
    [{ start: '00:00', temp: 16 }],
  ]);
});

test('a child plan takes days from tado without repeating its parent', () => {
  const plans = [
    plan('Normal', text),
    plan('Oma', '', 'Normal'),
    plan('Reise', '[Büro]\nmo = 00:00 LOW  # weg\n', 'Normal'),
  ];
  const rooms = withDays(roomsOf(text), 1, [0, 1], [['00:00', 18]]);
  const days = drift(roomsOf(text), rooms);
  const into = (...names: string[]) =>
    takeOver(
      plans,
      rooms,
      days.map((change) => ({ change, plans: names })),
    );
  const child = into('Oma', 'Reise');
  assert.equal(textOf(child, 'Oma'), '[Büro]\nmo-di = 00:00 18\n');
  assert.equal(textOf(child, 'Reise'), '[Büro]\nmo = 00:00 18  # weg\ndi = 00:00 18  # aus tado\n');
  assert.equal(textOf(child, 'Normal'), text);
  const both = into('Normal', 'Oma');
  assert.equal(textOf(both, 'Oma'), '');
  assert.deepEqual(resolved(both, 'Oma', rooms), rooms);
  // rooms renamed or gone in tado
  const from = inherited(plans, 'Reise', [{ ...rooms[1], name: 'Zimmer' }], ids);
  const now = resolved(plans, 'Reise', [{ ...rooms[1], name: 'Zimmer' }], ids);
  const reise = textOf(plans, 'Reise') ?? '';
  assert.equal(merge(reise, ids, now, from).text, reise.replace('Büro', 'Zimmer'));
  const gone = merge(reise, ids, [rooms[0]], {
    names: new Map([['LOW', 16]]),
    rooms: [rooms[0]],
  }).text;
  assert.match(gone, /^# \[Büro\] {2}# nicht mehr in tado\n# mo = /);
});

test('random tado changes in a child plan: its text and the parent say what tado has', () => {
  for (let seed = 1; seed <= 2000; seed++) {
    const rand = random(seed);
    let plans = [plan('Normal', text), plan('Oma', '[Bad]  # keep\nmi = 00:00 LOW\n', 'Normal')];
    for (let step = 0; step < 4; step++) {
      const before = resolved(plans, 'Oma', roomsOf(text));
      const rooms = before.map((r) => ({ ...r, week: mutate(r.week, rand) }));
      const to = ['Oma', 'Normal'].filter(() => rand() < 0.7);
      const decided = drift(before, rooms).map((change) => ({ change, plans: to }));
      plans = takeOver(plans, rooms, decided);
      const names = inherited(plans, 'Oma', rooms)?.names;
      assert.deepEqual(check(textOf(plans, 'Oma') ?? '', ['Bad', 'Büro'], names), []);
      if (to.includes('Oma')) {
        assert.deepEqual(resolved(plans, 'Oma', rooms), rooms, `seed ${seed}`);
      }
    }
    assert.match(textOf(plans, 'Oma') ?? '', /# keep/);
  }
});
