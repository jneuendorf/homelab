import type { Mount } from '#sdk';
import { $, adoptStyle, html, raw } from '#sdk/utils';
import type { RadioConfig } from './index.ts';
import type { Block } from './limits.ts';
import { type Station, visibleFor } from './logic.ts';
import type { LimitsView, SpotifyNow } from './server.ts';
import css from './ui.css';

// Module state outlives unmount: the radio keeps playing in other apps, and a floating stop
// button on <body> stays reachable from everywhere.
const audio = new Audio();
audio.preload = 'none';
let playing: Station | null = null;
let status: 'idle' | 'loading' | 'playing' | 'error' = 'idle';
/** The CSP still blocks the station after the reload: the wildcard guess was too strict. */
let blocked = false;
let rerender = () => {};
// set by mount (the radio keeps playing after unmount, so these outlive it)
let api: (path: string, init?: RequestInit) => Promise<Response> = fetch;
let limits: LimitsView | null = null;

const send = (path: string, body = {}) =>
  api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
/** Takes the server's limits view from any radio response; null if it wasn't one. */
const sync = async (res: Response) => {
  if (!res.headers.get('content-type')?.includes('json')) {
    return null;
  }
  limits = (await res.json()) as LimitsView & { stop?: boolean };
  updateStopButton();
  rerender();
  return limits as LimitsView & { stop?: boolean };
};
/** Minutes until the forced stop, once inside the warning time; else null. */
const warning = () => {
  if (!limits?.stopAt || !playing) {
    return null;
  }
  const left = Math.max(0, Math.ceil((limits.stopAt - Date.now()) / 60_000));
  return left <= limits.warnBefore ? left : null;
};

const stopButton = document.createElement('button');
stopButton.className = 'radio-stop ui-btn';
stopButton.onclick = () => stop();
const updateStopButton = () => {
  const left = warning();
  stopButton.textContent = `⏹ ${playing?.icon ?? '📻'}${left == null ? '' : ` ⏳ ${left} Min`}`;
};

// The server counts listening time from these beats (and stops us when a limit is reached).
const beatMs = 20_000;
let beatTimer: ReturnType<typeof setInterval> | undefined;
const heartbeat = async () => {
  const view = await send('beat')
    .then(sync)
    .catch(() => null);
  if (view?.stop) {
    stop();
  }
};

// Stuck on "Verbinde …" (a stream server hangs without an error): restart from the station's own
// URL, which redirects to a freshly picked server. After 3 tries, give up and show the error.
const retryMs = 10_000;
const maxRetries = 3;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retries = 0;

const setStatus = (next: typeof status) => {
  status = next;
  clearTimeout(retryTimer);
  if (next === 'loading') {
    retryTimer = setTimeout(retry, retryMs);
  }
  if (next === 'error' || next === 'idle') {
    endRestart();
    if (beatTimer) {
      send('stop')
        .then(sync)
        .catch(() => {});
    }
    clearInterval(beatTimer);
    beatTimer = undefined;
  }
  updateStopButton();
  if (playing && status !== 'error') {
    document.body.append(stopButton);
  } else {
    stopButton.remove();
  }
  rerender();
};

const disconnect = () => {
  audio.pause();
  audio.removeAttribute('src');
  audio.load(); // drops the connection; a paused live stream would keep buffering
};
// A tape-rewind warble, made in the browser (no sound file). unlock() must run in the tap itself:
// Safari only lets a tap start sound. Tune pitch, wobble and volume here.
const rewindSound = (() => {
  let context: AudioContext | undefined;
  let nodes: OscillatorNode[] = [];
  return {
    unlock() {
      const legacy = window as unknown as { webkitAudioContext?: typeof AudioContext };
      const Context = window.AudioContext ?? legacy.webkitAudioContext;
      context ??= new Context();
      context.resume();
    },
    start() {
      if (!context || nodes.length) {
        return;
      }
      const tone = context.createOscillator();
      tone.type = 'sawtooth';
      tone.frequency.value = 700;
      const wobble = context.createOscillator();
      wobble.frequency.value = 7;
      const depth = context.createGain();
      depth.gain.value = 250;
      wobble.connect(depth).connect(tone.frequency);
      const soft = context.createBiquadFilter();
      soft.frequency.value = 1500;
      const volume = context.createGain();
      volume.gain.value = 0.08;
      tone.connect(soft).connect(volume).connect(context.destination);
      nodes = [tone, wobble];
      for (const node of nodes) {
        node.start();
      }
    },
    stop() {
      for (const node of nodes) {
        node.stop();
      }
      nodes = [];
    },
  };
})();

