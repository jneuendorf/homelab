import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Handler, ServerContext } from '#sdk';
import { remember, type Version } from './history.ts';
import { type Room, sameEntries } from './logic.ts';
import {
  adopt,
  type Change,
  changes,
  check,
  drift,
  edits,
  idsOf,
  merge,
  planned,
  type RoomIds,
  tidy,
} from './merge.ts';
import { TadoError, tadoClient, writePrivate } from './tado.ts';
import { daysText } from './text.ts';

// Next to the database, not in the store: every store write is pushed to all screens on the LAN.
// The token opens the whole tado account, and the times tell when nobody is home.
const dataDir = dirname(process.env.WALL_DATA ?? join(import.meta.dirname, '../../data/wall.db'));

/** A heating plan; `versions[0]` is its text. The name identifies it. */
export type Plan = { name: string; versions: Version[] };
export type Plans = {
  /** Name of the plan that is in tado. */
  active: string;
  plans: Plan[];
  /** Goes up with every write, so a screen that shows something older is noticed. */
  rev: number;
  /** Sending stopped halfway: what differs in tado is (also) our own doing. */
  unsent: boolean;
};
export type Schedule = Plans & { rooms: Room[] };
/** What a screen's preview was made from; the server refuses if that isn't current any more. */
export type Base = { rev: number; base: Room[] };
export type Save = Base & { plan: string; text: string };
/** Days of a room as tado has them go into `plans`; tado gets the active plan's back unless it is
 *  one of them. No plans = discard. */
export type Decision = { room: number; days: number[]; plans: string[] };
type Saved = Plans & { ids: RoomIds };

const firstPlan = 'Normal';
const maxName = 40;
const maxPlans = 20;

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

const stale = () =>
  new TadoError('Die Heizpläne wurden gerade woanders geändert, bitte nochmal prüfen', 409);

const isText = (value: unknown) => typeof value === 'string';
const isPlan = (body: Record<string, unknown>) => isText(body.plan);
const isDecision = (d: Partial<Decision> | null) =>
  Array.isArray(d?.days) && Array.isArray(d.plans) && d.plans.every(isText);

