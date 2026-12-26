// tado's cloud as a fetch() in memory, for the tests and for trying the editor without a real
// heating system: `node --import <file that sets globalThis.fetch = fakeTado(rooms).fetch>`.
import { type Block, fromBlocks, type Room, toBody } from './logic.ts';

const json = (body: unknown, status = 200) => Response.json(body, { status });

export const fakeTado = (rooms: Room[], pollsUntilApproved = 1) => {
  const fake = {
    rooms,
    /** The only refresh token that works; each works once. */
    refreshToken: 'refresh-0',
    refreshes: 0,
    posts: [] as string[],
    /** Answer the nth schedule change from now on with a 500. */
    failAfter: Number.POSITIVE_INFINITY,
    fetch: async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const { pathname } = new URL(String(input));
      if (pathname.startsWith('/oauth2/')) {
        return oauth(pathname, new URLSearchParams(String(init.body)));
      }
      if (new Headers(init.headers).get('authorization') !== `Bearer access-${fake.refreshes}`) {
        return json({}, 401);
      }
      if (pathname === '/api/v2/me') {
        return json({ homes: [{ id: 7 }] });
      }
      const [, id] = /^\/homes\/7\/rooms(?:\/(\d+)\/schedule)?$/.exec(pathname) ?? [];
      if (!id) {
        return json(fake.rooms.map((r) => ({ id: r.id, name: r.name })));
      }
      const room = fake.rooms.find((r) => r.id === Number(id));
      if (!room) {
        return json({}, 404);
      }
      if (init.method !== 'POST') {
        return json({ schedule: room.week.flatMap((day, d) => toBody(d, day).daySchedule) });
      }
      if (fake.failAfter-- <= 0) {
        return json({}, 500);
      }
      const { dayType, daySchedule } = JSON.parse(String(init.body));
      fake.posts.push(`${room.name} ${dayType}`);
      const sent = fromBlocks(daySchedule as Block[]);
      room.week = room.week.map((day, d) => (sent[d].length ? sent[d] : day));
      return new Response(null, { status: 204 });
    },
  };
  const tokens = () => {
    fake.refreshes++;
    fake.refreshToken = `refresh-${fake.refreshes}`;
    return json({
      access_token: `access-${fake.refreshes}`,
      refresh_token: fake.refreshToken,
      expires_in: 3599,
    });
  };
  const oauth = (pathname: string, params: URLSearchParams): Response => {
    if (pathname === '/oauth2/device_authorize') {
      return json({
        device_code: 'device',
        user_code: 'ABCDEF',
        verification_uri_complete: 'https://login.tado.com/oauth2/device?user_code=ABCDEF',
        expires_in: 300,
        interval: 1,
      });
    }
    if (params.get('grant_type') === 'refresh_token') {
      const ok = params.get('refresh_token') === fake.refreshToken;
      return ok ? tokens() : json({ error: 'invalid_grant' }, 400);
    }
    return pollsUntilApproved-- > 0 ? json({ error: 'authorization_pending' }, 400) : tokens();
  };
  return fake;
};
