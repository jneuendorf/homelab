// The last versions of the text, newest first; the first one is the current text. A version is
// added when a parent saves and when tado turns out to have changed, so either can be undone:
// restoring means opening an old text in the editor and saving it like any other edit.
export type Version = { at: number; by: 'eltern' | 'tado'; text: string };

export const keep = 10;

export const remember = (versions: Version[], version: Version, max = keep) =>
  versions[0]?.text === version.text ? versions : [version, ...versions].slice(0, max);
