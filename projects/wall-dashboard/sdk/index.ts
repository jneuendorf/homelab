// The whole app contract. Isomorphic: imported by the server (config, handlers) and the browser
// bundle (ui). Nothing here touches the DOM at import time.

export type User = {
  id: string;
  name: string;
  color: string;
  avatar?: string;
  /** Configures apps (behind a PIN where it matters); not a member in routine, stars … */
  admin?: boolean;
};

/** Added by defineDashboard when no user is `admin`. */
export const defaultAdmin: User = {
  id: 'eltern',
  name: 'Eltern',
  color: '#e67e22',
  avatar: '☕',
  admin: true,
};

/** Every key optional, all the way down; arrays and functions stay whole (they are replaced). */
export type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly unknown[]
    ? T
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

/** Sparse per-user overrides, deep-merged over the app's config by `forUser`. */
export type PerUser<C> = { perUser?: Record<string, DeepPartial<C>> };

export type Store = {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
};

export type AppContext<C> = {
  /** Config resolved for `user` (or the base config in the family view). */
  config: C;
  /** Selected member, or null for the family view and for the admin (both see everyone). */
  user: User | null;
  /** An admin (e.g. Eltern) is selected and unlocked with the PIN: show the app's settings.
   *  While true, api() sends the PIN, so the server's ctx.admin is true as well. */
  admin: boolean;
  /** Members only — admins are never in here. */
  users: User[];
  locale: string;
  /** Config resolved for any user — for apps that show several users at once (e.g. routine). */
  configFor(userId: string): C;
  /** fetch() scoped to this app's server handler: api('events') → /api/<app>/events. A path
   *  starting with '/' is a shell route (e.g. '/bg'); either way it sends the user and PIN. */
  api(path: string, init?: RequestInit): Promise<Response>;
  /** Per-app key/value store; every set() is pushed to all screens as topic `<key>`. */
  store: Store;
  /** Listen to this app's pushes (store keys or server publish() topics). Auto-removed on unmount. */
  subscribe(topic: string, cb: (data: unknown) => void): void;
  /** Adds a line to the activity log, as the selected user (parents read it in the Protokoll). */
  log(text: string): void;
};

/** Draw into `el`; return a cleanup that stops timers etc. */
export type Mount<C> = (el: HTMLElement, ctx: AppContext<C>) => () => void;

export type ServerStore = {
  get<T = unknown>(key: string): T | null;
  set(key: string, value: unknown): void;
};

export type ServerContext<C> = {
  /** The request carries the right admin PIN: allow parent-only actions. */
  admin: boolean;
  config: C & PerUser<C>;
  /** All users, incl. the admin — membersOf(users) for the members. */
  users: User[];
  /** Selected on the screen that sent the request, as the browser says (an admin only with the
   *  PIN). Good for the activity log, not for anything that must hold up (SECURITY.md). */
  user: User | null;
  store: ServerStore;
  publish(topic: string, data: unknown): void;
  /** Adds a line to the activity log, as `user` (default: ctx.user). */
  log(text: string, user?: string | null): void;
  /** Path below /api/<app>/, e.g. "events". */
  path: string;
};

export type Handler<C> = (req: Request, ctx: ServerContext<C>) => Response | Promise<Response>;

export type AppDef<C> = {
  id: string;
  /** Omit label/ui for a server-only app (no menubar entry). */
  label?: string;
  icon?: string;
  /** Listed in the menubar only while an admin is unlocked. */
  admin?: boolean;
  defaults: C;
  ui?: () => Promise<{ mount: Mount<C> }>;
  server?: () => Promise<{ default: Handler<C> }>;
  /** Server: extra CSP sources per directive, e.g. { 'media-src': ['https://radio.example'] }.
   *  Read on every request, so it can follow what admins stored. */
  csp?: (ctx: Pick<ServerContext<C>, 'config' | 'store'>) => Record<string, string[]>;
};

// biome-ignore lint/suspicious/noExplicitAny: dashboard.apps mixes apps with different config types
export type App<C = any> = AppDef<C> & { config: C & PerUser<C> };

/** One line of the activity log (GET /api/<any app>/log, admins only). */
export type LogEntry = { at: number; app: string; user: string | null; text: string };

/** Turns an app definition into a typed factory: `routine({ deadline: '07:40' })`. */
export const defineApp =
  <C extends object>(def: AppDef<C>) =>
  (config: Partial<C> & PerUser<C> = {}): App<C> => ({
    ...def,
    config: { ...def.defaults, ...config },
  });

export type Background = {
  /** Photo URLs by name: `{ glurak: 'https://…/a.jpg' }`, in rotation order (avoid number-only
   *  names like '1', JavaScript sorts those first). Downloaded once into photos/<name>-<code>.jpg
   *  next to the database, so a photo stays when its host drops it. The Fotos app adds more
   *  (by URL or upload) after these. */
  images?: Record<string, string>;
  /** Minutes per image (default 60; fractions work, e.g. 0.5). The image follows the clock, not a stored state: every
   *  screen shows the same one, and a reload keeps it. */
  every?: number;
  /** Random order, each image once per round (default: listed order). */
  shuffle?: boolean;
  /** Crossfade between images in seconds (default 3; 0 = hard cut). */
  fade?: number;
  /** Slow zoom over each image's time (Ken Burns), e.g. 1.1 = 10 % larger at the end, towards a
   *  random spot per image (the same on every screen). */
  zoom?: number;
  /** Scrim opacity 0–1 (default 0.6). A function is re-read every minute, e.g. to fade the
   *  photos out towards bedtime: `(now) => (now.getHours() >= 19 ? 1 : 0.6)`. */
  dim?: number | ((now: Date) => number);
};

export type Dashboard = {
  title?: string;
  locale?: string;
  theme?: 'kids' | 'night' | 'contrast';
  /** Photos behind all apps, under a scrim in the theme's background color. */
  background?: Background;
  users: User[];
  apps: App[];
};

export const defineDashboard = (dashboard: Dashboard): Dashboard => ({
  ...dashboard,
  users: dashboard.users.some((u) => u.admin)
    ? dashboard.users
    : [...dashboard.users, defaultAdmin],
});

/** Members = everyone but the admins: the people apps track (routine rows, star goals …). */
export const membersOf = (users: User[]) => users.filter((u) => !u.admin);

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** Plain objects merge key by key; anything else (arrays, functions, values) replaces. */
export const deepMerge = (base: unknown, over: unknown): unknown => {
  if (over === undefined) {
    return base;
  }
  if (!isPlain(base) || !isPlain(over)) {
    return over;
  }
  const merged = { ...base };
  for (const [key, value] of Object.entries(over)) {
    merged[key] = deepMerge(base[key], value);
  }
  return merged;
};

export const forUser = <C>(config: C & PerUser<C>, userId?: string | null): C => {
  const { perUser, ...base } = config;
  return deepMerge(base, userId ? perUser?.[userId] : undefined) as C;
};

/** Server: the env var's value. Browser bundle: undefined — only the name ships to the client. */
export const secret = (name: string): string | undefined =>
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env[name];
