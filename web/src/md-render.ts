// Markdown drawn as a page: for a document embedded in another, a table or a
// query shown in place, and anything else the editor shows without its markup.
// Built node by node from the parse tree; nothing a document says is ever
// handed to the browser as HTML.
import { GFM, parser as commonmark, type MarkdownConfig } from '@lezer/markdown';
import { tags } from '@lezer/highlight';
import type { SyntaxNode } from '@lezer/common';
import { candidates, dataOf, frontmatter, headingsIn, namesFor, placeOf, query, show, type Answer, type Project } from '../../shared/md.ts';
import { readCsv } from '../../shared/csv.ts';
import { toText, type Data, type Value } from '../../shared/talk-expr.ts';
import { h } from './ui.ts';

/** What BeeDuck adds to Markdown: a properties block, `[[links]]`, `![[embeds]]` and `{{ values }}`. */
export const BEEDUCK: MarkdownConfig = {
  defineNodes: [{ name: 'Frontmatter', block: true, style: tags.meta }, { name: 'WikiLink', style: tags.link }, { name: 'Embed', style: tags.link }, { name: 'Value', style: tags.special(tags.string) }],
  parseBlock: [{
    name: 'Frontmatter',
    before: 'HorizontalRule',
    parse(cx, line) {
      if (cx.lineStart !== 0 || !/^---[ \t]*$/.test(line.text)) return false;
      // Only a block that is closed is one: the same rule as everywhere else that reads properties.
      const input = (cx as unknown as { input?: { length: number; read(from: number, to: number): string } }).input;
      if (!input || frontmatter(input.read(0, Math.min(input.length, 50_000))).end === 0) return false;
      while (cx.nextLine()) {
        if (/^---[ \t]*$/.test(line.text)) {
          const end = cx.lineStart + line.text.length;
          cx.nextLine();
          cx.addElement(cx.elt('Frontmatter', 0, end));
          return true;
        }
      }
      return false;
    },
  }],
  parseInline: [{
    name: 'WikiLink',
    before: 'Link',
    parse(cx, next, pos) {
      const embed = next === 33;
      const start = embed ? pos + 1 : pos;
      if (cx.char(start) !== 91 || cx.char(start + 1) !== 91) return -1;
      const rest = cx.slice(start + 2, cx.end);
      const close = rest.indexOf(']]');
      if (close < 0 || /[\[\n]/.test(rest.slice(0, close))) return -1;
      return cx.addElement(cx.elt(embed ? 'Embed' : 'WikiLink', pos, start + 2 + close + 2));
    },
  }, {
    name: 'Value',
    before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 123 || cx.char(pos + 1) !== 123) return -1;
      const rest = cx.slice(pos + 2, cx.end);
      const close = rest.indexOf('}}');
      if (close < 0 || rest.slice(0, close).includes('\n')) return -1;
      return cx.addElement(cx.elt('Value', pos, pos + 2 + close + 2));
    },
  }],
};

export const mdParser = commonmark.configure([GFM, BEEDUCK]);

export type Page = {
  /** The document being drawn. */
  path: string;
  project: Project;
  /** Follow a link to a file of the project, and a place in it. */
  open(path: string, anchor: string): void;
  /** Properties handed in by a document that embeds this one. */
  given?: Record<string, string>;
  /** How many documents deep this one is embedded. */
  depth?: number;
};

const SAFE = /^(https?:|mailto:)/i;
const CALLOUT = /^\[!([A-Za-z]+)\][+-]?[ \t]*(.*)$/;

/** A link to a file of the project, drawn the same wherever it appears. */
export function projectLink(page: Page, target: string, anchor: string, words: string, wiki: boolean): HTMLElement {
  const found = candidates({ target, wiki }, page.path, page.project.paths());
  const path = found.length === 1 ? found[0] : null;
  const place = path !== null && anchor !== '' ? placeOf(page.project.text(path) ?? '', page.project.format(path), anchor) : null;
  const broken = path === null || (anchor !== '' && !place);
  const shown = words || (target === '' ? anchor : anchor ? `${target} › ${anchor}` : target);
  const link = h('a', { class: `md-link${broken ? ' md-broken' : ''}`, href: '#', title: broken ? (path === null ? (found.length ? `${target} could be more than one file` : `There is no file named ${target}`) : `${path} has no "${anchor}"`) : path! + (anchor ? ` › ${anchor}` : '') }, shown);
  link.dataset.target = target;
  link.dataset.anchor = anchor;
  link.dataset.wiki = String(wiki);
  link.addEventListener('click', (event) => { event.preventDefault(); if (path !== null) page.open(path, anchor); });
  return link;
}

