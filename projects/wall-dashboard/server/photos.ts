// Background photos from other hosts, downloaded once and kept next to the database: deploys
// don't touch them, and a photo that later vanishes from its host (or a DNS filter starts
// blocking it) keeps showing. Screens load them same-origin from /bg/<index>.
// Files are <name>-<code>.<ext>: the name is for people cleaning up, the code (from the URL) is
// what finds the file, so renaming a photo in the config just renames its file.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const maxBytes = 20 * 1024 * 1024;
// raster formats only: an SVG served from our origin could run script when opened directly
const types: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
};
const extOf = Object.fromEntries(Object.entries(types).map(([ext, type]) => [type, ext]));

export type Photo = { body: Buffer; type: string; etag: string };

export const isRemote = (url: string) => /^https?:\/\//.test(url);

/** A safe file name part: 'Froxy groß' → 'froxy-gross'. The `[^a-z0-9]` replace alone makes it
 *  safe; dropping accent marks (\p{M}) first keeps 'ü' as 'u' instead of '-'. */
export const slug = (name: string) =>
  name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'photo';

export const photoCache = (dir: string, get: typeof fetch = fetch) => {
  const pending = new Map<string, Promise<Photo>>();

  const load = async (name: string, url: string): Promise<Photo> => {
    const code = createHash('sha256').update(url).digest('hex').slice(0, 12);
    const file = (ext: string) => join(dir, `${slug(name)}-${code}.${ext}`);
    const files = await readdir(dir).catch(() => []);
    // a .part download doesn't match: its name before the last dot ends in '.jpg', not the code
    const found = files.find((f) => f.slice(0, -extname(f).length).endsWith(`-${code}`));
    const ext = found && extname(found).slice(1);
    if (ext && types[ext]) {
      if (join(dir, found) !== file(ext)) {
        await rename(join(dir, found), file(ext));
      }
      return { body: await readFile(file(ext)), type: types[ext], etag: code };
    }
    const res = await get(url, { signal: AbortSignal.timeout(20_000) });
    const type = res.headers.get('content-type')?.split(';')[0].trim() ?? '';
    if (!res.ok || !extOf[type]) {
      throw new Error(`photo ${name} (${url}): ${res.status} ${type}`);
    }
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > maxBytes) {
      throw new Error(`photo ${name} (${url}): larger than ${maxBytes / 1024 / 1024} MB`);
    }
    await mkdir(dir, { recursive: true });
    // write, then rename: a half-written file never looks like a finished photo
    await writeFile(`${file(extOf[type])}.part`, body);
    await rename(`${file(extOf[type])}.part`, file(extOf[type]));
    return { body, type, etag: code };
  };

  /** The photo from disk, downloading it on first use; a failed download is retried next time. */
  return (name: string, url: string) => {
    let photo = pending.get(url);
    if (!photo) {
      photo = load(name, url).finally(() => pending.delete(url));
      pending.set(url, photo);
    }
    return photo;
  };
};
