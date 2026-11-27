import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pick } from './background.ts';

const images = ['a', 'b', 'c', 'd'];
const at = (h: number, m = 0, day = 27) => new Date(2026, 10, day, h, m).getTime();

test('images follow the local clock in listed order, from midnight', () => {
  const background = { images, every: 60 };
  assert.deepEqual(
    [at(0), at(0, 59), at(1), at(3), at(4)].map((now) => pick(background, now).image),
    ['a', 'a', 'b', 'd', 'a'],
  );
  assert.equal(pick(background, at(2, 15)).progress, 0.25);
  // fractions of a minute: every 30 s
  const fast = { images, every: 0.5 };
  assert.deepEqual(
    [0, 29_999, 30_000, 60_000, 90_000].map((ms) => pick(fast, at(0) + ms).image),
    ['a', 'a', 'b', 'c', 'd'],
  );
});

test('shuffle: each image once per round, same order for the same round', () => {
  const background = { images, every: 60, shuffle: true };
  const round = (start: number) => [0, 1, 2, 3].map((h) => pick(background, at(start + h)).image);
  assert.deepEqual([...round(0)].sort(), images);
  assert.deepEqual([...round(4)].sort(), images);
  assert.deepEqual(round(0), round(0));
  // across 10 days the rounds don't all come out in one order
  const orders = new Set(
    Array.from({ length: 10 }, (_, d) =>
      [0, 1, 2, 3].map((h) => pick(background, at(h, 0, d + 1)).image).join(),
    ),
  );
  assert.ok(orders.size > 1);
});

test('zoom anchor: random per slot, the same on every screen, away from the edges', () => {
  const background = { images, every: 60 };
  const anchors = [0, 1, 2, 3].map((h) => pick(background, at(h)).anchor);
  assert.equal(pick(background, at(0, 30)).anchor, anchors[0]);
  assert.ok(new Set(anchors).size > 1);
  for (const anchor of anchors) {
    for (const value of anchor.split(' ').map(Number.parseFloat)) {
      assert.ok(value >= 20 && value <= 80, anchor);
    }
  }
});
