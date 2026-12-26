import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { ServerContext } from '#sdk';
import { fakeTado } from './fake-tado.ts';
import type { Room } from './logic.ts';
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
  const edited = ({ rooms, versions }: Schedule, from: string, to: string): Save => ({
    text: versions[0].text.replace(from, to),
    base: rooms,
    at: versions[0].at,
  });
  return { tado, tokenFile, clock, client, file, logs, call, open, edited };
};

test('without the PIN: nothing, not even reading', async (t) => {
  const { call, tado } = setup(t);
  for (const [method, path] of ['GET schedule', 'POST save', 'POST login', 'POST login/check'].map(
    (route) => route.split(' '),
  )) {
    const body = method === 'POST' ? {} : undefined;
    assert.equal((await call(method, path, body, false)).status, 403, path);
  }
  assert.equal(tado.refreshes, 0);
});

test('save: sends only changed days, keeps names, comments and versions', async (t) => {
  const { tado, open, call, edited, file, logs } = setup(t);
  const first = await open();
  assert.match(first.versions[0].text, /^\[Bad\]\nmo-so = 00:00 16, 06:00 21\n/);
  const week = 'mo-so = 00:00 16, 06:00 21';
  const save = edited(first, week, `${week}  # warm\nsa,so = 00:00 16, 08:00 20.5`);
  save.text = `HIGH = 21\n${save.text.replace('06:00 21', '06:00 HIGH')}`;
  const res = await call('POST', 'save', save);
  assert.equal(res.status, 200);
  const saved: Schedule = await res.json();
  assert.deepEqual(tado.posts, ['Bad SATURDAY', 'Bad SUNDAY']);
  assert.deepEqual(
    saved.versions.map((v) => v.by),
    ['eltern', 'tado'],
  );
  assert.match(saved.versions[0].text, /^HIGH = 21\n\n\[Bad\]\nmo-so = .* HIGH {2}# warm\nsa,so/);
  assert.deepEqual(logs, ['🌡️ Heizplan: Bad sa-so']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // opening again changes nothing
  assert.deepEqual((await open()).versions, saved.versions);

  // someone changes it in tado's app
  tado.rooms[1].week[0] = [{ start: '00:00', temp: null }];
  const { versions } = await open();
  assert.equal(versions.length, 3);
  assert.equal(versions[0].by, 'tado');
  assert.match(versions[0].text, /HIGH {2}# warm/);
  assert.match(versions[0].text, /mo = 00:00 aus {2}# aus tado/);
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
  await refused({ ...save, at: save.at - 1 }, 409);
  tado.rooms[1].week[0] = [{ start: '00:00', temp: 18 }];
  await refused(save, 409);
  assert.deepEqual(tado.posts, []);
});

test('save: a failure halfway is reported, and the next opening shows what arrived', async (t) => {
  const { tado, open, call, edited } = setup(t);
  const save = edited(await open(), '06:00 21', '07:00 21');
  tado.failAfter = 2;
  assert.equal((await call('POST', 'save', save)).status, 502);
  assert.equal(tado.posts.length, 2);
  const { versions } = await open();
  assert.equal(versions[0].by, 'tado');
  assert.match(versions[0].text, /mo-di = 00:00 16, 07:00 21/);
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
