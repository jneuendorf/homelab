// The last versions of a plan's text, newest first; the first one is the current text. A version is
// added when a parent saves and when something from tado goes into the plan, so either can be undone:
// restoring means opening an old text in the editor and saving it like any other edit.
export type Version = { at: number; by: 'eltern' | 'tado'; text: string };

export const keep = 10;

export const remember = (versions: Version[], version: Version, max = keep) =>
  versions[0]?.text === version.text ? versions : [version, ...versions].slice(0, max);
