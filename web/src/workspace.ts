import { Awareness } from 'y-protocols/awareness';
// The project workspace: file tree, shared editor, and the side panel for
// history, snapshots and access.
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { basicSetup, EditorView } from 'codemirror';
import { Compartment, EditorState, StateEffect, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
// Tab indents, as in any code editor. Escape and then Tab still leaves the editor, for people moving by keyboard.
import { indentWithTab } from '@codemirror/commands';
import { forceLinting, linter, lintGutter, type Diagnostic } from '@codemirror/lint';
import { cleanType, cleanTypes, DEFAULT_TYPES, takenLive, typeFor, validPattern, validSchemaPath, type FileType, type Settings } from '../../shared/filetypes.ts';
import { dataProblems } from './checks.ts';
import { gamesAt, talk, talkProblems, valueButton, worldIs } from './talk.ts';
import { markdownEditor, mdProblems, projectChanged, setVisual, type Host as MarkdownHost } from './markdown.ts';
import { changeSize, lineChanges } from '../../shared/diff.ts';
import { shownChanges } from './changes.ts';
import { mountBoard } from './board.ts';
import { mountView } from './view.ts';
import { mountTranslation } from './translation.ts';
import { isTranslation, readTable, STARTER as TRANSLATION_STARTER } from '../../shared/translation.ts';
import { archive as archiveThread, cleanStatuses, COLORS as STATUS_COLORS, DEFAULT_STATUSES, findQuote, isNotes, mentions, newId as newNoteId, notedPath, notesPath, quoteAt, readNotes, reply as replyToThread, setLine, startThread, stateOfLine, type Notes, type Place, type Statuses, type Thread } from '../../shared/notes.ts';
import { noteMarks, setMarks, type Marks } from './notes.ts';
import type { TextEdit } from '../../shared/board.ts';
import { STARTER as VIEW_STARTER } from '../../shared/view.ts';
import { STARTER as BOARD_STARTER } from '../../shared/board.ts';
import { backlinks, headingsIn, linksIn, placeOf, resolve as resolveLink, retarget, search, tagsOf, type Project as MarkdownProject } from '../../shared/md.ts';
import { entriesOf, importProblems, labelsOf, parse as parseTalk, readLine, variableProblems, type NamedData, type Talk } from '../../shared/talk.ts';
import { type Data, float, int, readData, type Value } from '../../shared/talk-expr.ts';
import { Memory, Play, type Part } from '../../shared/talk-play.ts';
import { differing, waysTo, type Way } from '../../shared/talk-walk.ts';
import { mountGrid, type Grid } from './grid.ts';
import { fitsTable, MAX_TABLE_CELLS, readCsv } from '../../shared/csv.ts';
import { loadGrammar, syntax, syntaxErrorsIn, type Reader } from './syntax.ts';
import { accountMenu, api, ApiError, colorFor, fileHash, PATH_RULES, validPath, type User } from './shared.ts';
import { confirmButton, copyText, errorMessage, h, icon, iconButton, inlineForm, menuButton, put, timeAgo, toast } from './ui.ts';
import { editorTheme } from './themes.ts';
import { lightFor } from '../../shared/presence.ts';
import { megabytes, type Limits } from '../../shared/plans.ts';
import { locateJson, schemaCheck, schemaProblems, type Problem } from '../../shared/schema.ts';

export type Workspace = { projectId: string; navigate: (path: string | null) => void; destroy: () => void };

type ProjectInfo = {
  project: { id: string; name: string; version: number };
  isOwner: boolean;
  members: { login: string; owner: number; role: 'editor' | 'viewer' }[];
  /** False for a viewer: they see everything and change nothing. */
  canEdit: boolean;
  snapshots: { name: string; version: number; created_at: number }[];
  /** What the owner's account allows this project to hold. */
  limits: Limits & { plan: 'free' | 'paid' };
  /** Whether a paid plan can be bought on this server. */
  sells?: boolean;
};
type HistoryEntry = { version: number; authors: string[]; created_at: number; deleted: number };

/** A time in the history, as a person would say it: "Today, 14:05", "12 Dec, 09:30"; with a second time, a stretch. */
function when(from: number, to = from): string {
  const day = (t: number): string => {
    const date = new Date(t), today = new Date();
    if (date.toDateString() === today.toDateString()) return 'Today';
    if (date.toDateString() === new Date(today.getTime() - 86400000).toDateString()) return 'Yesterday';
    return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) });
  };
  const time = (t: number): string => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return `${day(from)}, ${time(from)}${time(to) === time(from) ? '' : `–${time(to)}`}`;
}

/**
 * A file's versions, newest first, as sittings: saves less than half an hour apart
 * on one day are one. `since` is the version before the sitting, which its changes are counted from.
 */
export function sessionsOf(entries: HistoryEntry[]): { saves: HistoryEntry[]; since: HistoryEntry | null }[] {
  const sessions: { saves: HistoryEntry[]; since: HistoryEntry | null }[] = [];
  for (const entry of entries) {
    const last = sessions[sessions.length - 1];
    const previous = last?.saves[last.saves.length - 1];
    if (last && previous && !previous.deleted && !entry.deleted && previous.created_at - entry.created_at < 30 * 60 * 1000 && new Date(previous.created_at).toDateString() === new Date(entry.created_at).toDateString()) last.saves.push(entry);
    else { if (last) last.since = entry; sessions.push({ saves: [entry], since: null }); }
  }
  return sessions;
}
type Token = { id: number; label: string; created_at: number; last_used_at: number | null; holder: string | null; mine: number };
type Tab = 'search' | 'links' | 'comments' | 'history' | 'snapshots' | 'types' | 'access';
type GrammarInfo = { id: string; name: string };
/** What a game engine said about a file, from the server's compile reports. */
type EngineDiagnostic = { range: { start: { line: number; character: number }; end: { line: number; character: number } }; severity: number; message: string };
type FileStatus = {
  current: number | null;
  report: { version: number; ok: boolean; diagnostics: EngineDiagnostic[]; labels: Record<string, string | boolean>; created_at: number } | null;
  lastGood: number | null;
};
type Folder = { path: string; folders: Map<string, Folder>; files: string[] };
type Edit = { kind: 'new' } | { kind: 'rename'; path: string };

const VIEW_ONLY = 'You can view this project but not change it.';
const STARTERS = [
  { name: 'Dialogue', path: 'dialogue/intro.bdtalk', content: '@harbor\nKeeper: The last ferry leaves at dusk.\n- Where is the pier?\n    Keeper: Follow the lanterns.\n- Goodbye. => END\n@end harbor\n' },
  { name: 'Table', path: 'data/items.csv', content: 'id,name,price\npear,Pear,2\nticket,Ticket,5\n' },
  { name: 'Document', path: 'docs/design.md', content: '# Design notes\n\nWrite the game down here. Link to other files with [[ and a name.\n\n## To do\n\n- [ ] Describe the first level\n- [ ] List the enemies\n' },
  { name: 'JSON', path: 'data/enemies.json', content: '{\n  "slime": { "health": 30 }\n}\n' },
];

const readGrammar: Reader = async (file) => {
  const res = await fetch(`/grammars/${file}`);
  if (!res.ok) throw new Error(`Could not load ${file}`);
  return new Uint8Array(await res.arrayBuffer());
};

let grammarList: Promise<GrammarInfo[]> | null = null;
/** The grammars this server has, for the File types panel. */
function grammars(): Promise<GrammarInfo[]> {
  return grammarList ??= fetch('/grammars/index.json').then((res) => res.json() as Promise<GrammarInfo[]>).catch(() => {
    grammarList = null;
    return [];
  });
}

const failedGrammars = new Set<string>();
/** The game's report on this file changed: run the checks again now. */
const recheck = StateEffect.define<null>();
function relint(view: EditorView): void {
  view.dispatch({ effects: recheck.of(null) });
  forceLinting(view);
}

/**
 * Everything the editor does for a file comes from its type: the grammar
 * highlights it and marks syntax errors, and a data format adds the strict
 * check a game would apply.
 */
async function languageFor(type: FileType, engine: () => Diagnostic[] = () => [], extra: (text: string) => Diagnostic[] = () => [], document?: { host: MarkdownHost; visual: boolean }): Promise<Extension> {
  const extensions: Extension[] = [];
  if (type.grammar) {
    try {
      extensions.push(syntax(await loadGrammar(type.grammar, readGrammar), readGrammar));
    } catch {
      // Highlighting is a nicety; the editor works without it. Say so once.
      if (!failedGrammars.has(type.grammar)) toast(`Highlighting for ${type.name} could not be loaded, so these files show as plain text.`, { error: true });
      failedGrammars.add(type.grammar);
    }
  }
  if (type.format === 'talk') extensions.push(talk());
  if (type.format === 'markdown' && document) extensions.push(markdownEditor(document.host, document.visual));
  {
    extensions.push(lintGutter(), linter((view): Diagnostic[] => {
      const length = view.state.doc.length;
      // What the game engine itself said about this text comes first: it is the judge.
      const reported = engine().filter((mark) => mark.to <= length);
      // The strict check is exact about where data breaks, so it goes before the grammar's.
      if (type.format === 'markdown') return document ? [...reported, ...mdProblems(document.host.path, view.state.doc.toString(), document.host.project).filter((mark) => mark.to <= length)] : reported;
      const strict = type.format === 'talk' ? talkProblems(view.state.doc.toString()) : dataProblems(type.format, view.state.doc.toString());
      if (strict.some((problem) => problem.severity === 'error')) return [...reported, ...strict];
      // Well-formed data is then held to the project's schema, and a schema file to what the checker can apply.
      const shaped = extra(view.state.doc.toString()).filter((mark) => mark.to <= length);
      if (strict.length || shaped.length) return [...reported, ...strict, ...shaped];
      return [...reported, ...syntaxErrorsIn(view).map((mark): Diagnostic => {
        // An error can swallow many lines; mark where it starts.
        const from = Math.min(mark.from, length);
        const to = Math.min(Math.max(mark.to, from + 1), view.state.doc.lineAt(from).to, length);
        return { from: Math.min(from, to), to, severity: 'error', message: mark.message };
      })];
    }, { delay: 300, needsRefresh: (update) => update.transactions.some((tr) => tr.effects.some((effect) => effect.is(recheck))) }));
  }
  return extensions;
}

export interface SampleProject {
  info: ProjectInfo;
  doc: Y.Doc;
  controls: HTMLElement[];
  history: Map<string,(HistoryEntry & {content?:string})[]>;
  save: () => number;
  opened: (path: string) => void;
}