export function valueSpan(code: string, names: ReadonlyMap<string, Value | Data>): HTMLElement {
  const result = show(code, names);
  return result.ok
    ? h('span', { class: 'md-value', title: `{{${code}}}` }, toText(result.value))
    : h('span', { class: 'md-value md-value-bad', title: result.why }, `{{${code}}}`);
}

export function answerTable(answer: Answer, page: Page): HTMLElement {
  const box = h('div', { class: 'md-query' });
  for (const problem of answer.problems) box.append(h('p', { class: 'md-problem' }, problem));
  if (answer.columns.length) {
    box.append(h('table', { class: 'md-table' },
      h('thead', {}, h('tr', {}, ...answer.columns.map((column) => h('th', {}, column)))),
      h('tbody', {}, ...answer.rows.map((row) => {
        const line = h('tr', { class: 'md-row', title: `Open ${row.path}` }, ...row.cells.map((cell) => h('td', {}, cell)));
        line.addEventListener('click', (event) => { event.preventDefault(); page.open(row.path, row.anchor); });
        return line;
      }))));
    if (!answer.rows.length && !answer.problems.length) box.append(h('p', { class: 'md-empty' }, 'No rows.'));
  }
  if (answer.footer.length) box.append(h('p', { class: 'md-footer' }, answer.footer.join(' · ')));
  return box;
}

/** The part of a document under one heading: from it to the next heading of its level or above. */
function section(text: string, anchor: string): string | null {
  const headings = headingsIn(text);
  const at = headings.findIndex((heading) => heading.text.trim().toLowerCase() === anchor.trim().toLowerCase());
  if (at < 0) return null;
  const next = headings.slice(at + 1).find((heading) => heading.level <= headings[at].level);
  return text.slice(headings[at].from, next ? next.from : text.length);
}

/** Another file of the project shown in place: `![[file]]`, `![[file#heading]]`, `![[card | item=maul]]`. */
export function embed(page: Page, target: string, anchor: string, args: Record<string, string>): HTMLElement {
  const found = candidates({ target, wiki: true }, page.path, page.project.paths());
  const note = (words: string): HTMLElement => h('div', { class: 'md-embed md-embed-bad' }, words);
  if (found.length !== 1) return note(found.length ? `${target} could be ${found.slice(0, 3).join(' or ')}. Write more of its path.` : `There is no file named ${target} to show here.`);
  const path = found[0];
  if ((page.depth ?? 0) >= 4 || path === page.path) return note(`${path} is not shown inside itself.`);
  const text = page.project.text(path) ?? '';
  const format = page.project.format(path);
  const title = h('a', { class: 'md-embed-title', href: '#', title: `Open ${path}` }, path.slice(path.lastIndexOf('/') + 1) + (anchor ? ` › ${anchor}` : ''));
  title.addEventListener('click', (event) => { event.preventDefault(); page.open(path, anchor); });
  const box = h('div', { class: 'md-embed' }, title);
  if (format === 'markdown') {
    const part = anchor ? section(text, anchor) : text;
    if (part === null) return note(`${path} has no heading "${anchor}".`);
    box.append(render(part, { ...page, path, given: args, depth: (page.depth ?? 0) + 1 }, text));
  } else if (format === 'csv') {
    const [header, ...rows] = readCsv(text);
    const kept = rows.filter((row) => (anchor ? row.cells[0]?.value === anchor : row.cells.some((cell) => cell.value !== '')));
    if (anchor && !kept.length) return note(`${path} has no row "${anchor}".`);
    box.append(h('table', { class: 'md-table' }, h('thead', {}, h('tr', {}, ...(header?.cells ?? []).map((cell) => h('th', {}, cell.value)))),
      h('tbody', {}, ...kept.slice(0, 100).map((row) => h('tr', {}, ...row.cells.map((cell) => h('td', {}, cell.value)))))));
    if (kept.length > 100) box.append(h('p', { class: 'md-footer' }, `The first 100 of ${kept.length} rows.`));
  } else {
    let shown = text;
    if (format === 'json' && anchor) {
      const data = dataOf(path, 'data', page.project);
      const value = data && typeof data.raw === 'object' && data.raw !== null ? (data.raw as Record<string, unknown>)[anchor] : undefined;
      if (value === undefined) return note(`${path} has no "${anchor}" at the top.`);
      shown = JSON.stringify(value, null, 2);
    }
    box.append(h('pre', { class: 'md-code' }, shown.length > 4000 ? `${shown.slice(0, 4000)}\n…` : shown));
  }
  return box;
}

