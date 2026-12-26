// Client for tado's cloud API (tado X). The API isn't officially supported; projects/tado/tado.py
// speaks the same one. Endpoints: login.tado.com (device login), my.tado.com (which home),
// hops.tado.com (rooms and schedules).
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { type Block, fromBlocks, type Room, toBody } from './logic.ts';
import type { Change } from './merge.ts';

const clientId = '1bb50063-6b0c-4d11-bd99-387f4a91cc46'; // tado's public client for device logins
const oauthUrl = 'https://login.tado.com/oauth2';

/** An expected failure: `message` is shown to the parent. */
export class TadoError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}
const notConnected = () => new TadoError('Nicht mit tado verbunden', 401);

/** Replaces a file in one step, readable by the server's user only. */
export const writePrivate = async (file: string, text: string) => {
  const fresh = `${file}.new`;
  await rm(fresh, { force: true }); // `mode` only applies to new files
  await writeFile(fresh, text, { mode: 0o600 });
  await rename(fresh, file);
};

type Tokens = { access_token: string; refresh_token: string; expires_in: number };
export type Login = { url: string; code: string; interval: number; expiresAt: number };

export const tadoClient = (tokenFile: string, request: typeof fetch = fetch, now = Date.now) => {
  let access: { token: string; until: number } | null = null;
  let refreshing: Promise<string> | null = null;
  let login: { deviceCode: string; until: number } | null = null;
  let home: number | null = null;

  const send = async (url: string, init?: RequestInit) => {
    try {
      return await request(url, { ...init, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new TadoError('tado ist nicht erreichbar');
    }
  };
  const oauth = (path: string, params: Record<string, string>) =>
    send(`${oauthUrl}/${path}`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, ...params }),
    });
  const keep = async (tokens: Tokens) => {
    // refresh tokens work once: a half-written file would lock us out
    await writePrivate(tokenFile, tokens.refresh_token);
    // tado's docs promise 10 minutes, whatever expires_in says
    access = {
      token: tokens.access_token,
      until: now() + (Math.min(tokens.expires_in, 600) - 60) * 1000,
    };
    return tokens.access_token;
  };
  const refresh = async () => {
    const saved = await readFile(tokenFile, 'utf8').catch(() => null);
    if (!saved) {
      throw notConnected();
    }
    const res = await oauth('token', { grant_type: 'refresh_token', refresh_token: saved.trim() });
    if (res.status === 400 || res.status === 401) {
      throw notConnected(); // unused for 30 days, or revoked
    }
    if (!res.ok) {
      throw new TadoError(`tado-Anmeldung: Fehler ${res.status}`);
    }
    return keep(await res.json());
  };
  /** One refresh at a time, since a second one would send the used-up token. */
  const token = async () => {
    if (access && now() < access.until) {
      return access.token;
    }
    refreshing ??= refresh().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  const api = async (url: string, body?: unknown) => {
    const res = await send(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${await token()}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      access = null;
    }
    if (res.status === 429) {
      throw new TadoError('tado-Tageslimit erreicht, bitte später nochmal');
    }
    if (!res.ok) {
      console.warn(`tado: ${res.status} ${(await res.text()).slice(0, 300)}`);
      throw new TadoError(`tado: Fehler ${res.status}`);
    }
    return body ? null : res.json();
  };
  const roomsUrl = async () => {
    // ponytail: first home only; add a picker if there's ever a second one
    home ??= (await api('https://my.tado.com/api/v2/me')).homes[0].id as number;
    return `https://hops.tado.com/homes/${home}/rooms`;
  };
  const schedule = async (url: string, room: number) =>
    fromBlocks((await api(`${url}/${room}/schedule`)).schedule as Block[]);

  return {
    async rooms(): Promise<Room[]> {
      const url = await roomsUrl();
      const rooms = (await api(url)) as { id: number; name: string }[];
      return Promise.all(
        rooms.map(async ({ id, name }) => ({ id, name, week: await schedule(url, id) })),
      );
    },
    /** Replaces the given days, one request each (tado has no request for several). */
    async send(changes: Change[]) {
      const url = await roomsUrl();
      for (const { room, day, after } of changes) {
        await api(`${url}/${room.id}/schedule`, toBody(day, after));
      }
    },
    /** Starts a login; a parent approves it on tado's own page, so no password comes here. */
    async startLogin(): Promise<Login> {
      const res = await oauth('device_authorize', { scope: 'offline_access' });
      if (!res.ok) {
        throw new TadoError(`tado-Anmeldung: Fehler ${res.status}`);
      }
      const d = await res.json();
      const until = now() + d.expires_in * 1000;
      login = { deviceCode: d.device_code, until };
      return {
        url: d.verification_uri_complete,
        code: d.user_code,
        interval: d.interval,
        expiresAt: until,
      };
    },
    /** Whether the started login was approved; the screen asks every few seconds. */
    async checkLogin(): Promise<boolean> {
      if (!login || now() > login.until) {
        login = null;
        throw new TadoError('Anmeldung abgelaufen, bitte neu starten', 410);
      }
      const res = await oauth('token', {
        device_code: login.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (res.ok) {
        await keep(await res.json());
        login = null;
        home = null;
        return true;
      }
      const { error } = await res.json().catch(() => ({ error: '' }));
      if (error === 'authorization_pending' || error === 'slow_down') {
        return false;
      }
      login = null;
      throw new TadoError('Anmeldung fehlgeschlagen, bitte neu starten', 410);
    },
  };
};
