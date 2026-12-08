import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { photoCache, slug } from './photos.ts';

test('photos: downloaded once as <name>-<code>.<ext>, renamed with the config, SVG refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'photos-'));
  let calls = 0;
  const get = (async (url: string) => {
    calls++;
    const type = url.endsWith('.svg') ? 'image/svg+xml' : 'image/jpeg; charset=binary';
    return new Response('pixels', { headers: { 'content-type': type } });
  }) as typeof fetch;
  const first = await photoCache(dir, get)('Glurak', 'https://x/a.jpg');
  assert.deepEqual(await readdir(dir), [`glurak-${first.etag}.jpg`]);
  // a new cache (= server restart) with a new name: same photo from disk, file renamed
  const again = await photoCache(dir, get)('Glurak groß', 'https://x/a.jpg');
  assert.equal(calls, 1);
  assert.equal(again.type, 'image/jpeg');
  assert.equal(again.body.toString(), 'pixels');
  assert.deepEqual(await readdir(dir), [`glurak-gross-${first.etag}.jpg`]);
  await assert.rejects(photoCache(dir, get)('b', 'https://x/b.svg'));
});

test('photo file names: readable and safe', () => {
  assert.equal(slug('Froxy groß!'), 'froxy-gross');
  assert.equal(slug('…'), 'photo');
});
