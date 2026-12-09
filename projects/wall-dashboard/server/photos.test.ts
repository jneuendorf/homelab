import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { photoLibrary, slug, sniff } from './photos.ts';

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = Buffer.from('\x89PNG\r\n\x1a\n....', 'latin1');

const setup = async (configured: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), 'photos-'));
  const kv = new Map<string, unknown>();
  const store = {
    get: <T>(key: string) => (kv.get(key) as T) ?? null,
    set: (key: string, value: unknown) => void kv.set(key, value),
  };
  const fetched: string[] = [];
  const get = (async (url: string) => {
    fetched.push(url);
    if (url.includes('dead')) {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    }
    return new Response(url.endsWith('.svg') ? '<svg/>' : jpeg);
  }) as typeof fetch;
  const make = (config = configured) => photoLibrary(dir, config, store, get);
  return { dir, fetched, make };
};

test('configured photos: downloaded once, renamed with the config, errors listed', async () => {
  const { dir, fetched, make } = await setup({
    Glurak: 'https://x/a.jpg',
    dead: 'https://dead/b.jpg',
  });
  const lib = make();
  const [a, dead] = (await lib.list()).photos;
  assert.deepEqual((await lib.photo(a.code))?.type, 'image/jpeg');
  assert.equal(await lib.photo(dead.code), null);
  // a restart with a new name: read from disk, file renamed, nothing fetched again
  const renamed = make({ 'Glurak groß': 'https://x/a.jpg' });
  assert.ok(await renamed.photo(a.code));
  assert.equal(fetched.filter((u) => u === 'https://x/a.jpg').length, 1);
  assert.deepEqual(await readdir(dir), [`glurak-gross-${a.code}.jpg`]);
  const listed = (await lib.list()).photos;
  assert.equal(listed[1].saved, false);
  assert.equal(listed[1].error, 'ENOTFOUND');
  await assert.rejects(lib.remove(a.code), /Konfiguration/);
});

test('added photos: by URL and upload, no duplicates, only images, removable', async () => {
  const { dir, make } = await setup({});
  const lib = make();
  await lib.add('Lugia', 'https://x/c.jpg');
  await lib.upload('Mew', png);
  await assert.rejects(lib.upload('again', png), /schon da/);
  await assert.rejects(lib.add('Logo', 'https://x/d.svg'), /Kein JPEG/);
  await assert.rejects(lib.upload('Text', Buffer.from('hello')), /Kein JPEG/);
  await assert.rejects(lib.add('', 'https://x/e.jpg'), /Name fehlt/);
  const { photos } = await lib.list();
  assert.deepEqual(
    photos.map((p) => [p.name, p.source, p.saved]),
    [
      ['Lugia', 'url', true],
      ['Mew', 'upload', true],
    ],
  );
  // a leftover file is listed as unused and can be deleted by its code
  await writeFile(join(dir, 'old-0123456789ab.jpg'), jpeg);
  assert.deepEqual((await lib.list()).unused, ['old-0123456789ab.jpg']);
  await lib.remove('0123456789ab');
  await lib.remove(photos[0].code);
  assert.deepEqual(await readdir(dir), [`mew-${photos[1].code}.png`]);
  assert.deepEqual(
    (await lib.list()).photos.map((p) => p.name),
    ['Mew'],
  );
});

test('file names and formats', () => {
  assert.equal(slug('Froxy groß!'), 'froxy-gross');
  assert.equal(slug('…'), 'photo');
  assert.equal(sniff(jpeg), 'jpg');
  assert.equal(sniff(png), 'png');
  assert.equal(sniff(Buffer.from('<svg/>')), null);
});
