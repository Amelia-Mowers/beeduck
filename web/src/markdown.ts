// Markdown in the editor. One text, two ways of showing it: as written, or
// "visual", where the markup is drawn as what it means everywhere but where
// the cursor is. Switching changes only what is drawn, so two people can work
// in one document each in their own way.
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, ensureSyntaxTree, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { autocompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { EditorSelection, EditorState, Facet, Prec, StateEffect, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import type { SyntaxNode } from '@lezer/common';
import { candidates, expressionsIn, frontmatter, linkProblems, linksIn, namesFor, placesIn, query, resolve, show, tagsIn, twoHomes, wikiName, fencesIn, type Project } from '../../shared/md.ts';
import type { Data, Value } from '../../shared/talk-expr.ts';
import type { Problem } from './checks.ts';
import { BEEDUCK, answerTable, embed, projectLink, render, valueSpan, type Page } from './md-render.ts';
import { h } from './ui.ts';

export type Host = {
  path: string;
  project: Project;
  /** Go to a file of the project, and a place in it. */
  open(path: string, anchor: string): void;
  /** Look for words, or a #tag, across the project. */
  search?(words: string): void;
};

const hostFacet = Facet.define<Host, Host | null>({ combine: (values) => values[0] ?? null });

/** Show the document with or without its markup. */
export const setVisual = StateEffect.define<boolean>();
/** Something else in the project changed: values, links, embeds and queries may read differently now. */
export const projectChanged = StateEffect.define<null>();
const focusChanged = StateEffect.define<boolean>();

type Mode = { visual: boolean; focused: boolean; version: number };
const mode = StateField.define<Mode>({
  create: () => ({ visual: true, focused: false, version: 0 }),
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setVisual)) next = { ...next, visual: effect.value };
      else if (effect.is(focusChanged)) next = { ...next, focused: effect.value };
      else if (effect.is(projectChanged)) next = { ...next, version: next.version + 1 };
    }
    return tr.docChanged && next === value ? { ...next, version: next.version + 1 } : next;
  },
});

const page = (state: EditorState, view: EditorView | null = null): Page => {
  const host = state.facet(hostFacet)!;
  return { path: host.path, project: host.project, open: (path, anchor) => { void view; host.open(path, anchor); } };
};

// ---- what stands in for markup -----------------------------------------------

/** Put the cursor at a place in the text a widget stands for, which shows it as written. */
function editAt(view: EditorView, dom: HTMLElement, offset: number): void {
  const start = view.posAtDOM(dom);
  view.dispatch({ selection: { anchor: Math.min(view.state.doc.length, start + offset) }, scrollIntoView: false });
  view.focus();
}

class Bullet extends WidgetType {
  eq(): boolean { return true; }
  toDOM(): HTMLElement { return h('span', { class: 'md-bullet', 'aria-hidden': 'true' }, '•'); }
}

class Rule extends WidgetType {
  eq(): boolean { return true; }
  toDOM(): HTMLElement { return h('span', { class: 'md-rule' }); }
}

class Checkbox extends WidgetType {
  readonly done: boolean;
  constructor(done: boolean) { super(); this.done = done; }
  eq(other: Checkbox): boolean { return other.done === this.done; }
  toDOM(view: EditorView): HTMLElement {
    const box = h('input', { type: 'checkbox', class: 'md-check', checked: this.done, 'aria-label': this.done ? 'Done' : 'Not done' });
    box.addEventListener('mousedown', (event) => event.preventDefault());
    box.addEventListener('click', (event) => {
      event.preventDefault();
      if (view.state.readOnly) return;
      const at = view.posAtDOM(box);
      if (/^\[[ xX]\]$/.test(view.state.sliceDoc(at, at + 3))) view.dispatch({ changes: { from: at + 1, to: at + 2, insert: this.done ? ' ' : 'x' } });
    });
    return box;
  }
  ignoreEvent(): boolean { return true; }
}

class Picture extends WidgetType {
  readonly src: string;
  readonly alt: string;
  constructor(src: string, alt: string) { super(); this.src = src; this.alt = alt; }
  eq(other: Picture): boolean { return other.src === this.src && other.alt === this.alt; }
  toDOM(): HTMLElement { return h('img', { class: 'md-image', src: this.src, alt: this.alt, title: this.alt, loading: 'lazy' }); }
}

