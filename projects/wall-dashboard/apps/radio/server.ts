import { randomUUID } from 'node:crypto';
import { type Handler, membersOf } from '#sdk';
import { icyTitle } from './icy.ts';
import type { RadioConfig } from './index.ts';
import * as rules from './limits.ts';
import { probe, type Station, spotifyUri } from './logic.ts';

/** A request to the spotify-bridge (see projects/spotify-bridge/bridge.py). */
const bridge = (config: RadioConfig, path: string, signal?: AbortSignal) => {
  const { url = '', token = '' } = config.spotify ?? {};
  return fetch(new URL(path, url), { headers: { authorization: `Bearer ${token}` }, signal });
};
/** What a Spotify station plays, and whether a restart is still skipping back to track 1. */
export type SpotifyNow = { title: string; rewinding: boolean; eta: number | null };
const spotifyNow = async (config: RadioConfig): Promise<SpotifyNow> => {
  const res = await bridge(config, '/now', AbortSignal.timeout(5000));
  const now = (await res.json()) as { artist: string; title: string } & Omit<SpotifyNow, 'title'>;
  const title = [now.artist, now.title].filter(Boolean).join(' – ');
  return { title, rewinding: now.rewinding, eta: now.eta };
};

// Now-playing titles, cached so several screens polling the same station open it once a while.
// Not for Spotify: the bridge answers from the app, and a restart needs its progress fresh.
const titles = new Map<string, { at: number; title: Promise<string> }>();
const titleTtl = 30_000;
const nowPlaying = (station: Station, config: RadioConfig) => {
  if (station.spotify) {
    return spotifyNow(config).catch(() => ({ title: '', rewinding: false, eta: null }));
  }
  const hit = titles.get(station.id);
  if (hit && Date.now() - hit.at < titleTtl) {
    return hit.title.then((title) => ({ title }));
  }
  const title = icyTitle(station.url).catch(() => '');
  titles.set(station.id, { at: Date.now(), title });
  return title.then((title) => ({ title }));
};

// The radio's limits view: what's blocked and when the playing station stops. Screens re-read it
// on every 'usage' push and every heartbeat.
const view = (config: RadioConfig, usage: rules.Usage, stations: Station[]) => {
  const limits = config.limits ?? {};
  const now = Date.now();
  const stop = rules.stopAt(limits, usage, now);
  return {
    configured: Object.keys(limits).length > 0,
    windows: rules.todayWindows(limits.windows, now),
    blocked: rules.check(limits, usage, now),
    stations: Object.fromEntries(
      stations.map((s) => [s.id, rules.check(limits, usage, now, s.id)]),
    ),
    playing: usage.play?.station ?? null,
    stopAt: Number.isFinite(stop) ? stop : null,
    warnBefore: limits.warnBefore ?? 2,
    leftToday:
      limits.perDay == null
        ? null
        : Math.max(0, (limits.perDay + usage.extra) * 60_000 - usage.used),
    free: usage.free,
  };
};
export type LimitsView = ReturnType<typeof view>;

