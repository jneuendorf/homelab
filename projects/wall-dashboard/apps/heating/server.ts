import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Handler } from '#sdk';
import { remember, type Version } from './history.ts';
import { type Room, sameEntries } from './logic.ts';
import { type Change, changes, check, idsOf, merge, type RoomIds, tidy } from './merge.ts';
import { TadoError, tadoClient, writePrivate } from './tado.ts';
import { daysText } from './text.ts';

// Next to the database, not in the store: every store write is pushed to all screens on the LAN.
// The token opens the whole tado account, and the times tell when nobody is home.
const dataDir = dirname(process.env.WALL_DATA ?? join(import.meta.dirname, '../../data/wall.db'));

/** The text (`versions[0]`) and tado's schedule, which it matches. */
export type Schedule = { rooms: Room[]; versions: Version[] };
/** What a screen saves: `base` and `at` are the schedule and version its preview was made from. */
export type Save = { text: string; base: Room[]; at: number };
type Saved = { ids: RoomIds; versions: Version[] };

const sameRooms = (a: Room[], b: Room[]) =>
  a.length === b.length &&
  a.every((room, i) => {
    const other = b[i];
    return (
      room.id === other.id &&
      room.name === other.name &&
      room.week.every((day, d) => sameEntries(day, other.week[d]))
    );
  });

const summary = (sent: Change[]) =>
  [...new Set(sent.map((c) => c.room))]
    .map(
      (room) => `${room.name} ${daysText(sent.filter((c) => c.room === room).map((c) => c.day))}`,
    )
    .join(', ') || 'nur der Text';

/** `tado` is injectable for tests. */
export const heatingHandler = (
  tado: ReturnType<typeof tadoClient>,
  file: string,
): Handler<Record<string, never>> => {
  const load = async (): Promise<Saved> => {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ids: {}, versions: [] };
      }
      // don't start over: that would overwrite the versions
      throw new TadoError(`${file} ist nicht lesbar: ${(error as Error).message}`, 500);
    }
  };
  const store = async (old: Saved, rooms: Room[], text: string, by: Version['by']) => {
    const versions = remember(old.versions, { at: Date.now(), by, text });
    await writePrivate(file, JSON.stringify({ ids: idsOf(rooms), versions }));
    return versions;
  };

  const open = async (): Promise<Schedule> => {
    const rooms = await tado.rooms();
    const saved = await load();
    const { text } = merge(saved.versions[0]?.text ?? '', saved.ids, rooms);
    return { rooms, versions: await store(saved, rooms, text, 'tado') };
  };

  const save = async ({ text, base, at }: Save) => {
    const rooms = await tado.rooms();
    const saved = await load();
    if (saved.versions[0]?.at !== at || !sameRooms(rooms, base)) {
      throw new TadoError('Der Heizplan wurde gerade woanders geändert, bitte nochmal prüfen', 409);
    }
    const [problem] = check(text, rooms);
    if (problem) {
      throw new TadoError(problem.message, 400);
    }
    const toSend = changes(text, rooms);
    await tado.send(toSend);
    const after = toSend.length ? await tado.rooms() : rooms;
    if (changes(text, after).length) {
      throw new TadoError('tado hat nicht alles übernommen, bitte nochmal prüfen');
    }
    const versions = await store(saved, after, tidy(text), 'eltern');
    return { schedule: { rooms: after, versions } satisfies Schedule, log: summary(toSend) };
  };

  // one at a time: opening and saving both read tado and the file, then write the file
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const mine = last.then(job);
    last = mine.catch(() => {});
    return mine;
  };

  return async (req, ctx) => {
    // reading too, see above
    if (!ctx.admin) {
      return new Response('nur Eltern', { status: 403 });
    }
    try {
      switch (`${req.method} ${ctx.path}`) {
        case 'GET schedule':
          return Response.json(await inTurn(open), { headers: { 'cache-control': 'no-store' } });
        case 'POST save': {
          const body = (await req.json()) as Save | null;
          if (typeof body?.text !== 'string' || !Array.isArray(body.base)) {
            return new Response('bad body', { status: 400 });
          }
          const { schedule, log } = await inTurn(() => save(body));
          ctx.log(`🌡️ Heizplan: ${log}`);
          return Response.json(schedule);
        }
        case 'POST login':
          return Response.json(await tado.startLogin());
        case 'POST login/check': {
          const done = await tado.checkLogin();
          if (done) {
            ctx.log('🌡️ mit tado verbunden');
          }
          return Response.json({ done });
        }
        default:
          return new Response('not found', { status: 404 });
      }
    } catch (error) {
      if (error instanceof TadoError) {
        return new Response(error.message, { status: error.status });
      }
      throw error;
    }
  };
};

export default heatingHandler(
  tadoClient(join(dataDir, 'tado-token')),
  join(dataDir, 'heating.json'),
);