export async function openWorkspace(root: HTMLElement, user: User, projectId: string, initialPath: string | null, denied: () => void = () => {}, sample?: SampleProject): Promise<Workspace | null> {
  let info: ProjectInfo;
  try {
    info = sample?.info ?? await api<ProjectInfo>('GET', `/projects/${projectId}`);
  } catch (e) {
    put(root, h('main', { class: 'welcome' }, h('h1', {}, 'Project not found'),
      h('p', { class: 'lede' }, `${errorMessage(e)}. It may not exist, or you may not be a member.`),
      h('a', { class: 'button primary', href: '#/' }, 'Back to projects')));
    return null;
  }

  const doc = sample?.doc ?? new Y.Doc();
  const files = doc.getMap<Y.Text>('files');
  // File types are project settings, synced like the files are.
  const settingsMap = doc.getMap<string>('settings');
  const fileTypes = doc.getMap<string>('fileTypes');
  // Tabs do not pass edits to each other directly: everything goes through the server, which knows who may have it.
  const provider = sample ? null : new WebsocketProvider(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync`, projectId, doc, { disableBc: true });
  const awareness = provider?.awareness ?? new Awareness(doc);
  awareness.setLocalStateField('user', { name: user.login, color: colorFor(user.login), colorLight: lightFor(user.login) });

  let wantedPath = initialPath;
  let openPath: string | null = null;
  let view: EditorView | null = null;
  /** The table view of a CSV file, when that is what is showing instead of `view`. */
  let grid: Grid | null = null;
  let csvAsText = false;
  /** A translation table shown as a plain table or as text, instead of for translating. */
  let translateOff = false;
  let boardAsText = false;
  /** Markdown as written, not drawn. Each person's own choice, kept between visits. */
  let mdAsText = localStorage.getItem('beeduck-md-view') === 'text';
  /** A place in a file to go to once that file is open: a heading, a dialogue key, a row. */
  let wantedPlace: { path: string; anchor: string } | null = null;
  let previewing: HistoryEntry | null = null;
  let previewedSince: HistoryEntry | null = null;
  /** Which sessions of the history are opened out into their saves, by the version of their newest. */
  const openSessions = new Set<number>();
  /** The preview of a dialogue file, while one is playing here, and the variables it plays with. */
  let playing: Play | null = null;
  const playMemory = new Memory();
  let worldShown = '';
  let worldView: EditorView | null = null;
  let tab: Tab | null = null;
  let edit: Edit | null = null;
  let rendering = false;
  let version = info.project.version;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let revealedToken: string | null = null;
  /** Counts requests for a new token and dismissals, so a late answer to an abandoned request is not shown. */
  let tokenAsk = 0;
  let opening = 0;
  let selfChange: 'rename' | 'delete' | null = null;
  let wasEmpty: boolean | null = null;
  const collapsed = new Set<string>();
  const language = new Compartment();
  let openType = '';
  let expandedType: string | null = null;
  let cachedSettings: Settings | null = null;
  let engineMarks: Diagnostic[] = [];
  let checkedText: string | null = null;
  let reportTimer: ReturnType<typeof setInterval> | undefined;

  /** How many files the project has, as its allowance counts them: comments kept beside a file are part of it. */
  const fileCount = (): number => [...files.keys()].filter((path) => !isNotes(path)).length;
  function settings(): Settings {
    if (cachedSettings) return cachedSettings;
    let types = DEFAULT_TYPES;
    const stored = settingsMap.get('types');
    if (typeof stored === 'string') {
      try { types = cleanTypes(JSON.parse(stored)); } catch { /* keep the defaults */ }
    }
    const overrides: Record<string, string> = {};
    for (const [path, id] of fileTypes) if (typeof id === 'string') overrides[path] = id;
    return cachedSettings = { types, overrides };
  }

  // ---- skeleton -----------------------------------------------------------

  const status = h('span', { class: 'pill', role: 'status', title: 'Connection to the project' }, 'Connecting…');
  const peers = h('span', { class: 'peers' });
  const tree = h('nav', { class: 'tree', id: 'files', 'aria-label': 'Files' });
  const narrow = matchMedia('(max-width: 760px)');
  const fileToggle = iconButton('menu', 'Show or hide files', () => drawer(!shell.classList.contains('files-open')), 'only-narrow');
  fileToggle.setAttribute('aria-controls', 'files');
  fileToggle.append('Files');
  const filter = h('input', { class: 'file-filter', type: 'search', placeholder: 'Find a file', 'aria-label': 'Find a file' });
  filter.addEventListener('input', () => renderTree());
  filter.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') tree.querySelector<HTMLAnchorElement>('a.row-main')?.click();
    if (event.key === 'Escape' && filter.value) {
      event.preventDefault();
      event.stopPropagation();
      filter.value = '';
      renderTree();
      filter.focus();
    }
  });
  const offline = h('div', { class: 'notice warn', hidden: true }, 'Connection lost. Keep typing: your edits stay in this tab and sync when it returns.');
  /** Shown while the project holds more than its owner's account allows. Nothing is lost; it only cannot grow. */
  const full = h('div', { class: 'notice warn', hidden: true });
  const allowance = (): string => (info.limits.plan === 'free' ? 'a free account' : 'this account');
  /** Where more room comes from, when it can be bought: a project's limits are its owner's. */
  const upgrade = (): string => (info.limits.plan !== 'free' || !info.sells ? '' : info.isOwner ? ' The paid plan allows more: see Plan in the account menu.' : ' The project’s owner can raise this with the paid plan.');
  let fullTimer: ReturnType<typeof setTimeout> | undefined;
  function showFull(): void {
    const encoder = new TextEncoder();
    let bytes = 0;
    for (const text of files.values()) bytes += encoder.encode(text.toString()).length;
    const said: string[] = [];
    if (fileCount() > info.limits.files) said.push(`This project has ${fileCount()} files, and ${allowance()} allows ${info.limits.files}. New files cannot be added until some are deleted.`);
    if (bytes > info.limits.bytes) said.push(`This project holds ${megabytes(bytes)} of text, and ${allowance()} allows ${megabytes(info.limits.bytes)}. You can still edit and delete, but changes that make it larger are not saved or sent to games until it is smaller.`);
    full.hidden = said.length === 0;
    put(full, said.join(' '), ...(said.length && upgrade() ? [' ', info.isOwner ? h('a', { href: '#/plan' }, 'See the paid plan.') : upgrade()] : []));
  }
  doc.on('update', () => { clearTimeout(fullTimer); fullTimer = setTimeout(showFull, 1500); });
  const crumb = h('span', { class: 'crumb' });
  const saved = h('span', { class: 'saved', role: 'status' });
  const typePick = h('select', { class: 'type-pick', 'aria-label': 'File type', title: 'What this file is: how it is highlighted and whether a game reads it as data', onchange: () => {
    if (!openPath || !info.canEdit) return;
    if (typePick.value === '') fileTypes.delete(openPath);
    else fileTypes.set(openPath, typePick.value);
  } });
  const gamePill = h('span', { class: 'pill', hidden: true });
  /** Send your own running game to the line the cursor is on. */
  /** The key of the line the cursor is on, or of the nearest line of dialogue above it. */
  function cursorKey(): string | null {
    if (!view) return null;
    let key: string | null = null;
    for (let n = view.state.doc.lineAt(view.state.selection.main.head).number; n >= 1 && !key; n--) {
      const line = view.state.doc.line(n);
      key = readLine(line.text, n - 1, line.from).key;
    }
    return key;
  }
  async function jumpGame(): Promise<void> {
    if (!view || !openPath) return;
    const key = cursorKey();
    if (!key) return void toast('Put the cursor on a line of dialogue first. A line typed a moment ago needs a second to be ready.', { error: true });
    try {
      const { games } = await api<{ games: number }>('POST', `/projects/${info.project.id}/jump`, { path: openPath, key });
      if (games > 0) toast('Sent to your game.');
      else toast('No game of yours is listening. Run the game with a read token marked as yours (Access, Read tokens), with a conversation from this file open.', { error: true });
    } catch (error) { toast(error instanceof Error ? error.message : 'The game could not be reached.', { error: true }); }
  }
  const viewPick = h('div', { class: 'seg', role: 'group', 'aria-label': 'View', hidden: true },
    ...(['Translate', 'Table', 'Visual', 'Board', 'View', 'Text'] as const).map((name) => h('button', { type: 'button', 'data-view': name, onclick: () => {
      if (openPath && isTranslation(openPath)) translateOff = name !== 'Translate';
      if (openPath && typeFor(openPath, settings()).format === 'markdown') {
        mdAsText = name === 'Text';
        localStorage.setItem('beeduck-md-view', mdAsText ? 'text' : 'visual');
        view?.dispatch({ effects: setVisual.of(!mdAsText) });
        showViewPick('markdown', false);
        view?.focus();
        return;
      }
      if (openPath && ['board', 'view'].includes(typeFor(openPath, settings()).format)) boardAsText = name === 'Text';
      else csvAsText = name === 'Text';
      if (openPath) void open(openPath);
    } }, name)));
  /** The view buttons a kind of file has, and which is pressed. */
  function showViewPick(format: string, asTable: boolean, translating: boolean | null = null): void {
    if (translating !== null) {
      for (const button of viewPick.querySelectorAll('button')) {
        button.hidden = !['Translate', 'Table', 'Text'].includes(button.dataset.view!);
        button.setAttribute('aria-pressed', String(button.dataset.view === (translating ? 'Translate' : asTable ? 'Table' : 'Text')));
      }
      return;
    }
    const shown = format === 'markdown' ? ['Visual', 'Text'] : format === 'board' ? ['Board', 'Text'] : format === 'view' ? ['View', 'Text'] : ['Table', 'Text'];
    const pressed = format === 'markdown' ? (mdAsText ? 'Text' : 'Visual') : format === 'board' || format === 'view' ? (boardAsText ? 'Text' : format === 'view' ? 'View' : 'Board') : asTable ? 'Table' : 'Text';
    for (const button of viewPick.querySelectorAll('button')) {
      button.hidden = !shown.includes(button.dataset.view!);
      button.setAttribute('aria-pressed', String(button.dataset.view === pressed));
    }
  }
  async function askGame(body: { back: true } | { set: { name: string; value: boolean | number | string } } | { seen: { key: string; on: boolean } } | { restart: { path: string; section: string | null } } | { stop: true } | { walk: { path: string; target: string; start: { section: string; picks: number[] } | null; acts: { choose?: string; picks: number[] }[] } }): Promise<void> {
    try {
      const { games } = await api<{ games: number }>('POST', `/projects/${info.project.id}/ask`, body);
      if (games === 0) toast('No game of yours is listening any more.', { error: true });
    } catch (error) { toast(error instanceof Error ? error.message : 'The game could not be reached.', { error: true }); }
  }
  // A dialogue file is played in one of two places, never both at once: here, without the game, or in your own running game.
  let gameMode = false;
  const playButton = h('button', { type: 'button', class: 'tool', hidden: true, 'aria-pressed': 'false', title: 'Play this file here, without the game', onclick: () => { if (playing) stopPlay(); else { gameMode = false; startPlay(); } } }, 'Preview');
  const gameButton = h('button', { type: 'button', class: 'tool', hidden: true, 'aria-pressed': 'false', title: 'Drive your own running game from here: go to a line, go back, start again, change what it holds', onclick: () => { if (gameMode) stopPlay(); else { playing = null; gameMode = true; renderPlay(); } } }, 'Game');
  /** Where links and search results were followed from, latest last, so one press goes back there. */
  const trail: { path: string; at: number }[] = [];
  const returnButton = h('button', { type: 'button', class: 'tool return', hidden: true, onclick: () => goBack() });
  function showReturn(): void {
    while (trail.length && !files.has(trail[trail.length - 1].path)) trail.pop();
    const last = trail[trail.length - 1];
    returnButton.hidden = !last;
    if (!last) return;
    const name = last.path.slice(last.path.lastIndexOf('/') + 1);
    returnButton.textContent = `← ${last.path === openPath ? 'Back' : name}`;
    returnButton.title = `Back to where you were${last.path === openPath ? '' : ` in ${last.path}`} (Alt+←)`;
  }
  function goBack(): boolean {
    showReturn();
    const last = trail.pop();
    if (!last) return false;
    if (last.path === openPath && !previewing) goToPlace(`@${last.at}`);
    else { wantedPlace = { path: last.path, anchor: `@${last.at}` }; goto(last.path); }
    showReturn();
    return true;
  }
  root.addEventListener('keydown', (event) => { if (event.altKey && event.key === 'ArrowLeft' && !event.ctrlKey && !event.metaKey && trail.length && goBack()) event.preventDefault(); });
  /** Where the Status menu of a dialogue file goes. */
  const statusSlot = h('span', { class: 'status-slot', hidden: true });
  const filebar = h('div', { class: 'filebar', hidden: true },
    h('div', { class: 'file-state' }, returnButton, crumb, h('span', { class: 'spacer' }), gamePill, saved),
    h('div', { class: 'file-actions' }, statusSlot, playButton, gameButton, viewPick, !sample && typePick));
  const banner = h('div', { class: 'notice', hidden: true });
  /** What the game said is wrong with the open file, in words, where a phone or a table can show it too. */
  const gameSays = h('div', { class: 'game-says', role: 'status', hidden: true });
  const stage = h('div', { class: 'stage' });
  const playBox = h('section', { class: 'talk-play', 'aria-label': 'Preview', hidden: true });
  // The row of a table someone stands in, for a comment on it.
  stage.addEventListener('focusin', (event) => {
    const field = event.target as HTMLElement;
    if (!(field instanceof HTMLInputElement) || !field.dataset.row || !openPath || !grid) return;
    const row = readCsv(files.get(openPath)?.toString() ?? '')[Number(field.dataset.row)];
    lastRow = Number(field.dataset.row) > 0 && row ? row.cells[0]?.value.trim() ?? null : null;
    showTarget();
  });
  const panel = h('aside', { class: 'panel', id: 'project-panel', hidden: true });
  const tabButtons = {} as Record<Tab, HTMLButtonElement>;
  const tabButton = (name: Tab, glyph: Parameters<typeof icon>[0], label: string): HTMLButtonElement =>
    tabButtons[name] = h('button', { type: 'button', class: 'tool', title: label, 'aria-label': label, 'aria-controls': 'project-panel', 'aria-pressed': 'false', onclick: () => showTab(tab === name ? null : name) }, icon(glyph), h('span', { class: 'label' }, label));
  const projectTitle = sample ? h('span', {class:'project-title'}, info.project.name) : h('a', { class: 'project-title', href: '#/', title: 'All projects' }, info.project.name);
  if (sample) { status.textContent = 'Local demo'; status.title = 'Edits stay in this tab until reload'; }
  const shell = h('div', { class: 'workspace' },
    h('header', { class: 'topbar' },
      fileToggle,
      !sample && h('a', { class: 'brand', href: '#/', title: 'All projects' }, h('img', { src: '/logo.svg', alt: 'BeeDuck', width: '22', height: '22' }), h('span', { class: 'brand-name' }, 'BeeDuck')),
      !sample && h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'),
      projectTitle,
      status, !info.canEdit && h('span', { class: 'pill', title: 'You can read this project. The owner decides who can change it.' }, 'View only'), peers, h('span', { class: 'spacer' }),
      tabButton('search', 'search', 'Search'), tabButton('links', 'link', 'Links'), tabButton('comments', 'comment', 'Comments'), tabButton('history', 'clock', 'History'), ...(sample?.controls ?? [tabButton('snapshots', 'tag', 'Snapshots'), tabButton('types', 'braces', 'File types'), tabButton('access', 'people', 'Access'),
      accountMenu(user)])),
    h('div', { class: 'scrim', onclick: () => drawer(false) }),
    tree,
    h('main', { class: 'main' }, offline, full, filebar, banner, gameSays, stage, playBox),
    panel);

  function drawer(open: boolean): void {
    const visible = open && narrow.matches;
    if (visible && tab) showTab(null);
    shell.classList.toggle('files-open', visible);
    tree.inert = narrow.matches && !visible;
    fileToggle.setAttribute('aria-expanded', String(visible));
    if (visible) tree.querySelector<HTMLElement>('.close-files')?.focus();
    shell.querySelector<HTMLElement>('.topbar')!.inert = visible || (narrow.matches && !!tab);
    shell.querySelector<HTMLElement>('.main')!.inert = visible || (narrow.matches && !!tab);
  }
  const resize = (): void => drawer(false);
  narrow.addEventListener('change', resize);
  resize();

  // ---- saving indicator ---------------------------------------------------

  function showSaved(text?: string): void {
    saved.textContent = text ?? (version ? `${sample ? 'Local' : 'Saved'} · version ${version}` : '');
  }

  doc.on('update', () => {
    // Not now: this can fire in the middle of an editor update, which may not be re-entered.
    setTimeout(dropStaleReport, 0);
    showSaved('Saving…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        if (sample) version = sample.save();
        else ({ project: { version } } = await api<ProjectInfo>('GET', `/projects/${projectId}`));
        showSaved();
        if (tab === 'history' || tab === 'links') void renderPanel();
        void checkReports();
      } catch { showSaved('Not saved yet. Will retry on the next edit.'); }
    }, 2600);
  });

  // ---- editor -------------------------------------------------------------

  function empty(...content: (Node | string)[]): void {
    opening++;
    view?.destroy();
    view = null;
    grid?.destroy();
    grid = null;
    openPath = null;
    previewing = null;
    playing = null;
    filebar.hidden = banner.hidden = playBox.hidden = true;
    put(stage, h('div', { class: 'empty' }, ...content));
    renderTree();
    if (tab === 'history' || tab === 'links') void renderPanel();
  }

  function restingState(): void {
    if (!(provider?.synced ?? true)) return empty(h('p', {}, 'Loading files…'));
    wasEmpty = files.size === 0;
    if (files.size > 0) {
      return empty(h('h2', {}, 'No file open'), h('p', {}, 'Choose a file from the list to start editing.'),
        h('button', { type: 'button', class: 'only-narrow', onclick: () => drawer(true) }, 'Show files'));
    }
    if (!info.canEdit) return empty(h('h2', {}, 'No files yet'), h('p', {}, 'This project is empty. Files appear here as soon as someone adds them.'));
    empty(h('h2', {}, 'Add the first file'),
      h('p', {}, 'Start with a working example or enter a file path below. Everyone in the project can see your changes.'),
      h('div', { class: 'starter-list' }, ...STARTERS.map(({ name, path, content }) =>
        h('button', { type: 'button', onclick: () => {
          if (!files.has(path)) files.set(path, new Y.Text(content));
          goto(path);
        } }, h('strong', {}, name), h('code', {}, path)))),
      inlineForm({ label: 'File path', placeholder: 'notes.txt', action: 'Create file', submit: (path) => createFile(path) }),
      h('a', { href: '/docs/godot', target: '_blank', rel: 'noopener' }, 'Connect your Godot project ↗'));
  }

  function mount(text: string, extensions: Extension[]): void {
    view?.destroy();
    grid?.destroy();
    grid = null;
    put(stage);
    view = new EditorView({ parent: stage, state: EditorState.create({ doc: text, extensions: [keymap.of([{ key: 'Mod-Enter', run: () => { if ((sample || playing) && !playButton.hidden && !previewing) { startPlay(true); return true; } if (gameButton.hidden) return false; void jumpGame(); return true; } }]), basicSetup, EditorView.contentAttributes.of({ 'aria-label': openPath ?? 'File editor' }), keymap.of([indentWithTab]), editorTheme, EditorView.lineWrapping, noteMarks(() => { if (tab !== 'comments') showTab('comments'); }), EditorView.updateListener.of((update) => { if (update.selectionSet || update.docChanged) showTarget(); if (update.docChanged) marksSoon(); }), ...extensions] }) });
    showGames();
    showWorld();
  }

  async function open(path: string): Promise<void> {
    const text = files.get(path);
    if (!text) {
      toast(`${path} does not exist in this project.`, { error: true });
      return goto(null);
    }
    // What is said about a file is read beside it, in the panel, not as a file of its own.
    if (isNotes(path) && files.has(notedPath(path))) { if (tab !== 'comments') showTab('comments'); return goto(notedPath(path)); }
    const turn = ++opening;
    const type = typeFor(path, settings());
    const extensions = await languageFor(type, () => engineMarks, (content) => shapeProblems(path, content), { host: markdownHost(path), visual: !mdAsText });
    if (turn !== opening) return;
    if (playing && openPath !== path) { playing = null; playBox.hidden = !gameMode; playButton.setAttribute('aria-pressed', 'false'); }
    openPath = path;
    openType = JSON.stringify(type);
    engineMarks = [];
    checkedText = null;
    gamePill.hidden = gameSays.hidden = true;
    renderTypePick();
    playButton.disabled = gameButton.disabled = false;
    previewing = null;
    banner.hidden = true;
    filebar.hidden = false;
    put(crumb, ...path.split('/').flatMap((part, i, all) => [h('span', { class: i === all.length - 1 ? 'leaf' : '' }, part), i < all.length - 1 && h('span', { class: 'sep' }, '/')]));
    showSaved();
    // A table is drawn only while it is small enough to draw; past that the file is shown as text.
    const tooLarge = type.format === 'csv' && !fitsTable(readCsv(text.toString()));
    viewPick.hidden = type.format === 'markdown' || type.format === 'board' || type.format === 'view' ? false : type.format !== 'csv' || tooLarge;
    if (tooLarge && !csvAsText) {
      banner.hidden = false;
      put(banner, h('span', {}, `This file has more than ${MAX_TABLE_CELLS.toLocaleString('en')} cells, which is too many to show as a table. It is shown as text.`));
    }
    const translating = type.format === 'csv' && isTranslation(path) && !translateOff && !tooLarge;
    const asTable = type.format === 'csv' && !csvAsText && !tooLarge && !translating;
    showViewPick(type.format, asTable, type.format === 'csv' && isTranslation(path) ? translating : null);
    if (translating) {
      view?.destroy();
      view = null;
      grid?.destroy();
      put(stage);
      grid = mountTranslation(stage, { path, text: () => files.get(path)?.toString() ?? '', readOnly: !info.canEdit, open: (target, key) => openAt(target, key),
        dialogues: () => { declarations(); return [...parsed].map(([at, entry]) => ({ path: at, talk: entry.talk })); },
        write: (edits) => { const into = files.get(path); if (into && info.canEdit) doc.transact(() => { for (const edit of [...edits].sort((a, b) => b.from - a.from)) { if (edit.to > edit.from) into.delete(edit.from, edit.to - edit.from); if (edit.insert) into.insert(edit.from, edit.insert); } }); } });
    } else if (type.format === 'board' && !boardAsText) {
      view?.destroy();
      view = null;
      grid?.destroy();
      put(stage);
      grid = mountBoard(stage, text, !info.canEdit, { page: { path, project: asProject, open: (target, anchor) => openAt(target, anchor) }, people: info.members.map((member) => member.login) });
    } else if (type.format === 'view' && !boardAsText) {
      view?.destroy();
      view = null;
      grid?.destroy();
      put(stage);
      grid = mountView(stage, { path, project: asProject, text: () => files.get(path)?.toString() ?? '', open: (target, anchor) => openAt(target, anchor), readOnly: !info.canEdit,
        write: (target, edits) => { if (isNotes(target) && !files.has(target) && files.has(notedPath(target)) && info.canEdit) files.set(target, new Y.Text()); const into = files.get(target); if (into && info.canEdit) doc.transact(() => { for (const edit of [...edits].sort((a, b) => b.from - a.from)) { if (edit.to > edit.from) into.delete(edit.from, edit.to - edit.from); if (edit.insert) into.insert(edit.from, edit.insert); } }); } });
    } else if (asTable) {
      view?.destroy();
      view = null;
      grid?.destroy();
      put(stage);
      grid = mountGrid(stage, text, !info.canEdit, { awareness, path }, () => { if (openPath === path) void open(path); }, (content) => shapeProblems(path, content));
    } else {
      mount(text.toString(), [keymap.of(yUndoManagerKeymap), language.of(extensions), yCollab(text, awareness, { undoManager: new Y.UndoManager(text) }),
        ...(info.canEdit ? [] : [EditorState.readOnly.of(true)])]);
    }
    statusSlot.hidden = !(view && type.format === 'talk' && info.canEdit);
    lastRow = null;
    refreshMarks();
    watchSchema(path);
    // A link from the game to a line: the address said which, and main.ts kept it for the file that opens.
    const at = sample ? null : sessionStorage.getItem('beeduck-at');
    if (at) { sessionStorage.removeItem('beeduck-at'); wantedPlace = { path, anchor: at }; }
    if (wantedPlace?.path === path) goToPlace(wantedPlace.anchor);
    wantedPlace = null;
    showReturn();
    drawer(false);
    renderTree();
    void checkReports();
    if (tab === 'history' || tab === 'links' || tab === 'comments') void renderPanel();
    if (sample) {
      if (!playButton.hidden && !playing) startPlay();
      sample.opened(path);
    } else if (matchMedia('(pointer: fine)').matches) view?.focus();
  }

  function replaceText(path: string, content: string): void {
    if (!info.canEdit) return;
    doc.transact(() => {
      let text = files.get(path);
      if (!text) files.set(path, text = new Y.Text());
      text.delete(0, text.length);
      text.insert(0, content);
    });
  }

  /** The text of a file at one of its versions; nothing if it was deleted then, or there was no version. */
  async function textAt(path: string, entry: HistoryEntry | null): Promise<string> {
    if (!entry || entry.deleted) return '';
    if (sample) return sample.history.get(path)?.find(e => e.version === entry.version)?.content ?? '';
    return (await api<{ content: string }>('GET', `/projects/${projectId}/file?path=${encodeURIComponent(path)}&version=${entry.version}`)).content;
  }

  /** Whether a version in the history is shown with what it changed marked. Kept for the visit. */
  let markChanges = true;
  /** Show a version of the open file. `since` is the version its changes are counted from: the one before it, or before its session. */
  async function preview(path: string, entry: HistoryEntry, since: HistoryEntry | null = null): Promise<void> {
    let content = '', before = '';
    try { [content, before] = await Promise.all([textAt(path, entry), textAt(path, since)]); } catch (e) { return toast(errorMessage(e), { error: true }); }
    const changes = lineChanges(before, content);
    const size = changeSize(changes);
    const extensions = await languageFor(typeFor(path, settings()));
    if (openPath !== path) return;
    if (playing) stopPlay();
    playButton.disabled = gameButton.disabled = true;
    previewing = entry;
    previewedSince = since;
    engineMarks = [];
    checkedText = null;
    gamePill.hidden = gameSays.hidden = true;
    viewPick.hidden = true;
    // As written, so that a changed line is a line: a document is not drawn as a page here.
    mount(content, [typeFor(path, settings()).format === 'markdown' ? await languageFor({ ...typeFor(path, settings()), format: '' }) : extensions, EditorState.readOnly.of(true), EditorView.editable.of(false), markChanges ? shownChanges(changes) : []]);
    if (markChanges && changes.length && view) {
      const first = view.state.doc.line(Math.min(view.state.doc.lines, changes[0].at + 1)).from;
      view.dispatch({ effects: EditorView.scrollIntoView(first, { y: 'start', yMargin: 80 }) });
    }
    banner.hidden = false;
    const toggle = h('input', { type: 'checkbox', checked: markChanges });
    toggle.addEventListener('change', () => { markChanges = toggle.checked; void preview(path, entry, since); });
    put(banner,
      h('span', {}, entry.deleted ? `Here the file was deleted, ${when(entry.created_at)}.` : `Viewing the file as it was ${when(entry.created_at)}. Read-only.`),
      !entry.deleted && h('span', { class: 'change-count', title: since ? 'Lines added and taken out since the version before' : 'The first version of this file' }, h('span', { class: 'plus' }, `+${size.added}`), ' ', h('span', { class: 'minus' }, `−${size.removed}`)),
      !entry.deleted && h('label', { class: 'check' }, toggle, ' Show changes'),
      h('span', { class: 'spacer' }),
      !entry.deleted && info.canEdit && h('button', { type: 'button', class: 'primary', onclick: () => {
        const before = files.get(path)?.toString() ?? '';
        replaceText(path, content);
        void open(path);
        toast(`Restored version ${entry.version} of ${path.split('/').at(-1)}.`, { action: { label: 'Undo', run: () => replaceText(path, before) } });
      } }, 'Restore this version'),
      h('button', { type: 'button', onclick: () => void open(path) }, 'Back to current'));
    void renderPanel();
  }

  // ---- what the game said -------------------------------------------------

  /**
   * Ask the server what a game engine reported about the open file. A report
   * is about one saved version of the text, so its marks are shown only while
   * the editor still holds exactly that text.
   */
  async function checkReports(): Promise<void> {
    if (sample) return;
    const path = openPath;
    if (!path || previewing || !(view || grid)) return;
    let found: FileStatus;
    try {
      found = await api<FileStatus>('GET', `/projects/${projectId}/reports?path=${encodeURIComponent(path)}`);
    } catch { return; }
    if (path !== openPath || previewing || !(view || grid)) return;
    const text = files.get(path)?.toString() ?? '';
    const report = found.report;
    let marks: Diagnostic[] = [];
    gamePill.hidden = !report;
    gameSays.hidden = !report || report.ok || report.diagnostics.length === 0;
    if (report) {
      const engine = typeof report.labels.engine === 'string' ? report.labels.engine : 'The game';
      const problems = report.diagnostics.length;
      gamePill.className = `pill ${report.ok ? 'ok' : 'bad'}`;
      gamePill.textContent = report.ok ? 'Game: passed' : `Game: ${problems === 1 ? '1 problem' : `${problems || 'has'} problems`}`;
      // Which commit of the game did the checking, when the game said: a failure from uncommitted game code may not be the content's.
      const commit = typeof report.labels.commit === 'string' ? ` Game code: commit ${report.labels.commit.slice(0, 12)}${report.labels.dirty === true ? ', with uncommitted changes' : ''}.` : '';
      gamePill.title = `${engine} checked version ${report.version} ${timeAgo(report.created_at)}.${commit}`
        + (report.ok ? '' : found.lastGood ? ` Games set to "last good" are using version ${found.lastGood}.` : ' No version of this file has passed yet.');
      const doc = (view?.state ?? EditorState.create({ doc: text })).doc;
      marks = report.diagnostics.map((diagnostic): Diagnostic => {
        const line = doc.line(Math.min(diagnostic.range.start.line, doc.lines - 1) + 1);
        const from = Math.min(line.from + diagnostic.range.start.character, line.to);
        const endLine = doc.line(Math.min(Math.max(diagnostic.range.end.line, diagnostic.range.start.line), doc.lines - 1) + 1);
        let to = Math.min(endLine.from + diagnostic.range.end.character, endLine.to);
        if (to <= from) to = line.to > from ? line.to : Math.min(from + 1, doc.length);
        return { from: Math.min(from, to), to, severity: diagnostic.severity === 1 ? 'error' : 'warning', message: diagnostic.message, source: engine };
      });
    }
    if (report && !gameSays.hidden) {
      const doc = (view?.state ?? EditorState.create({ doc: text })).doc;
      gameSays.replaceChildren(...marks.map((mark) => h('button', { type: 'button', class: 'game-problem', onclick: () => {
        if (!view) return;
        view.dispatch({ selection: { anchor: mark.from }, scrollIntoView: true });
        view.focus();
      } }, h('b', {}, `The game, line ${doc.lineAt(mark.from).number}:`), ` ${mark.message}`)));
    }
    const changed = JSON.stringify(marks) !== JSON.stringify(engineMarks);
    engineMarks = marks;
    checkedText = text;
    if (changed && view) relint(view);
  }

  /** The text moved on from what was checked: the game's marks no longer describe it. */
  function dropStaleReport(): void {
    if (checkedText === null || !openPath || (files.get(openPath)?.toString() ?? '') === checkedText) return;
    checkedText = null;
    gamePill.hidden = gameSays.hidden = true;
    if (engineMarks.length) {
      engineMarks = [];
      if (view) relint(view);
    }
  }

  // ---- schemas ------------------------------------------------------------

  /**
   * What the project's schemas say about this text: a data file is held to the
   * schema its type names, and a file that is some type's schema is checked
   * for rules the checker cannot apply.
   */
  function shapeProblems(path: string, content: string): Problem[] {
    const { types } = settings();
    const type = typeFor(path, settings());
    const found: Problem[] = [];
    if (types.some((entry) => entry.schema === path)) {
      try { JSON.parse(content); found.push(...schemaProblems(locateJson(content))); } catch { /* not JSON yet: the strict check says so */ }
    }
    if (type.format === 'talk') found.push(...[...variableProblems(parseTalk(content), path, declarations(), namedData()), ...importProblems(parseTalk(content), path, talkAt)].map((problem) => ({ ...problem, to: Math.min(problem.to, content.length), severity: 'error' as const })));
    if ((type.format === 'json' || type.format === 'csv') && type.schema && type.schema !== path) found.push(...schemaCheck(type.format, content, type.schema, files.get(type.schema)?.toString() ?? null));
    return found;
  }

  /** Start a schema file for a type, with one rule to show the way, and open it. */
  function createSchema(type: FileType): void {
    if (!type.schema || files.has(type.schema) || !info.canEdit) return;
    if (fileCount() >= info.limits.files) return void toast(`This project has ${fileCount()} files, and ${allowance()} allows ${info.limits.files}. Delete a file to add another.${upgrade()}`, { error: true });
    const one = { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } };
    const starter = type.format === 'csv'
      ? { description: `What every row of a ${type.name} file must look like. Each row is an object named by the header row.`, type: 'array', items: one }
      : { description: `What a ${type.name} file must look like.`, ...one };
    replaceText(type.schema, JSON.stringify(starter, null, 2) + '\n');
    goto(type.schema);
  }

  /** The schema of the open file changed under it: look at the open file again. */
  let watchedSchema: Y.Text | null = null;
  const schemaChanged = (): void => { if (view) relint(view); grid?.refresh(); };
  function watchSchema(path: string | null): void {
    watchedSchema?.unobserve(schemaChanged);
    const type = path ? typeFor(path, settings()) : null;
    watchedSchema = (type?.schema && files.get(type.schema)) || null;
    watchedSchema?.observe(schemaChanged);
  }

  // ---- file types ---------------------------------------------------------

  function renderTypePick(): void {
    if (!openPath) return;
    const { types, overrides } = settings();
    const byName = typeFor(openPath, { types, overrides: {} });
    const chosen = types.some((type) => type.id === overrides[openPath!]) ? overrides[openPath] : '';
    put(typePick,
      h('option', { value: '', selected: chosen === '' }, `Auto · ${byName.name}`),
      ...types.map((type) => h('option', { value: type.id, selected: chosen === type.id }, type.name)));
    typePick.value = chosen;
    typePick.disabled = !info.canEdit;
    playButton.hidden = typeFor(openPath, { types, overrides }).format !== 'talk';
    gameButton.hidden = !!sample || playButton.hidden;
    if (playButton.hidden && playing) stopPlay();
    else if (gameMode) renderPlay();
    showWorld();
  }

  /** Types or a file's choice changed, here or for a collaborator: bring the open editor in line. */
  async function typesChanged(): Promise<void> {
    cachedSettings = null;
    if (tab === 'types' && !(document.activeElement instanceof HTMLElement && panel.contains(document.activeElement))) void renderPanel();
    if (!openPath) return;
    renderTypePick();
    const path = openPath;
    const type = typeFor(path, settings());
    if (JSON.stringify(type) === openType) return;
    openType = JSON.stringify(type);
    const turn = opening;
    const extensions = await languageFor(type, () => engineMarks, (content) => shapeProblems(path, content), { host: markdownHost(path), visual: !mdAsText });
    if (turn !== opening || openPath !== path || JSON.stringify(type) !== openType) return;
    if (previewing) return;
    viewPick.hidden = type.format !== 'markdown' && (type.format !== 'csv' || !!view);
    showViewPick(type.format, !view);
    view?.dispatch({ effects: language.reconfigure(extensions) });
  }

  function saveTypes(types: FileType[]): void {
    if (!info.canEdit) return void toast(VIEW_ONLY, { error: true });
    settingsMap.set('types', JSON.stringify(types));
  }

  // ---- files --------------------------------------------------------------

  const goto = (path: string | null): void => {
    if (sample) return navigate(path);
    const hash = fileHash(projectId, path);
    if (location.hash === hash) navigate(path);
    else location.hash = hash;
  };

  function navigate(path: string | null): void {
    wantedPath = path;
    if (!(provider?.synced ?? true)) return;
    if (!path) return restingState();
    if (path !== openPath || previewing) void open(path);
  }

  function createFile(path: string, starter = ''): void {
    if (!info.canEdit) throw new Error(VIEW_ONLY);
    if (!files.has(path) && fileCount() >= info.limits.files) throw new Error(`This project has ${fileCount()} files, and ${allowance()} allows ${info.limits.files}. Delete a file to add another.${upgrade()}`);
    if (!validPath(path)) throw new Error(PATH_RULES);
    if (!files.has(path)) files.set(path, new Y.Text(starter));
    goto(path);
  }

  // ---- documents ----------------------------------------------------------

  /** The project as its documents see it: every file's text and kind, and the names dialogue has given. */
  const asProject: MarkdownProject = {
    paths: () => [...files.keys()],
    text: (path) => files.get(path)?.toString(),
    format: (path) => typeFor(path, settings()).format,
    names: () => new Map<string, Value | Data>([...startsNow(), ...dataNow()]),
  };
  const markdownHost = (path: string): MarkdownHost => ({ path, project: asProject, open: (target, anchor) => openAt(target, anchor), search: (words) => searchFor(words) });


  // ---- comments, and the status of dialogue lines ---------------------------------

  /** Comments are over the whole project in the panel, or over the open file. */
  let commentsAll = false;
  /** Each person's own choice not to see the stripes of line status. */
  let statusHidden = localStorage.getItem(`beeduck-status-${projectId}`) === 'hidden';
  /** The row of a table last stood in, by its first cell, for a comment on it. */
  let lastRow: string | null = null;
  const statusesNow = (): Statuses => { try { return cleanStatuses(JSON.parse(settingsMap.get('statuses') ?? 'null')); } catch { return DEFAULT_STATUSES; } };
  asProject.statuses = statusesNow;
  const notesOf = (path: string): Notes => readNotes(files.get(notesPath(path))?.toString());
  const short = (words: string, most = 60): string => (words.length > most ? `${words.slice(0, most - 1)}…` : words);

  /** Change what is kept beside a file. An editor's change is theirs to make; a viewer's comment goes through the server. */
  function writeNotes(path: string, make: (source: string) => TextEdit[]): void {
    if (!info.canEdit || !files.has(path)) return;
    doc.transact(() => {
      let into = files.get(notesPath(path));
      if (!into) files.set(notesPath(path), into = new Y.Text());
      for (const change of [...make(into.toString())].sort((a, b) => b.from - a.from)) { if (change.to > change.from) into.delete(change.from, change.to - change.from); if (change.insert) into.insert(change.from, change.insert); }
    });
  }
  async function say(path: string, on: Place, words: string, answering: string | null): Promise<boolean> {
    const said = { by: user.login, at: Date.now(), text: words.trim() };
    if (said.text === '') return false;
    if (info.canEdit) {
      writeNotes(path, (source) => (answering ? replyToThread(source, answering, said) : startThread(source, newNoteId((n) => Math.floor(Math.random() * n), new Set(readNotes(source).threads.map((thread) => thread.id))), on, said)));
      return true;
    }
    try { await api('POST', `/projects/${projectId}/comments`, { path, text: said.text, ...(answering ? { reply: answering } : { on }) }); return true; } catch (e) { toast(errorMessage(e), { error: true }); return false; }
  }

  /** What a new comment would be on: the line the cursor is in, the words selected, the row stood in, or the file. */
  function placeNow(): { on: Place; label: string } {
    if (!openPath) return { on: null, label: 'the whole file' };
    const format = typeFor(openPath, settings()).format;
    if (view) {
      const text = view.state.doc.toString();
      const chosen = view.state.selection.main;
      if (format === 'talk') {
        const line = parseTalk(text).lines.find((entry) => entry.from <= chosen.head && chosen.head <= entry.to && entry.key && (entry.kind === 'line' || entry.kind === 'choice'));
        if (line) return { on: { key: line.key! }, label: `line ${line.number + 1}: ${short(`${line.speaker ? `${line.speaker}: ` : ''}${line.text ?? ''}`, 48)}` };
      }
      if (!chosen.empty) return { on: quoteAt(text, chosen.from, chosen.to), label: `“${short(text.slice(chosen.from, chosen.to).replace(/\s+/g, ' '), 48)}”` };
    } else if (grid && format === 'csv' && lastRow !== null) return { on: { row: lastRow }, label: `the row ${short(lastRow, 40)}` };
    return { on: null, label: 'the whole file' };
  }

  /** Where in a file's text a thread is, and what to call the place. */
  function whereIs(path: string, thread: Thread, text: string, talk: Talk | null): { at: number; to: number; label: string; gone: boolean } {
    const on = thread.on;
    if (!on) return { at: -1, to: -1, label: 'The whole file', gone: false };
    if ('key' in on) {
      const line = talk?.lines.find((entry) => entry.key === on.key);
      return line ? { at: line.from, to: line.from, label: short(`${line.speaker ? `${line.speaker}: ` : ''}${line.text ?? ''}`), gone: false } : { at: -1, to: -1, label: '', gone: true };
    }
    if ('row' in on) {
      const at = typeFor(path, settings()).format === 'csv' ? placeOf(text, 'csv', on.row)?.at : undefined;
      return at === undefined ? { at: -1, to: -1, label: `Row ${on.row}`, gone: true } : { at, to: at, label: `Row ${short(on.row, 50)}`, gone: false };
    }
    const found = findQuote(text, on);
    return found ? { at: found.from, to: found.to, label: `“${short(on.quote.replace(/\s+/g, ' '))}”`, gone: false } : { at: -1, to: -1, label: `“${short(on.quote.replace(/\s+/g, ' '))}”`, gone: true };
  }
  function goToThread(path: string, thread: Thread): void {
    if (narrow.matches) showTab(null);
    const on = thread.on;
    if (!on) return openAt(path, '');
    if ('key' in on) return openAt(path, on.key);
    if ('row' in on) {
      openAt(path, on.row);
      // A table is not text with a caret: stand in the row's first cell.
      if (path === openPath && grid) { const rows = readCsv(files.get(path)?.toString() ?? ''); const row = rows.findIndex((entry, i) => i > 0 && entry.cells[0]?.value.trim() === on.row); stage.querySelector<HTMLInputElement>(`input[data-row="${row}"][data-column="0"]`)?.focus(); }
      return;
    }
    const found = findQuote(files.get(path)?.toString() ?? '', on);
    if (!found) return openAt(path, '');
    openAt(path, `@${found.from}`);
    if (path === openPath && view) view.dispatch({ selection: { anchor: found.from, head: found.to } });
  }

  /** The margin of the open text, worked out again: stripes of status, marks where comments are. */
  let marksTimer: ReturnType<typeof setTimeout> | undefined;
  function refreshMarks(): void {
    if (!view || !openPath || previewing || isNotes(openPath)) return;
    const path = openPath;
    const text = view.state.doc.toString();
    const format = typeFor(path, settings()).format;
    const notes = notesOf(path);
    const talk = format === 'talk' ? parseTalk(text) : null;
    const marks: Marks = { stripes: [], threads: [], quotes: [] };
    if (talk && !statusHidden && notes.lines.size > 0) {
      const statuses = statusesNow();
      for (const line of talk.lines) {
        if ((line.kind !== 'line' && line.kind !== 'choice') || !line.key || !(line.text ?? '').trim()) continue;
        const state = stateOfLine(notes.lines.get(line.key), line.text ?? '', statuses);
        marks.stripes.push({ at: line.from, color: state.status.color, changed: state.changed, title: `${state.status.name}${state.changed ? ', changed since' : ''}${state.owner ? ` · ${state.owner}` : ''}` });
      }
    }
    const counts = new Map<number, number>();
    for (const thread of notes.threads) {
      if (thread.archived) continue;
      const where = whereIs(path, thread, text, talk);
      if (where.gone || where.at < 0) continue;
      const lineFrom = view.state.doc.lineAt(Math.min(where.at, text.length)).from;
      counts.set(lineFrom, (counts.get(lineFrom) ?? 0) + 1);
      if (where.to > where.at) marks.quotes.push({ from: where.at, to: where.to });
    }
    marks.threads = [...counts].map(([at, count]) => ({ at, count }));
    view.dispatch({ effects: setMarks.of(marks) });
  }
  const marksSoon = (): void => { clearTimeout(marksTimer); marksTimer = setTimeout(refreshMarks, 250); };

  /** The lines of dialogue the selection touches, that have keys to note things by. */
  function chosenLines(): { key: string; words: string }[] {
    if (!view) return [];
    const ranges = view.state.selection.ranges;
    return parseTalk(view.state.doc.toString()).lines.filter((line) => (line.kind === 'line' || line.kind === 'choice') && line.key && ranges.some((range) => line.from <= range.to && range.from <= line.to))
      .map((line) => ({ key: line.key!, words: line.text ?? '' }));
  }
  function noteLines(change: { status?: string; owner?: string }): void {
    const path = openPath;
    const lines = chosenLines();
    if (!path || lines.length === 0) return void toast('Put the cursor on a line of dialogue, or select several. A line just typed takes a moment to be ready.');
    const statuses = statusesNow();
    // One change, each line's worked out against what the ones before it made of the file.
    doc.transact(() => { for (const line of lines) writeNotes(path, (source) => setLine(source, line.key, change, line.words, (id) => id === statuses.default, (id) => statuses.list.some((entry) => entry.id === id && entry.watch))); });
    if (statusHidden) { statusHidden = false; localStorage.removeItem(`beeduck-status-${projectId}`); }
    refreshMarks();
  }
  let editingStatuses = false;
  const statusTrigger = h('button', { type: 'button', class: 'tool', title: 'The status and the owner of the lines selected', 'aria-haspopup': 'true', 'aria-expanded': 'false' }, 'Status ▾');
  const statusMenu = menuButton(statusTrigger, (close) => {
    const statuses = statusesNow();
    const redraw = (): void => { statusTrigger.click(); statusTrigger.click(); };
    if (editingStatuses) {
      const save = (next: Statuses): void => { settingsMap.set('statuses', JSON.stringify(next)); redraw(); marksSoon(); };
      return [h('div', { class: 'menu-legend' }, 'The statuses of this project'),
        ...statuses.list.map((status, i) => h('div', { class: 'status-edit' },
          h('input', { type: 'text', value: status.name, 'aria-label': 'Name', maxlength: '24', onchange: (event: Event) => save({ ...statuses, list: statuses.list.map((entry, at) => (at === i ? { ...entry, name: (event.target as HTMLInputElement).value.trim() || entry.id } : entry)) }) }),
          h('select', { 'aria-label': `Colour of ${status.name}`, onchange: (event: Event) => save({ ...statuses, list: statuses.list.map((entry, at) => (at === i ? { ...entry, color: (event.target as HTMLSelectElement).value } : entry)) }) },
            ...STATUS_COLORS.map((color) => h('option', { value: color, selected: color === status.color ? '' : undefined }, color))),
          h('label', { class: 'status-check', title: 'New lines, and lines nothing is said about, have this status' }, h('input', { type: 'radio', name: 'status-default', checked: status.id === statuses.default ? '' : undefined, onchange: () => save({ ...statuses, default: status.id }) }), 'usual'),
          h('label', { class: 'status-check', title: 'Mark a line whose words change after it is given this status' }, h('input', { type: 'checkbox', checked: status.watch ? '' : undefined, onchange: (event: Event) => save({ ...statuses, list: statuses.list.map((entry, at) => (at === i ? { ...entry, watch: (event.target as HTMLInputElement).checked } : entry)) }) }), 'watch'),
          statuses.list.length > 1 && iconButton('trash', `Remove ${status.name}`, () => save({ list: statuses.list.filter((_, at) => at !== i), default: statuses.default === status.id ? statuses.list.find((_, at) => at !== i)!.id : statuses.default })))),
        h('div', { class: 'talk-starts' },
          statuses.list.length < 12 && h('button', { type: 'button', class: 'tool', onclick: () => { let n = statuses.list.length + 1; while (statuses.list.some((entry) => entry.id === `status${n}`)) n++; save({ ...statuses, list: [...statuses.list, { id: `status${n}`, name: 'New status', color: 'blue' }] }); } }, 'Add a status'),
          h('button', { type: 'button', class: 'tool', onclick: () => { editingStatuses = false; redraw(); } }, 'Done'))];
    }
    const lines = chosenLines();
    return [h('div', { class: 'menu-legend' }, lines.length === 0 ? 'No line of dialogue is selected' : lines.length === 1 ? 'This line is' : `These ${lines.length} lines are`),
      h('div', { class: 'talk-starts' }, ...statuses.list.map((status) => h('button', { type: 'button', class: 'tool', disabled: lines.length === 0, onclick: () => { close(); noteLines({ status: status.id }); } }, h('span', { class: `status-dot status-${status.color}` }), status.name))),
      h('div', { class: 'menu-legend' }, 'Whose to write'),
      (() => { const pick = h('select', { 'aria-label': 'Owner', disabled: lines.length === 0 }, h('option', { value: '', selected: '', disabled: '' }, 'Choose…'), h('option', { value: '-' }, 'Nobody'), ...info.members.map((member) => h('option', { value: member.login }, member.login)));
        pick.addEventListener('change', () => { close(); noteLines({ owner: pick.value === '-' ? '' : pick.value }); }); return pick; })(),
      h('div', { class: 'talk-starts' },
        h('button', { type: 'button', class: 'tool', onclick: () => { statusHidden = !statusHidden; if (statusHidden) localStorage.setItem(`beeduck-status-${projectId}`, 'hidden'); else localStorage.removeItem(`beeduck-status-${projectId}`); close(); refreshMarks(); } }, statusHidden ? 'Show the stripes' : 'Hide the stripes'),
        h('button', { type: 'button', class: 'tool', onclick: () => { editingStatuses = true; redraw(); } }, 'Edit statuses…'))];
  });
  statusMenu.classList.add('status-menu');
  statusSlot.append(statusMenu);

  /** A comment's words, with the people it names made to stand out. */
  function saidWords(words: string): Node[] {
    return words.split(/(@[A-Za-z0-9][A-Za-z0-9_-]{0,38})/).map((part, i) => (i % 2 ? h('b', { class: part.slice(1).toLowerCase() === user.login.toLowerCase() ? 'mention me' : 'mention' }, part) : document.createTextNode(part)));
  }
  function threadCard(path: string, thread: Thread, where: { label: string; gone: boolean }): HTMLElement {
    const spoken = (said: { by: string; at: number; text: string }): HTMLElement => h('div', { class: 'thread-said' }, h('div', { class: 'thread-by' }, h('b', {}, said.by || 'someone'), h('span', { class: 'note' }, timeAgo(said.at))), h('p', {}, ...saidWords(said.text)));
    const answer = h('input', { type: 'text', class: 'thread-answer', placeholder: 'Reply, then Enter', 'aria-label': 'Reply', maxlength: '4000' });
    const send = async (): Promise<void> => { const words = answer.value; if (words.trim() === '') return; answer.value = ''; if (!(await say(path, null, words, thread.id))) answer.value = words; };
    answer.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); void send(); } if (event.key === 'Escape' && answer.value === '') { event.stopPropagation(); box.hidden = true; } });
    // The field to answer in is out of the way until asked for.
    const box = h('div', { class: 'thread-reply', hidden: true }, answer);
    return h('article', { class: `thread${thread.archived ? ' archived' : ''}`, 'data-thread': thread.id },
      h('button', { type: 'button', class: `thread-on${where.gone ? ' gone' : ''}`, title: 'Go there', onclick: () => goToThread(path, thread) }, where.gone ? `${where.label ? `${where.label} · ` : ''}the text this was about is gone` : where.label),
      spoken(thread), ...thread.replies.map(spoken),
      h('div', { class: 'thread-acts' },
        !thread.archived && h('button', { type: 'button', class: 'quiet', onclick: () => { box.hidden = false; answer.focus(); } }, 'Reply'),
        info.canEdit && h('button', { type: 'button', class: 'quiet thread-archive', title: thread.archived ? 'Bring this thread back' : 'Put this thread away. It is kept, and History shows when.',
          onclick: () => writeNotes(path, (source) => archiveThread(source, thread.id, !thread.archived, { by: user.login, at: Date.now() })) }, thread.archived ? 'Restore' : 'Archive')),
      box);
  }
  /** The feed: only threads that name me, and those put away too. */
  let feedMine = false;
  let feedArchived = false;
  /** What counted as new when the feed was opened, kept while it stays open. */
  let feedSince: number | null = null;
  /**
   * When this person last looked: at the feed, and at each file's comments. Kept by the server, so it
   * is the same on every machine they use; nothing counts as new until the server has said.
   */
  let seen: { feed: number; files: Record<string, number> } = { feed: Date.now(), files: {} };
  let seenKnown = Boolean(sample);
  const seenAt = (): { feed: number; files: Record<string, number> } => seen;
  async function loadSeen(): Promise<void> {
    if (sample) return;
    try { seen = await api('GET', `/projects/${projectId}/seen`); seenKnown = true; showUnread(); if (tab === 'comments') renderThreads(); } catch { /* asked again when the page is next looked at */ }
  }
  void loadSeen();
  // Come back to after a while, perhaps having read them on another machine.
  const seenOnReturn = (): void => { if (!document.hidden) void loadSeen(); };
  document.addEventListener('visibilitychange', seenOnReturn);
  function markSeen(path: string | null): void {
    if (!seenKnown) return;
    // Said to the server only when it changes what counts as new.
    const news = everyThread().some((entry) => (path === null || entry.path === path) && entry.last.by !== user.login && entry.last.at > Math.max(seen.feed, seen.files[entry.path] ?? 0));
    if (path === null) { if (news || Object.keys(seen.files).length > 0) seen = { feed: Date.now(), files: {} }; } else if (news) seen.files[path] = Date.now();
    if (news && !sample) void api('POST', `/projects/${projectId}/seen`, { path }).catch(() => {});
    showUnread();
  }
  /** Every thread of the project, with the last thing said in it. */
  function everyThread(): { path: string; thread: Thread; last: { by: string; at: number; text: string } }[] {
    return [...files.keys()].filter((path) => isNotes(path) && files.has(notedPath(path))).flatMap((side) => notesOf(notedPath(side)).threads.map((thread) => ({ path: notedPath(side), thread, last: thread.replies.at(-1) ?? thread })));
  }
  /** On the Comments button: how many threads someone else has spoken in since this person looked. */
  function showUnread(): void {
    const button = tabButtons.comments;
    if (!button) return;
    const seen = seenAt();
    const count = !seenKnown ? 0 : everyThread().filter(({ path, thread, last }) => !thread.archived && last.by !== user.login && last.at > Math.max(seen.feed, seen.files[path] ?? 0)).length;
    let badge = button.querySelector<HTMLElement>('.badge');
    if (count === 0) return void badge?.remove();
    if (!badge) button.append(badge = h('span', { class: 'badge' }));
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.title = `${count} ${count === 1 ? 'thread has' : 'threads have'} something new`;
  }
  let threadsLater: ReturnType<typeof setTimeout> | undefined;
  function renderThreads(): void {
    const list = panel.querySelector<HTMLElement>('.thread-list');
    if (tab !== 'comments' || !list) return;
    // Not from under someone typing a reply.
    clearTimeout(threadsLater);
    if (list.contains(document.activeElement) && (document.activeElement as HTMLInputElement).value) { threadsLater = setTimeout(renderThreads, 1500); return; }
    const mine = (thread: Thread): boolean => [thread, ...thread.replies].some((said) => mentions(said.text).includes(user.login.toLowerCase()));
    const cardsFor = (path: string): { open: { thread: Thread; card: HTMLElement; at: number }[]; archived: HTMLElement[] } => {
      const text = (path === openPath && view ? view.state.doc.toString() : files.get(path)?.toString()) ?? '';
      const talk = typeFor(path, settings()).format === 'talk' ? parseTalk(text) : null;
      const open = [], archived = [];
      for (const thread of notesOf(path).threads) {
        const where = whereIs(path, thread, text, talk);
        const card = threadCard(path, thread, where);
        card.dataset.at = String(thread.at);
        if (thread.archived) archived.push(card); else open.push({ thread, card, at: where.gone ? Infinity : where.at });
      }
      return { open: open.sort((a, b) => a.at - b.at || a.thread.at - b.thread.at), archived };
    };
    if (commentsAll) {
      // The feed: every thread of the project, the one last spoken in first.
      const since = feedSince ?? seenAt().feed;
      if (seenKnown) feedSince = since;
      const all = everyThread().filter((entry) => (feedArchived || !entry.thread.archived) && (!feedMine || mine(entry.thread))).sort((a, b) => b.last.at - a.last.at);
      const toggle = (on: boolean, label: string, title: string, flip: () => void): HTMLElement => h('button', { type: 'button', class: 'tool', title, 'aria-pressed': String(on), onclick: () => { flip(); renderThreads(); } }, label);
      put(list, h('div', { class: 'feed-filters' }, toggle(feedMine, 'Names me', 'Only threads that name you', () => { feedMine = !feedMine; }), toggle(feedArchived, 'Archived too', 'Threads that were put away as well', () => { feedArchived = !feedArchived; })),
        all.length === 0 && h('p', { class: 'note' }, feedMine ? 'Nothing names you.' : 'Nothing has been said in this project yet.'),
        ...all.slice(0, 200).map(({ path, thread, last }) => {
          const text = files.get(path)?.toString() ?? '';
          const where = whereIs(path, thread, text, typeFor(path, settings()).format === 'talk' ? talkAt(path) ?? parseTalk(text) : null);
          const fresh = last.at > Math.max(since, seenAt().files[path] ?? 0) && last.by !== user.login;
          return h('button', { type: 'button', class: `feed-entry${thread.archived ? ' archived' : ''}`, 'data-thread': thread.id, onclick: () => { commentsAll = false; goToThread(path, thread); if (tab === 'comments') renderComments(); } },
            h('span', { class: 'feed-where' }, fresh && h('span', { class: 'feed-new', title: 'New since you last looked' }), h('b', {}, path), where.gone || !thread.on ? '' : ` · ${where.label}`),
            h('span', { class: 'feed-said' }, h('b', {}, `${last.by}: `), ...saidWords(short(last.text.replace(/\s+/g, ' '), 140))),
            h('span', { class: 'feed-foot note' }, timeAgo(last.at), thread.replies.length > 0 && ` · ${thread.replies.length} ${thread.replies.length === 1 ? 'reply' : 'replies'}`, mine(thread) && h('span', { class: 'pill' }, 'names you'), thread.archived && h('span', { class: 'pill' }, 'archived')));
        }));
      // Looked at: nothing in it is new the next time.
      markSeen(null);
      return;
    }
    if (!openPath || isNotes(openPath)) return put(list, h('p', { class: 'note' }, 'Open a file to see what has been said about it.'));
    const { open, archived } = cardsFor(openPath);
    markSeen(openPath);
    const kept = list.querySelector<HTMLDetailsElement>('details')?.open ?? false;
    put(list, open.length === 0 && h('p', { class: 'note' }, 'Nothing has been said about this file yet.'), ...open.map((entry) => entry.card),
      archived.length > 0 && h('details', { class: 'thread-archived', open: kept ? '' : undefined }, h('summary', {}, `Archived (${archived.length})`), ...archived));
  }
  function showTarget(): void {
    const target = panel.querySelector<HTMLElement>('.thread-target');
    if (tab === 'comments' && target) target.textContent = `On ${placeNow().label}`;
  }
  function renderComments(): void {
    // As in any place for messages: what has been said above, and the box to say more at the bottom.
    const words = h('textarea', { class: 'thread-words', rows: '2', placeholder: 'Comment. @name names someone.', 'aria-label': 'New comment', maxlength: '4000' });
    const send = async (): Promise<void> => {
      if (!openPath) return;
      const typed = words.value;
      if (typed.trim() === '') return void words.focus();
      const place = placeNow();
      words.value = '';
      if (!(await say(openPath, place.on, typed, null))) { words.value = typed; return; }
      // The new thread is where its line is in the file, which may not be the end: bring it into sight.
      setTimeout(() => { const list = panel.querySelector<HTMLElement>('.thread-list'); [...(list?.querySelectorAll<HTMLElement>(':scope > .thread') ?? [])].sort((a, b) => Number(b.dataset.at) - Number(a.dataset.at))[0]?.scrollIntoView({ block: 'nearest' }); }, 350);
    };
    // Enter sends, as it does wherever messages are typed; Shift and Enter is a new line.
    words.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); } });
    const scope = (all: boolean, label: string): HTMLElement => h('button', { type: 'button', 'aria-pressed': String(commentsAll === all), onclick: () => { commentsAll = all; feedSince = null; renderComments(); } }, label);
    panelFrame('Comments',
      h('div', { class: 'thread-list' }),
      !commentsAll && openPath && !isNotes(openPath) && h('div', { class: 'thread-new' }, h('p', { class: 'note thread-target' }), h('div', { class: 'thread-box' }, words, iconButton('send', 'Comment', () => void send(), 'primary thread-send'))));
    panel.querySelector('.panel-body')?.classList.add('comments-body');
    // Which comments, beside the panel's name.
    panel.querySelector('.panel-head h2')?.after(h('div', { class: 'seg comments-scope', role: 'group', 'aria-label': 'Which comments' }, scope(false, 'This file'), scope(true, 'All files')));
    showTarget();
    renderThreads();
  }

  /** Open a file at a place in it: a heading, a dialogue line's key or a label, a row of a table. */
  function openAt(path: string, anchor: string): void {
    if (openPath && !previewing && (path !== openPath || anchor !== '')) { trail.push({ path: openPath, at: view?.state.selection.main.head ?? 0 }); if (trail.length > 50) trail.shift(); }
    queueMicrotask(showReturn);
    if (path === openPath && !previewing) return goToPlace(anchor);
    wantedPlace = anchor ? { path, anchor } : null;
    goto(path);
  }

  function goToPlace(anchor: string): void {
    if (!view || !openPath || anchor === '') return;
    const text = view.state.doc.toString();
    const at = anchor.startsWith('@') ? Number(anchor.slice(1)) : placeOf(text, typeFor(openPath, settings()).format, anchor)?.at;
    if (at === undefined || !(at >= 0) || at > text.length) return;
    view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'start', yMargin: 40 }) });
    view.focus();
  }

  /** Other files changed: what the open document shows of them may read differently now. */
  let docsTimer: ReturnType<typeof setTimeout> | undefined;
  let unreadTimer: ReturnType<typeof setTimeout> | undefined;
  let panelTimer: ReturnType<typeof setTimeout> | undefined;
  doc.on('update', () => {
    clearTimeout(docsTimer);
    docsTimer = setTimeout(() => {
      if (openPath && !previewing && !view && (typeFor(openPath, settings()).format === 'view' || (isTranslation(openPath) && !translateOff))) grid?.refresh();
      if (!view || !openPath || previewing || typeFor(openPath, settings()).format !== 'markdown') return;
      view.dispatch({ effects: projectChanged.of(null) });
      relint(view);
    }, 400);
    marksSoon();
    if (tab === 'comments') { clearTimeout(threadsLater); threadsLater = setTimeout(renderThreads, 300); } else { clearTimeout(unreadTimer); unreadTimer = setTimeout(showUnread, 500); }
    if (tab === 'links' || (tab === 'search' && searchWords.trim() !== '')) { clearTimeout(panelTimer); panelTimer = setTimeout(() => { if (tab === 'links') void renderPanel(); else if (tab === 'search') { const list = panel.querySelector<HTMLElement>('.found-list'); if (list) renderSearch(list); } }, 600); }
  });

  function renameFile(from: string, to: string): void {
    if (!info.canEdit) throw new Error(VIEW_ONLY);
    if (to === from) return;
    if (!validPath(to)) throw new Error(PATH_RULES);
    if (files.has(to)) throw new Error(`${to} already exists.`);
    const wasOpen = openPath === from;
    selfChange = 'rename';
    const before = [...files.keys()];
    const renames = new Map([[from, to]]);
    const config = settings();
    doc.transact(() => {
      // Every document that links to the file keeps its link: the name written there follows the file.
      for (const path of before) {
        if (typeFor(path, config).format !== 'markdown') continue;
        const linking = files.get(path)!;
        const edits = retarget(path, linking.toString(), renames, before).sort((a, b) => b.at - a.at);
        for (const change of edits) { linking.delete(change.at, change.remove); linking.insert(change.at, change.insert); }
      }
      const text = new Y.Text();
      text.insert(0, files.get(from)?.toString() ?? '');
      files.set(to, text);
      files.delete(from);
      const chosen = fileTypes.get(from);
      if (chosen !== undefined) {
        fileTypes.set(to, chosen);
        fileTypes.delete(from);
      }
      // What is said about the file goes with it.
      const beside = files.get(notesPath(from));
      if (beside && !isNotes(from) && !files.has(notesPath(to))) { files.set(notesPath(to), new Y.Text(beside.toString())); files.delete(notesPath(from)); }
    });
    selfChange = null;
    if (wasOpen) goto(to);
  }

  function deleteFile(path: string): void {
    if (!info.canEdit) return;
    const content = files.get(path)?.toString() ?? '';
    const chosen = fileTypes.get(path);
    const beside = isNotes(path) ? undefined : files.get(notesPath(path))?.toString();
    selfChange = 'delete';
    doc.transact(() => {
      files.delete(path);
      fileTypes.delete(path);
      if (beside !== undefined) files.delete(notesPath(path));
    });
    selfChange = null;
    toast(`Deleted ${path}.`, { action: { label: 'Undo', run: () => {
      if (files.has(path)) return toast(`${path} exists again, so nothing was restored.`);
      replaceText(path, content);
      if (beside !== undefined && !files.has(notesPath(path))) replaceText(notesPath(path), beside);
      if (chosen !== undefined) fileTypes.set(path, chosen);
    } } });
  }

  // The inline field used for both "new file" and "rename". One element is kept
  // across re-renders so a collaborator's change does not wipe what is being typed.
  const editInput = h('input', { class: 'tree-input', 'aria-label': 'File path', autocomplete: 'off', spellcheck: 'false' });
  const editError = h('p', { class: 'field-error', role: 'alert', hidden: true });

  /** The kinds a new file can be made as, so nobody has to know the endings. A name typed with an ending needs none of this. */
  const NEW_KINDS = [
    { name: 'Dialogue', ending: 'bdtalk', starter: '' },
    { name: 'Table', ending: 'csv', starter: 'id,name\n' },
    { name: 'Data', ending: 'json', starter: '{\n}\n' },
    { name: 'Document', ending: 'md', starter: '# Title\n\n' },
    { name: 'Board', ending: 'board', starter: BOARD_STARTER },
    { name: 'View', ending: 'view', starter: VIEW_STARTER },
    { name: 'Translations', ending: 'translation.csv', starter: TRANSLATION_STARTER },
    { name: 'Script', ending: 'gd', starter: 'extends RefCounted\n\n' },
    { name: 'Text', ending: 'txt', starter: '' },
  ];
  /** The kind picked for the file being named, if one was. */
  let newKind: (typeof NEW_KINDS)[number] | null = null;
  const endingOf = (name: string): string => { const leaf = name.slice(name.lastIndexOf('/') + 1); return leaf.includes('.') ? leaf.slice(leaf.lastIndexOf('.') + 1).toLowerCase() : ''; };
  const kindPick = h('div', { class: 'kind-pick', role: 'group', 'aria-label': 'Kind of file' });
  function showKinds(): void {
    const ending = endingOf(editInput.value);
    put(kindPick, ...NEW_KINDS.map((kind) => {
      const button = h('button', { type: 'button', class: 'chip', title: `.${kind.ending}`, 'aria-pressed': String(ending ? ending === kind.ending : newKind === kind) }, kind.name);
      // On mousedown, and kept from taking the focus: leaving the name's box would end the naming.
      button.addEventListener('mousedown', (event) => {
        event.preventDefault();
        newKind = kind;
        const value = editInput.value;
        const leaf = value.slice(value.lastIndexOf('/') + 1);
        const stem = leaf.includes('.') ? value.slice(0, value.lastIndexOf('.')) : value;
        editInput.value = `${stem}.${kind.ending}`;
        editInput.focus();
        editInput.setSelectionRange(stem.lastIndexOf('/') + 1, stem.length);
        showKinds();
      });
      return button;
    }));
  }
  editInput.addEventListener('input', () => { if (edit?.kind === 'new') showKinds(); });

  function startEdit(next: Edit, value: string): void {
    filter.value = '';
    edit = next;
    newKind = null;
    editInput.value = value;
    editError.hidden = true;
    if (next.kind === 'new') showKinds();
    renderTree();
    editInput.focus();
    if (next.kind === 'rename') editInput.setSelectionRange(value.lastIndexOf('/') + 1, value.length);
  }

  function stopEdit(): void {
    edit = null;
    renderTree();
  }

  editInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.stopPropagation(); return stopEdit(); }
    if (event.key !== 'Enter' || !edit) return;
    const value = editInput.value.trim();
    try {
      if (edit.kind === 'new') {
        if (files.has(value)) throw new Error(`${value} already exists.`);
        const picked = newKind && endingOf(value) === newKind.ending ? newKind : null;
        createFile(value, picked?.starter ?? '');
      } else {
        renameFile(edit.path, value);
      }
      stopEdit();
    } catch (e) {
      editError.textContent = errorMessage(e);
      editError.hidden = false;
    }
  });
  editInput.addEventListener('blur', () => { if (!rendering && edit) stopEdit(); });

  function folderTree(): Folder {
    const query = filter.value.trim().toLowerCase();
    const top: Folder = { path: '', folders: new Map(), files: [] };
    for (const path of [...files.keys()].filter(validPath).sort((a, b) => a.localeCompare(b))) {
      // What is said about a file is not listed as a file, unless the file it was about is gone.
      if (isNotes(path) && files.has(notedPath(path))) continue;
      if (query && !path.toLowerCase().includes(query)) continue;
      let at = top;
      const parts = path.split('/');
      for (const part of parts.slice(0, -1)) {
        let next = at.folders.get(part);
        if (!next) at.folders.set(part, next = { path: `${at.path}${part}/`, folders: new Map(), files: [] });
        at = next;
      }
      at.files.push(path);
    }
    return top;
  }

  function renderFolder(folder: Folder, depth: number): Node[] {
    const indent = `padding-left:${8 + depth * 14}px`;
    const rows: Node[] = [];
    for (const [name, child] of folder.folders) {
      const isOpen = !!filter.value || !collapsed.has(child.path);
      rows.push(h('div', { class: 'row' },
        h('button', { type: 'button', class: 'row-main folder', style: indent, disabled: !!filter.value, 'aria-expanded': String(isOpen), onclick: () => {
          if (isOpen) collapsed.add(child.path); else collapsed.delete(child.path);
          renderTree();
        } }, icon('chevron'), h('span', { class: 'name' }, name)),
        info.canEdit && h('span', { class: 'row-actions' }, iconButton('plus', `New file in ${child.path}`, () => { collapsed.delete(child.path); startEdit({ kind: 'new' }, child.path); }))));
      if (isOpen) rows.push(...renderFolder(child, depth + 1));
    }
    for (const path of folder.files) {
      if (edit?.kind === 'rename' && edit.path === path) {
        rows.push(h('div', { class: 'row editing' }, editInput), editError);
        continue;
      }
      rows.push(h('div', { class: `row${path === openPath ? ' current' : ''}` },
        h('a', { class: 'row-main', style: indent, href: sample ? '#demo' : fileHash(projectId, path), title: path, 'aria-current': path === openPath ? 'page' : undefined,
          onclick: (event: MouseEvent) => { drawer(false); if (sample) event.preventDefault(); if (sample || path === openPath) navigate(path); },
          onkeydown: (event: KeyboardEvent) => {
            if (!info.canEdit) return;
            if (event.key === 'F2') startEdit({ kind: 'rename', path }, path);
            if (event.key === 'Delete') deleteFile(path);
          } }, icon('file'), h('span', { class: 'name' }, path.split('/').at(-1)!)),
        info.canEdit && h('span', { class: 'row-actions' },
          iconButton('pencil', `Rename or move ${path}`, () => startEdit({ kind: 'rename', path }, path)),
          iconButton('trash', `Delete ${path}`, () => deleteFile(path)))));
    }
    return rows;
  }

  function renderTree(): void {
    rendering = true;
    const hadFocus = document.activeElement === editInput;
    const filtering = document.activeElement === filter;
    const rows = renderFolder(folderTree(), 0);
    put(tree,
      h('div', { class: 'tree-head' }, h('span', {}, 'Files'),
        info.canEdit && h('button', { type: 'button', class: 'quiet', onclick: () => startEdit({ kind: 'new' }, openPath?.includes('/') ? openPath.slice(0, openPath.lastIndexOf('/') + 1) : '') }, icon('plus'), 'New file'),
        iconButton('close', 'Close files', () => { drawer(false); fileToggle.focus(); }, 'only-narrow close-files')),
      files.size > 0 && filter,
      edit?.kind === 'new' && h('div', { class: 'row editing' }, editInput),
      edit?.kind === 'new' && kindPick,
      edit?.kind === 'new' && editError,
      ...rows,
      !rows.length && !edit && h('p', { class: 'tree-note' }, filter.value ? 'No matching files.' : (provider?.synced ?? true) ? 'No files yet.' : 'Loading…'));
    if (hadFocus) editInput.focus();
    if (filtering) filter.focus({ preventScroll: true });
    rendering = false;
  }

  // ---- side panel ---------------------------------------------------------

  function showTab(next: Tab | null): void {
    // A token on show is put away whenever the panel closes or moves on, and an answer still on its way is ignored.
    if (next !== tab) { revealedToken = null; tokenAsk++; }
    if (next !== tab) feedSince = null;
    const previous = tab;
    tab = next;
    drawer(false);
    if (!next && previous && narrow.matches) tabButtons[previous].focus();
    if (!tab) put(panel);
    for (const [name, button] of Object.entries(tabButtons)) button.setAttribute('aria-pressed', String(name === tab));
    panel.hidden = !tab;
    if (tab) void renderPanel();
  }

  function panelFrame(title: string, ...body: (Node | string | false | null | undefined)[]): void {
    const firstOpen = !panel.firstChild;
    panel.setAttribute('aria-label', title);
    put(panel, h('div', { class: 'panel-head' }, h('h2', {}, title), iconButton('close', 'Close panel', () => showTab(null))), h('div', { class: 'panel-body' }, ...body));
    if (firstOpen && narrow.matches) panel.querySelector('button')?.focus();
  }

  async function refreshInfo(): Promise<void> {
    info = await api<ProjectInfo>('GET', `/projects/${projectId}`);
    version = info.project.version;
  }

  /** What is being looked for in the Search panel. */
  let searchWords = '';
  function renderSearch(list: HTMLElement): void {
    const found = search(searchWords, asProject, 300);
    const byFile = new Map<string, typeof found>();
    for (const entry of found) byFile.set(entry.path, [...(byFile.get(entry.path) ?? []), entry]);
    put(list,
      searchWords.trim() !== '' && h('p', { class: 'note' }, found.length === 0 ? 'Nothing found.' : `${found.length >= 300 ? 'The first 300 places' : found.length === 1 ? '1 place' : `${found.length} places`} in ${byFile.size === 1 ? '1 file' : `${byFile.size} files`}.`),
      ...[...byFile].map(([path, entries]) => h('div', { class: 'found' },
        h('button', { type: 'button', class: 'found-file', onclick: () => openAt(path, '') }, path),
        ...entries.slice(0, 40).map((entry) => {
          const start = Math.max(0, entry.from - 30);
          return h('button', { type: 'button', class: 'found-line', title: `Line ${entry.line}`, onclick: () => { if (narrow.matches) showTab(null); openAt(path, `@${entry.at}`); } },
            h('span', { class: 'found-number' }, String(entry.line)),
            h('span', {}, (start > 0 ? '…' : '') + entry.text.slice(start, entry.from), h('mark', {}, entry.text.slice(entry.from, entry.to)), entry.text.slice(entry.to, entry.to + 80)));
        }))));
  }
  function searchFor(words: string): void {
    searchWords = words;
    if (tab === 'search') void renderPanel(); else showTab('search');
  }

  async function renderPanel(): Promise<void> {
    const showing = tab;
    if (showing === 'comments') return renderComments();
    if (showing === 'search') {
      const list = h('div', { class: 'found-list' });
      const input = h('input', { type: 'search', class: 'file-filter', value: searchWords, placeholder: 'Words, or #tag', 'aria-label': 'Search the project', autocomplete: 'off', spellcheck: 'false' });
      input.addEventListener('input', () => { searchWords = input.value; renderSearch(list); });
      panelFrame('Search', input, list);
      renderSearch(list);
      if (!narrow.matches || searchWords === '') input.focus();
      return;
    }
    if (showing === 'links') {
      const path = openPath;
      if (!path) return panelFrame('Links', h('p', { class: 'note' }, 'Open a file to see its headings and what links to it.'));
      const text = files.get(path)?.toString() ?? '';
      const isDocument = typeFor(path, settings()).format === 'markdown';
      const headings = isDocument ? headingsIn(text) : [];
      const top = Math.min(6, ...headings.map((heading) => heading.level));
      const from = backlinks(path, asProject);
      const tags = isDocument ? tagsOf(text) : [];
      const out = isDocument ? linksIn(text).filter((link) => link.target !== '') : [];
      const paths = [...files.keys()];
      return panelFrame('Links',
        isDocument && h('h3', {}, 'Outline'),
        isDocument && (headings.length ? h('div', { class: 'outline' }, ...headings.map((heading) =>
          h('button', { type: 'button', class: 'outline-item', style: `padding-left: ${10 + (heading.level - top) * 14}px`, onclick: () => { if (narrow.matches) showTab(null); openAt(path, `@${heading.from}`); } }, heading.text || '(no words)')))
          : h('p', { class: 'note' }, 'No headings. A line that starts with # is one.')),
        h('h3', {}, 'Linked from'),
        from.length ? h('div', { class: 'found-list' }, ...from.map((link) => h('button', { type: 'button', class: 'found-line', onclick: () => { if (narrow.matches) showTab(null); openAt(link.path, `@${link.from}`); } },
          h('span', { class: 'found-number' }, link.path.slice(link.path.lastIndexOf('/') + 1).replace(/\.md$/, '')), h('span', {}, link.line.length > 120 ? `${link.line.slice(0, 120)}…` : link.line))))
          : h('p', { class: 'note' }, `Nothing links here yet. In a document, type [[ and choose ${path.slice(path.lastIndexOf('/') + 1)}.`),
        isDocument && out.length > 0 && h('h3', {}, 'Links to'),
        isDocument && out.length > 0 && h('div', { class: 'found-list' }, ...[...new Map(out.map((link) => [`${link.target}#${link.anchor}`, link])).values()].map((link) => {
          const target = resolveLink(link, path, paths);
          return h('button', { type: 'button', class: `found-line${target === null ? ' broken' : ''}`, disabled: target === null, title: target ?? 'No such file', onclick: () => { if (narrow.matches) showTab(null); if (target !== null) openAt(target, link.anchor); } },
            h('span', {}, link.target + (link.anchor ? ` › ${link.anchor}` : '')));
        })),
        tags.length > 0 && h('h3', {}, 'Tags'),
        tags.length > 0 && h('div', { class: 'chips' }, ...tags.map((tag) => h('button', { type: 'button', class: 'chip', onclick: () => searchFor(`#${tag}`) }, `#${tag}`))));
    }
    if (showing === 'history') {
      const path = openPath;
      if (!path) return panelFrame('History', h('p', { class: 'note' }, 'Open a file to see its earlier versions.'));
      let entries: HistoryEntry[] = [];
      try {
        if (sample) entries = sample.history.get(path) ?? [];
        else ({ history: entries } = await api('GET', `/projects/${projectId}/history?path=${encodeURIComponent(path)}`));
      } catch (e) { return panelFrame('History', h('p', { class: 'field-error' }, errorMessage(e))); }
      if (tab !== showing || path !== openPath) return;
      panelFrame('History',
        h('p', { class: 'note' }, `How ${path.slice(path.lastIndexOf('/') + 1)} came to be as it is. Choose a time to see what changed then. After a day, saves are kept by the hour; after a month, by the day.`),
        h('ol', { class: 'list' },
          h('li', {}, h('button', { type: 'button', class: 'item', 'aria-current': String(!previewing), onclick: () => { if (sample) showTab(null); void open(path); } },
            h('strong', {}, 'Current'), h('small', {}, sample ? 'Your local edits' : 'The live file everyone is editing'))),
          ...sessionsOf(entries).map(({ saves, since }) => {
            const newest = saves[0], oldest = saves[saves.length - 1];
            const authors = [...new Set(saves.flatMap((save) => save.authors))].sort();
            const opened = openSessions.has(newest.version);
            const show = (entry: HistoryEntry, from: HistoryEntry | null): void => { if (sample || narrow.matches) showTab(null); void preview(path, entry, from); };
            return h('li', { class: 'session' },
              h('button', { type: 'button', class: 'item', title: `Version ${newest.version}`, 'aria-current': String(previewing?.version === newest.version && previewedSince?.version === since?.version), onclick: () => show(newest, since) },
                h('strong', {}, `${when(oldest.created_at, newest.created_at)}${newest.deleted ? ' · deleted' : ''}`),
                h('small', {}, `${authors.join(', ') || 'unknown'} · ${timeAgo(newest.created_at)}`)),
              saves.length > 1 && h('button', { type: 'button', class: 'session-saves', 'aria-expanded': String(opened), onclick: () => { if (opened) openSessions.delete(newest.version); else openSessions.add(newest.version); void renderPanel(); } }, `${opened ? '▾' : '▸'} ${saves.length} saves`),
              opened && h('ol', { class: 'list' }, ...saves.map((save, i) => h('li', {}, h('button', { type: 'button', class: 'item', title: `Version ${save.version}`, 'aria-current': String(previewing?.version === save.version && previewedSince?.version === (saves[i + 1] ?? since)?.version), onclick: () => show(save, saves[i + 1] ?? since) },
                h('strong', {}, `${when(save.created_at)}${save.deleted ? ' · deleted' : ''}`), h('small', {}, save.authors.join(', ') || 'unknown'))))));
          })),
        !entries.length && h('p', { class: 'note' }, 'Nothing saved for this file yet.'));
    } else if (showing === 'snapshots') {
      try { await refreshInfo(); } catch { /* show what we have */ }
      if (tab !== showing) return;
      panelFrame('Snapshots',
        h('p', { class: 'note' }, 'A snapshot names the project as it is right now, so a playtest or build can load exactly that state later.'),
        info.canEdit && inlineForm({ label: 'Snapshot name', placeholder: 'playtest-1', action: 'Create', hint: 'Letters, digits, dots, dashes and underscores.', submit: async (name) => {
          const made = await api('POST', `/projects/${projectId}/snapshots`, { name });
          toast(`Snapshot ${made.name} created at version ${made.version}.`);
          await renderPanel();
        } }),
        h('ul', { class: 'list' }, ...info.snapshots.map((snap) => h('li', { class: 'item static' },
          h('span', {}, h('strong', {}, snap.name), h('small', {}, `Version ${snap.version} · ${timeAgo(snap.created_at)}`)),
          h('a', { class: 'icon-button', href: `/api/projects/${projectId}/export.zip?snapshot=${encodeURIComponent(snap.name)}`, title: `Download ${snap.name} as a zip`, 'aria-label': `Download ${snap.name} as a zip` }, icon('download'))))),
        !info.snapshots.length && h('p', { class: 'note' }, 'No snapshots yet.'),
        h('h3', {}, 'Export'),
        h('a', { class: 'button', href: `/api/projects/${projectId}/export.zip` }, icon('download'), 'Download current files (.zip)'));
    } else if (showing === 'types') {
      const available = await grammars();
      if (tab !== showing) return;
      const { types, overrides } = settings();
      const paths = [...files.keys()].filter(validPath);
      const usedBy = (type: FileType): number => paths.filter((path) => typeFor(path, { types, overrides }).id === type.id).length;
      const isDefault = JSON.stringify(types) === JSON.stringify(DEFAULT_TYPES);

      /** Save one changed type and redraw, keeping the keyboard where it was. */
      const change = (id: string, patch: Partial<FileType>): void => {
        const next = settings().types.map((type) => (type.id === id ? cleanType({ ...type, ...patch }) : type));
        if (next.some((type) => type === null)) return;
        const field = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.field : undefined;
        saveTypes(next as FileType[]);
        cachedSettings = null;
        void renderPanel().then(() => { if (field) panel.querySelector<HTMLElement>(`[data-field="${field}"]`)?.focus(); });
      };

      /** A type whose every pattern names a file the engine loads itself. */
      const engineOnly = (type: FileType): boolean => type.patterns.length > 0 && type.patterns.every((pattern) => !takenLive(pattern));
      const card = (type: FileType, index: number): HTMLElement => {
        const open = expandedType === type.id;
        const grammarName = available.find((grammar) => grammar.id === type.grammar)?.name ?? (type.grammar ? `${type.grammar} (not installed)` : 'no highlighting');
        const summary = [type.patterns.join(', ') || 'no pattern', grammarName, type.format ? `${type.format.toUpperCase()} data` : null, engineOnly(type) ? 'not taken live' : null].filter(Boolean).join(' · ');
        const head = h('button', { type: 'button', class: 'item', 'aria-expanded': String(open), onclick: () => { expandedType = open ? null : type.id; void renderPanel(); } },
          h('strong', {}, type.name), h('small', {}, summary));
        if (!open) return h('li', {}, head);

        const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
        const fail = (message: string): void => { error.textContent = message; error.hidden = false; };
        const name = h('input', { id: 'type-name', 'data-field': 'name', value: type.name, maxlength: '40', autocomplete: 'off', onchange: () => {
          if (!name.value.trim()) return fail('Give the type a name.');
          change(type.id, { name: name.value.trim() });
        } });
        const patterns = h('input', { id: 'type-patterns', 'data-field': 'patterns', value: type.patterns.join(', '), placeholder: '*.enemy, bosses/*.txt', autocomplete: 'off', spellcheck: 'false', onchange: () => {
          const list = patterns.value.split(',').map((pattern) => pattern.trim()).filter(Boolean);
          if (list.length > 16 || !list.every(validPattern)) return fail('Patterns are separated by commas, at most 16, each up to 100 characters.');
          change(type.id, { patterns: list });
        } });
        const grammar = h('select', { id: 'type-grammar', 'data-field': 'grammar', onchange: () => change(type.id, { grammar: grammar.value }) },
          h('option', { value: '' }, 'None (plain text)'),
          ...available.map((entry) => h('option', { value: entry.id }, entry.name)),
          type.grammar && !available.some((entry) => entry.id === type.grammar) && h('option', { value: type.grammar }, `${type.grammar} (not installed)`));
        grammar.value = type.grammar;
        const format = h('select', { id: 'type-format', 'data-field': 'format', onchange: () => change(type.id, { format: format.value as FileType['format'] }) },
          h('option', { value: '' }, 'Text (not data)'), h('option', { value: 'json' }, 'JSON'), h('option', { value: 'csv' }, 'CSV'), h('option', { value: 'talk' }, 'BeeDuck Talk (dialogue)'), h('option', { value: 'markdown' }, 'Markdown (a document)'), h('option', { value: 'board' }, 'Board (columns of cards)'), h('option', { value: 'view' }, 'View (a question about other files)'));
        format.value = type.format;
        const schema = h('input', { id: 'type-schema', 'data-field': 'schema', value: type.schema ?? '', placeholder: 'schemas/enemy.schema.json', autocomplete: 'off', spellcheck: 'false', disabled: !type.format || type.format === 'talk', onchange: () => {
          const value = schema.value.trim();
          if (value && !validSchemaPath(value)) return fail(PATH_RULES);
          change(type.id, { schema: value || undefined });
        } });
        const move = (by: number): void => {
          const next = [...settings().types];
          const at = next.findIndex((entry) => entry.id === type.id);
          if (at < 0 || at + by < 0 || at + by >= next.length) return;
          [next[at], next[at + by]] = [next[at + by], next[at]];
          saveTypes(next);
          cachedSettings = null;
          void renderPanel();
        };
        const count = usedBy(type);
        return h('li', { class: 'type-card' }, head,
          h('div', { class: 'type-form' },
            h('label', { for: 'type-name' }, 'Name'), name,
            h('label', { for: 'type-patterns' }, 'Files it matches'), patterns,
            h('p', { class: 'field-hint' }, 'Patterns separated by commas. *.enemy matches by file name; bosses/*.txt matches the whole path.'),
            h('label', { for: 'type-grammar' }, 'Highlighting'), grammar,
            h('label', { for: 'type-format' }, 'Stored as'), format,
            h('p', { class: 'field-hint' }, 'JSON and CSV files are checked as you type, and a game can read them as properties.'),
            h('label', { for: 'type-schema' }, 'Schema'), schema,
            h('p', { class: 'field-hint' }, type.format ? 'The path of a JSON Schema file in this project. Files of this type are checked against it: which properties they need, and what values are allowed. ' : 'Only JSON and CSV types can have a schema.',
              type.format && type.schema && !files.has(type.schema) && info.canEdit && h('button', { type: 'button', class: 'link', onclick: () => createSchema(type) }, `Create ${type.schema}`)),
            engineOnly(type) ? h('p', { class: 'field-hint' }, 'The engine loads these files itself from the game’s folder, so a running game does not take changes to them. Edit them here, then run beeduck pull.') : null,
            // Code is the one kind of file where "live" means running what someone else just typed.
            type.patterns.some((pattern) => pattern.endsWith('.gd')) ? h('p', { class: 'field-hint' }, 'These are scripts. A game that loads them with BeeDuck.load_script() runs each edit as it is made, on every teammate’s computer, in debug builds. Everyone who can edit this project can change code that runs there, as everyone who can push to your repository can. A game turns this off with the project setting beeduck/live_scripts.') : null,
            error,
            h('p', { class: 'field-hint' }, `${count === 1 ? '1 file is' : `${count} files are`} this type now.`),
            h('div', { class: 'field-row' },
              h('button', { type: 'button', disabled: index === 0, title: 'Earlier types win when two match the same file', onclick: () => move(-1) }, 'Move up'),
              h('button', { type: 'button', disabled: index === types.length - 1, onclick: () => move(1) }, 'Move down'),
              h('button', { type: 'button', class: 'danger', onclick: () => {
                const before = settings().types;
                saveTypes(before.filter((entry) => entry.id !== type.id));
                expandedType = null;
                cachedSettings = null;
                void renderPanel();
                toast(`Removed the type ${type.name}.`, { action: { label: 'Undo', run: () => saveTypes(before) } });
              } }, 'Remove'))));
      };

      panelFrame('File types',
        h('p', { class: 'note' }, 'A file type says how files are highlighted and whether a game can read them as data. A game in development takes changes to every file as they are made, except files the engine loads itself. The first type in the list that matches a file wins. One file can also be given a type from the bar above the editor.'),
        !info.canEdit && h('p', { class: 'note' }, 'You can look at the file types. Only people who can edit the project can change them.'),
        info.canEdit && h('div', { class: 'field-row' },
          h('button', { type: 'button', class: 'primary', onclick: () => {
            const before = settings().types;
            if (before.length >= 64) return toast('A project can have at most 64 file types.', { error: true });
            let id = '';
            do id = `type-${Math.random().toString(36).slice(2, 8)}`; while (before.some((type) => type.id === id));
            saveTypes([{ id, name: 'New type', patterns: [], grammar: '', format: '' }, ...before]);
            expandedType = id;
            cachedSettings = null;
            void renderPanel().then(() => panel.querySelector<HTMLInputElement>('[data-field="name"]')?.select());
          } }, icon('plus'), 'Add a type'),
          !isDefault && h('button', { type: 'button', onclick: () => {
            const before = settings().types;
            saveTypes(DEFAULT_TYPES);
            expandedType = null;
            cachedSettings = null;
            void renderPanel();
            toast('File types are back to the defaults.', { action: { label: 'Undo', run: () => saveTypes(before) } });
          } }, 'Reset to defaults')),
        h('ol', { class: 'list' }, ...types.map(card)),
        !types.length && h('p', { class: 'note' }, 'No types: every file is plain text.'));
      if (!info.canEdit) for (const field of panel.querySelectorAll<HTMLInputElement>('.panel-body input, .panel-body select, .panel-body textarea')) field.disabled = true;
    } else if (showing === 'access') {
      let tokens: Token[] = [];
      try {
        await refreshInfo();
        ({ tokens } = await api('GET', `/projects/${projectId}/tokens`));
      } catch { /* show what we have */ }
      if (tab !== showing) return;
      const owner = info.members.find((m) => m.owner)?.login;
      // Only the owner can make a token that belongs to nobody, for a machine that builds or checks the game.
      const tokenKind = info.isOwner ? h('select', { 'aria-label': 'Whose token' }, h('option', { value: 'mine' }, 'Mine'), h('option', { value: 'shared' }, 'Build machine')) : null;
      const newRole = h('select', { 'aria-label': 'What they can do' }, h('option', { value: 'editor' }, 'Can edit'), h('option', { value: 'viewer' }, 'Can view'));
      const example = revealedToken && `curl -H "Authorization: Bearer ${revealedToken}" \\\n  ${location.origin}/raw/${projectId}/manifest`;
      panelFrame('Access',
        h('h3', {}, 'People'),
        h('ul', { class: 'list' }, ...info.members.map((m) => h('li', { class: 'item static' },
          h('span', { class: 'person' }, h('span', { class: 'avatar', style: `background:${colorFor(m.login)}` }, m.login[0].toUpperCase()), m.login),
          m.owner ? h('small', {}, 'Owner')
            : info.isOwner ? h('select', { class: 'role-pick', 'aria-label': `What ${m.login} can do`, onchange: async (event: Event) => {
                const role = (event.currentTarget as HTMLSelectElement).value;
                try {
                  await api('PATCH', `/projects/${projectId}/members/${encodeURIComponent(m.login)}`, { role });
                  toast(role === 'viewer' ? `${m.login} can now only view this project.` : `${m.login} can now edit this project.`);
                } catch (e) { toast(errorMessage(e), { error: true }); }
                await renderPanel();
              } }, h('option', { value: 'editor', selected: m.role !== 'viewer' }, 'Can edit'), h('option', { value: 'viewer', selected: m.role === 'viewer' }, 'Can view'))
            : h('small', {}, m.role === 'viewer' ? 'Can view' : 'Can edit'),
          m.owner ? null
            : info.isOwner || m.login === user.login ? confirmButton(m.login === user.login ? 'Leave' : 'Remove', m.login === user.login ? 'Leave project' : `Remove ${m.login}`, async () => {
                try {
                  await api('DELETE', `/projects/${projectId}/members/${encodeURIComponent(m.login)}`);
                  if (m.login === user.login) { location.hash = ''; return; }
                  toast(`${m.login} can no longer open this project.`);
                } catch (e) { toast(errorMessage(e), { error: true }); }
                await renderPanel();
              })
            : null))),
        info.isOwner
          ? inlineForm({ label: 'Add a person', placeholder: 'their user name', action: 'Add', extra: newRole, hint: 'Ask them to sign in once first. Viewers can read all files. Editors can change every file, including code that reaches running games. Only grant editing to people you trust with your repository.', submit: async (login) => {
              const role = newRole.value;
              await api('POST', `/projects/${projectId}/members`, { login: login.toLowerCase(), role });
              toast(role === 'viewer' ? `${login} can now view this project.` : `${login} can now edit this project.`);
              await renderPanel();
            } })
          : h('p', { class: 'note' }, `Only the owner${owner ? ` (${owner})` : ''} can add people.`),
        h('h3', {}, 'Read tokens'),
        h('a', { href: '/docs/godot', target: '_blank', rel: 'noopener' }, 'Connect a game with the Godot addon ↗'),
        h('p', { class: 'note' }, 'A token lets your game read this project on your computer. It cannot edit. Each person makes their own, and it stops working if they leave the project.',
          info.isOwner ? ' As the owner you see everyone’s tokens and can revoke any of them.' : ''),
        revealedToken && h('div', { class: 'reveal' },
          h('strong', {}, 'Copy this token now. It is not shown again.'),
          h('code', { class: 'secret' }, revealedToken),
          h('div', { class: 'field-row' },
            h('button', { type: 'button', class: 'primary', onclick: async (event: Event) => {
              const button = event.currentTarget as HTMLElement;
              button.textContent = await copyText(revealedToken!) ? 'Copied' : 'Select the text above and copy it';
            } }, 'Copy token'),
            h('button', { type: 'button', onclick: () => { revealedToken = null; void renderPanel(); } }, 'Done')),
          h('small', {}, 'Use it like this:'), h('pre', {}, example)),
        inlineForm({ label: 'New token', placeholder: 'Which computer? e.g. godot-laptop', action: 'Create', extra: tokenKind ?? undefined, submit: async (label) => {
          const ask = ++tokenAsk;
          const { token } = await api('POST', `/projects/${projectId}/tokens`, { label, shared: tokenKind?.value === 'shared' });
          if (ask !== tokenAsk || tab !== 'access') return;
          revealedToken = token;
          await renderPanel();
        } }),
        h('ul', { class: 'list' }, ...tokens.map((token) => h('li', { class: 'item static' },
          h('span', {}, h('strong', {}, token.label), ' ',
            // Whose it is matters to the owner, who sees them all.
            info.isOwner ? h('span', { class: 'pill' }, token.holder === null ? 'build machine' : token.mine ? 'yours' : token.holder) : '',
            h('small', {}, token.last_used_at ? `Last used ${timeAgo(token.last_used_at)}` : `Created ${timeAgo(token.created_at)}, never used`)),
          confirmButton('Revoke', 'Revoke token', async () => {
            try {
              revealedToken = null;
              await api('DELETE', `/projects/${projectId}/tokens/${token.id}`);
              toast(`Token ${token.label} revoked.`);
            } catch (e) { toast(errorMessage(e), { error: true }); }
            await renderPanel();
          })))),
        info.isOwner && h('h3', {}, 'Project name'),
        info.isOwner && inlineForm({ label: 'New name', placeholder: info.project.name, action: 'Rename', hint: 'Only the name changes. The project ID, links and tokens stay the same.', submit: async (name) => {
          ({ name } = await api('PATCH', `/projects/${projectId}`, { name }));
          projectTitle.textContent = name;
          toast(`Renamed to ${name}.`);
          await renderPanel();
        } }),
        info.isOwner && h('div', { class: 'danger-zone' },
          h('h3', {}, 'Delete project'),
          h('p', { class: 'note' }, 'Deletes every file, all history and every token, for everyone. This cannot be undone; export a zip first if you may want it.'),
          confirmButton('Delete this project', 'Delete it for everyone', async () => {
            try {
              await api('DELETE', `/projects/${projectId}`);
              location.hash = '';
            } catch (e) { toast(errorMessage(e), { error: true }); }
          })));
    }
  }

  // ---- wiring -------------------------------------------------------------

  files.observe(() => {
    if (openPath && !files.has(openPath)) {
      // The open file went away. Our own rename moves on by itself; anything else returns to the resting state.
      if (!selfChange) toast(`${openPath} was deleted or moved by someone else.`);
      openPath = null;
      if (selfChange !== 'rename') goto(null);
    } else if (!openPath && (provider?.synced ?? true) && !wantedPath && wasEmpty !== (files.size === 0)) {
      restingState();
    }
    renderTree();
  });

  settingsMap.observe(() => void typesChanged());
  fileTypes.observe(() => void typesChanged());

  let everConnected = false;
  let wasConnected = false;
  let rechecking = false;
  /**
   * Signed out, removed from the project, or given another role while this tab
   * was open. A refusal from the server ends the workspace at once; not
   * reaching the server is only a lost connection, and the tab waits.
   */
  async function recheckAccess(): Promise<void> {
    if (rechecking) return;
    rechecking = true;
    try {
      const now = await api<ProjectInfo>('GET', `/projects/${projectId}`);
      // A new role, or a new user name (changed on another device): start again as what they are now.
      const me = await api<{ user: User | null }>('GET', '/me');
      if (now.canEdit !== info.canEdit || (me.user && me.user.login !== user.login)) location.reload();
    } catch (e) {
      if (e instanceof ApiError && e.status !== 0 && e.status < 500 && e.status !== 429) denied();
    } finally {
      rechecking = false;
    }
  }
  provider?.on('status', ({ status: state }: { status: string }) => {
    const live = state === 'connected';
    everConnected ||= live;
    status.textContent = live ? 'Live' : everConnected ? 'Offline' : 'Connecting…';
    status.className = `pill ${live ? 'ok' : everConnected ? 'bad' : ''}`;
    offline.hidden = live || !everConnected;
    // The connection came back or was closed: ask what this person may do now.
    if (wasConnected && state !== 'connecting') void recheckAccess();
    wasConnected ||= live;
  });
  provider?.on('sync', (synced: boolean) => { if (synced && !openPath) navigate(wantedPath); });
  /** Tell the open editor where people's running games are in its file. The server says, as its own presence. */
  let gamesShown = '[]';
  let gamesView: EditorView | null = null;
  function showGames(): void {
    const here: { key: string; login: string }[] = [];
    for (const state of awareness.getStates().values()) {
      for (const [login, game] of Object.entries((state.games ?? {}) as Record<string, { path?: unknown; key?: unknown }>)) {
        if (game.path === openPath && typeof game.key === 'string') here.push({ key: game.key, login });
      }
    }
    if (playing?.line && !playing.line.key.startsWith('@')) here.push({ key: playing.line.key, login: 'preview' });
    // Only when a game has moved: most presence changes are carets, and say nothing about games.
    const now = JSON.stringify(here);
    if (!view || (view === gamesView && now === gamesShown)) return;
    gamesView = view;
    gamesShown = now;
    view.dispatch({ effects: gamesAt.of(here) });
  }

  // ---- dialogue: variables, and playing a file here -------------------------

  /** Every variable the project's dialogue files declare, with the value it starts from and the file that says so. */
  const parsed = new Map<string, { text: string; talk: Talk }>();
  function declarations(): Map<string, { value: Value; path: string }> {
    const found = new Map<string, { value: Value; path: string }>();
    const config = settings();
    for (const path of [...files.keys()].sort()) {
      if (typeFor(path, config).format !== 'talk') continue;
      const text = files.get(path)!.toString();
      if (parsed.get(path)?.text !== text) parsed.set(path, { text, talk: parseTalk(text) });
      for (const declared of parsed.get(path)!.talk.vars) if (!found.has(declared.name)) found.set(declared.name, { value: declared.value, path });
    }
    for (const path of [...parsed.keys()]) if (!files.has(path)) parsed.delete(path);
    return found;
  }
  /** The data files dialogue names (data items = "data/items.csv"), each read as the game reads it. */
  const dataRead = new Map<string, { text: string; value: Data | null }>();
  function namedData(): Map<string, NamedData> {
    declarations();
    const found = new Map<string, NamedData>();
    const config = settings();
    for (const from of [...parsed.keys()].sort()) {
      for (const named of parsed.get(from)!.talk.data) {
        if (found.has(named.name)) continue;
        const file = files.get(named.path);
        const format = typeFor(named.path, config).format;
        if (!file) found.set(named.name, { path: named.path, from, value: null, why: `${named.path} is not a file in this project` });
        else if (format !== 'json' && format !== 'csv') found.set(named.name, { path: named.path, from, value: null, why: `${named.path} is not a JSON or CSV file, so dialogue cannot read values from it` });
        else {
          const text = file.toString();
          const key = `${named.name}\n${named.path}`;
          if (dataRead.get(key)?.text !== text) dataRead.set(key, { text, value: readData(named.name, format, text, format === 'csv' ? readCsv(text).map((row) => row.cells.map((cell) => cell.value)) : undefined) });
          const value = dataRead.get(key)!.value;
          found.set(named.name, { path: named.path, from, value, ...(value ? {} : { why: `${named.path} does not read as JSON at the moment` }) });
        }
      }
    }
    return found;
  }
  const dataNow = (): Map<string, Data> => new Map([...namedData()].flatMap(([name, found]) => (found.value ? [[name, found.value] as [string, Data]] : [])));
  const startsNow = (): Map<string, Value> => new Map([...declarations()].map(([name, found]) => [name, found.value]));

  /** This person's own running game, as the server says: where it is and what the variables hold. */
  function myGame(): { path: string; key: string; vars?: Record<string, boolean | number | string>; seen?: string[]; back?: boolean; stack?: string[]; show?: number; walk?: { left: number; said: string } } | null {
    for (const state of awareness.getStates().values()) {
      const game = (state.games as Record<string, any> | undefined)?.[user.login];
      if (game && typeof game.path === 'string') return game;
    }
    return null;
  }

  /** What a running game says its variables hold. The game says a number; whether it is whole is how the variable was declared. */
  function gameValues(game: { vars?: Record<string, boolean | number | string> }): Map<string, Value> {
    const starts = startsNow();
    const held = new Map<string, Value>();
    for (const [name, value] of Object.entries(game.vars ?? {})) {
      const start = starts.get(name);
      held.set(name, typeof value !== 'number' ? value : (start !== undefined && typeof start === 'object' && !start.int) || !Number.isInteger(value) ? float(value) : int(value));
    }
    return held;
  }
  const setInGame = (name: string, value: Value): void => void askGame({ set: { name, value: typeof value === 'object' ? value.n : value } });

  /** The game asked to be shown in the editor (a key pressed in it): go to the line it is on. Only when it asks, not for what it asked before this page opened. */
  let shownFor: number | undefined;
  function showGameHere(): void {
    const game = myGame();
    if (!game) return;
    const asked = game.show ?? 0;
    const before = shownFor;
    shownFor = asked;
    if (before === undefined || asked <= before || game.key === '') return;
    openAt(game.path, game.key);
    window.focus();
    toast('Your game is on this line.');
  }

  /** Tell the open editor what the variables hold: in the preview while one is playing here, otherwise in this person's running game. */
  function showWorld(): void {
    const isTalk = !!openPath && typeFor(openPath, settings()).format === 'talk';
    const game = isTalk ? myGame() : null;
    if (!view || !isTalk) return;
    const starts = startsNow();
    let values: { where: string; of: Map<string, Value>; set: (name: string, value: Value) => void; seen?: Set<string>; see?: (key: string, on: boolean) => void } | null = null;
    if (playing) values = { where: 'the preview', of: new Map(playMemory.values), set: (name, value) => { playMemory.set(name, value); playing?.refresh(); renderPlay(); },
      seen: new Set(playMemory.seen), see: (key, on) => { playMemory.setSeen(key, on); playing?.refresh(); renderPlay(); } };
    else if (game && (game.vars || Array.isArray(game.seen))) {
      const held = gameValues(game);
      // A game with an addon from before 0.6 does not say what it has seen, and is not asked to change it.
      values = { where: 'your running game', of: held, set: setInGame,
        ...(Array.isArray(game.seen) ? { seen: new Set(game.seen), see: (key: string, on: boolean) => void askGame({ seen: { key, on } }) } : {}) };
    }
    const data = dataNow();
    // What the file can point at: its own lines and labels, and those of the files it imports.
    const own = parseTalk(view.state.doc.toString());
    const lines = new Map<string, { words: string; path: string }>();
    const targets: string[] = [];
    const reach = (talk: Talk, path: string, prefix: string): void => {
      for (const line of talk.lines) if (line.key && (line.kind === 'line' || line.kind === 'choice') && !lines.has(line.key)) lines.set(line.key, { words: `${line.speaker ? `${line.speaker}: ` : line.kind === 'choice' ? '- ' : ''}${line.text ?? ''}`, path });
      for (const name of labelsOf(talk)) targets.push(prefix + name);
    };
    reach(own, '', '');
    for (const entry of own.imports) { const other = entry.path === openPath ? null : talkAt(entry.path); if (other) reach(other, entry.path, `${entry.name}/`); }
    const here = openPath!;
    const near = { lines, targets, go: (path: string, key: string) => openAt(path || here, key) };
    const now = JSON.stringify([[...starts], [...data].map(([name, found]) => [name, found.raw]), values?.where, [...(values?.of ?? [])], values?.seen ? [...values.seen] : null, [...lines], targets]);
    if (view === worldView && now === worldShown) return;
    worldView = view;
    worldShown = now;
    view.dispatch({ effects: worldIs.of({ declared: new Map<string, Value | Data>([...data, ...starts]), values, near }) });
  }

  /** Another dialogue file of the project, for a file that imports it. */
  function talkAt(path: string): Talk | null {
    const text = files.get(path);
    return text instanceof Y.Text && typeFor(path, settings()).format === 'talk' ? parseTalk(text.toString()) : null;
  }
  /** The language the preview plays in: '' is as written. */
  let previewLocale = '';
  /** The languages the project's translation tables have, besides the one the dialogue is written in. */
  const translatedInto = (): string[] => [...new Set([...files.keys()].filter(isTranslation).flatMap((path) => readTable(files.get(path)!.toString()).locales))].sort();
  /** The translations into the preview's language, by key. */
  function wordsNow(): ((key: string) => string | undefined) | null {
    if (previewLocale === '') return null;
    const found = new Map<string, string>();
    for (const path of [...files.keys()].filter(isTranslation)) for (const entry of readTable(files.get(path)!.toString()).entries) { const said = entry.texts.get(previewLocale); if (said) found.set(entry.key, said); }
    return (key) => found.get(key);
  }
  function startPlay(fromCursor = false, section = ''): void {
    if (!view || !openPath) return;
    playMemory.declare(startsNow());
    playMemory.watched = new Set([...parsed.values()].flatMap((entry) => entry.talk.watched));
    if (!fromCursor) playMemory.reset();
    playing = new Play(parseTalk(view.state.doc.toString()), playMemory, openPath, talkAt);
    playing.data = dataNow();
    playing.words = wordsNow();
    const key = fromCursor ? cursorKey() : null;
    found = null;
    if (!key || !playing.jumpTo(key)) playing.begin(section);
    renderPlay();
  }
  function stopPlay(): void {
    playing = null;
    gameMode = false;
    found = null;
    renderPlay();
  }
  /** The open file or another dialogue file changed: the preview takes the new text and keeps its place. */
  let playTimer: ReturnType<typeof setTimeout> | undefined;
  doc.on('update', () => {
    clearTimeout(playTimer);
    playTimer = setTimeout(() => {
      if (playing && view && openPath && !previewing) {
        playMemory.declare(startsNow());
    playMemory.watched = new Set([...parsed.values()].flatMap((entry) => entry.talk.watched));
        playing.data = dataNow();
        playing.words = wordsNow();
        playing.adopt(parseTalk(view.state.doc.toString()));
        renderPlaySoon();
      } else showWorld();
    }, 200);
  });

  /** Words with their properties: bold, italic and the like as they look, anything else underlined and named. */
  function wordsOf(parts: Part[]): Node[] {
    return parts.map((part) => {
      const names = Object.keys(part.properties);
      const plain = names.filter((name) => !['b', 'i', 'u', 's'].includes(name));
      return h('span', { class: [...names.filter((name) => ['b', 'i', 'u', 's'].includes(name)).map((name) => `talk-${name}`), plain.length > 0 ? 'talk-prop' : ''].join(' ').trim(),
        ...(plain.length > 0 ? { title: plain.map((name) => part.properties[name] === true ? name : `${name}=${part.properties[name]}`).join(', ') } : {}) }, part.text);
    });
  }
  function goToLine(line: number): void {
    if (!view || line + 1 > view.state.doc.lines) return;
    const at = view.state.doc.line(line + 1);
    view.dispatch({ selection: { anchor: at.to }, scrollIntoView: true });
    view.focus();
  }
  // ---- the way to a line: through the file as a player would go, so the variables arrive as they would ----

  /** Ways found to the line the cursor is on, when there is more than one to choose from. */
  let found: { ways: Way[]; capped: boolean; target: string } | null = null;
  const lettered = (value: Value): string => (typeof value === 'object' ? String(value.n) : typeof value === 'string' ? JSON.stringify(value) : String(value));
  /** A way in a few words: how long, the choices on it, and what it takes the game to say. */
  function wayWords(way: Way, apart: string[]): string {
    const choices = way.acts.filter((act) => act.choose !== undefined).map((act) => act.text || '(a choice)');
    const answers = [...way.assumed].filter(([, answer]) => answer).map(([code]) => code);
    return [
      choices.length === 0 ? 'No choices' : choices.length > 5 ? `${choices.slice(0, 2).join(' → ')} → … → ${choices.slice(-2).join(' → ')}` : choices.join(' → '),
      ...(apart.length > 0 ? [`ends with ${apart.map((name) => `${name} ${lettered(way.values.get(name)!)}`).join(', ')}`] : []),
      ...(answers.length > 0 ? [`if the game says yes to ${answers.join(' and ')}`] : []),
    ].join(' · ');
  }
  function walkWay(way: Way, target: string): void {
    found = null;
    // The game is handed the route and walks it itself, so everything $> lines do happens there.
    if (gameMode) void askGame({ walk: { path: openPath!, target, start: way.start ? { section: way.start.section, picks: way.start.picks } : null, acts: way.acts.map((act) => ({ ...(act.choose !== undefined ? { choose: act.choose } : {}), picks: act.picks })) } });
    else if (!playing?.follow(way)) toast('The preview could not go that way: the file has changed. Look for the way again.', { error: true });
    renderPlay();
  }
  /** Look for the ways to the line the cursor is on: from where the preview is (null), or starting over at a section. */
  function findWay(section: string | null): void {
    const game = gameMode ? myGame() : null;
    if (!view || !openPath || (gameMode ? !game : !playing)) return;
    const key = cursorKey();
    if (!key) return void toast('Put the cursor on a line of dialogue first.', { error: true });
    const where = gameMode ? 'your game' : 'the preview';
    // Tried in a copy: of the preview's memory, or of what the game says it holds.
    const memory = playMemory.copy();
    if (game) { memory.declare(startsNow()); memory.put(new Map([...memory.values, ...gameValues(game)]), new Set(game.seen ?? [])); }
    const trial = new Play(parseTalk(view.state.doc.toString()), memory, openPath, talkAt);
    trial.data = dataNow();
    let from: Parameters<typeof waysTo>[1];
    if (section !== null) from = { section, ...(game ? { keep: true } : {}) };
    else if (game) {
      const place = trial.placeAt(game.key, memory.values, memory.seen, game.stack ?? []);
      if (!place) return void toast('Your game is on a line that is not in this file or the files it imports. Open the file it is in, or start over from here under Path here.', { error: true });
      from = place;
    } else from = playing!.snapshot();
    if (section === null && (game ? game.key === key : playing!.isOn(key))) return void toast(`${where[0].toUpperCase()}${where.slice(1)} is on that line.`);
    const walked = waysTo(trial, from, key);
    const ways = walked.ways.filter((way) => way.start !== null || way.acts.length > 0);
    if (ways.length === 0) return void toast(walked.capped ? 'No way to that line was found in the first few thousand tried. Go nearer first, with Go here or a shorter way.' : section === null ? `There is no way to that line from where ${where} is. Try from the start, under Path here.` : 'Nothing leads to that line from there.', { error: true });
    if (ways.length === 1) return walkWay(ways[0], key);
    found = { ways, capped: walked.capped, target: key };
    renderPlay();
  }
  /** The language the preview plays in, when the project has a translation table with any. */
  function languagePick(): HTMLElement | false {
    const into = translatedInto();
    if (!into.includes(previewLocale)) previewLocale = '';
    if (into.length === 0) return false;
    const pick = h('select', { class: 'talk-play-language', 'aria-label': 'Language', title: 'Play in a language of the translation table. A line it has no translation for is said as written.' },
      h('option', { value: '' }, 'As written'), ...into.map((name) => h('option', { value: name, selected: name === previewLocale ? '' : undefined }, name)));
    pick.addEventListener('change', () => { previewLocale = pick.value; if (playing) { playing.words = wordsNow(); playing.refresh(); } renderPlay(); });
    return pick;
  }
  /** Several ways to a line, to choose one from. */
  function waysBox(): HTMLElement | false {
    return !!found && h('div', { class: 'talk-ways', role: 'group', 'aria-label': 'Ways to the line' },
        h('div', { class: 'talk-notes-title' }, `${found.ways.length}${found.capped ? ' or more' : ''} ways to that line, which end differently. Walk:`),
        ...found.ways.map((way) => h('button', { type: 'button', class: 'talk-way', onclick: () => walkWay(way, found!.target) }, h('b', {}, `${way.acts.length} ${way.acts.length === 1 ? 'step' : 'steps'}`), wayWords(way, differing(found!.ways)))),
        h('button', { type: 'button', class: 'tool', onclick: () => { found = null; renderPlay(); } }, 'None'));
  }
  function pathControl(disabled: boolean, title: string, from: [string, string | null][], run: (section: string | null) => void): HTMLElement {
    const entries = view ? entriesOf(parseTalk(view.state.doc.toString())) : [];
    const trigger = h('button', { type: 'button', class: 'tool', title, disabled, 'aria-haspopup': 'true', 'aria-expanded': 'false' }, 'Path here ▾');
    return menuButton(trigger, (close) => [h('div', { class: 'menu-legend' }, 'Walk to the cursor\'s line'), h('div', { class: 'talk-starts' },
      ...[...from, ...entries.map((name): [string, string] => [`From ${name}`, name])].map(([label, section]) => h('button', { type: 'button', class: 'tool', onclick: () => { close(); run(section); } }, label)))]);
  }

  /**
   * Restart, in the preview or the game: at once if the file marks no places to start from, otherwise
   * a list to choose from, the start of the file among them.
   */
  function restartControl(title: string, disabled: boolean, first: [string, string | null][], run: (section: string | null) => void): HTMLElement {
    const entries = view ? entriesOf(parseTalk(view.state.doc.toString())) : [];
    if (entries.length === 0 || disabled) return h('button', { type: 'button', class: 'tool', title, disabled, onclick: () => run(first[0][1]) }, 'Restart');
    const trigger = h('button', { type: 'button', class: 'tool', title, 'aria-haspopup': 'true', 'aria-expanded': 'false' }, 'Restart ▾');
    return menuButton(trigger, (close) => [h('div', { class: 'menu-legend' }, 'Start again from'), h('div', { class: 'talk-starts' },
      ...[...first, ...entries.map((name): [string, string] => [name, name])].map(([label, section]) => h('button', { type: 'button', class: 'tool', onclick: () => { close(); run(section); } }, label)))]);
  }
  /** The panel drawn again because something changed elsewhere: not while a menu of it is open or a value is being typed in it, which that would throw away. */
  let playLater: ReturnType<typeof setTimeout> | undefined;
  function renderPlaySoon(): void {
    clearTimeout(playLater);
    if (playBox.querySelector('.menu:not([hidden])') || (playBox.contains(document.activeElement) && document.activeElement?.matches('input, select'))) playLater = setTimeout(renderPlaySoon, 300);
    else renderPlay();
  }
  function renderPlay(): void {
    const isTalk = !!openPath && !playButton.hidden;
    playBox.hidden = !playing && !(gameMode && isTalk);
    playBox.setAttribute('aria-label', gameMode ? 'Game' : 'Preview');
    playButton.setAttribute('aria-pressed', String(!!playing));
    gameButton.setAttribute('aria-pressed', String(gameMode));
    showWorld();
    showGames();
    if (playBox.hidden) return;
    // The same controls whichever is playing: only where they act differs. Preview and Game, above the file, switch between them.
    if (gameMode) {
      const game = myGame();
      const talking = !!game && game.key !== '';
      const current = talking && view ? (game.path === openPath ? parseTalk(view.state.doc.toString()) : talkAt(game.path)) : null;
      const on = current?.lines.find((entry) => entry.key === game!.key) ?? null;
      const held = game ? gameValues(game) : new Map<string, Value>();
      // Starting again is asked of the addon from 0.6 on, which is the one that says what it has seen.
      const canRestart = talking && Array.isArray(game.seen);
      const walking = (game?.walk?.left ?? 0) > 0;
      put(playBox,
        h('div', { class: 'talk-play-bar' },
          h('strong', {}, 'Your game'),
          h('span', { class: 'talk-play-about' }, 'What you do here happens in your running game, with everything $> lines do. Lines are gone on from, and choices taken, in the game.'),
          h('span', { class: 'spacer' }),
          h('button', { type: 'button', class: 'tool', disabled: game?.back !== true, title: 'Take your running game back to the line before. Changes to variables since then are taken back too; what $> lines did to the game is not.', onclick: () => void askGame({ back: true }) }, '◀ Back'),
          restartControl(!talking ? 'There is no conversation to start again' : canRestart ? 'Start the conversation in your game again. Variables marked temp start again; the others stay.' : 'Starting again from here needs version 0.6 of the addon', !canRestart,
            [['As the game started it', null], ...(game?.path === openPath ? [['The start of the file', ''] as [string, string]] : [])], (section) => void askGame({ restart: { path: openPath!, section } })),
          h('button', { type: 'button', class: 'tool', disabled: !game, title: 'Take your running game to the line the cursor is on (Ctrl+Enter)', onclick: () => void jumpGame() }, 'Go here'),
          pathControl(!canRestart || walking, canRestart ? 'Have your game walk to the line the cursor is on, through the lines, choices and sets on the way. Everything $> lines do happens, and is waited for.' : 'Walking a route needs version 0.6 of the addon, and a conversation in progress',
            [['From where the game is', null], ...(game?.path === openPath ? [['From the start of the file', ''] as [string, string]] : [])], findWay),
          h('button', { type: 'button', class: 'tool', onclick: () => stopPlay() }, 'Close')),
        walking && h('div', { class: 'talk-ways', role: 'status' }, h('div', { class: 'talk-notes-title' }, `Your game is walking the route: ${game!.walk!.left} ${game!.walk!.left === 1 ? 'step' : 'steps'} to go.`),
          h('button', { type: 'button', class: 'tool', title: 'Stop after the step it is on', onclick: () => void askGame({ stop: true }) }, 'Stop')),
        !walking && !!game?.walk?.said && h('div', { class: 'talk-notes' }, h('div', { class: 'talk-notes-title' }, 'The walk did not arrive:'), h('p', { class: 'talk-walk-said' }, game.walk.said)),
        waysBox(),
        !game ? h('p', { class: 'talk-play-end' }, 'No game of yours is running. Run the game with a read token marked as yours (Access, Read tokens): it shows up here by itself.')
          : !talking ? h('p', { class: 'talk-play-end' }, 'Your game is running, with no conversation open.')
          : h('div', { class: 'talk-play-line' },
              on?.speaker && h('div', { class: 'talk-play-speaker' }, on.speaker),
              h('p', { class: 'talk-play-text' }, on ? (on.kind === 'choice' ? `- ${on.text ?? ''}` : on.text ?? '') : 'A line that is not in the file as it is now.'),
              game.path !== openPath && h('p', { class: 'talk-play-about' }, h('button', { type: 'button', class: 'tool', onclick: () => openAt(game.path, game.key) }, `In ${game.path} →`))),
        held.size > 0 && h('div', { class: 'talk-play-vars' },
          ...[...held].sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => h('span', { class: 'talk-play-var' }, `${name} `, valueButton(name, value, 'your running game', (next) => setInGame(name, next))))));
      return;
    }
    if (!playing) return;
    const play = playing;
    const step = (act: () => unknown) => (): void => { act(); renderPlay(); };
    const line = play.line;
    const skipped = play.said.filter((said) => said.skipped);
    const problems = play.said.filter((said) => !said.skipped);
    const noteFor = (said: { line: number; message: string }): HTMLElement => h('button', { type: 'button', class: 'talk-note', onclick: () => goToLine(said.line) }, h('b', {}, `Line ${said.line + 1}`), said.message);
    put(playBox,
      h('div', { class: 'talk-play-bar' },
        h('strong', {}, 'Preview'),
        languagePick(),
        h('span', { class: 'talk-play-about' }, 'Played here with the project\'s variables and no game. Lines that talk to the game ($>) are skipped.'),
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'tool', disabled: !play.canGoBack, title: 'The line before, with changes to variables since then taken back', onclick: step(() => play.back()) }, '◀ Back'),
        restartControl('Start again, with every variable at its starting value', false, [['The start of the file', '']], (section) => startPlay(false, section ?? '')),
        h('button', { type: 'button', class: 'tool', title: 'Go to the line the cursor is on, keeping the variables as they are (Ctrl+Enter)', onclick: () => startPlay(true) }, 'Go here'),
        pathControl(false, 'Walk to the line the cursor is on, through the lines, choices and sets on the way, so the variables arrive as they would', [...(play.line ? [['From where the preview is', null] as [string, null]] : []), ['From the start of the file', '']], findWay),
        h('button', { type: 'button', class: 'tool', onclick: () => stopPlay() }, 'Close')),
      waysBox(),
      line
        ? h('div', { class: 'talk-play-line' },
            line.speaker !== '' && h('div', { class: 'talk-play-speaker' }, line.speaker),
            line.parts.length > 0 && h('p', { class: 'talk-play-text' }, ...wordsOf(line.parts)),
            Object.keys(line.properties).length > 0 && h('div', { class: 'talk-play-props', title: line.sections.length > 0 ? `The line's properties, with those of the sections it is in: ${line.sections.join(', ')}` : 'The line\'s properties' },
              ...Object.entries(line.properties).map(([name, value]) => h('span', {}, value === true ? name : `${name}=${value}`))),
            h('div', { class: 'talk-play-choices' },
              ...line.choices.map((choice, index) => h('button', { type: 'button', disabled: !choice.allowed, title: choice.allowed ? '' : 'Its condition is not met', onclick: step(() => play.choose(index)) }, h('span', {}, ...wordsOf(choice.parts)))),
              !line.choices.some((choice) => choice.allowed) && h('button', { type: 'button', class: 'primary', onclick: step(() => play.advance()) }, 'Continue')))
        : h('p', { class: 'talk-play-end' }, play.reason || 'The conversation ended.'),
      playMemory.values.size > 0 && h('div', { class: 'talk-play-vars' },
        ...[...playMemory.values].sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => h('span', { class: 'talk-play-var' }, `${name} `, valueButton(name, value, 'the preview', (next) => { playMemory.set(name, next); play.refresh(); renderPlay(); })))),
      problems.length > 0 && h('div', { class: 'talk-notes' }, h('div', { class: 'talk-notes-title' }, 'The preview could not do these as the game would:'), ...problems.slice(-8).map(noteFor)),
      skipped.length > 0 && h('details', { class: 'talk-notes' }, h('summary', {}, `${skipped.length === 1 ? '1 line that talks to the game was' : `${skipped.length} lines that talk to the game were`} skipped`), ...skipped.slice(-20).map(noteFor)));
  }
  awareness.on('change', () => {
    // Not now: presence also changes from inside the editor's own update, when it shares this person's caret, and
    // an editor cannot be changed while it is updating. Doing so made it switch caret sharing off.
    queueMicrotask(showGames);
    queueMicrotask(showWorld);
    queueMicrotask(() => { if (gameMode) renderPlaySoon(); });
    queueMicrotask(showGameHere);
    const names = new Set<string>();
    for (const [clientId, state] of awareness.getStates()) {
      if (clientId !== doc.clientID && state.user?.name) names.add(state.user.name);
    }
    put(peers, ...[...names].sort().map((name) => h('span', { class: 'avatar', style: `background:${colorFor(name)}`, title: `${name} is here` }, name[0].toUpperCase())));
  });
  const onKey = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.key !== 'Escape') return;
    if (shell.classList.contains('files-open')) {
      drawer(false);
      fileToggle.focus();
    } else if (tab && !shell.querySelector('.cm-search, .menu:not([hidden])')) {
      const button = tabButtons[tab];
      showTab(null);
      button.focus();
    }
  };
  document.addEventListener('keydown', onKey);

  put(root, shell);
  if (sample && initialPath) await open(initialPath);
  else restingState();
  // A game may report at any time after a save; look again every few seconds while a file is open.
  if (!sample) reportTimer = setInterval(() => { if (!document.hidden) void checkReports(); }, 3000);

  return {
    projectId,
    navigate,
    destroy: () => {
      clearTimeout(saveTimer);
      clearTimeout(playTimer);
      narrow.removeEventListener('change', resize);
      clearTimeout(fullTimer);
      clearInterval(reportTimer);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('visibilitychange', seenOnReturn);
      revealedToken = null;
      tokenAsk++;
      watchSchema(null);
      view?.destroy();
      grid?.destroy();
      if (provider) provider.destroy(); else awareness.destroy();
      doc.destroy();
      put(root);
    },
  };
}
