import type { Mount } from '#sdk';
import { $, adoptStyle, html, raw } from '#sdk/utils';
import type { Version } from './history.ts';
import type { Entry, Room } from './logic.ts';
import {
  type Change,
  changes,
  check,
  drift,
  edits,
  generate,
  planned,
  rebase,
  tidy,
} from './merge.ts';
import { heirs, inherited, type Plan, resolved, takeOver, withText } from './plans.ts';
import type { Decision, Plans, Schedule } from './server.ts';
import type { Login } from './tado.ts';
import { daysText, entriesText, type Problem, parse, pieces } from './text.ts';
import css from './ui.css';

/** Text being edited, and the times and version of the plan it started from. */
type Draft = { text: string; base: Room[]; at: number };
// Unsaved edits, one per plan, outlive the lock and the reload after a phone slept; they go with
// the tab.
const draftKey = (plan: string) => `wall:heating-draft:${plan}`;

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

/** Every plan right after the one it builds on. */
const asTree = (plans: Plan[], parent?: string): Plan[] =>
  plans.filter((p) => p.parent === parent).flatMap((p) => [p, ...asTree(plans, p.name)]);
const planLabel = ({ name, parent }: Plan) => (parent === undefined ? name : `↳ ${name}`);

/** A day's times, marking those the other side doesn't have. */
const marked = (tag: 'ins' | 'del', entries: Entry[], other: Entry[]) =>
  entries
    .map((entry) => {
      const same = other.some((o) => o.start === entry.start && o.temp === entry.temp);
      const text = entriesText([entry]);
      return same ? text : html`<${raw(tag)}>${text}</${raw(tag)}>`;
    })
    .join(', ');

/** Both sides of a change, one below the other. */
const diff = (before: Entry[], after: Entry[], names = ['bisher', 'neu']) =>
  raw(
    html`<span class="heat-diff">
      <span class="ui-dim">${names[0]}</span><span>${raw(marked('del', before, after))}</span>
      <span class="ui-dim">${names[1]}</span><span>${raw(marked('ins', after, before))}</span>
    </span>`,
  );