/** `tado` is injectable for tests. */
export const heatingHandler = (
  tado: ReturnType<typeof tadoClient>,
  file: string,
): Handler<Record<string, never>> => {
  const load = async (): Promise<Saved> => {
    let saved: Saved | { ids: RoomIds; versions: Version[] };
    try {
      saved = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // don't start over: that would overwrite the plans
        throw new TadoError(`${file} ist nicht lesbar: ${(error as Error).message}`, 500);
      }
      saved = { ids: {}, versions: [] };
    }
    if ('plans' in saved) {
      return saved;
    }
    // new, or from before there were several plans
    const plans = [{ name: firstPlan, versions: saved.versions }];
    return { ids: saved.ids, active: firstPlan, plans, rev: 0, unsent: false };
  };
  const store = async (saved: Saved): Promise<Saved> => {
    const next = { ...saved, rev: saved.rev + 1 };
    await writePrivate(file, JSON.stringify(next));
    return next;
  };
  const forScreen = ({ active, plans, rev, unsent }: Saved): Plans => ({
    active,
    plans,
    rev,
    unsent,
  });
  const find = (saved: Saved, name: string) => {
    const plan = saved.plans.find((p) => p.name === name);
    if (!plan) {
      throw new TadoError(`Den Plan „${name}“ gibt es nicht mehr`, 409);
    }
    return plan;
  };
  /** `saved` with other texts; a plan whose text stays the same gets no new version. */
  const withTexts = (saved: Saved, by: Version['by'], textOf: (plan: Plan) => string): Saved => ({
    ...saved,
    plans: saved.plans.map((plan) => ({
      ...plan,
      versions: remember(plan.versions, { at: Date.now(), by, text: textOf(plan) }),
    })),
  });

  const open = async (): Promise<Schedule> => {
    const rooms = await tado.rooms();
    const saved = await load();
    // rooms that are new, renamed or gone in tado are the same for all plans; times only differ
    const next = withTexts(saved, 'tado', ({ versions }) => {
      const text = versions[0]?.text ?? '';
      return merge(text, saved.ids, planned(text, rooms, saved.ids)).text;
    });
    next.ids = idsOf(rooms);
    next.unsent &&= drift(find(next, next.active).versions[0].text, rooms).length > 0;
    const changed = JSON.stringify(next) !== JSON.stringify(saved);
    return { rooms, ...forScreen(changed ? await store(next) : saved) };
  };

  const current = async ({ rev }: Pick<Base, 'rev'>) => {
    const saved = await load();
    if (saved.rev !== rev) {
      throw stale();
    }
    return saved;
  };
  const currentRooms = async ({ base }: Pick<Base, 'base'>) => {
    const rooms = await tado.rooms();
    if (!sameRooms(rooms, base)) {
      throw stale();
    }
    return rooms;
  };
  /** Stores the plans, then sends days to tado and reads them back. In this order, so that a
   *  failure halfway shows up as days that differ from the active plan, ready to be sent again. */
  const push = async (saved: Saved, rooms: Room[], toSend: Change[]): Promise<Schedule> => {
    if (!toSend.length) {
      return { rooms, ...forScreen(await store(saved)) };
    }
    const sending = await store({ ...saved, unsent: true });
    await tado.send(toSend);
    const after = await tado.rooms();
    const arrived = ({ room, day, after: wanted }: Change) => {
      const now = after.find((r) => r.id === room.id);
      return now && sameEntries(now.week[day], wanted);
    };
    if (!toSend.every(arrived)) {
      throw new TadoError('tado hat nicht alles übernommen');
    }
    return { rooms: after, ...forScreen(await store({ ...sending, unsent: saved.unsent })) };
  };

  const save = async (body: Save) => {
    const saved = await current(body);
    const old = find(saved, body.plan).versions[0].text;
    const [problem] = check(body.text, Object.keys(saved.ids));
    if (problem) {
      throw new TadoError(problem.message, 400);
    }
    const next = withTexts(saved, 'eltern', (plan) =>
      plan.name === body.plan ? tidy(body.text) : plan.versions[0].text,
    );
    if (body.plan !== saved.active) {
      return { answer: forScreen(await store(next)), log: `${body.plan} bearbeitet` };
    }
    const rooms = await currentRooms(body);
    const toSend = edits(body.text, old, rooms);
    return { answer: await push(next, rooms, toSend), log: `${body.plan}: ${summary(toSend)}` };
  };

  const activate = async (body: Base & { plan: string }) => {
    const saved = await current(body);
    const { text } = find(saved, body.plan).versions[0];
    const rooms = await currentRooms(body);
    if (drift(find(saved, saved.active).versions[0].text, rooms).length) {
      throw new TadoError('Erst über die Änderungen aus tado entscheiden', 400);
    }
    const toSend = changes(text, rooms);
    const answer = await push({ ...saved, active: body.plan }, rooms, toSend);
    return { answer, log: `${body.plan} aktiviert` };
  };

  const resolve = async (body: Base & { decisions: Decision[] }) => {
    const saved = await current(body);
    for (const name of body.decisions.flatMap((d) => d.plans)) {
      find(saved, name);
    }
    const rooms = await currentRooms(body);
    // days without a decision stay as they are, in tado and as a question
    const decided = drift(find(saved, saved.active).versions[0].text, rooms).flatMap((change) => {
      const decision = body.decisions.find(
        (d) => d.room === change.room.id && d.days.includes(change.day),
      );
      return decision ? [{ change, plans: decision.plans }] : [];
    });
    const goingTo = (name: string) =>
      decided.filter((d) => d.plans.includes(name)).map((d) => d.change);
    const next = withTexts(saved, 'tado', ({ name, versions }) => {
      const days = goingTo(name);
      return days.length ? adopt(versions[0].text, days, rooms) : versions[0].text;
    });
    const back = decided
      .filter((d) => !d.plans.includes(saved.active))
      .map(({ change }) => ({ ...change, before: change.after, after: change.before }));
    const log = [
      ...saved.plans.flatMap(({ name }) => {
        const days = goingTo(name);
        return days.length ? [`${name} ← ${summary(days)}`] : [];
      }),
      ...(back.length ? [`zurückgesetzt: ${summary(back)}`] : []),
    ].join('; ');
    return { answer: await push(next, rooms, back), log: `aus tado: ${log || 'nichts'}` };
  };

  const freeName = (saved: Saved, wanted: string, except?: string) => {
    const name = wanted.trim();
    if (!name || name.length > maxName) {
      throw new TadoError(`Ein Plan braucht einen Namen (höchstens ${maxName} Zeichen)`, 400);
    }
    const same = (p: Plan) => p.name.toLowerCase() === name.toLowerCase();
    if (saved.plans.some((p) => p.name !== except && same(p))) {
      throw new TadoError(`Den Plan „${name}“ gibt es schon`, 400);
    }
    return name;
  };
  type Named = Pick<Base, 'rev'> & { plan: string; name: string };
  const copy = async (body: Named) => {
    const saved = await current(body);
    const name = freeName(saved, body.name);
    if (saved.plans.length >= maxPlans) {
      throw new TadoError(`Mehr als ${maxPlans} Pläne gehen nicht`, 400);
    }
    const { text } = find(saved, body.plan).versions[0];
    const plan: Plan = { name, versions: [{ at: Date.now(), by: 'eltern', text }] };
    const next = await store({ ...saved, plans: [...saved.plans, plan] });
    return { answer: forScreen(next), log: `${name} angelegt (Kopie von ${body.plan})` };
  };
  const rename = async (body: Named) => {
    const saved = await current(body);
    const old = find(saved, body.plan);
    const name = freeName(saved, body.name, body.plan);
    const next = await store({
      ...saved,
      active: saved.active === old.name ? name : saved.active,
      plans: saved.plans.map((p) => (p === old ? { ...p, name } : p)),
    });
    return { answer: forScreen(next), log: `${old.name} heißt jetzt ${name}` };
  };
  const remove = async (body: Pick<Named, 'rev' | 'plan'>) => {
    const saved = await current(body);
    const plan = find(saved, body.plan);
    if (plan.name === saved.active) {
      throw new TadoError('Der aktive Plan lässt sich nicht löschen', 400);
    }
    const next = await store({ ...saved, plans: saved.plans.filter((p) => p !== plan) });
    return { answer: forScreen(next), log: `${plan.name} gelöscht` };
  };

  // one at a time: they all read the file (and tado), then write the file
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(job: () => Promise<T>): Promise<T> => {
    const mine = last.then(job);
    last = mine.catch(() => {});
    return mine;
  };

  /** Runs a change if the body has the right shape, logs it and answers with the new state. */
  const act = async <B>(
    req: Request,
    ctx: Pick<ServerContext<Record<string, never>>, 'log'>,
    job: (body: B) => Promise<{ answer: Plans | Schedule; log: string }>,
    ...valid: ((body: Record<string, unknown>) => boolean)[]
  ) => {
    const body = await req.json();
    if (typeof body?.rev !== 'number' || !valid.every((ok) => ok(body))) {
      return new Response('bad body', { status: 400 });
    }
    const { answer, log } = await inTurn(() => job(body));
    ctx.log(`🌡️ ${log}`);
    return Response.json(answer);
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
        case 'POST save':
          return await act(req, ctx, save, isPlan, (b) => isText(b.text) && Array.isArray(b.base));
        case 'POST activate':
          return await act(req, ctx, activate, isPlan, (b) => Array.isArray(b.base));
        case 'POST resolve':
          return await act(
            req,
            ctx,
            resolve,
            (b) =>
              Array.isArray(b.base) && Array.isArray(b.decisions) && b.decisions.every(isDecision),
          );
        case 'POST copy':
          return await act(req, ctx, copy, isPlan, (b) => isText(b.name));
        case 'POST rename':
          return await act(req, ctx, rename, isPlan, (b) => isText(b.name));
        case 'POST remove':
          return await act(req, ctx, remove, isPlan);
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