class Label extends WidgetType {
  readonly text: string;
  readonly cls: string;
  constructor(text: string, cls: string) { super(); this.text = text; this.cls = cls; }
  eq(other: Label): boolean { return other.text === this.text && other.cls === this.cls; }
  toDOM(): HTMLElement { return h('span', { class: this.cls }, this.text); }
}

class WikiLink extends WidgetType {
  readonly target: string;
  readonly anchor: string;
  readonly words: string;
  readonly version: number;
  constructor(target: string, anchor: string, words: string, version: number) { super(); this.target = target; this.anchor = anchor; this.words = words; this.version = version; }
  eq(other: WikiLink): boolean { return other.target === this.target && other.anchor === this.anchor && other.words === this.words && other.version === this.version; }
  toDOM(view: EditorView): HTMLElement { return projectLink(page(view.state, view), this.target, this.anchor, this.words, true); }
  ignoreEvent(): boolean { return true; }
}

class Shown extends WidgetType {
  readonly code: string;
  readonly text: string;
  readonly ok: boolean;
  constructor(code: string, text: string, ok: boolean) { super(); this.code = code; this.text = text; this.ok = ok; }
  eq(other: Shown): boolean { return other.code === this.code && other.text === this.text && other.ok === this.ok; }
  toDOM(): HTMLElement { return this.ok ? h('span', { class: 'md-value', title: `{{${this.code}}}` }, this.text) : h('span', { class: 'md-value md-value-bad', title: this.text }, `{{${this.code}}}`); }
}

/** A block drawn in place of its text, with a way back to the text. */
abstract class Block extends WidgetType {
  abstract draw(view: EditorView): HTMLElement;
  abstract readonly what: string;
  toDOM(view: EditorView): HTMLElement {
    const box = h('div', { class: 'md-block' });
    const edit = h('button', { type: 'button', class: 'md-edit', title: `Show ${this.what} as written`, 'aria-label': `Show ${this.what} as written` }, '✎');
    edit.addEventListener('mousedown', (event) => { event.preventDefault(); editAt(view, box, this.editOffset); });
    box.append(this.draw(view), edit);
    return box;
  }
  get editOffset(): number { return 0; }
  ignoreEvent(): boolean { return true; }
}

class Embedded extends Block {
  readonly what = 'this embed';
  readonly target: string;
  readonly anchor: string;
  readonly args: Record<string, string>;
  readonly version: number;
  constructor(target: string, anchor: string, args: Record<string, string>, version: number) { super(); this.target = target; this.anchor = anchor; this.args = args; this.version = version; }
  eq(other: Embedded): boolean { return other.target === this.target && other.anchor === this.anchor && other.version === this.version && JSON.stringify(other.args) === JSON.stringify(this.args); }
  draw(view: EditorView): HTMLElement { return embed(page(view.state, view), this.target, this.anchor, this.args); }
}

class Asked extends Block {
  readonly what = 'this query';
  readonly code: string;
  readonly version: number;
  constructor(code: string, version: number) { super(); this.code = code; this.version = version; }
  eq(other: Asked): boolean { return other.code === this.code && other.version === this.version; }
  draw(view: EditorView): HTMLElement { const host = page(view.state, view); return answerTable(query(this.code, host.path, view.state.doc.toString(), host.project), host); }
  get editOffset(): number { return 4; }
}

/** Where each cell of a Markdown table is written: per line, the stretch between the bars, trimmed. */
export function cellsOf(source: string): { from: number; to: number; rawFrom: number; rawTo: number }[][] {
  const rows: { from: number; to: number; rawFrom: number; rawTo: number }[][] = [];
  let at = 0;
  for (const text of source.split('\n')) {
    const cells: { from: number; to: number; rawFrom: number; rawTo: number }[] = [];
    let start = /^\s*\|/.test(text) ? text.indexOf('|') + 1 : 0;
    for (let i = start; i <= text.length; i++) {
      if (i < text.length && (text[i] !== '|' || text[i - 1] === '\\')) continue;
      if (i === text.length && text.slice(start).trim() === '' && cells.length) break;
      const raw = text.slice(start, i);
      const lead = raw.length - raw.trimStart().length;
      cells.push({ from: at + start + lead, to: at + start + lead + raw.trim().length, rawFrom: at + start, rawTo: at + i });
      start = i + 1;
    }
    rows.push(cells);
    at += text.length + 1;
  }
  return rows;
}