const diffList = (all: Change[], names?: string[]) =>
  raw(
    html`<ul>
      ${grouped(all).map(({ room, days, before, after }) =>
        raw(html`<li><b>${room.name} ${daysText(days)}</b>${diff(before, after, names)}</li>`),
      )}
    </ul>`,
  );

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

  const open = async (notice = '', name?: string) => {
    el.innerHTML = '<p class="ui-dim">Lade den Heizplan von tado …</p>';
    try {
      const schedule = await answer<Schedule>(ctx.api('schedule'));
      if (!gone) {
        edit(schedule, name, notice);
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
      $(el, 'button').onclick = () => open(notice, name);
    }
  };

  /** Shows one plan (`name`, else the active one) and the ways to the others. */
  const edit = (schedule: Schedule, name = schedule.active, notice = '') => {
    const { rooms, plans, active, unsent } = schedule;
    const plan = plans.find((p) => p.name === name);
    if (!plan) {
      return edit(schedule, active, notice); // deleted on another device
    }
    const { versions } = plan;
    const isActive = name === active;
    const from = inherited(plans, name, rooms);
    const differing = drift(resolved(plans, active, rooms), rooms);
    const current: Draft = {
      text: versions[0].text,
      base: resolved(plans, name, rooms),
      at: versions[0].at,
    };
    const kept = sessionStorage.getItem(draftKey(name));
    let draft: Draft | null = kept && JSON.parse(kept);
    if (draft && tidy(draft.text) === current.text) {
      draft = null; // was saved, though sending it to tado failed
      sessionStorage.removeItem(draftKey(name));
    }
    let shown = draft ?? current;

    el.innerHTML = html`<div class="heat">
      <div class="heat-plans" role="group" aria-label="Heizpläne">
        ${asTree(plans).map((p) =>
          raw(
            html`<button class="ui-chip" data-plan="${p.name}" aria-pressed="${p === plan}">
              ${planLabel(p)}${p.name === active ? ' (aktiv)' : ''}
            </button>`,
          ),
        )}
        <button class="ui-chip" data-do="copy">＋ Neuer Plan</button>
        <button class="ui-chip" data-do="child">＋ Unterplan von ${name}</button>
      </div>
      ${differing.length
        ? raw(
            html`<div class="heat-drift" role="status">
              <span>
                ${unsent
                  ? `Beim letzten Senden kam nicht alles bei tado an: ${active} und tado unterscheiden sich.`
                  : `In tado wurde etwas geändert, das nicht im Plan ${active} steht.`}
              </span>
              <button class="ui-btn" data-do="drift">Ansehen …</button>
            </div>`,
          )
        : ''}
      <div class="heat-bar">
        <select class="ui-input" aria-label="Versionen"></select>
        <button class="ui-btn ui-btn--primary" data-do="save">Speichern …</button>
      </div>
      <p class="heat-notice ui-dim" role="status"></p>
      ${from
        ? raw(
            html`<p class="heat-hint ui-dim">
              Baut auf ${plan.parent} auf: Hier steht nur, was anders ist, auch einzelne Tage. Der
              Rest kommt von dort, auch wenn er sich später ändert.
            </p>`,
          )
        : ''}
      <div class="heat-editor">
        <pre aria-hidden="true"></pre>
        <textarea
          aria-label="Heizplan ${name}"
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          autocorrect="off"
        ></textarea>
      </div>
      <div class="heat-problems" aria-live="polite"></div>
      ${from
        ? raw(
            html`<details class="heat-result">
              <summary>Ergibt zusammen mit ${plan.parent}</summary>
              <pre></pre>
            </details>`,
          )
        : ''}
      <div class="heat-actions">
        ${isActive
          ? ''
          : raw('<button class="ui-btn" data-do="activate">Diesen Plan aktivieren …</button>')}
        <button class="ui-btn" data-do="rename">Umbenennen</button>
        ${isActive ? '' : raw('<button class="ui-btn" data-do="remove">Löschen</button>')}
      </div>
      <dialog class="ui-dialog heat-dialog"></dialog>
    </div>`;
    const area = $<HTMLTextAreaElement>(el, 'textarea');
    const select = $<HTMLSelectElement>(el, 'select');
    const button = $<HTMLButtonElement>(el, '[data-do="save"]');
    const problemList = $(el, '.heat-problems');
    const dialog = $<HTMLDialogElement>(el, 'dialog');
    const names = rooms.map((r) => r.name);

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
      const { tokens } = parse(area.value, from?.names);
      $(el, 'pre').innerHTML = pieces(area.value, tokens)
        .map(({ text, kinds }) => html`<span class="${kinds}">${text}</span>`)
        .join('');
      problems = check(area.value, names, from?.names);
      problemList.innerHTML = problems
        .map((p, i) => html`<button data-problem="${i}">${p.message}</button>`)
        .join('');
      button.disabled = problems.length > 0 || area.value === current.text;
      if (from && !problems.length) {
        const week = planned(area.value, from.rooms, undefined, from.names);
        $(el, '.heat-result pre').textContent = generate(week);
      }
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
        sessionStorage.removeItem(draftKey(name));
        renderVersions();
      } else {
        sessionStorage.setItem(draftKey(name), JSON.stringify(draft));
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

    // ── changing the plans ─────────────────────────────────────────────────────────────────────

    /** Sends a change and shows the result, or what tado and the plans look like after a failure. */
    const act = async (path: string, body: object, next: string, done: string) => {
      try {
        const answered = await answer<Plans>(post(path, { rev: schedule.rev, ...body }));
        if (!gone) {
          edit({ ...schedule, ...answered }, next, done);
        }
        return true;
      } catch (error) {
        if (!gone) {
          await open((error as Error).message, name);
        }
        return false;
      }
    };
    /** Fills the dialog; `onButton` gets the data attributes of the button that was tapped. */
    const ask = (content: string, onButton: (data: DOMStringMap) => void) => {
      dialog.innerHTML = content;
      dialog.onclick = (event) => {
        const data = (event.target as Element).closest<HTMLElement>('button')?.dataset;
        if (data?.do === 'close') {
          dialog.close();
        } else if (data) {
          onButton(data);
        }
      };
      if (!dialog.open) {
        dialog.showModal();
      }
    };
    const footer = (label: string, disabled = false) =>
      raw(
        html`<footer>
          <button class="ui-btn" data-do="close">Abbrechen</button>
          <button class="ui-btn ui-btn--primary" data-do="ok" ${disabled ? 'disabled' : ''}>
            ${label}
          </button>
        </footer>`,
      );
    /** Against a second tap while the first is on its way. */
    const busy = () => {
      const ok = $<HTMLButtonElement>(dialog, '[data-do="ok"]');
      ok.disabled = true;
      ok.textContent = 'Sende …';
    };

    const askActivate = () => {
      if (draft) {
        return say('Erst die Änderungen an diesem Plan speichern.');
      }
      if (differing.length) {
        return askDrift();
      }
      const list = changes(current.base, rooms);
      ask(
        html`<h2>${name} aktivieren?</h2>
          ${list.length
            ? raw(
                html`<p>Das ändert sich in tado:</p>
                  ${diffList(list, [active, name])}`,
              )
            : raw('<p>Die Heizzeiten in tado bleiben gleich.</p>')}
          ${footer('Aktivieren')}`,
        () => {
          busy();
          act('activate', { plan: name, base: rooms }, name, `✓ ${name} ist jetzt aktiv.`);
        },
      );
    };

    /** What tado has but the active plan doesn't: into which plans, or away with it? */
    const askDrift = () => {
      const groups = grouped(differing);
      // undefined = not decided, it stays in tado and will be asked again
      const choices: (string[] | undefined)[] = groups.map(() => (unsent ? [] : undefined));
      const render = () => {
        const chip = (i: number, to: string, label: string, pressed: boolean) =>
          raw(
            html`<button class="ui-chip" data-i="${i}" data-to="${to}" aria-pressed="${pressed}">
              ${label}
            </button>`,
          );
        /** What a choice does to the plans, also to those that build on a chosen one. */
        const effects = groups.map((group, i) => {
          const chosen = choices[i];
          if (!chosen) {
            return { back: false, others: [] };
          }
          const decided = group.days.map((day) => ({ change: { ...group, day }, plans: chosen }));
          const next = takeOver(plans, rooms, decided);
          const now = resolved(next, active, rooms);
          const others = asTree(plans).flatMap(({ name: to }) => {
            const list = changes(resolved(next, to, rooms), resolved(plans, to, rooms));
            if (to === active || (!list.length && !chosen.includes(to))) {
              return [];
            }
            return raw(
              list.length
                ? html`<p>Im Plan ${to}:</p>
                    ${diffList(list)}`
                : html`<p>Im Plan ${to} steht es schon so.</p>`,
            );
          });
          const back = changes(now, rooms).some(
            (c) => c.room.id === group.room.id && group.days.includes(c.day),
          );
          return { back, others };
        });
        const back = effects.some((e) => e.back);
        ask(
          html`<h2>${unsent ? `Noch nicht wie ${active}` : 'Änderungen in tado'}</h2>
            <p>
              ${unsent
                ? 'Diese Tage kamen beim letzten Senden nicht an, oder jemand hat sie in tado geändert.'
                : 'Wähle je Änderung die Pläne, in die sie gehört.'}
              In tado bleibt, was dort steht, nur wenn der aktive Plan (${active}) dabei ist oder es
              erbt. Ohne Auswahl wird später wieder gefragt.
            </p>
            <ul>
              ${groups.map((group, i) => {
                const chosen = choices[i];
                return raw(
                  html`<li class="heat-change">
                    <b>${group.room.name} ${daysText(group.days)}</b>
                    ${diff(group.before, group.after, [active, 'tado'])}
                    <span class="heat-choice" role="group" aria-label="Übernehmen in">
                      ${chip(
                        i,
                        '',
                        unsent ? 'Plan nochmal senden' : 'Verwerfen',
                        chosen?.length === 0,
                      )}
                      ${asTree(plans).map((p) =>
                        chip(i, p.name, `→ ${p.name}`, chosen?.includes(p.name) ?? false),
                      )}
                    </span>
                    ${effects[i].others}
                    ${effects[i].back
                      ? raw(html`<p class="ui-dim">tado geht zurück auf ${active}.</p>`)
                      : ''}
                  </li>`,
                );
              })}
            </ul>
            ${footer(back ? 'Übernehmen und senden' : 'Übernehmen', !choices.some(Boolean))}`,
          (data) => {
            if (data.do === 'ok') {
              const decisions = groups.flatMap(({ room, days }, i): Decision[] => {
                const chosen = choices[i];
                return chosen ? [{ room: room.id, days, plans: chosen }] : [];
              });
              busy();
              act('resolve', { base: rooms, decisions }, name, '✓ Übernommen.');
              return;
            }
            const i = Number(data.i);
            const to = data.to ?? '';
            const chosen = choices[i];
            if (!to) {
              choices[i] = chosen?.length === 0 ? undefined : [];
            } else if (chosen?.includes(to)) {
              const rest = chosen.filter((p) => p !== to);
              choices[i] = rest.length ? rest : undefined; // discarding needs its own tap
            } else {
              choices[i] = [...(chosen ?? []), to];
            }
            const { scrollTop } = dialog;
            render();
            dialog.scrollTop = scrollTop;
            dialog
              .querySelector<HTMLElement>(`[data-i="${i}"][data-to="${CSS.escape(to)}"]`)
              ?.focus();
          },
        );
      };
      render();
    };

    const askName = (question: string, suggestion: string) => prompt(question, suggestion)?.trim();
    const actions: Record<string, () => unknown> = {
      save: () => review(),
      drift: askDrift,
      activate: askActivate,
      copy: () => {
        const wanted = askName(`Name für die Kopie von ${name} (z. B. Urlaub, Ferien):`, '');
        if (wanted) {
          act('copy', { plan: name, name: wanted }, wanted, `✓ Angelegt als Kopie von ${name}.`);
        }
      },
      child: () => {
        const wanted = askName(`Name für den Unterplan von ${name} (z. B. Oma, Dienstreise):`, '');
        if (wanted) {
          const body = { plan: name, name: wanted, child: true };
          act('copy', body, wanted, `✓ Angelegt, noch ohne Unterschied zu ${name}.`);
        }
      },
      rename: async () => {
        const wanted = askName('Neuer Name:', name);
        if (!wanted || wanted === name) {
          return;
        }
        const unsaved = sessionStorage.getItem(draftKey(name));
        if (unsaved) {
          sessionStorage.setItem(draftKey(wanted), unsaved);
        }
        const done = await act('rename', { plan: name, name: wanted }, wanted, '✓ Umbenannt.');
        sessionStorage.removeItem(draftKey(done ? name : wanted));
      },
      remove: () => {
        const children = heirs(plans, name).map((p) => p.name);
        if (children.length) {
          return say(`Darauf bauen noch Pläne auf: ${children.join(', ')}`);
        }
        if (confirm(`Plan ${name} mit allen Versionen löschen?`)) {
          sessionStorage.removeItem(draftKey(name));
          act('remove', { plan: name }, active, `✓ ${name} gelöscht.`);
        }
      },
    };
    $(el, '.heat').onclick = (event) => {
      const { plan: other, do: action } =
        (event.target as Element).closest<HTMLElement>('button')?.dataset ?? {};
      if (other && other !== name) {
        edit(schedule, other);
      } else if (action && !dialog.contains(event.target as Node)) {
        actions[action]?.();
      }
    };

    // ── preview and save ───────────────────────────────────────────────────────────────────────

    const review = async (warning = '') => {
      const mine = shown;
      button.disabled = true;
      say('Vergleiche mit tado und den anderen Geräten …');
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
      const [unknown] = check(
        area.value,
        fresh.rooms.map((r) => r.name),
        fresh.plans.some((p) => p.name === name)
          ? inherited(fresh.plans, name, fresh.rooms)?.names
          : undefined,
      );
      if (unknown) {
        return say(unknown.message); // a room was renamed or removed in tado meanwhile
      }
      preview(fresh, warning);
    };

    const preview = (fresh: Schedule, warning: string, prefer?: 'mine' | 'saved') => {
      const now = fresh.plans.find((p) => p.name === name);
      if (!now) {
        return say(`Den Plan ${name} gibt es nicht mehr, er wurde woanders gelöscht.`);
      }
      const [latest] = now.versions;
      const planNow = resolved(fresh.plans, name, fresh.rooms);
      const overwritten = now.versions.some((v) => v.at > shown.at);
      // ponytail: a child plan is taken whole from one side, its gaps can't be merged by day
      const isChild = now.parent !== undefined;
      const { text, conflicts } = isChild
        ? { text: prefer === 'saved' ? latest.text : area.value, conflicts: [] }
        : rebase(area.value, shown.base, planNow, prefer);
      const undecided = (conflicts.length > 0 || (isChild && overwritten)) && !prefer;
      const next = withText(fresh.plans, name, text, 'eltern');
      const others = heirs(next, name).map((p) => p.name);
      const sends = fresh.active === name || others.includes(fresh.active);
      const own = changes(resolved(next, name, fresh.rooms), planNow);
      const toSend = sends
        ? edits(
            resolved(next, fresh.active, fresh.rooms),
            resolved(fresh.plans, fresh.active, fresh.rooms),
            fresh.rooms,
          )
        : [];
      const list = fresh.active === name ? toSend : own;
      const choice = (value: string, label: string) =>
        raw(
          html`<button class="ui-chip" data-prefer="${value}" aria-pressed="${prefer === value}">
            ${label}
          </button>`,
        );
      ask(
        html`<h2>${name} ${toSend.length ? 'speichern und an tado senden' : 'speichern'}?</h2>
          <p class="heat-error" role="alert">${warning}</p>
          ${overwritten && isChild
            ? raw(
                html`<p>Der Plan wurde inzwischen woanders geändert. Welcher Text soll gelten?</p>
                  <p class="heat-choice">
                    ${choice('mine', 'Meinen nehmen')} ${choice('saved', 'Den anderen nehmen')}
                  </p>`,
              )
            : ''}
          ${overwritten && !isChild
            ? raw(
                html`<p>
                  Der Plan wurde inzwischen woanders geändert. Andere Zeiten von dort bleiben, Namen
                  und Kommentare werden durch deine ersetzt. Der andere Text bleibt unter den
                  Versionen.
                </p>`,
              )
            : ''}
          ${conflicts.length
            ? raw(
                html`<p>Diese Tage wurden inzwischen auch woanders geändert:</p>
                  <ul>
                    ${conflicts.map((c) =>
                      raw(
                        html`<li>
                          <b>${c.room} ${daysText([c.day])}</b>
                          ${diff(c.saved, c.mine, ['dort', 'meine'])}
                        </li>`,
                      ),
                    )}
                  </ul>
                  <p class="heat-choice">
                    ${choice('mine', 'Meine nehmen')} ${choice('saved', 'Die anderen nehmen')}
                  </p>`,
              )
            : ''}
          ${undecided
            ? ''
            : list.length
              ? diffList(list, [fresh.active === name ? 'tado' : 'bisher', 'neu'])
              : raw('<p>Die Heizzeiten bleiben gleich, nur der Text wird gespeichert.</p>')}
          ${others.length && own.length && !undecided
            ? raw(
                html`<p>Gilt auch für ${others.join(', ')}, soweit dort nichts anderes steht.</p>`,
              )
            : ''}
          ${sends && fresh.active !== name && !undecided
            ? raw(
                toSend.length
                  ? html`<p>Aktiv ist ${fresh.active}. Das ändert sich dadurch in tado:</p>
                      ${diffList(toSend, ['tado', 'neu'])}`
                  : html`<p class="ui-dim">
                      Aktiv ist ${fresh.active}. In tado ändert sich dadurch nichts.
                    </p>`,
              )
            : ''}
          ${sends ? '' : raw(html`<p class="ui-dim">In tado bleibt ${fresh.active} aktiv.</p>`)}
          ${footer(toSend.length ? 'Senden' : 'Speichern', undecided)}`,
        async (data) => {
          if (data.prefer) {
            preview(fresh, warning, data.prefer as 'mine' | 'saved');
          } else if (data.do === 'ok') {
            busy();
            await save(fresh, text, toSend.length > 0);
          }
        },
      );
    };

    const save = async (fresh: Schedule, text: string, sends: boolean) => {
      const { rev, rooms: base } = fresh;
      try {
        const saved = await answer<Plans>(post('save', { plan: name, text, base, rev }));
        sessionStorage.removeItem(draftKey(name));
        if (!gone) {
          const done = sends ? '✓ Gespeichert, tado hat den Plan übernommen.' : '✓ Gespeichert.';
          edit({ ...fresh, ...saved }, name, done);
        }
      } catch (error) {
        if (gone) {
          return;
        }
        const { message } = error as Error;
        if (statusOf(error) === 409) {
          dialog.close();
          return review(message);
        }
        // maybe saved but not (all) sent: show what's there now
        await open(message, name);
      }
    };

    show(shown);
    say(notice || (draft ? 'Deine ungespeicherten Änderungen von vorhin.' : ''));
  };

  open();
  return () => {
    gone = true;
    clearTimeout(timer);
  };
};
