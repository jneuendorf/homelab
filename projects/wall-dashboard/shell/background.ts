// Background photos: two fixed layers that crossfade, plus the scrim (body::after in shell.css).
import type { Background } from '#sdk';

const minute = 60_000;

/** Seeded PRNG (mulberry32): the same seed gives the same order on every screen. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** The image for `now` and how far into its slot we are (0–1). Pure: derived from the clock, so
 *  reloads and other screens agree without storing anything. Slots start at local midnight
 *  when `every` divides a day (60, 120, 1440 …).
 *  ponytail: a shuffled round may start with the image the last one ended on. */
export const pick = (
  background: { images: string[]; every?: number; shuffle?: boolean },
  now: number,
) => {
  const { images, every = 60, shuffle = false } = background;
  const local = now - new Date(now).getTimezoneOffset() * minute;
  const slot = local / (every * minute);
  const index = Math.floor(slot) % images.length;
  let order = images;
  if (shuffle) {
    const next = random(Math.floor(Math.floor(slot) / images.length));
    order = [...images];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
  // zoom anchor per slot, also seeded: between 20 % and 80 % so the zoom never hugs an edge
  const spot = random(Math.floor(slot) * 7919 + 1);
  const anchor = `${20 + 60 * spot()}% ${20 + 60 * spot()}%`;
  return { image: order[index], slot: Math.floor(slot), progress: slot % 1, anchor };
};

/** Starts once the server lists a photo; `onChange` hands over a callback for list changes
 *  (a photo added or removed in the Fotos app), which swap in the new pick right away. */
export const startBackground = (
  config: Omit<Background, 'images'> = {},
  onChange: (reload: () => void) => void,
) => {
  const root = document.documentElement;
  const { fade = 3, zoom, every = 60 } = config;
  const slot = every * 60;
  let images: string[] = [];
  let layers: HTMLElement[] = [];
  let front = 0;
  let shown = -1;
  let shownImage = '';

  const setup = () => {
    root.dataset.bg = '';
    root.style.setProperty('--bg-fade', `${fade}s`);
    // the zoom runs `fade` seconds past the slot at the same speed, so the outgoing photo keeps
    // moving until it has faded out instead of freezing at the boundary
    root.style.setProperty('--bg-zoom-time', `${slot + fade}s`);
    root.style.setProperty('--bg-zoom', String(1 + ((zoom ?? 1) - 1) * ((slot + fade) / slot)));
    layers = [0, 1].map(() => {
      const layer = document.createElement('div');
      layer.className = 'bg-layer';
      document.body.prepend(layer);
      return layer;
    });
    update();
  };

  const update = (reschedule = true) => {
    const now = Date.now();
    const value = typeof config.dim === 'function' ? config.dim(new Date(now)) : config.dim;
    root.style.setProperty('--bg-dim', String(Math.min(1, Math.max(0, value ?? 0.6))));
    const { image, slot: current, progress, anchor } = pick({ ...config, images }, now);
    if (reschedule) {
      // next check: the slot's end, or the next minute for `dim`, whichever comes first
      const toSlot = (1 - progress) * slot * 1000;
      setTimeout(update, Math.min(toSlot, minute - (now % minute)) + 20);
    }
    // a new slot, even with the same image (one image, a repeat across shuffle rounds),
    // restarts the zoom; a changed list swaps only if this slot's image changed
    if (!image || (current === shown && image === shownImage)) {
      return;
    }
    shown = current;
    shownImage = image;
    // load first, then fade: a slow photo never fades in half-drawn
    const loader = new Image();
    loader.onload = () => {
      const back = layers[1 - front];
      back.style.backgroundImage = `url(${JSON.stringify(image)})`;
      // restart the zoom, resumed where this slot is (a reload mid-slot doesn't jump back)
      back.style.animation = 'none';
      void back.offsetWidth;
      back.style.animation = '';
      back.style.animationDelay = `${-progress * every * 60}s`;
      back.style.transformOrigin = anchor;
      back.classList.add('on');
      layers[front].classList.remove('on');
      front = 1 - front;
    };
    loader.src = image;
  };

  const load = async () => {
    const res = await fetch('/bg').catch(() => null);
    if (!res?.ok) {
      return;
    }
    const { photos } = (await res.json()) as { photos: { code: string }[] };
    images = photos.map((p) => `/bg/${p.code}`);
    if (!layers.length) {
      return images.length ? setup() : undefined;
    }
    update(false);
  };
  onChange(load);
  load();
};