// "From the beginning" on a Spotify tile. Without the Web API the bridge skips back track by
// track (seconds, for long albums tens of seconds), so the tile spins and the rewind sound plays
// for as long as the bridge says it's rewinding (asked every second).
let restarting: { id: string; since: number; rewinding: boolean; eta: number | null } | null = null;
let restartTimer: ReturnType<typeof setInterval> | undefined;
const endRestart = () => {
  restarting = null;
  clearInterval(restartTimer);
  rewindSound.stop();
  rerender();
};
const pollRestart = async () => {
  const current = restarting;
  const res = current && (await api(`now?id=${encodeURIComponent(current.id)}`).catch(() => null));
  if (!current || restarting !== current || !res?.ok) {
    return;
  }
  const now = (await res.json()) as Partial<SpotifyNow>;
  current.rewinding = Boolean(now.rewinding);
  current.eta = now.eta ?? null;
  if (current.rewinding) {
    rewindSound.start();
  } else if (Date.now() - current.since > 2500) {
    return endRestart(); // done, or never needed (the Web API starts at track 1 at once)
  }
  rerender();
};

/** A tap: ask the server first (limits), then play. `restart`: a Spotify station from its start. */
const start = async (station: Station, restart = false) => {
  const view = await send('play', { station: station.id }).then(sync);
  if (!view || view.stations[station.id]) {
    return; // blocked: the tile now says why
  }
  endRestart();
  if (restart) {
    restarting = { id: station.id, since: Date.now(), rewinding: false, eta: null };
    restartTimer = setInterval(pollRestart, 1000);
  }
  play(station, false, restart);
  clearInterval(beatTimer);
  beatTimer = setInterval(heartbeat, beatMs);
};
const play = (station: Station, isRetry = false, restart = false) => {
  playing = station;
  blocked = false;
  if (!isRetry) {
    retries = 0;
  }
  // a Spotify station streams through this server (same origin, so no CSP host needed)
  audio.src = station.spotify
    ? `/api/radio/spotify?id=${encodeURIComponent(station.id)}${restart ? '&restart' : ''}`
    : station.url;
  setStatus('loading');
  audio.play().catch(() => {}); // failures arrive as an 'error' event
};
const retry = () => {
  if (!playing) {
    return;
  }
  if (++retries <= maxRetries) {
    return play(playing, true);
  }
  disconnect();
  setStatus('error');
};
const stop = () => {
  disconnect();
  playing = null;
  setStatus('idle');
};
audio.onplaying = () => {
  retries = 0;
  sessionStorage.removeItem('radio:csp');
  setStatus('playing');
};
audio.onwaiting = () => setStatus('loading');
audio.onerror = () => {
  if (playing && audio.getAttribute('src')) {
    setStatus('error');
  }
};

// The CSP is fixed at page load; a station added since then (here or on another screen) is
// blocked until a reload picks up the new policy. Reload once per station; blocked again means a
// redirect went somewhere wildcard() didn't foresee.
document.addEventListener('securitypolicyviolation', (event) => {
  if (event.effectiveDirective !== 'media-src' || !playing) {
    return;
  }
  if (sessionStorage.getItem('radio:csp') !== playing.id) {
    sessionStorage.setItem('radio:csp', playing.id);
    return location.reload();
  }
  sessionStorage.removeItem('radio:csp');
  blocked = true; // event.blockedURI is the pre-redirect URL, so it can't name the culprit
  setStatus('error');
});

