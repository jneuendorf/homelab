// Background photos: the config's URLs plus what the parents added in the Fotos app (by URL or
// upload), all kept as files next to the database. Deploys don't touch them, and a photo that
// vanishes from its host keeps showing. Screens load them same-origin from /bg/<code>.
// Files are <name>-<code>.<ext>: the name is for people cleaning up, the code (from the URL, or
// an upload's content) is what finds the file, so renaming a photo just renames its file.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

export const maxBytes = 20 * 1024 * 1024;
// raster formats only: an SVG served from our origin could run script when opened directly
const types: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
};

/** The format from the file's first bytes (a URL's or browser's content-type can lie). */
export const sniff = (b: Buffer) => {
  const text = (from: number, to: number) => b.toString('latin1', from, to);
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'jpg';
  }
  if (text(1, 4) === 'PNG') {
    return 'png';
  }
  if (text(0, 4) === 'GIF8') {
    return 'gif';
  }
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') {
    return 'webp';
  }
  return text(4, 12) === 'ftypavif' ? 'avif' : null;
};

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

const codeOf = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex').slice(0, 12);
const ext = (file: string) => extname(file).slice(1);
/** A finished photo file of `code` (a .part download has another extension). */
const isFileOf = (file: string, code: string) =>
  !!types[ext(file)] && file.slice(0, -extname(file).length).endsWith(`-${code}`);
/** An error whose message is meant for the parents' screen (main.ts answers with its status). */
const refuse = (message: string, status = 400) => Object.assign(new Error(message), { status });

export type Added = { code: string; name: string; url?: string };
export type PhotoInfo = Added & {
  source: 'config' | 'url' | 'upload';
  saved: boolean;
  error?: string;
};
type Store = { get: <T>(key: string) => T | null; set: (key: string, value: unknown) => void };

export const photoLibrary = (
  dir: string,
  configured: Record<string, string>,
  store: Store,
  get: typeof fetch = fetch,
) => {
  /** Why a URL photo isn't saved yet (last try), for the Fotos app. */
  const errors = new Map<string, string>();
  const pending = new Map<string, Promise<void>>();
  const added = () => store.get<Added[]>('photos') ?? [];
  const entries = () => [
    ...Object.entries(configured).map(([name, url]) => ({
      code: codeOf(url),
      name,
      url,
      source: 'config' as const,
    })),
    ...added().map((a) => ({ ...a, source: a.url ? ('url' as const) : ('upload' as const) })),
  ];
  const files = () => readdir(dir).catch(() => [] as string[]);
  const fileOf = async (code: string) => (await files()).find((f) => isFileOf(f, code));

  const save = async (name: string, code: string, body: Buffer) => {
    const type = sniff(body);
    if (!type) {
      throw refuse('Kein JPEG-, PNG-, WebP-, AVIF- oder GIF-Bild');
    }
    if (body.length > maxBytes) {
      throw refuse('Größer als 20 MB', 413);
    }
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${slug(name)}-${code}.${type}`);
    // write, then rename: a half-written file never looks like a finished photo
    await writeFile(`${file}.part`, body);
    await rename(`${file}.part`, file);
  };

  /** Downloads a URL photo (once at a time); the error stays for the list. */
  const download = (name: string, url: string) => {
    let job = pending.get(url);
    if (!job) {
      job = (async () => {
        try {
          const res = await get(url, { signal: AbortSignal.timeout(20_000) });
          if (!res.ok) {
            throw refuse(`Adresse antwortet mit ${res.status}`, 422);
          }
          await save(name, codeOf(url), Buffer.from(await res.arrayBuffer()));
          errors.delete(codeOf(url));
        } catch (error) {
          // fetch's own message is just "fetch failed"; the cause says why (ENOTFOUND = DNS)
          const cause = (error as { cause?: { code?: string } }).cause?.code;
          errors.set(codeOf(url), cause ?? (error as Error).message);
          throw (error as { status?: number }).status
            ? error
            : refuse(`Adresse nicht erreichbar (${cause ?? (error as Error).message})`, 422);
        } finally {
          pending.delete(url);
        }
      })();
      pending.set(url, job);
    }
    return job;
  };

  const setAdded = (list: Added[]) => store.set('photos', list);
  const ensureNew = (code: string) => {
    if (entries().some((e) => e.code === code)) {
      throw refuse('Das Foto ist schon da', 409);
    }
  };
  const checkName = (name: unknown) => {
    if (typeof name !== 'string' || !name.trim()) {
      throw refuse('Name fehlt');
    }
    return name.trim().slice(0, 40);
  };

  return {
    /** The photo for /bg/<code>: from disk, downloading a configured one on first use. */
    photo: async (code: string) => {
      const entry = entries().find((e) => e.code === code);
      if (!entry) {
        return null;
      }
      let file = await fileOf(code);
      if (!file && entry.url) {
        await download(entry.name, entry.url).catch(() => {});
        file = await fileOf(code);
      }
      if (!file) {
        return null;
      }
      const want = `${slug(entry.name)}-${code}.${ext(file)}`;
      if (file !== want) {
        // renamed in the config; a parallel request may have renamed it already
        await rename(join(dir, file), join(dir, want)).catch(() => {});
      }
      return { body: await readFile(join(dir, want)), type: types[ext(want)] };
    },

    /** Every photo in rotation order, and files no photo uses any more (to delete). */
    list: async () => {
      const all = await files();
      const photos: PhotoInfo[] = entries().map((e) => ({
        ...e,
        saved: all.some((f) => isFileOf(f, e.code)),
        error: errors.get(e.code),
      }));
      const unused = all.filter((f) => types[ext(f)] && !photos.some((p) => isFileOf(f, p.code)));
      return { photos, unused };
    },

    /** Configured photos not saved yet: fetch them now, while their hosts still have them. */
    prefetch: async () => {
      for (const e of entries()) {
        if (e.url && !(await fileOf(e.code))) {
          download(e.name, e.url).catch(() => {});
        }
      }
    },

    add: async (name: unknown, url: unknown) => {
      const label = checkName(name);
      if (typeof url !== 'string' || !/^https?:\/\/\S+$/.test(url)) {
        throw refuse('Adresse muss mit https:// beginnen');
      }
      ensureNew(codeOf(url));
      await download(label, url);
      setAdded([...added(), { code: codeOf(url), name: label, url }]);
      return label;
    },

    upload: async (name: unknown, body: Buffer) => {
      const label = checkName(name);
      const code = codeOf(body);
      ensureNew(code);
      await save(label, code, body);
      setAdded([...added(), { code, name: label }]);
      return label;
    },

    /** Removes an added photo, or an unused file; configured photos stay (edit the config). */
    remove: async (code: string) => {
      const entry = entries().find((e) => e.code === code);
      if (entry?.source === 'config') {
        throw refuse('Steht in der Konfiguration, dort entfernen', 409);
      }
      if (entry) {
        setAdded(added().filter((a) => a.code !== code));
      }
      for (const file of (await files()).filter((f) => isFileOf(f, code))) {
        await unlink(join(dir, file));
      }
      return entry?.name ?? code;
    },
  };
};
