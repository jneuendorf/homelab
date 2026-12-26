import type { Mount } from '#sdk';
import { $, adoptStyle, html, raw } from '#sdk/utils';
import type { Version } from './history.ts';
import { type Change, changes, check, rebase } from './merge.ts';
import type { Save, Schedule } from './server.ts';
import type { Login } from './tado.ts';
import { daysText, entriesText, type Problem, parse, pieces } from './text.ts';
import css from './ui.css';

/** Text being edited, and the schedule and version it started from. */
type Draft = Save;
// Unsaved edits outlive the lock and the reload after a phone slept; they go with the tab.
const draftKey = 'wall:heating-draft';

/** Days of a room with the same change, on one line. */
const grouped = (all: Change[]) => {
  const groups = new Map<string, Change & { days: number[] }>();
  for (const change of all) {
    const { room, before, after, day } = change;
    const key = JSON.stringify([room.id, before, after]);
    const group = groups.get(key) ?? { ...change, days: [] };
    group.days.push(day);
    groups.set(key, group);
  }
  return [...groups.values()];
};

export const mount: Mount<Record<string, never>> = (el, ctx) => {
  adoptStyle('heating', css);
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const post = (path: string, body?: unknown) =>
    ctx.api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  /** The answer, or an Error with the server's message (and `status`). */
  const answer = async <T>(request: Promise<Response>): Promise<T> => {
    const res = await request.catch(() => {
      throw new Error('Server nicht erreichbar');
    });
    if (!res.ok) {
      throw Object.assign(new Error(await res.text()), { status: res.status });
    }
    return res.json();
  };
  const statusOf = (error: unknown) => (error as { status?: number }).status;

  // ── connecting to tado ───────────────────────────────────────────────────────────────────────

  const connect = (message = '') => {
    clearTimeout(timer);
    el.innerHTML = html`<div class="heat-connect">
      <h2>Mit tado verbinden</h2>
      <p>
        Die Anmeldung bestätigst du auf der Seite von tado. Dein tado-Passwort kommt hier nicht an.
      </p>
      <p class="heat-error" role="alert">${message}</p>
      <button class="ui-btn ui-btn--primary">Verbinden</button>
    </div>`;
    $<HTMLButtonElement>(el, 'button').onclick = async (event) => {
      (event.currentTarget as HTMLButtonElement).disabled = true;
      try {
        waitForApproval(await answer<Login>(post('login')));
      } catch (error) {
        if (!gone) {
          connect((error as Error).message);
        }
      }
    };
  };
  const waitForApproval = (login: Login) => {
    if (gone) {
      return;
    }
    el.innerHTML = html`<div class="heat-connect">
      <h2>Bei tado bestätigen</h2>
      <p>Öffne diese Seite, gern am Handy, und melde dich an:</p>
      <p><a href="${login.url}" target="_blank" rel="noreferrer">${login.url}</a></p>
      <p>Der Code dort muss <b>${login.code}</b> sein.</p>
      <p class="ui-dim">Warte auf die Bestätigung …</p>
    </div>`;
    const poll = async () => {
      try {
        const { done } = await answer<{ done: boolean }>(post('login/check'));
        if (gone) {
          return;
        }
        if (done) {
          return open();
        }
      } catch (error) {
        if (gone) {
          return;
        }
        if (statusOf(error) === 410) {
          return connect((error as Error).message);
        }
        // a hiccup: keep asking until the login expires
      }
      timer = setTimeout(poll, login.interval * 1000);
    };
    timer = setTimeout(poll, login.interval * 1000);
  };

  // ── editor ───────────────────────────────────────────────────────────────────────────────────

  const open = async () => {
    el.innerHTML = '<p class="ui-dim">Lade den Heizplan von tado …</p>';
    try {
      const schedule = await answer<Schedule>(ctx.api('schedule'));
      if (!gone) {
        edit(schedule);
      }
    } catch (error) {
      if (gone) {
        return;
      }
      if (statusOf(error) === 401) {
        return connect();
      }
      el.innerHTML = html`<p class="heat-error" role="alert">${(error as Error).message}</p>
        <button class="ui-btn">Nochmal</button>`;
      $(el, 'button').onclick = open;
    }
  };

  const edit = (schedule: Schedule, notice = '') => {
    const { rooms, versions } = schedule;
    const current: Draft = { text: versions[0].text, base: rooms, at: versions[0].at };
    const kept = sessionStorage.getItem(draftKey);
    let draft: Draft | null = kept && JSON.parse(kept);
    let shown = draft ?? current;

    el.innerHTML = html`<div class="heat">
      <div class="heat-bar">
        <select class="ui-input" aria-label="Versionen"></select>
        <button class="ui-btn ui-btn--primary">Speichern …</button>
      </div>
      <p class="heat-notice ui-dim" role="status"></p>
      <div class="heat-editor">
        <pre aria-hidden="true"></pre>
        <textarea
          aria-label="Heizplan"
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          autocorrect="off"
        ></textarea>
      </div>
      <div class="heat-problems" aria-live="polite"></div>
      <dialog class="ui-dialog heat-dialog"></dialog>
    </div>`;
    const area = $<HTMLTextAreaElement>(el, 'textarea');
    const select = $<HTMLSelectElement>(el, 'select');
    const button = $<HTMLButtonElement>(el, '.heat-bar button');
    const problemList = $(el, '.heat-problems');
    const dialog = $<HTMLDialogElement>(el, 'dialog');

    const time = (at: number) =>
      new Date(at).toLocaleString(ctx.locale, {
        weekday: 'short',
        day: 'numeric',
        month: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    const label = ({ at, by }: Version, i: number) =>
      `${i ? '' : 'Aktuell: '}${time(at)}, ${by === 'tado' ? 'aus tado' : 'gespeichert'}`;
    const say = (text: string) => {
      $(el, '.heat-notice').textContent = text;
    };

    let problems: Problem[] = [];
    const render = () => {
      const { tokens } = parse(area.value);
      $(el, 'pre').innerHTML = pieces(area.value, tokens)
        .map(({ text, kinds }) => html`<span class="${kinds}">${text}</span>`)
        .join('');
      problems = check(area.value, rooms);
      problemList.innerHTML = problems
        .map((p, i) => html`<button data-problem="${i}">${p.message}</button>`)
        .join('');
      button.disabled = problems.length > 0 || area.value === current.text;
    };
    const renderVersions = () => {
      const picked = shown === draft ? -1 : versions.findIndex((v) => v.text === shown.text);
      select.innerHTML =
        (draft ? html`<option value="-1">Ungespeichert</option>` : '') +
        versions.map((v, i) => html`<option value="${i}">${label(v, i)}</option>`).join('');
      select.value = String(picked);
    };
    const show = (next: Draft) => {
      shown = next;
      area.value = next.text;
      renderVersions();
      render();
    };

    area.oninput = () => {
      say('');
      if (shown !== draft) {
        // typing into a version makes it the draft
        draft = { ...shown };
        shown = draft;
        renderVersions();
      }
      draft.text = area.value;
      if (draft.text === current.text) {
        // undone by hand: nothing left to save
        draft = null;
        shown = current;
        sessionStorage.removeItem(draftKey);
        renderVersions();
      } else {
        sessionStorage.setItem(draftKey, JSON.stringify(draft));
      }
      render();
    };
    select.onchange = () => {
      const i = Number(select.value);
      const version = versions[i];
      if (version) {
        say(i ? 'Alte Version, gilt erst nach dem Speichern.' : '');
        show(i ? { ...current, text: version.text } : current);
      } else if (draft) {
        say('');
        show(draft);
      }
    };
    problemList.onclick = (event) => {
      const i = (event.target as Element).closest<HTMLElement>('[data-problem]')?.dataset.problem;
      const problem = i && problems[Number(i)];
      if (problem) {
        const before = area.value.split('\n').slice(0, problem.line).join('\n').length;
        const start = before + (problem.line ? 1 : 0);
        area.focus();
        area.setSelectionRange(start + problem.from, start + problem.to);
      }
    };

    // ── preview and save ───────────────────────────────────────────────────────────────────────

    const review = async (warning = '') => {
      const mine = shown;
      button.disabled = true;
      say('Vergleiche mit tado …');
      let fresh: Schedule;
      try {
        fresh = await answer<Schedule>(ctx.api('schedule'));
      } catch (error) {
        if (!gone) {
          say((error as Error).message);
          render();
        }
        return;
      }
      if (gone) {
        return;
      }
      say('');
      render();
      if (shown !== mine) {
        return; // picked another version meanwhile
      }
      const [unknown] = check(area.value, fresh.rooms);
      if (unknown) {
        return say(unknown.message); // a room was renamed or removed in tado meanwhile
      }
      preview(fresh, warning);
    };

    const preview = (fresh: Schedule, warning: string, prefer?: 'mine' | 'tado') => {
      const { text, conflicts } = rebase(area.value, shown.base, fresh.rooms, prefer);
      const [latest] = fresh.versions;
      const overwritten = fresh.versions.some((v) => v.by === 'eltern' && v.at > shown.at);
      const list = grouped(changes(text, fresh.rooms));
      const undecided = conflicts.length > 0 && !prefer;
      const choice = (value: string, name: string) =>
        raw(
          html`<button class="ui-chip" data-prefer="${value}" aria-pressed="${prefer === value}">
            ${name}
          </button>`,
        );
      dialog.innerHTML = html`<h2>An tado senden?</h2>
        <p class="heat-error" role="alert">${warning}</p>
        ${overwritten
          ? raw(
              html`<p>
                Inzwischen wurde auf einem anderen Gerät gespeichert. Andere Zeiten von dort
                bleiben, Namen und Kommentare werden durch deine ersetzt. Der andere Text bleibt
                unter den Versionen.
              </p>`,
            )
          : ''}
        ${conflicts.length
          ? raw(
              html`<p>Diese Tage wurden inzwischen auch in tado geändert:</p>
                <ul>
                  ${conflicts.map((c) =>
                    raw(
                      html`<li>
                        <b>${c.room} ${daysText([c.day])}</b><br />
                        meine: ${entriesText(c.mine)}<br />
                        tado: ${entriesText(c.tado)}
                      </li>`,
                    ),
                  )}
                </ul>
                <p class="heat-choice">
                  ${choice('mine', 'Meine nehmen')} ${choice('tado', 'Die aus tado nehmen')}
                </p>`,
            )
          : ''}
        ${undecided
          ? ''
          : list.length
            ? raw(
                html`<ul>
                  ${list.map(({ room, days, before, after }) =>
                    raw(
                      html`<li>
                        <b>${room.name} ${daysText(days)}</b><br />
                        <span class="ui-dim">bisher ${entriesText(before)}</span><br />
                        neu ${entriesText(after)}
                      </li>`,
                    ),
                  )}
                </ul>`,
              )
            : raw('<p>Die Heizzeiten bleiben gleich, nur der Text wird gespeichert.</p>')}
        <footer>
          <button class="ui-btn" data-do="close">Abbrechen</button>
          <button class="ui-btn ui-btn--primary" data-do="save">
            ${list.length ? 'Senden' : 'Speichern'}
          </button>
        </footer>`;
      const saveButton = $<HTMLButtonElement>(dialog, '[data-do="save"]');
      saveButton.disabled = undecided;
      dialog.onclick = async (event) => {
        const { prefer: side, do: action } =
          (event.target as Element).closest<HTMLElement>('button')?.dataset ?? {};
        if (side) {
          return preview(fresh, warning, side as 'mine' | 'tado');
        }
        if (action === 'close') {
          return dialog.close();
        }
        if (action === 'save') {
          saveButton.disabled = true;
          saveButton.textContent = 'Sende …';
          await save({ text, base: fresh.rooms, at: latest.at });
        }
      };
      if (!dialog.open) {
        dialog.showModal();
      }
    };

    const save = async (body: Save) => {
      try {
        const saved = await answer<Schedule>(post('save', body));
        sessionStorage.removeItem(draftKey);
        if (!gone) {
          edit(saved, '✓ Gespeichert, tado hat den Heizplan übernommen.');
        }
      } catch (error) {
        if (gone) {
          return;
        }
        // some days may have arrived: compare again
        dialog.close();
        await review((error as Error).message);
      }
    };
    button.onclick = () => review();

    show(shown);
    say(notice || (draft ? 'Deine ungespeicherten Änderungen von vorhin.' : ''));
  };

  open();
  return () => {
    gone = true;
    clearTimeout(timer);
  };
};