// Adding and removing stations needs the admin PIN (the shell sends it while unlocked).
// Adding a station makes the server fetch the URL (https only, 5 hops, 5 s) to learn its hosts.
const handler: Handler<RadioConfig> = async (req, ctx) => {
  const stations = ctx.store.get<Station[]>('stations') ?? ctx.config.stations;
  if (ctx.path === 'stations' && req.method === 'GET') {
    return Response.json(stations);
  }
  if (ctx.path === 'now' && req.method === 'GET') {
    const station = stations.find((s) => s.id === new URL(req.url).searchParams.get('id'));
    if (!station) {
      return new Response('not found', { status: 404 });
    }
    return Response.json(await nowPlaying(station, ctx.config));
  }
  const limits = ctx.config.limits ?? {};
  const now = Date.now();
  const stored = ctx.store.get<rules.Usage>('usage');
  const usage = rules.account({ ...rules.emptyUsage(now), ...stored }, now);
  const named = (id: string) => {
    const s = stations.find((x) => x.id === id);
    return s ? `${s.icon} ${s.label}` : '📻';
  };
  const save = (next: rules.Usage) => {
    for (const p of next.ended) {
      ctx.log(
        `${named(p.station)} · ${p.ms < 60_000 ? '< 1' : Math.round(p.ms / 60_000)} Min`,
        p.user,
      );
    }
    ctx.store.set('usage', { ...next, ended: [] }); // pushes 'usage' to all screens
  };
  const json = (next: rules.Usage, extra = {}) =>
    Response.json({ ...view(ctx.config, next, stations), ...extra });
  if (ctx.path === 'limits' && req.method === 'GET') {
    return json(usage);
  }
  // A Spotify station's sound, from the bridge. Only while the server counts it as playing, so
  // the limits apply; leaving (stop, another station, a closed tab) pauses Spotify on the bridge.
  // ponytail: a screen that ignores the server's stop keeps its open stream; end it on 'stop' if
  // that ever matters (the radio's own UI always disconnects)
  if (ctx.path === 'spotify' && req.method === 'GET') {
    const query = new URL(req.url).searchParams;
    const station = stations.find((s) => s.id === query.get('id'));
    if (!station?.spotify) {
      return new Response('not found', { status: 404 });
    }
    if (usage.play?.station !== station.id) {
      return new Response('not playing', { status: 403 });
    }
    const stream = await bridge(
      ctx.config,
      `/stream?uri=${encodeURIComponent(station.spotify)}${query.has('restart') ? '&restart=1' : ''}`,
      req.signal,
    );
    return new Response(stream.body, {
      status: stream.status,
      headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' },
    });
  }

  if (req.method !== 'POST') {
    return new Response('method not allowed', { status: 405 });
  }
  const body = (await req.json()) as Record<string, unknown>;

  // Playing is for everyone; the server counts it, so a reload or another screen can't reset it.
  if (ctx.path === 'play') {
    const station = stations.find((s) => s.id === body.station);
    if (!station) {
      return new Response('not found', { status: 404 });
    }
    const blocked = rules.check(limits, usage, now, station.id);
    if (blocked) {
      return Response.json(view(ctx.config, usage, stations), { status: 403 });
    }
    // the budget is shared; who was selected only goes into the activity log
    const next = rules.start(limits, usage, now, station.id, ctx.user?.id ?? null);
    save(next);
    return json(next);
  }
  if (ctx.path === 'beat') {
    const { usage: next, stop } = rules.beat(limits, usage, now);
    save(next);
    return json(next, { stop });
  }
  if (ctx.path === 'stop') {
    const next = rules.end(usage);
    save(next);
    return json(next);
  }

  if (!ctx.admin) {
    return new Response('nur Eltern', { status: 403 });
  }
  if (ctx.path === 'extend') {
    const next = rules.extend(usage, now, 15);
    ctx.log('⏳ ＋15 Min Radio');
    save(next);
    return json(next);
  }
  if (ctx.path === 'free') {
    const next = { ...usage, free: !usage.free };
    ctx.log(next.free ? '🔓 Radio heute ohne Limit' : '🔒 Radio-Limits wieder an');
    save(next);
    return json(next);
  }
  const text = (key: string, max: number) =>
    typeof body[key] === 'string' ? body[key].trim().slice(0, max) : '';

  if (ctx.path === 'add') {
    const label = text('label', 40);
    const url = text('url', 2000);
    if (!label || !url) {
      return new Response('Name und Adresse fehlen', { status: 400 });
    }
    // for one member only (else everyone); an unknown id falls back to everyone
    const user = membersOf(ctx.users).find((u) => u.id === body.user)?.id;
    const spotify = spotifyUri(url);
    if (spotify) {
      if (!ctx.config.spotify) {
        return new Response('Spotify ist nicht eingerichtet (spotify in der Radio-Konfiguration)', {
          status: 422,
        });
      }
      const station = {
        id: randomUUID(),
        label,
        icon: text('icon', 8) || '🎵',
        url,
        hosts: [],
        spotify,
        user,
      };
      ctx.store.set('stations', [...stations, station]);
      ctx.log(`＋ Spotify ${station.icon} ${label}`);
      return new Response(null, { status: 204 });
    }
    let hosts: string[];
    try {
      hosts = await probe(url);
    } catch (error) {
      // probe's own errors are plain Errors meant for the screen; fetch/timeout ones are not
      const own = error instanceof Error && error.name === 'Error';
      return new Response(own ? error.message : 'Sender nicht erreichbar', { status: 422 });
    }
    const station = { id: randomUUID(), label, icon: text('icon', 8) || '📻', url, hosts, user };
    ctx.store.set('stations', [...stations, station]);
    ctx.log(`＋ Sender ${station.icon} ${label}`);
    return new Response(null, { status: 204 });
  }
  if (ctx.path === 'assign') {
    const user = membersOf(ctx.users).find((u) => u.id === body.user)?.id;
    ctx.store.set(
      'stations',
      stations.map((s) => (s.id === body.id ? { ...s, user } : s)),
    );
    return new Response(null, { status: 204 });
  }
  if (ctx.path === 'remove') {
    if (stations.some((s) => s.id === body.id)) {
      ctx.log(`✕ Sender ${named(body.id as string)}`);
    }
    ctx.store.set(
      'stations',
      stations.filter((s) => s.id !== body.id),
    );
    return new Response(null, { status: 204 });
  }
  return new Response('not found', { status: 404 });
};
export default handler;