class Table extends Block {
  readonly what = 'this table';
  readonly source: string;
  readonly version: number;
  constructor(source: string, version: number) { super(); this.source = source; this.version = version; }
  eq(other: Table): boolean { return other.source === this.source && other.version === this.version; }
  draw(view: EditorView): HTMLElement {
    const source = this.source;
    const drawn = render(source, page(view.state, view), view.state.doc.toString());
    const written = cellsOf(source);
    const lineOf = (row: number): number => (row === 0 ? 0 : row + 1); // the line of dashes under the header is not a row
    const start = (from: HTMLElement): number => view.posAtDOM(from.closest('.md-block') as HTMLElement);
    /** Open one cell for typing in, after the table has been drawn again. */
    const reopen = (at: number, row: number, column: number): void => {
      requestAnimationFrame(() => {
        const block = [...view.dom.querySelectorAll<HTMLElement>('.md-block')].find((candidate) => candidate.querySelector(':scope > .md-page > .md-table') && view.posAtDOM(candidate) === at);
        (block?.querySelectorAll('tr')[row]?.children[column] as HTMLElement | undefined)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      });
    };
    const rows = [...drawn.querySelectorAll('tr')];
    rows.forEach((row, r) => {
      [...row.children].forEach((cell, c) => {
        const place = written[lineOf(r)]?.[c];
        if (!place) return;
        cell.addEventListener('mousedown', (event) => {
          if ((event.target as HTMLElement).closest('a, input')) return;
          event.preventDefault();
          if (view.state.readOnly) return;
          // The cell becomes a box holding what is written there; leaving it writes the change into the text.
          const box = cell as HTMLElement;
          const input = h('input', { class: 'md-cell-input', value: source.slice(place.from, place.to), 'aria-label': 'Cell', spellcheck: 'false' });
          const at = start(box);
          let done = false;
          const finish = (keep: boolean, then?: [number, number]): void => {
            if (done) return;
            done = true;
            const value = input.value.trim().replace(/\n/g, ' ').replace(/(?<!\\)\|/g, '\\|');
            // A cell that was empty is written with a space either side, as the others are.
            if (keep && value !== source.slice(place.from, place.to)) view.dispatch({ changes: place.from === place.to ? { from: at + place.rawFrom, to: at + place.rawTo, insert: ` ${value} ` } : { from: at + place.from, to: at + place.to, insert: value }, userEvent: 'input' });
            else if (!then) { box.replaceChildren(...kept); return; }
            if (then) reopen(at, then[0], then[1]);
          };
          const kept = [...box.childNodes];
          box.replaceChildren(input);
          input.addEventListener('blur', () => finish(true));
          input.addEventListener('keydown', (key) => {
            if (key.key === 'Escape') { key.preventDefault(); finish(false); view.focus(); }
            else if (key.key === 'Enter') { key.preventDefault(); finish(true, r + 1 < rows.length ? [r + 1, c] : undefined); }
            else if (key.key === 'Tab') {
              const next = key.shiftKey ? (c > 0 ? [r, c - 1] : r > 0 ? [r - 1, row.children.length - 1] : null) : c + 1 < row.children.length ? [r, c + 1] : r + 1 < rows.length ? [r + 1, 0] : null;
              if (!next) return;
              key.preventDefault();
              finish(true, next as [number, number]);
            }
          });
          input.focus();
          input.select();
        });
      });
    });
    if (!view.state.readOnly) {
      const lines = source.split('\n');
      const columns = written[0]?.length ?? 0;
      const add = (label: string, title: string, run: (at: number) => void): HTMLElement => {
        const button = h('button', { type: 'button', class: 'md-table-add', title }, label);
        button.addEventListener('mousedown', (event) => { event.preventDefault(); run(start(button)); });
        return button;
      };
      drawn.append(h('div', { class: 'md-table-tools' },
        add('+ Row', 'Add a row at the bottom', (at) => {
          view.dispatch({ changes: { from: at + source.length, insert: `\n|${'  |'.repeat(columns)}` }, userEvent: 'input' });
          reopen(at, rows.length, 0);
        }),
        add('+ Column', 'Add a column at the right', (at) => {
          let offset = 0;
          view.dispatch({ changes: lines.map((text, i) => { const end = offset + text.trimEnd().length; offset += text.length + 1; const closed = text.trimEnd().endsWith('|'); return { from: at + end, insert: `${closed ? '' : ' |'} ${i === 0 ? 'New' : i === 1 ? '---' : ''} |` }; }), userEvent: 'input' });
          reopen(at, 0, columns);
        })));
    }
    return drawn;
  }
}

