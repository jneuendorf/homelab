import type { Mount } from '#sdk';
import { $, adoptStyle, html, raw } from '#sdk/utils';
import type { PhotoInfo } from '../../server/photos.ts';
import css from './ui.css';

const sources = { config: '⚙️ Konfiguration', url: '🔗 Adresse', upload: '📤 Hochgeladen' };

export const mount: Mount<Record<string, never>> = (el, ctx) => {
  adoptStyle('photos', css);
  let photos: PhotoInfo[] = [];
  let unused: string[] = [];
  let message = '';

  const render = () => {
    el.innerHTML = html`<div class="photos">
      <form class="photos-add" data-form="url">
        <input class="ui-input" name="name" maxlength="40" required placeholder="Name" />
        <input
          class="ui-input photos-url"
          name="url"
          type="url"
          required
          pattern="https?://.*"
          placeholder="https://…/foto.jpg"
        />
        <button class="ui-btn ui-btn--primary">＋ Adresse</button>
      </form>
      <form class="photos-add" data-form="upload">
        <input class="ui-input" name="name" maxlength="40" placeholder="Name (sonst Dateiname)" />
        <input
          class="ui-input photos-file"
          name="file"
          type="file"
          required
          accept="image/jpeg,image/png,image/webp,image/avif,image/gif"
        />
        <button class="ui-btn ui-btn--primary">⬆️ Hochladen</button>
      </form>
      <p class="photos-message">${message}</p>
      <ul class="photos-grid">
        ${photos.map((p) =>
          raw(
            html`<li>
              ${p.saved
                ? raw(html`<img src="/bg/${p.code}" alt="" loading="lazy" />`)
                : raw(html`<div class="photos-missing">⚠️</div>`)}
              <strong>${p.name}</strong>
              <small title="${p.url ?? ''}">${sources[p.source]}</small>
              <small
                >${p.saved ? '✅ gespeichert' : `⚠️ fehlt${p.error ? ` (${p.error})` : ''}`}</small
              >
              <span class="photos-actions">
                ${p.saved
                  ? ''
                  : raw(
                      html`<button class="ui-chip" data-retry="${p.code}">Nochmal laden</button>`,
                    )}
                ${p.source === 'config'
                  ? ''
                  : raw(html`<button class="ui-chip" data-remove="${p.code}">✕ Entfernen</button>`)}
              </span>
            </li>`,
          ),
        )}
      </ul>
      ${unused.length
        ? raw(
            html`<h3>Nicht mehr verwendet</h3>
              <ul class="photos-unused">
                ${unused.map((file) =>
                  raw(
                    html`<li>
                      <span>${file}</span>
                      <button class="ui-chip" data-remove="${file.replace(/^.*-|\..*$/g, '')}">
                        🗑 Löschen
                      </button>
                    </li>`,
                  ),
                )}
              </ul>`,
          )
        : ''}
    </div>`;
  };

  const load = async () => {
    const res = await ctx.api('/bg');
    if (res.ok) {
      ({ photos, unused } = await res.json());
    }
    render();
  };
  /** Runs a change, then shows the server's answer (or clears it) and the fresh list. */
  const change = async (busy: string, request: Promise<Response>) => {
    $(el, '.photos-message').textContent = busy;
    const res = await request;
    message = res.ok ? '' : `⚠️ ${await res.text()}`;
    await load();
  };

  el.onsubmit = (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const data = new FormData(form);
    for (const button of form.querySelectorAll('button')) {
      button.disabled = true;
    }
    if (form.dataset.form === 'url') {
      return change(
        'Lade Foto …',
        ctx.api('/bg', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: data.get('name'), url: data.get('url') }),
        }),
      );
    }
    const file = data.get('file') as File;
    const name = String(data.get('name') ?? '').trim() || file.name.replace(/\.\w+$/, '');
    change(
      'Lade hoch …',
      ctx.api(`/bg?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      }),
    );
  };

  el.onclick = (event) => {
    const button = (event.target as Element).closest<HTMLElement>('button');
    if (button?.dataset.retry) {
      // fetching the photo makes the server try its URL again; the row then shows the result
      $(el, '.photos-message').textContent = 'Lade Foto …';
      return fetch(`/bg/${button.dataset.retry}`).finally(load);
    }
    if (button?.dataset.remove && confirm('Foto entfernen? Die Datei wird gelöscht.')) {
      change('Entferne …', ctx.api(`/bg/${button.dataset.remove}`, { method: 'DELETE' }));
    }
  };

  load();
  return () => {};
};
