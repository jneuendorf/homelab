import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ServerContext } from '#sdk';
import { fakeTado } from './fake-tado.ts';
import type { Entry, Room } from './logic.ts';
import { heatingHandler, type Save, type Schedule } from './server.ts';
import { tadoClient } from './tado.ts';
import { parse, pieces } from './text.ts';

const home = (): Room[] =>
  ['Bad', 'Büro'].map((name, i) => ({
    id: i + 1,
    name,
    week: Array.from({ length: 7 }, () => [
      { start: '00:00', temp: 16 },
      { start: '06:00', temp: 21 },
    ]),
  }));

const versionsOf = ({ plans }: Schedule, name = 'Normal') =>
  plans.find((p) => p.name === name)?.versions ?? [];

const setup = (t: TestContext, connected = true) => {
  const dir = mkdtempSync(join(tmpdir(), 'heating-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const tado = fakeTado(home());
  const tokenFile = join(dir, 'token');
  if (connected) {
    writeFileSync(tokenFile, tado.refreshToken);
  }
  const clock = { now: 0 };
  const client = tadoClient(tokenFile, tado.fetch, () => clock.now);
  const file = join(dir, 'heating.json');
  const handler = heatingHandler(client, file);
  const logs: string[] = [];
  const call = (method: string, path: string, body?: unknown, admin = true) =>
    handler(
      new Request(`http://x/api/heating/${path}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { admin, path, log: (text: string) => logs.push(text) } as unknown as ServerContext<
        Record<string, never>
      >,
    );
  const open = async () => (await (await call('GET', 'schedule')).json()) as Schedule;
  const edited = (schedule: Schedule, from: string, to: string, plan = 'Normal'): Save => ({
    plan,
    text: versionsOf(schedule, plan)[0].text.replace(from, to),
    base: schedule.rooms,
    rev: schedule.rev,
  });
  /** Changes the plans with the state on screen as the base, as the app does. */
  const act = async (path: string, body: object, status = 200) => {
    const { rooms, rev } = await open();
    const res = await call('POST', path, { base: rooms, rev, ...body });
    assert.equal(res.status, status, path);
    return res;
  };
  return { act, tado, tokenFile, clock, client, file, logs, call, open, edited };
};

test('without the PIN: nothing, not even reading', async (t) => {
  const { call, tado } = setup(t);
  const posts = 'save activate resolve copy rename remove login login/check'.split(' ');
  for (const [method, path] of [['GET', 'schedule'], ...posts.map((path) => ['POST', path])]) {
    const body = method === 'POST' ? {} : undefined;
    assert.equal((await call(method, path, body, false)).status, 403, path);
  }
  assert.equal(tado.refreshes, 0);
});

test('save: sends only changed days, keeps names, comments and versions', async (t) => {
  const { tado, open, call, edited, file, logs } = setup(t);
  const first = await open();
  assert.match(versionsOf(first)[0].text, /^\[Bad\]\nmo-so = 00:00 16, 06:00 21\n/);
  const week = 'mo-so = 00:00 16, 06:00 21';
  const save = edited(first, week, `${week}  # warm\nsa,so = 00:00 16, 08:00 20.5`);
  save.text = `HIGH = 21\n${save.text.replace('06:00 21', '06:00 HIGH')}`;
  const res = await call('POST', 'save', save);
  assert.equal(res.status, 200);
  const saved: Schedule = await res.json();
  assert.deepEqual(tado.posts, ['Bad SATURDAY', 'Bad SUNDAY']);
  assert.deepEqual(
    versionsOf(saved).map((v) => v.by),
    ['eltern', 'tado'],
  );
  assert.match(
    versionsOf(saved)[0].text,
    /^HIGH = 21\n\n\[Bad\]\nmo-so = .* HIGH {2}# warm\nsa,so/,
  );
  assert.deepEqual(logs, ['🌡️ Normal: Bad sa-so']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // opening again changes nothing
  assert.deepEqual(await open(), saved);
});

const cold: Entry[] = [{ start: '00:00', temp: 15 }];

test('several plans: copy, edit without sending, activate, rename, remove', async (t) => {
  const { tado, open, act, edited, logs } = setup(t);
  await act('copy', { plan: 'Normal', name: ' Urlaub ' });
  await act('copy', { plan: 'Normal', name: 'urlaub' }, 400);
  await act('copy', { plan: 'Normal', name: ' ' }, 400);
  const opened = await open();
  const text = '[Bad]\nmo-so = 00:00 15\n\n[Büro]\nmo-so = 00:00 16, 06:00 21\n';
  await act('save', { ...edited(opened, '', '', 'Urlaub'), text });
  assert.deepEqual(tado.posts, []);
  assert.equal(versionsOf(await open())[0].text, versionsOf(opened)[0].text);

  await act('activate', { plan: 'Urlaub' });
  assert.equal(tado.posts.length, 7);
  assert.deepEqual(tado.rooms[0].week[3], cold);
  await act('remove', { plan: 'Urlaub' }, 400);
  await act('rename', { plan: 'Urlaub', name: 'Normal' }, 400);
  await act('rename', { plan: 'Urlaub', name: 'Reise' });
  assert.equal((await open()).active, 'Reise');
  await act('activate', { plan: 'Normal' });
  await act('remove', { plan: 'Reise' });
  const { plans, active } = await open();
  assert.deepEqual([plans.map((p) => p.name), active], [['Normal'], 'Normal']);
  assert.deepEqual(tado.rooms, home());
  assert.equal(logs.length, 6);
});

test('changes in tado: kept out of the plans until someone decides', async (t) => {
  const { tado, open, act, edited, logs } = setup(t);
  await act('copy', { plan: 'Normal', name: 'Urlaub' });
  await act('copy', { plan: 'Normal', name: 'Ferien' });
  const before = await open();
  for (const day of [0, 1, 2]) {
    tado.rooms[1].week[day] = cold;
  }
  const changed = await open();
  assert.deepEqual(changed.plans, before.plans);
  await act('activate', { plan: 'Urlaub' }, 400);
  // editing another day of the active plan neither sends nor adopts them
  await act('save', edited(changed, '[Büro]\nmo-so', '[Büro]\nso = 00:00 17\nmo-sa'));
  assert.deepEqual(tado.posts, ['Büro SUNDAY']);
  assert.deepEqual(tado.rooms[1].week[0], cold);

  tado.posts.length = 0;
  await act(
    'resolve',
    { decisions: [{ room: 2, days: [0], plans: ['Normal', 'Weg'] }] },
    409, // no such plan: never taken for "discard"
  );
  await act('resolve', { decisions: [{ room: 2, days: [0], plans: 'Normal' }] }, 400);
  await act('resolve', {
    decisions: [
      { room: 2, days: [0], plans: ['Normal', 'Ferien'] },
      { room: 2, days: [1], plans: ['Urlaub'] },
    ],
  });
  assert.deepEqual(tado.posts, ['Büro TUESDAY']); // back to the active plan
  const after = await open();
  assert.match(versionsOf(after)[0].text, /^mo = 00:00 15 {2}# aus tado$/m);
  assert.match(versionsOf(after, 'Ferien')[0].text, /^mo = 00:00 15 {2}# aus tado$/m);
  assert.match(versionsOf(after, 'Urlaub')[0].text, /^di = 00:00 15 {2}# aus tado$/m);
  assert.deepEqual(tado.rooms[1].week[2], cold); // wednesday: not decided yet

  await act('resolve', { decisions: [{ room: 2, days: [2], plans: [] }] });
  assert.equal(tado.rooms[1].week[2].length, 2);
  assert.deepEqual((await open()).plans, after.plans);
  assert.equal(logs.at(-1), '🌡️ aus tado: zurückgesetzt: Büro mi');
});

test('child plans: follow their parent, also into tado', async (t) => {
  const { tado, open, act, edited, logs } = setup(t);
  await act('copy', { plan: 'Normal', name: 'Oma', child: true });
  assert.equal(logs.at(-1), '🌡️ Oma angelegt (baut auf Normal)');
  const text = '[Bad]\nmo-so = 00:00 WARM-6\n';
  await act('save', { ...edited(await open(), '', '', 'Oma'), text }, 400);
  const normal = versionsOf(await open())[0].text;
  await act('save', { ...edited(await open(), '', ''), text: `WARM = 21\n\n${normal}` });
  await act('save', { ...edited(await open(), '', '', 'Oma'), text });
  await act('activate', { plan: 'Oma' });
  assert.equal(tado.posts.length, 7);
  assert.deepEqual(
    tado.rooms.map((r) => r.week[0]),
    [cold, home()[1].week[0]],
  );

  // the parent changes: only what the active child inherits is sent
  tado.posts.length = 0;
  const all = versionsOf(await open())[0].text;
  const warmer = all.replaceAll('mo-so = 00:00 16', 'mo-so = 00:00 17');
  await act('save', { ...edited(await open(), '', ''), text: warmer });
  assert.equal(tado.posts.length, 7);
  assert.ok(tado.posts.every((p) => p.startsWith('Büro')));
  // a name the child needs can't go, its parent can't be removed
  const before = await open();
  const res = await act('save', { ...edited(before, 'WARM = 21', '') }, 400);
  assert.match(await res.text(), /„Oma“ passt dann nicht mehr.*"WARM" ist nicht definiert/);
  assert.deepEqual(await open(), before);

  // a change in tado goes into the parent: the active child inherits it where it says nothing
  tado.posts.length = 0;
  tado.rooms[0].week[0] = home()[0].week[0];
  tado.rooms[1].week[0] = cold;
  await act('resolve', {
    decisions: [1, 2].map((room) => ({ room, days: [0], plans: ['Normal'] })),
  });
  assert.deepEqual(tado.posts, ['Bad MONDAY']);
  assert.deepEqual(tado.rooms[0].week[0], cold);
  assert.equal(versionsOf(await open(), 'Oma')[0].text, text);

  await act('rename', { plan: 'Normal', name: 'Alltag' });
  assert.equal((await open()).plans[1].parent, 'Alltag');
  await act('copy', { plan: 'Oma', name: 'Opa' });
  assert.equal((await open()).plans[2].parent, 'Alltag');
  await act('activate', { plan: 'Alltag' });
  await act('remove', { plan: 'Oma' });
  await act('activate', { plan: 'Opa' });
  await act('remove', { plan: 'Alltag' }, 400);
  // opening changes nothing
  assert.deepEqual(await open(), await open());
});

test('rooms added or renamed in tado reach every plan', async (t) => {
  const { tado, open, act } = setup(t);
  await act('copy', { plan: 'Normal', name: 'Urlaub' });
  tado.rooms[0].name = 'WC';
  tado.rooms.push({ id: 3, name: 'Flur', week: Array.from({ length: 7 }, () => cold) });
  const schedule = await open();
  for (const plan of ['Normal', 'Urlaub']) {
    assert.match(versionsOf(schedule, plan)[0].text, /\[WC\][\s\S]*\[Flur\]\nmo-so = 00:00 15/);
  }
});

test('the file from before there were plans becomes the plan Normal', async (t) => {
  const { open, file, tado } = setup(t);
  const text = '# warm\n[Bad]\nmo-so = 00:00 16, 06:00 21\n\n[Büro]\nmo-so = 00:00 16, 06:00 21\n';
  const versions = [{ at: 5, by: 'eltern', text }];
  writeFileSync(file, JSON.stringify({ ids: { Bad: 1, Büro: 2 }, versions }));
  tado.rooms[0].week[0] = cold;
  const { active, plans } = await open();
  assert.deepEqual({ active, plans }, { active: 'Normal', plans: [{ name: 'Normal', versions }] });
});

test('save: refuses stale screens and wrong texts without sending anything', async (t) => {
  const { tado, open, call, edited } = setup(t);
  const opened = await open();
  const save = edited(opened, '06:00 21', '07:00 21');
  const refused = async (body: unknown, status: number) =>
    assert.equal((await call('POST', 'save', body)).status, status);
  await refused(null, 400);
  await refused({ text: 5, base: [] }, 400);
  await refused({ ...save, text: save.text.replace('07:00', '7 Uhr') }, 400);
  await refused({ ...save, text: save.text.replace('21', '35') }, 400);
  await refused({ ...save, text: save.text.replace('[Bad]', '[Bath]') }, 400);
  await refused({ ...save, rev: save.rev - 1 }, 409);
  tado.rooms[1].week[0] = [{ start: '00:00', temp: 18 }];
  await refused(save, 409);
  assert.deepEqual(tado.posts, []);
});

test('a failure halfway: the plan is kept and can be sent again', async (t) => {
  const { tado, open, act, edited } = setup(t);
  tado.failAfter = 2;
  await act('save', edited(await open(), '06:00 21', '07:00 21'), 502);
  assert.equal(tado.posts.length, 2);
  const failed = await open();
  assert.equal(failed.unsent, true);
  assert.match(versionsOf(failed)[0].text, /mo-so = 00:00 16, 07:00 21/);
  tado.failAfter = Number.POSITIVE_INFINITY;
  await act('resolve', { decisions: [{ room: 1, days: [2, 3, 4, 5, 6], plans: [] }] });
  assert.equal(tado.posts.length, 7);
  assert.equal(tado.rooms[0].week[6][1].start, '07:00');
  assert.equal((await open()).unsent, false);
});

test('an unreadable file is not replaced', async (t) => {
  const { call, file } = setup(t);
  writeFileSync(file, '{"ids":');
  assert.equal((await call('GET', 'schedule')).status, 500);
  assert.equal(readFileSync(file, 'utf8'), '{"ids":');
});

test('tokens: refreshed once for parallel requests, again after they expire', async (t) => {
  const { tado, client, clock, tokenFile } = setup(t);
  await Promise.all([client.rooms(), client.rooms()]);
  assert.equal(tado.refreshes, 1);
  clock.now += 9 * 60_000;
  await client.rooms();
  assert.equal(tado.refreshes, 2);
  assert.equal(readFileSync(tokenFile, 'utf8'), 'refresh-2');
});

test('login: pending, approved, then connected', async (t) => {
  const { call, open, tokenFile, logs } = setup(t, false);
  assert.equal((await call('GET', 'schedule')).status, 401);
  assert.equal((await call('POST', 'login/check', {})).status, 410);
  const login = await (await call('POST', 'login', {})).json();
  assert.equal(login.code, 'ABCDEF');
  assert.deepEqual(await (await call('POST', 'login/check', {})).json(), { done: false });
  assert.deepEqual(await (await call('POST', 'login/check', {})).json(), { done: true });
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.equal((await open()).rooms.length, 2);
  assert.deepEqual(logs, ['🌡️ mit tado verbunden']);
});

test('pieces: the coloured text is the text, wrong parts are marked', () => {
  const text = 'LOW = 16 # 🥶\n\n[Bad]\nmo-so = 00:00 LOW, 8.30 LOW\n';
  const parts = pieces(text, parse(text).tokens);
  assert.equal(parts.map((p) => p.text).join(''), `${text}\n`);
  const kind = (part: string) => parts.find((p) => p.text === part)?.kinds;
  assert.equal(kind('# 🥶'), 'comment');
  assert.equal(kind('mo-so'), 'day');
  assert.match(kind('8.30') ?? '', /error/);
});
