// The weekly schedule as this app sees it, and its conversion from and to tado's blocks.

/** From `start` on it should be `temp` °C (null = off), until the next entry or midnight. */
export type Entry = { start: string; temp: number | null };
/** Entries per day, Monday first. */
export type Week = Entry[][];
export type Room = { id: number; name: string; week: Week };

export const minTemp = 5;
export const maxTemp = 30;

const tadoDays = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
] as const;

export type Block = {
  dayType: (typeof tadoDays)[number];
  start: string;
  end: string;
  setting: { power: 'ON' | 'OFF'; temperature: { value: number } | null };
};

export const fromBlocks = (blocks: Block[]): Week =>
  tadoDays.map((day) =>
    blocks
      .filter((block) => block.dayType === day)
      .map(({ start, setting }) => ({
        start,
        temp: setting.power === 'ON' ? (setting.temperature?.value ?? null) : null,
      }))
      .sort((a, b) => a.start.localeCompare(b.start)),
  );

export const toBody = (day: number, entries: Entry[]) => ({
  dayType: tadoDays[day],
  daySchedule: entries.map(
    ({ start, temp }, i): Block => ({
      dayType: tadoDays[day],
      start,
      end: entries[i + 1]?.start ?? '24:00',
      setting: {
        power: temp === null ? 'OFF' : 'ON',
        temperature: temp === null ? null : { value: temp },
      },
    }),
  ),
});

export const sameEntries = (a: Entry[], b: Entry[]) =>
  a.length === b.length && a.every((e, i) => e.start === b[i].start && e.temp === b[i].temp);
