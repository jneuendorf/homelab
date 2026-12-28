// Heizung: heating plans for tado X as text (normal, vacation …), for the parents (listed while
// unlocked). One plan is active, i.e. in tado; the server keeps the texts of all.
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