class Properties extends Block {
  readonly what = 'the properties';
  readonly source: string;
  readonly version: number;
  constructor(source: string, version: number) { super(); this.source = source; this.version = version; }
  eq(other: Properties): boolean { return other.source === this.source && other.version === this.version; }
  get editOffset(): number { return 4; }
  draw(view: EditorView): HTMLElement {
    const host = page(view.state, view);
    const front = frontmatter(this.source.endsWith('\n') ? this.source : `${this.source}\n`);
    const box = h('div', { class: 'md-props' });
    for (const property of front.properties) {
      const value = property.link !== null ? projectLink(host, property.link, '', '', true)
        : property.list ? h('span', {}, ...property.list.map((entry) => h('span', { class: 'md-chip' }, entry)))
        : h('span', { class: `md-prop-${typeof property.value === 'object' ? 'number' : typeof property.value}` }, property.raw);
      const row = h('div', { class: 'md-prop' }, h('span', { class: 'md-prop-name' }, property.name), value);
      row.addEventListener('mousedown', (event) => { if ((event.target as HTMLElement).closest('a')) return; event.preventDefault(); editAt(view, box.closest('.md-block') as HTMLElement, property.to); });
      box.append(row);
    }
    if (!front.properties.length) box.append(h('div', { class: 'md-prop md-empty' }, 'No properties'));
    return box;
  }
}

// ---- the visual mode ------------------------------------------------------------

const hide = Decoration.replace({});
const line = (cls: string, attributes?: Record<string, string>): Decoration => Decoration.line({ class: cls, attributes });
const mark = (cls: string, attributes?: Record<string, string>): Decoration => Decoration.mark({ class: cls, attributes });

const namesCache = new WeakMap<object, { version: number; names: Map<string, Value | Data> }>();
function namesOf(state: EditorState): Map<string, Value | Data> {
  const host = state.facet(hostFacet)!;
  const { version } = state.field(mode);
  const cached = namesCache.get(state.doc);
  if (cached && cached.version === version) return cached.names;
  const names = namesFor(host.path, state.doc.toString(), host.project);
  namesCache.set(state.doc, { version, names });
  return names;
}