/**
 * Draw Markdown. `whole` is the full text of the document when `text` is only
 * a part of it, so that its properties still give its values their names.
 */
export function render(text: string, page: Page, whole = text): HTMLElement {
  const names = namesFor(page.path, whole, page.project, page.given);
  const tree = mdParser.parse(text);
  const out = h('div', { class: 'md-page' });
  const slice = (from: number, to: number): string => text.slice(from, to);

  function inline(node: SyntaxNode, into: HTMLElement, from = node.from, to = node.to): void {
    let at = from;
    const words = (upTo: number): void => { if (upTo > at) into.append(slice(at, upTo).replace(/\n[ \t]*/g, ' ')); };
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.to <= from || child.from >= to) continue;
      words(child.from);
      at = Math.max(at, child.to);
      const name = child.name;
      if (name === 'Emphasis' || name === 'StrongEmphasis' || name === 'Strikethrough') {
        const box = h(name === 'Emphasis' ? 'em' : name === 'StrongEmphasis' ? 'strong' : 's');
        const marks = child.getChildren(name === 'Strikethrough' ? 'StrikethroughMark' : 'EmphasisMark');
        inline(child, box, marks[0]?.to ?? child.from, marks.length > 1 ? marks[marks.length - 1].from : child.to);
        into.append(box);
      } else if (name === 'InlineCode') {
        const marks = child.getChildren('CodeMark');
        into.append(h('code', {}, slice(marks[0]?.to ?? child.from, marks.length > 1 ? marks[marks.length - 1].from : child.to).trim()));
      } else if (name === 'Link' || name === 'Image') {
        const marks = child.getChildren('LinkMark');
        const url = child.getChild('URL');
        const address = url ? slice(url.from, url.to).replace(/^<|>$/g, '') : '';
        const label = h('span');
        if (marks.length >= 2) inline(child, label, marks[0].to, marks[1].from);
        if (name === 'Image' && SAFE.test(address) && !/^mailto:/i.test(address)) into.append(h('img', { class: 'md-image', src: address, alt: label.textContent ?? '', loading: 'lazy' }));
        else if (SAFE.test(address)) into.append(h('a', { class: 'md-link md-out', href: address, target: '_blank', rel: 'noopener noreferrer' }, ...label.childNodes));
        else if (address === '' || /^[a-z][a-z0-9+.-]*:/i.test(address)) into.append(...label.childNodes);
        else {
          const hash = address.indexOf('#');
          const decode = (part: string): string => { try { return decodeURIComponent(part); } catch { return part; } };
          into.append(projectLink(page, decode(hash < 0 ? address : address.slice(0, hash)), hash < 0 ? '' : decode(address.slice(hash + 1)), label.textContent ?? '', false));
        }
      } else if (name === 'WikiLink' || name === 'Embed') {
        const [, target = '', anchor = '', rest = ''] = /^!?\[\[([^|#\]]*)(?:#([^|\]]*))?(?:\|(.*))?\]\]$/s.exec(slice(child.from, child.to)) ?? [];
        if (name === 'WikiLink') into.append(projectLink(page, target.trim(), anchor.trim(), rest.trim(), true));
        else {
          const args: Record<string, string> = {};
          for (const pair of rest.split(',')) { const found = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(pair); if (found) args[found[1]] = found[2]; }
          into.append(embed(page, target.trim(), anchor.trim(), args));
        }
      } else if (name === 'Value') into.append(valueSpan(slice(child.from + 2, child.to - 2).trim(), names));
      else if (name === 'Autolink' || name === 'URL') {
        const address = slice(child.from, child.to).replace(/^<|>$/g, '');
        into.append(SAFE.test(address) ? h('a', { class: 'md-link md-out', href: address, target: '_blank', rel: 'noopener noreferrer' }, address) : address);
      } else if (name === 'Escape') into.append(slice(child.from + 1, child.to));
      else if (name === 'HardBreak') into.append(h('br'));
      else if (name === 'Entity') { const span = h('span'); span.innerHTML = /^&(#\d+|#x[0-9a-f]+|[a-z0-9]+);$/i.test(slice(child.from, child.to)) ? slice(child.from, child.to) : ''; into.append(span.textContent ?? ''); }
      else if (/Mark$|^TaskMarker$|^CodeInfo$|^LinkTitle$|^LinkLabel$/.test(name)) { /* markup, not words */ }
      else into.append(slice(child.from, child.to));
    }
    at = Math.max(at, from);
    words(to);
  }

  function table(node: SyntaxNode): HTMLElement {
    // A cell with nothing in it has no node of its own: the bars say where the cells are.
    const row = (line: SyntaxNode, cell: 'th' | 'td'): HTMLElement => {
      const cells: (SyntaxNode | null)[] = [];
      let waiting: SyntaxNode | null = null;
      let begun = false;
      for (let child = line.firstChild; child; child = child.nextSibling) {
        if (child.name === 'TableCell') waiting = child;
        else if (child.name === 'TableDelimiter') { if (begun || waiting) cells.push(waiting); begun = true; waiting = null; }
      }
      if (waiting) cells.push(waiting);
      return h('tr', {}, ...cells.map((found) => { const box = h(cell); if (found) inline(found, box); return box; }));
    };
    const header = node.getChild('TableHeader');
    return h('table', { class: 'md-table' }, header && h('thead', {}, row(header, 'th')), h('tbody', {}, ...node.getChildren('TableRow').map((line) => row(line, 'td'))));
  }

  function block(node: SyntaxNode, into: HTMLElement, tight = false): void {
    const name = node.name;
    const heading = /^(?:ATX|Setext)Heading(\d)$/.exec(name);
    if (heading) {
      const box = h(`h${heading[1]}` as 'h1');
      const marks = node.getChildren('HeaderMark');
      const from = name.startsWith('ATX') ? (marks[0]?.to ?? node.from) : node.from;
      const to = name.startsWith('ATX') ? (marks.length > 1 ? marks[marks.length - 1].from : node.to) : (marks[0]?.from ?? node.to);
      inline(node, box, from, to);
      box.textContent === null || (box.firstChild?.nodeType === 3 && (box.firstChild.textContent = box.firstChild.textContent!.trimStart()));
      into.append(box);
    } else if (name === 'Paragraph') {
      const only = node.firstChild && node.firstChild === node.lastChild && node.firstChild.name === 'Embed' && node.firstChild.from === node.from && node.firstChild.to === node.to;
      const box = h(only ? 'div' : tight ? 'span' : 'p');
      inline(node, box);
      into.append(box);
    } else if (name === 'Blockquote') {
      const box = h('blockquote');
      for (let child = node.firstChild; child; child = child.nextSibling) if (child.name !== 'QuoteMark') block(child, box);
      const first = box.firstElementChild;
      const callout = first && CALLOUT.exec(first.textContent ?? '');
      if (callout && first.firstChild?.nodeType === 3) {
        box.className = `md-callout md-callout-${callout[1].toLowerCase()}`;
        const rest = first.firstChild.textContent!.replace(/^\[![A-Za-z]+\][+-]?[ \t]*/, '');
        const [title, ...more] = rest.split(/(?<=\S) {2,}|\n/);
        first.firstChild.textContent = more.join(' ');
        box.prepend(h('div', { class: 'md-callout-title' }, title.trim() || callout[1][0].toUpperCase() + callout[1].slice(1).toLowerCase()));
      }
      into.append(box);
    } else if (name === 'BulletList' || name === 'OrderedList') {
      const box = h(name === 'BulletList' ? 'ul' : 'ol');
      for (const item of node.getChildren('ListItem')) {
        const line = h('li');
        for (let child = item.firstChild; child; child = child.nextSibling) {
          if (child.name === 'ListMark') continue;
          if (child.name === 'Task') {
            const marker = child.getChild('TaskMarker');
            line.className = 'md-task';
            line.append(h('input', { type: 'checkbox', disabled: true, checked: marker ? /x/i.test(slice(marker.from, marker.to)) : false }));
            const words = h('span');
            inline(child, words, marker ? marker.to : child.from, child.to);
            line.append(words);
          } else block(child, line, true);
        }
        box.append(line);
      }
      into.append(box);
    } else if (name === 'FencedCode' || name === 'CodeBlock') {
      const info = node.getChild('CodeInfo');
      const body = node.getChildren('CodeText');
      const code = body.length ? slice(body[0].from, body[body.length - 1].to) : '';
      if (info && slice(info.from, info.to) === 'query') into.append(answerTable(query(code, page.path, whole, page.project, page.given), page));
      else into.append(h('pre', { class: 'md-code' }, h('code', {}, code)));
    } else if (name === 'HorizontalRule') into.append(h('hr'));
    else if (name === 'Table') into.append(table(node));
    else if (name === 'Frontmatter' || name === 'LinkReference' || name === 'CommentBlock') { /* not part of the page */ }
    else if (name === 'HTMLBlock') into.append(h('pre', { class: 'md-code' }, slice(node.from, node.to)));
    else { const box = h('p'); inline(node, box); into.append(box); }
  }

  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) block(child, out);
  return out;
}
