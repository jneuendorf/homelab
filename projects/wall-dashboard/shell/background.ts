// Background photos: two fixed layers that crossfade, plus the scrim (body::after in shell.css).
import type { Background } from '#sdk';
import { everyMinute } from '#sdk/utils';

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
export const pick = (background: Background, now: number) => {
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
  return { image: order[index], progress: slot % 1 };
};

export const startBackground = (background: Background) => {
  const root = document.documentElement;
  const { fade = 3, zoom, every = 60 } = background;
  root.dataset.bg = '';
  root.style.setProperty('--bg-fade', `${fade}s`);
  // the zoom runs `fade` seconds past the slot at the same speed, so the outgoing photo keeps
  // moving until it has faded out instead of freezing at the boundary
  const slot = every * 60;
  root.style.setProperty('--bg-zoom-time', `${slot + fade}s`);
  root.style.setProperty('--bg-zoom', String(1 + ((zoom ?? 1) - 1) * ((slot + fade) / slot)));
  const layers = [0, 1].map(() => {
    const layer = document.createElement('div');
    layer.className = 'bg-layer';
    document.body.prepend(layer);
    return layer;
  });
  let front = 0;
  let shown = '';

  const update = () => {
    const now = Date.now();
    const value =
      typeof background.dim === 'function' ? background.dim(new Date(now)) : background.dim;
    root.style.setProperty('--bg-dim', String(Math.min(1, Math.max(0, value ?? 0.6))));
    const { image, progress } = pick(background, now);
    if (!image || image === shown) {
      return;
    }
    shown = image;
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
      back.classList.add('on');
      layers[front].classList.remove('on');
      front = 1 - front;
    };
    loader.src = image;
  };
  update();
  everyMinute(update);
};
