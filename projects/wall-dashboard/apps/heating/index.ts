// Heizung: the tado X heating schedule as text, for the parents (listed while unlocked). tado's
// schedule is the one that counts; the server keeps the text, so names and comments survive.
import { defineApp } from '#sdk';

export const heating = defineApp<Record<string, never>>({
  id: 'heating',
  label: 'Heizung',
  icon: '🌡️',
  admin: true,
  defaults: {},
  ui: () => import('./ui.ts'),
  server: () => import('./server.ts'),
});