function build(state: EditorState): DecorationSet {
  const { visual, focused, version } = state.field(mode);
  const host = state.facet(hostFacet);
  if (!visual || !host) return Decoration.none;
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  const touched = (from: number, to: number): boolean => focused && state.selection.ranges.some((range) => range.from <= to && range.to >= from);
  const onLine = (pos: number): boolean => { const at = doc.lineAt(pos); return touched(at.from, at.to); };
  const text = (node: { from: number; to: number }): string => doc.sliceString(node.from, node.to);
  const lines = (from: number, to: number, cls: string): void => { for (let at = doc.lineAt(from); ; at = doc.line(at.number + 1)) { out.push(line(cls).range(at.from)); if (at.to >= to || at.number >= doc.lines) break; } };
  /** A block can stand in for whole lines only. */
  const whole = (node: { from: number; to: number }): boolean => doc.lineAt(node.from).from === node.from && doc.lineAt(node.to).to === node.to;
  const tree = ensureSyntaxTree(state, doc.length, 80) ?? syntaxTree(state);

  tree.iterate({
    enter(ref) {
      const node: SyntaxNode = ref.node;
      const name = node.name;
      if (name === 'Frontmatter') {
        if (!touched(node.from, node.to)) out.push(Decoration.replace({ widget: new Properties(text(node), version), block: true }).range(node.from, node.to));
        else lines(node.from, node.to, 'md-front');
        return false;
      }
      const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
      if (heading) {
        out.push(line(`md-h md-h${heading[1]}`).range(doc.lineAt(node.from).from));
        if (name.startsWith('ATX') && !onLine(node.from)) {
          const first = node.getChild('HeaderMark');
          if (first && first.from === node.from) out.push(hide.range(first.from, Math.min(node.to, first.to + (doc.sliceString(first.to, first.to + 1) === ' ' ? 1 : 0))));
        }
        return;
      }
      if (name === 'Emphasis' || name === 'StrongEmphasis' || name === 'Strikethrough' || name === 'InlineCode') {
        out.push(mark({ Emphasis: 'md-em', StrongEmphasis: 'md-strong', Strikethrough: 'md-strike', InlineCode: 'md-icode' }[name]!).range(node.from, node.to));
        if (!touched(node.from, node.to)) for (const found of node.getChildren(name === 'InlineCode' ? 'CodeMark' : name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark')) out.push(hide.range(found.from, found.to));
        return name !== 'InlineCode';
      }
      if (name === 'Link') {
        const marks = node.getChildren('LinkMark');
        const url = node.getChild('URL');
        if (!url || marks.length < 2) return;
        const address = text(url).replace(/^<|>$/g, '');
        if (touched(node.from, node.to)) { out.push(mark('md-link-src').range(node.from, node.to)); return; }
        const external = /^[a-z][a-z0-9+.-]*:/i.test(address);
        const broken = !external && candidates({ target: decodeAddress(address).target, wiki: false }, host.path, host.project.paths()).length !== 1;
        out.push(hide.range(marks[0].from, marks[0].to), hide.range(marks[1].from, node.to));
        if (marks[1].from > marks[0].to) out.push(mark(`md-link${broken ? ' md-broken' : ''}${external ? ' md-out' : ''}`, { 'data-href': address, title: address }).range(marks[0].to, marks[1].from));
        return;
      }
      if (name === 'Image') {
        const url = node.getChild('URL');
        const marks = node.getChildren('LinkMark');
        const address = url ? text(url).replace(/^<|>$/g, '') : '';
        if (!touched(node.from, node.to) && /^https?:/i.test(address)) {
          out.push(Decoration.replace({ widget: new Picture(address, marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : '') }).range(node.from, node.to));
          return false;
        }
        out.push(mark('md-link-src').range(node.from, node.to));
        return false;
      }
      if (name === 'WikiLink' || name === 'Embed') {
        const [, target = '', anchor = '', rest = ''] = /^!?\[\[([^|#\]]*)(?:#([^|\]]*))?(?:\|(.*))?\]\]$/s.exec(text(node)) ?? [];
        if (touched(node.from, node.to)) { out.push(mark('md-link-src').range(node.from, node.to)); return false; }
        if (name === 'WikiLink') out.push(Decoration.replace({ widget: new WikiLink(target.trim(), anchor.trim(), rest.trim(), version) }).range(node.from, node.to));
        else {
          const args: Record<string, string> = {};
          for (const pair of rest.split(',')) { const found = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(pair); if (found) args[found[1]] = found[2]; }
          const at = doc.lineAt(node.from);
          const alone = at.text.trim() === text(node) && at.from === node.from - (at.text.length - at.text.trimStart().length) && at.text.trimStart() === at.text;
          const widget = new Embedded(target.trim(), anchor.trim(), args, version);
          out.push(alone ? Decoration.replace({ widget, block: true }).range(at.from, at.to) : Decoration.replace({ widget }).range(node.from, node.to));
        }
        return false;
      }
      if (name === 'Value') {
        if (touched(node.from, node.to)) { out.push(mark('md-value-src').range(node.from, node.to)); return false; }
        const code = doc.sliceString(node.from + 2, node.to - 2).trim();
        const result = show(code, namesOf(state));
        out.push(Decoration.replace({ widget: new Shown(code, result.ok ? toShown(result.value) : result.why, result.ok) }).range(node.from, node.to));
        return false;
      }
      if (name === 'ListMark') {
        const task = node.nextSibling?.name === 'Task' ? node.nextSibling.getChild('TaskMarker') : null;
        if (task) {
          if (!touched(node.from, task.to)) {
            out.push(hide.range(node.from, task.from), Decoration.replace({ widget: new Checkbox(/x/i.test(text(task))) }).range(task.from, task.to));
            if (/x/i.test(text(task)) && node.nextSibling!.to > task.to + 1) out.push(mark('md-done').range(task.to + 1, node.nextSibling!.to));
          }
        } else if (node.parent?.parent?.name === 'BulletList' && !touched(node.from, node.to)) out.push(Decoration.replace({ widget: new Bullet() }).range(node.from, node.to));
        else if (node.parent?.parent?.name === 'OrderedList') out.push(mark('md-number').range(node.from, node.to));
        return;
      }
      if (name === 'Blockquote') {
        const first = doc.lineAt(node.from);
        const callout = /^\s*>\s*\[!([A-Za-z]+)\][+-]?[ \t]*(.*)$/.exec(first.text);
        lines(node.from, node.to, callout ? `md-quote md-callout md-callout-${callout[1].toLowerCase()}` : 'md-quote');
        if (callout) {
          out.push(line('md-callout-head').range(first.from));
          if (!touched(first.from, first.to)) {
            const open = first.from + first.text.indexOf('[!');
            const close = first.from + first.text.indexOf(']', first.text.indexOf('[!')) + 1;
            out.push(callout[2].trim() ? hide.range(open, Math.min(first.to, close + (doc.sliceString(close, close + 1) === ' ' ? 1 : 0))) : Decoration.replace({ widget: new Label(callout[1][0].toUpperCase() + callout[1].slice(1).toLowerCase(), 'md-callout-name') }).range(open, close));
          }
        }
        return;
      }
      if (name === 'QuoteMark') {
        if (!onLine(node.from)) out.push(hide.range(node.from, Math.min(doc.lineAt(node.from).to, node.to + (doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0))));
        return;
      }
      if (name === 'HorizontalRule') {
        if (!onLine(node.from)) out.push(Decoration.replace({ widget: new Rule() }).range(node.from, node.to));
        return;
      }
      if (name === 'FencedCode' || name === 'CodeBlock') {
        const info = node.getChild('CodeInfo');
        if (info && text(info) === 'query' && whole(node) && !touched(node.from, node.to)) {
          const body = node.getChildren('CodeText');
          out.push(Decoration.replace({ widget: new Asked(body.length ? doc.sliceString(body[0].from, body[body.length - 1].to) : '', version), block: true }).range(node.from, node.to));
          return false;
        }
        lines(node.from, node.to, 'md-codeline');
        if (name === 'FencedCode') {
          out.push(line('md-fence').range(doc.lineAt(node.from).from));
          if (doc.lineAt(node.to).from !== doc.lineAt(node.from).from && /^\s*(`{3,}|~{3,})\s*$/.test(doc.lineAt(node.to).text)) out.push(line('md-fence').range(doc.lineAt(node.to).from));
        }
        return false;
      }
      if (name === 'Table') {
        if (whole(node) && !touched(node.from, node.to)) out.push(Decoration.replace({ widget: new Table(text(node), version), block: true }).range(node.from, node.to));
        else lines(node.from, node.to, 'md-codeline');
        return false;
      }
      return;
    },
  });
  const whole_ = doc.toString();
  for (const tag of tagsIn(whole_)) out.push(mark('md-tag', { 'data-tag': tag.name }).range(tag.from, tag.to));
  return Decoration.set(out, true);
}

const toShown = (value: Value): string => (typeof value === 'object' ? (value.int ? String(value.n) : Number.isInteger(value.n) ? value.n.toFixed(1) : String(value.n)) : String(value));

function decodeAddress(address: string): { target: string; anchor: string } {
  const decode = (part: string): string => { try { return decodeURIComponent(part); } catch { return part; } };
  const hash = address.indexOf('#');
  return { target: decode(hash < 0 ? address : address.slice(0, hash)), anchor: hash < 0 ? '' : decode(address.slice(hash + 1)) };
}

const drawn = StateField.define<DecorationSet>({
  create: build,
  update(value, tr) {
    if (tr.docChanged || tr.selection || tr.effects.some((effect) => effect.is(setVisual) || effect.is(focusChanged) || effect.is(projectChanged)) || syntaxTree(tr.startState) !== syntaxTree(tr.state)) return build(tr.state);
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ---- following links ----------------------------------------------------------------

function follow(view: EditorView, address: string): void {
  const host = view.state.facet(hostFacet);
  if (!host) return;
  if (/^(https?:|mailto:)/i.test(address)) { window.open(address, '_blank', 'noopener,noreferrer'); return; }
  if (/^[a-z][a-z0-9+.-]*:/i.test(address)) return;
  const { target, anchor } = decodeAddress(address);
  const path = resolve({ target, wiki: false }, host.path, host.project.paths());
  if (path !== null) host.open(path, anchor);
}

const clicks = EditorView.domEventHandlers({
  mousedown(event, view) {
    const host = view.state.facet(hostFacet);
    if (!host || event.button !== 0) return false;
    const target = event.target as HTMLElement;
    const link = target.closest<HTMLElement>('.md-link[data-href]');
    if (link) { event.preventDefault(); follow(view, link.dataset.href ?? ''); return true; }
    const tag = target.closest<HTMLElement>('.md-visual .md-tag[data-tag]');
    if (tag && host.search && (event.ctrlKey || event.metaKey || !view.hasFocus)) { event.preventDefault(); host.search(`#${tag.dataset.tag}`); return true; }
    // With Ctrl or Cmd held, a link is followed from its text as written too.
    if (!(event.ctrlKey || event.metaKey)) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;
    const found = linksIn(view.state.doc.toString()).find((candidate) => candidate.from <= pos && pos <= candidate.to);
    if (!found) return false;
    const path = resolve(found, host.path, host.project.paths());
    if (path === null) return false;
    event.preventDefault();
    host.open(path, found.anchor);
    return true;
  },
});

// ---- completing what is being typed ----------------------------------------------------

function complete(context: CompletionContext): CompletionResult | null {
  const host = context.state.facet(hostFacet);
  if (!host) return null;
  const at = context.state.doc.lineAt(context.pos);
  const before = at.text.slice(0, context.pos - at.from);
  const after = at.text.slice(context.pos - at.from);
  const open = before.lastIndexOf('[[');
  if (open >= 0 && !before.slice(open).includes(']]')) {
    const typed = before.slice(open + 2);
    if (typed.includes('|')) return null;
    void after;
    /** Write the name and leave the cursor after the closing brackets, whether or not they are there already. */
    const finish = (name: string) => (view: EditorView, _completion: Completion, from: number, to: number): void => {
      const closed = view.state.sliceDoc(to, to + 2) === ']]';
      view.dispatch({ changes: { from, to, insert: closed ? name : `${name}]]` }, selection: { anchor: from + name.length + 2 }, userEvent: 'input.complete' });
    };
    const hash = typed.indexOf('#');
    const paths = host.project.paths();
    if (hash < 0) {
      const wanted = typed.toLowerCase();
      const options: Completion[] = paths.filter((path) => path !== host.path && path.toLowerCase().includes(wanted)).slice(0, 80).map((path) => {
        const name = wikiName(path, paths);
        return { label: name, detail: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '', type: 'text', apply: finish(name), boost: path.toLowerCase().endsWith(`${wanted}.md`) ? 2 : 0 };
      });
      return { from: at.from + open + 2, options, filter: false };
    }
    const target = typed.slice(0, hash);
    const path = resolve({ target, wiki: true }, host.path, paths);
    if (path === null) return null;
    const wanted = typed.slice(hash + 1).toLowerCase();
    const whole = host.project.text(path) ?? '';
    const options: Completion[] = placesIn(whole, host.project.format(path)).map((place) => {
      const end = whole.indexOf('\n', place.at);
      const words = place.kind === 'line' ? whole.slice(place.at, end < 0 ? whole.length : end).replace(/^\s*(?:-\s+)?\[[a-z0-9]{6}\]\s*/, '') : place.kind;
      return { label: place.name, detail: words.length > 60 ? `${words.slice(0, 60)}…` : words, type: 'text', apply: finish(place.name) };
    }).filter((option) => `${option.label} ${option.detail}`.toLowerCase().includes(wanted)).slice(0, 80);
    return { from: at.from + open + 2 + hash + 1, options, filter: false };
  }
  const value = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)?$/.exec(before);
  if (value) {
    const typed = value[1] ?? '';
    const names = [...namesOf(context.state).keys()];
    return { from: context.pos - typed.length, options: names.map((name) => ({ label: name, type: 'variable' })), validFor: /^[A-Za-z0-9_]*$/ };
  }
  return null;
}

// ---- what is wrong --------------------------------------------------------------------

/** What the editor marks in a document: links that lead nowhere, properties it cannot read, values and queries that do not answer. */
export function mdProblems(path: string, text: string, project: Project): Problem[] {
  const problems: Problem[] = [];
  const front = frontmatter(text);
  for (const problem of front.problems) problems.push({ ...problem, severity: 'error' });
  for (const problem of linkProblems(path, text, project)) problems.push({ from: problem.from, to: problem.to, message: problem.message, severity: 'error' });
  const names = namesFor(path, text, project);
  for (const found of expressionsIn(text)) {
    const result = show(found.code, names);
    if (!result.ok) problems.push({ from: found.from, to: found.to, message: result.why, severity: 'warning' });
  }
  for (const fence of fencesIn(text)) {
    if (fence.info !== 'query') continue;
    const answer = query(text.slice(fence.bodyFrom, fence.bodyTo), path, text, project);
    const end = text.indexOf('\n', fence.from);
    for (const message of answer.problems) problems.push({ from: fence.from, to: end < 0 ? fence.to : end, message, severity: 'warning' });
  }
  for (const problem of twoHomes(path, text, project)) problems.push({ ...problem, severity: 'warning' });
  return problems;
}

// ---- together ---------------------------------------------------------------------------

const colours = HighlightStyle.define([
  { tag: tags.heading, class: 'ts-keyword md-t-heading' },
  { tag: tags.strong, class: 'md-t-strong' },
  { tag: tags.emphasis, class: 'md-t-em' },
  { tag: tags.strikethrough, class: 'md-t-strike' },
  { tag: tags.monospace, class: 'ts-string' },
  { tag: [tags.link, tags.url], class: 'ts-function' },
  { tag: tags.special(tags.string), class: 'ts-constant' },
  { tag: tags.quote, class: 'ts-comment' },
  { tag: [tags.processingInstruction, tags.meta, tags.contentSeparator], class: 'ts-comment' },
  { tag: tags.labelName, class: 'ts-property' },
  { tag: tags.atom, class: 'ts-constant' },
]);

/** Put marks around what is selected, or take them off if they are there: Ctrl+B for bold, Ctrl+I for italic. */
function wrapWith(marks: string) {
  return (view: EditorView): boolean => {
    if (view.state.readOnly) return false;
    view.dispatch(view.state.changeByRange((range) => {
      const { from, to } = range;
      const n = marks.length;
      const around = view.state.sliceDoc(Math.max(0, from - n), from) === marks && view.state.sliceDoc(to, to + n) === marks;
      // Italic's one star is also half of bold's two: only take it off when it stands alone.
      const alone = marks !== '*' || !(view.state.sliceDoc(Math.max(0, from - 2), from) === '**' && view.state.sliceDoc(Math.max(0, from - 3), from) !== '***');
      if (around && alone) return { changes: [{ from: from - n, to: from }, { from: to, to: to + n }], range: EditorSelection.range(from - n, to - n) };
      return { changes: [{ from, insert: marks }, { from: to, insert: marks }], range: EditorSelection.range(from + n, to + n) };
    }), { userEvent: 'input' });
    return true;
  };
}

/** Ctrl+K: make what is selected a link, and wait for the file's name. */
function makeLink(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  if (from === to) view.dispatch({ changes: { from, insert: '[[]]' }, selection: { anchor: from + 2 }, userEvent: 'input' });
  else view.dispatch({ changes: [{ from, insert: '[[|' }, { from: to, insert: ']]' }], selection: { anchor: from + 2 }, userEvent: 'input' });
  startCompletion(view);
  return true;
}

/** Everything a Markdown file gets in the editor. `visual` is how it starts out. */
export function markdownEditor(host: Host, visual: boolean): Extension {
  return [
    hostFacet.of(host),
    markdown({ base: markdownLanguage, extensions: [BEEDUCK], completeHTMLTags: false }),
    syntaxHighlighting(colours),
    mode.init(() => ({ visual, focused: false, version: 0 })),
    drawn,
    EditorView.focusChangeEffect.of((_state, focusing) => focusChanged.of(focusing)),
    EditorView.editorAttributes.compute([mode], (state) => ({ class: state.field(mode).visual ? 'md-visual' : 'md-source' })),
    clicks,
    autocompletion({ override: [complete], activateOnTyping: true, icons: false }),
    Prec.high(keymap.of([{ key: 'Mod-b', run: wrapWith('**') }, { key: 'Mod-i', run: wrapWith('*') }, { key: 'Mod-k', run: makeLink }])),
    EditorView.lineWrapping,
  ];
}
