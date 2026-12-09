// Fotos: the background photos, for the parents (listed while unlocked). Shows each photo with
// whether the server has it saved, adds more by URL or upload, removes added ones and leftover
// files. The photos themselves live in the shell's /bg routes (server/photos.ts).
import { defineApp } from '#sdk';

export const photos = defineApp<Record<string, never>>({
  id: 'photos',
  label: 'Fotos',
  icon: '🖼️',
  admin: true,
  defaults: {},
  ui: () => import('./ui.ts'),
});
