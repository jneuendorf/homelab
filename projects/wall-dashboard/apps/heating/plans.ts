// Several heating plans. A plan can build on another one: its text then says only what is different,
// so a later change to the other plan reaches it too. Shared by server and browser.
import { remember, type Version } from './history.ts';
import type { Room } from './logic.ts';
import { adopt, type Change, type Inherited, planned, type RoomIds } from './merge.ts';
import { parse } from './text.ts';

/** `versions[0]` is the plan's text. The name identifies it. A plan comes after its `parent`. */
export type Plan = { name: string; parent?: string; versions: Version[] };

const find = (plans: Plan[], name: string) => {
  const plan = plans.find((p) => p.name === name);
  if (!plan) {
    throw new Error(`no plan ${name}`);
  }
  return plan;
};

/** What the plan builds on; undefined if it stands on its own. */
export const inherited = (
  plans: Plan[],
  name: string,
  rooms: Room[],
  ids?: RoomIds,
): Inherited | undefined => {
  const { parent } = find(plans, name);
  if (parent === undefined) {
    return undefined;
  }
  const from = inherited(plans, parent, rooms, ids);
  const text = find(plans, parent).versions[0]?.text ?? '';
  return {
    names: parse(text, from?.names).names,
    rooms: planned(text, from?.rooms ?? rooms, ids, from?.names),
  };
};

/** The times a plan stands for, with everything it inherits. */
export const resolved = (plans: Plan[], name: string, rooms: Room[], ids?: RoomIds): Room[] => {
  const from = inherited(plans, name, rooms, ids);
  const text = find(plans, name).versions[0]?.text ?? '';
  return planned(text, from?.rooms ?? rooms, ids, from?.names);
};

/** The plans that build on this one, directly or not. */
export const heirs = (plans: Plan[], name: string): Plan[] =>
  plans.filter((p) => p.parent === name).flatMap((p) => [p, ...heirs(plans, p.name)]);

/** The plans with another text for one of them; the same text makes no new version. */
export const withText = (plans: Plan[], name: string, text: string, by: Version['by']): Plan[] =>
  plans.map((p) =>
    p.name === name ? { ...p, versions: remember(p.versions, { at: Date.now(), by, text }) } : p,
  );

/** A day that differs in tado, and the plans it goes into. */
export type Decided = { change: Change; plans: string[] };
/** Puts days from tado into plans. Parents first, so a child doesn't repeat what it inherits. */
export const takeOver = (plans: Plan[], rooms: Room[], decided: Decided[]): Plan[] =>
  plans.reduce((next, { name }) => {
    const days = decided.filter((d) => d.plans.includes(name)).map((d) => d.change);
    if (!days.length) {
      return next;
    }
    const text = find(next, name).versions[0].text;
    return withText(next, name, adopt(text, days, rooms, inherited(next, name, rooms)), 'tado');
  }, plans);