export const mount: Mount<RadioConfig> = (el, ctx) => {
  adoptStyle('radio', css);
  let stations: Station[] = [];
  let now = { id: '', title: '' }; // now-playing title of the playing station

  api = ctx.api;
  const loadLimits = () => ctx.api('limits').then(sync);

  const refresh = async () => {
    loadLimits(); // windows open and close with the clock
    const id = playing?.id;
    if (!id || status !== 'playing') {
      return;
    }
    const res = await ctx.api(`now?id=${encodeURIComponent(id)}`);
    if (!res.ok || playing?.id !== id) {
      return;
    }
    now = { id, title: ((await res.json()) as { title: string }).title };
    render();
  };
  const timer = setInterval(refresh, 30_000);

  const hm = (ms: number) =>
    new Date(ms).toLocaleTimeString(ctx.locale, { hour: '2-digit', minute: '2-digit' });
  const reasonText = (block: Block) => {
    if (block.reason === 'pause') {
      return `😴 Pause bis ${hm(block.until ?? 0)}`;
    }
    if (block.reason === 'day') {
      return '⏳ morgen wieder';
    }
    if (block.until == null) {
      return '🔒 keine Radiozeit';
    }
    const sameDay = new Date(block.until).toDateString() === new Date().toDateString();
    const day = new Date(block.until).toLocaleDateString(ctx.locale, { weekday: 'short' });
    return `🔒 keine Radiozeit · wieder ${sameDay ? 'ab' : day} ${hm(block.until)}`;
  };
  /** Today's radio times, like the routine strip: past, now, next. */
  const strip = () => {
    const at = Date.now();
    return (limits?.windows ?? []).map(([start, end]) => {
      const phase = end <= at ? 'past' : start <= at ? 'now' : 'next';
      return raw(html`<span class="radio-window ${phase}">${hm(start)}–${hm(end)}</span>`);
    });
  };
  const summary = () => {
    if (!limits?.configured) {
      return '';
    }
    if (limits.free) {
      return '🎉 Heute ohne Limit';
    }
    if (limits.blocked) {
      return reasonText(limits.blocked);
    }
    if (limits.leftToday != null) {
      return `⏳ noch ${Math.ceil(limits.leftToday / 60_000)} Min heute`;
    }
    return '';
  };
  const statusText = (s: Station) => {
    const block = limits?.stations[s.id];
    if (playing?.id !== s.id) {
      // the summary already says why everything is closed; the tile only names its own reason
      return !block ? '' : limits?.blocked ? '🔒' : reasonText(block);
    }
    if (restarting?.id === s.id) {
      const eta = restarting.eta == null ? '' : ` · ~${Math.ceil(restarting.eta)} s`;
      return `⏮ zurück zum Anfang${eta}`;
    }
    const left = warning();
    if (status === 'playing' && left != null) {
      return `⏳ noch ${left} Min`;
    }
    return { idle: '', loading: 'Verbinde …', playing: '🔊', error: '⚠️ nicht erreichbar' }[status];
  };
  const owner = (id?: string) => {
    const u = ctx.users.find((x) => x.id === id);
    return u ? (u.avatar ?? u.name) : '👥';
  };
  const adminLimits = () =>
    html`<div class="radio-limits">
      <button class="ui-btn" data-limit="extend">＋15 Min</button>
      <button class="ui-btn" data-limit="free">
        ${limits?.free ? 'Limits wieder an' : 'Heute ohne Limit'}
      </button>
    </div>`;

  // Rendered once: re-rendering (limits every 30 s, heartbeats, ⏮ progress) would empty it mid-typing
  el.innerHTML = html`<div class="radio">
    <div></div>
    ${ctx.admin
      ? raw(
          html`<form class="radio-add">
            <input class="ui-input radio-add-icon" name="icon" maxlength="8" placeholder="📻" />
            <input class="ui-input" name="label" maxlength="40" required placeholder="Name" />
            <input
              class="ui-input radio-add-url"
              name="url"
              type="url"
              required
              pattern="https://.*"
              placeholder="https://…/stream.mp3 oder Spotify-Link"
            />
            ${ctx.users.length
              ? raw(
                  html`<select class="ui-input" name="user" aria-label="Für">
                    <option value="">Alle</option>
                    ${ctx.users.map((u) =>
                      raw(html`<option value="${u.id}">${u.avatar ?? ''} ${u.name}</option>`),
                    )}
                  </select>`,
                )
              : ''}
            <button class="ui-btn ui-btn--primary">＋</button>
            <p class="radio-message"></p>
          </form>`,
        )
      : ''}
  </div>`;
  const live = $(el, '.radio > div');

  const render = () => {
    if (status === 'playing' && playing && now.id !== playing.id) {
      now = { id: playing.id, title: '' };
      refresh();
    }
    live.innerHTML = html`<div class="radio-live">
      ${limits?.windows.length ? raw(html`<div class="radio-windows">${strip()}</div>`) : ''}
      <p class="radio-summary">${summary()}</p>
      <div class="radio-grid">
        ${visibleFor(stations, ctx.user?.id ?? null, ctx.admin).map((s) =>
          raw(
            html`<div class="radio-tile">
              <button
                class="ui-tint"
                data-play="${s.id}"
                aria-pressed="${playing?.id === s.id}"
                ${playing?.id !== s.id && limits?.stations[s.id] ? raw('disabled') : ''}
              >
                <span class="radio-icon">${s.icon}</span>
                <span>${s.label}</span>
                <span class="radio-status">${statusText(s)}</span>
                ${playing?.id === s.id && status === 'playing' && now.id === s.id && now.title
                  ? raw(html`<span class="radio-now">${now.title}</span>`)
                  : ''}
              </button>
              ${s.spotify
                ? raw(
                    html`<button
                      class="ui-chip radio-restart"
                      data-restart="${s.id}"
                      aria-label="${s.label} von vorn"
                      ${(playing?.id !== s.id && limits?.stations[s.id]) || restarting?.id === s.id
                        ? raw('disabled')
                        : ''}
                    >
                      ${restarting?.id === s.id
                        ? raw(html`<span class="radio-spinner" aria-hidden="true"></span>`)
                        : '⏮'}
                    </button>`,
                  )
                : ''}
              ${ctx.admin && ctx.users.length
                ? raw(
                    html`<button
                      class="ui-chip radio-owner"
                      data-assign="${s.id}"
                      aria-label="${s.label}: für wen"
                    >
                      ${owner(s.user)}
                    </button>`,
                  )
                : ''}
              ${ctx.admin
                ? raw(
                    html`<button
                      class="ui-chip radio-remove"
                      data-remove="${s.id}"
                      aria-label="${s.label} entfernen"
                    >
                      ✕
                    </button>`,
                  )
                : ''}
            </div>`,
          ),
        )}
      </div>
      ${ctx.admin && blocked && status === 'error'
        ? raw(
            html`<p class="radio-message">
              ⚠️ ${playing?.label} leitet auf eine Adresse weiter, die nicht freigegeben ist
              (welche, zeigt der Netzwerk-Tab der Browser-Entwicklertools). Die Domain-Prüfung ist
              vereinfacht (nur die übergeordnete Domain der Weiterleitung wird freigegeben, siehe
              <code>wildcard()</code> in <code>apps/radio/logic.ts</code>) und ist hier zu streng.
              Abhilfe: eine andere Stream-Adresse des Senders probieren oder
              <code>wildcard()</code> auf das Paket <code>tldts</code> (Public Suffix List)
              umstellen.
            </p>`,
          )
        : ''}
      ${ctx.admin && limits?.configured ? raw(adminLimits()) : ''}
    </div>`;
  };

  const load = async () => {
    const res = await ctx.api('stations');
    if (res.ok) {
      stations = await res.json();
    }
    // after a CSP reload: retry the blocked station (may still need a tap if autoplay is off)
    const retry = stations.find((s) => s.id === sessionStorage.getItem('radio:csp'));
    if (retry && !playing) {
      await start(retry);
    }
    render();
  };

  const post = async (path: string, body: unknown) => {
    const res = await ctx.api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok ? '' : await res.text();
  };

  el.onclick = (event) => {
    const target = (event.target as Element).closest<HTMLElement>('button');
    const station = stations.find((s) => s.id === target?.dataset.play);
    if (station) {
      return playing?.id === station.id && status !== 'error' ? stop() : start(station);
    }
    const restart = stations.find((s) => s.id === target?.dataset.restart);
    if (restart) {
      rewindSound.unlock();
      return start(restart, true);
    }
    if (target?.dataset.limit) {
      return send(target.dataset.limit).then(sync);
    }
    // the owner chip cycles everyone → each member → everyone
    const assign = stations.find((s) => s.id === target?.dataset.assign);
    if (assign) {
      const ids = ['', ...ctx.users.map((u) => u.id)];
      const next = ids[(ids.indexOf(assign.user ?? '') + 1) % ids.length];
      return post('assign', { id: assign.id, user: next });
    }
    const removeId = target?.dataset.remove;
    if (removeId && confirm('Sender entfernen?')) {
      if (playing?.id === removeId) {
        stop();
      }
      post('remove', { id: removeId });
    }
  };

  el.onsubmit = async (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const button = $<HTMLButtonElement>(form, 'button');
    button.disabled = true;
    $(form, '.radio-message').textContent = 'Prüfe Sender …';
    const message = await post('add', Object.fromEntries(new FormData(form)));
    button.disabled = false;
    $(form, '.radio-message').textContent = message;
    if (!message) {
      form.reset(); // the new tile arrives with the 'stations' push
    }
  };

  ctx.subscribe('usage', loadLimits);
  ctx.subscribe('stations', (data) => {
    stations = data as Station[];
    render();
  });

  rerender = render;
  load();
  loadLimits();
  return () => {
    rerender = () => {};
    clearInterval(timer);
  };
};
