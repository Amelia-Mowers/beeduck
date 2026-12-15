// The translation table drawn for translating: the dialogue's words beside one
// language at a time, with what is missing and what has gone stale (shared/translation.ts).
import { h, iconButton, put, toast } from './ui.ts';
import { addLocale, change, counts, dropGone, gather, readTable, setText, settle, SPEAKER, stateOf, writeTable, type State, type Table } from '../../shared/translation.ts';
import type { Talk } from '../../shared/talk.ts';

export type TranslationHost = {
  path: string;
  /** The table's own text, as it is now. */
  text(): string;
  write(edits: { from: number; to: number; insert: string }[]): void;
  /** Every dialogue file of the project. */
  dialogues(): { path: string; talk: Talk }[];
  open(path: string, key: string): void;
  readOnly: boolean;
};

const SHOWN: [State | 'all', string][] = [['all', 'All'], ['missing', 'Missing'], ['stale', 'Stale'], ['gone', 'Gone']];

export function mountTranslation(parent: HTMLElement, host: TranslationHost): { destroy(): void; refresh(): void } {
  const root = h('div', { class: 'view translation', tabindex: '-1' });
  parent.append(root);
  let locale = '';
  let shown: State | 'all' = 'all';
  let adding = false;

  const save = (table: Table): void => { host.write(change(host.text(), writeTable(table))); draw(); };

  function bringIn(table: Table): void {
    const found = gather(table, host.dialogues());
    const said = [found.added && `${found.added} new`, found.changed && `${found.changed} changed`, found.gone && `${found.gone} gone`, found.back && `${found.back} back`].filter(Boolean).join(', ');
    save(found.table);
    toast(said ? `Lines brought in: ${said}.` : 'The table already has every line as it is written.');
  }

  function draw(): void {
    // What is being typed is not thrown away by someone else's change: the table is drawn again after.
    if (root.contains(document.activeElement) && document.activeElement?.matches('textarea, input')) return;
    const table = readTable(host.text());
    if (!table.locales.includes(locale)) locale = table.locales[0] ?? '';
    const found = counts(table, locale);
    const all = table.entries.length - found.gone;
    const scroll = root.querySelector('.view-scroll')?.scrollTop ?? 0;

    const pick = h('select', { 'aria-label': 'Language' }, ...table.locales.map((name) => h('option', { value: name, selected: name === locale ? '' : undefined }, name)));
    pick.addEventListener('change', () => { locale = pick.value; draw(); });
    const name = h('input', { class: 'translation-new', placeholder: 'fr', 'aria-label': 'New language', size: '6', spellcheck: 'false' });
    const add = (): void => {
      const next = addLocale(table, name.value.trim());
      if (typeof next === 'string') return void toast(next, { error: true });
      locale = name.value.trim();
      adding = false;
      name.blur();
      save(next);
    };
    name.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } else if (event.key === 'Escape') { event.stopPropagation(); adding = false; name.blur(); draw(); } });

    const rows = table.entries.filter((entry) => shown === 'all' ? true : stateOf(entry, locale) === shown);
    put(root,
      ...table.problems.map((problem) => h('p', { class: 'board-problem', role: 'alert' }, problem)),
      h('div', { class: 'translation-bar' },
        table.locales.length > 0 && h('label', {}, `${table.source || '?'} → `, pick),
        !host.readOnly && (adding ? h('span', { class: 'translation-add' }, name, h('button', { type: 'button', class: 'tool', onclick: add }, 'Add'))
          : h('button', { type: 'button', class: 'tool', onclick: () => { adding = true; draw(); (root.querySelector('.translation-new') as HTMLElement | null)?.focus(); } }, 'Add a language')),
        locale !== '' && h('span', { class: 'note', role: 'status' }, `${found.done} of ${all} translated${found.stale ? `, ${found.stale} stale` : ''}`),
        h('span', { class: 'spacer' }),
        locale !== '' && h('div', { class: 'seg', role: 'group', 'aria-label': 'Show' }, ...SHOWN.map(([state, label]) =>
          h('button', { type: 'button', 'aria-pressed': String(shown === state), onclick: () => { shown = state; draw(); } }, state === 'all' ? label : `${label} ${found[state]}`))),
        !host.readOnly && h('button', { type: 'button', class: 'tool', title: 'Add the lines and choices of every dialogue file that are not in the table, and mark the translations of those whose words have changed', onclick: () => bringIn(table) }, 'Bring in lines'),
        !host.readOnly && found.gone > 0 && shown === 'gone' && h('button', { type: 'button', class: 'tool', title: 'Take out the rows of lines that are no longer in any dialogue file, with their translations', onclick: () => save(dropGone(table)) }, 'Remove gone')),
      table.entries.length === 0 ? h('div', { class: 'board-empty' }, h('h2', {}, 'No lines yet'), h('p', {}, host.readOnly ? 'Nobody has brought the dialogue\'s lines into this table yet.' : 'Bring in lines, above, fills the table from every dialogue file of the project. Then add the language to translate into.'))
        : h('div', { class: 'view-scroll' }, h('table', { class: 'md-table view-table translation-table' },
          h('thead', {}, h('tr', {}, h('th', {}, `${table.source}: as written`), locale !== '' && h('th', {}, locale), h('th', { class: 'view-go' }))),
          h('tbody', {}, ...rows.map((entry) => {
            const state = stateOf(entry, locale);
            const mine = entry.texts.get(locale) ?? '';
            const box = h('textarea', { class: 'translation-cell', rows: '1', 'aria-label': `${locale} for ${entry.key}`, readonly: host.readOnly || entry.gone ? '' : undefined, spellcheck: 'true', lang: locale.replace('_', '-') }, mine);
            const fit = (): void => { box.style.height = 'auto'; box.style.height = `${box.scrollHeight}px`; };
            box.addEventListener('input', fit);
            requestAnimationFrame(fit);
            box.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); box.blur(); } else if (event.key === 'Escape') { event.stopPropagation(); box.value = mine; box.blur(); } });
            box.addEventListener('blur', () => { if (box.value !== mine) save(setText(readTable(host.text()), entry.key, locale, box.value)); else draw(); });
            return h('tr', { class: `translation-${state}`, 'data-key': entry.key },
              h('td', { class: 'view-cell fixed' }, entry.key.startsWith(SPEAKER) ? h('span', { class: 'note' }, 'A name: ') : entry.speaker && h('b', {}, `${entry.speaker}: `), entry.texts.get(table.source) ?? ''),
              locale !== '' && h('td', { class: 'view-cell' }, box,
                state === 'stale' && h('div', { class: 'translation-flag' }, 'The words have changed since this was written. ', !host.readOnly && h('button', { type: 'button', class: 'tool', onclick: () => save(settle(readTable(host.text()), entry.key, locale)) }, 'Still right')),
                state === 'gone' && h('div', { class: 'translation-flag' }, 'This line is no longer in any dialogue file.')),
              h('td', { class: 'view-go' }, !entry.gone && entry.file && iconButton('chevron', `Open the line in ${entry.file}`, () => host.open(entry.file, entry.key))));
          })))),
      table.entries.length > 0 && rows.length === 0 && h('p', { class: 'note view-note' }, 'Nothing here.'));
    const again = root.querySelector('.view-scroll');
    if (again) again.scrollTop = scroll;
  }
  draw();
  return { destroy() { root.remove(); }, refresh: draw };
}
