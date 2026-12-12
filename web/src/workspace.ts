// The project workspace: file tree, shared editor, and the side panel for
// history, snapshots and access.
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { basicSetup, EditorView } from 'codemirror';
import { EditorState, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { json, jsonParseLinter } from '@codemirror/lang-json';
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint';
import { accountMenu, api, colorFor, fileHash, PATH_RULES, validPath, type User } from './shared.ts';
import { confirmButton, copyText, errorMessage, h, icon, iconButton, inlineForm, put, timeAgo, toast } from './ui.ts';
import { loadTextMateGrammar, textMateHighlight } from './textmate.ts';
import { editorTheme } from './themes.ts';

export type Workspace = { projectId: string; navigate: (path: string | null) => void; destroy: () => void };

type ProjectInfo = {
  project: { id: string; name: string; version: number };
  isOwner: boolean;
  members: { login: string; owner: number }[];
  snapshots: { name: string; version: number; created_at: number }[];
};
type HistoryEntry = { version: number; authors: string[]; created_at: number; deleted: number };
type Token = { id: number; label: string; created_at: number; last_used_at: number | null };
type Tab = 'history' | 'snapshots' | 'access';
type Folder = { path: string; folders: Map<string, Folder>; files: string[] };
type Edit = { kind: 'new' } | { kind: 'rename'; path: string };

const STARTERS = ['dialogue/intro.dialogue', 'data/enemies.json', 'notes.txt'];

let dialogueHighlight: Promise<Extension> | null = null;
// Marks the place where JSON stops parsing. An empty file is not an error yet.
const parseJson = jsonParseLinter();
const jsonLint = linter((view): Diagnostic[] => (view.state.doc.toString().trim() === '' ? [] : parseJson(view)), { delay: 300 });

function languageFor(path: string): Promise<Extension> {
  if (path.endsWith('.json')) return Promise.resolve([json(), jsonLint, lintGutter()]);
  if (path.endsWith('.dialogue')) {
    dialogueHighlight ??= fetch('/grammars/dialogue.tmLanguage.json')
      .then((res) => res.json())
      .then((grammar) => loadTextMateGrammar('/onig.wasm', { [grammar.scopeName]: grammar }, grammar.scopeName))
      .then(textMateHighlight)
      .catch(() => []); // highlighting is a nicety; the editor works without it
    return dialogueHighlight;
  }
  return Promise.resolve([]);
}

export async function openWorkspace(root: HTMLElement, user: User, projectId: string, initialPath: string | null): Promise<Workspace | null> {
  let info: ProjectInfo;
  try {
    info = await api<ProjectInfo>('GET', `/projects/${projectId}`);
  } catch (e) {
    put(root, h('main', { class: 'welcome' }, h('h1', {}, 'Project not found'),
      h('p', { class: 'lede' }, `${errorMessage(e)}. It may not exist, or you may not be a member.`),
      h('a', { class: 'button primary', href: '#/' }, 'Back to projects')));
    return null;
  }

  const doc = new Y.Doc();
  const files = doc.getMap<Y.Text>('files');
  const provider = new WebsocketProvider(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync`, projectId, doc);
  const color = colorFor(user.login);
  provider.awareness.setLocalStateField('user', { name: user.login, color, colorLight: color.replace('40%)', '40% / .25)') });

  let wantedPath = initialPath;
  let openPath: string | null = null;
  let view: EditorView | null = null;
  let previewing: HistoryEntry | null = null;
  let tab: Tab | null = null;
  let edit: Edit | null = null;
  let rendering = false;
  let version = info.project.version;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let revealedToken: string | null = null;
  let opening = 0;
  let selfChange: 'rename' | 'delete' | null = null;
  let wasEmpty: boolean | null = null;
  const collapsed = new Set<string>();

  // ---- skeleton -----------------------------------------------------------

  const status = h('span', { class: 'pill' }, 'Connecting…');
  const peers = h('span', { class: 'peers' });
  const tree = h('nav', { class: 'tree', 'aria-label': 'Files' });
  const offline = h('div', { class: 'notice warn', hidden: true }, 'Connection lost. Keep typing: your edits stay in this tab and sync when it returns.');
  const crumb = h('span', { class: 'crumb' });
  const saved = h('span', { class: 'saved' });
  const filebar = h('div', { class: 'filebar', hidden: true }, crumb, h('span', { class: 'spacer' }), saved);
  const banner = h('div', { class: 'notice', hidden: true });
  const stage = h('div', { class: 'stage' });
  const panel = h('aside', { class: 'panel', hidden: true });
  const tabButtons = {} as Record<Tab, HTMLButtonElement>;
  const tabButton = (name: Tab, glyph: Parameters<typeof icon>[0], label: string): HTMLButtonElement =>
    tabButtons[name] = h('button', { type: 'button', class: 'tool', 'aria-pressed': 'false', onclick: () => showTab(tab === name ? null : name) }, icon(glyph), h('span', { class: 'label' }, label));
  const shell = h('div', { class: 'workspace' },
    h('header', { class: 'topbar' },
      iconButton('menu', 'Show or hide files', () => shell.classList.toggle('files-open'), 'only-narrow'),
      h('a', { class: 'brand', href: '#/', title: 'All projects' }, 'BeeDuck'),
      h('span', { class: 'sep', 'aria-hidden': 'true' }, '/'),
      h('span', { class: 'project-title' }, info.project.name),
      status, peers, h('span', { class: 'spacer' }),
      tabButton('history', 'clock', 'History'), tabButton('snapshots', 'tag', 'Snapshots'), tabButton('access', 'people', 'Access'),
      accountMenu(user)),
    h('div', { class: 'scrim', onclick: () => shell.classList.remove('files-open') }),
    tree,
    h('main', { class: 'main' }, offline, filebar, banner, stage),
    panel);

  // ---- saving indicator ---------------------------------------------------

  function showSaved(text?: string): void {
    saved.textContent = text ?? (version ? `Saved · version ${version}` : '');
  }

  doc.on('update', () => {
    showSaved('Saving…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        ({ project: { version } } = await api<ProjectInfo>('GET', `/projects/${projectId}`));
        showSaved();
        if (tab === 'history') void renderPanel();
      } catch { showSaved('Not saved yet. Will retry on the next edit.'); }
    }, 2600);
  });

  // ---- editor -------------------------------------------------------------

  function empty(...content: (Node | string)[]): void {
    opening++;
    view?.destroy();
    view = null;
    openPath = null;
    previewing = null;
    filebar.hidden = banner.hidden = true;
    put(stage, h('div', { class: 'empty' }, ...content));
    renderTree();
    if (tab === 'history') void renderPanel();
  }

  function restingState(): void {
    if (!provider.synced) return empty(h('p', {}, 'Loading files…'));
    wasEmpty = files.size === 0;
    if (files.size > 0) {
      return empty(h('h2', {}, 'No file open'), h('p', {}, 'Choose a file from the list to start editing.'),
        h('button', { type: 'button', class: 'only-narrow', onclick: () => shell.classList.add('files-open') }, 'Show files'));
    }
    empty(h('h2', {}, 'Add the first file'),
      h('p', {}, 'Files are plain text. Everyone in the project sees edits as they happen, and each file gets a URL your engine can read.'),
      inlineForm({ label: 'File path', placeholder: STARTERS[0], action: 'Create file', submit: (path) => createFile(path) }),
      h('div', { class: 'chips' }, h('span', {}, 'Or start from:'),
        ...STARTERS.map((path) => h('button', { type: 'button', class: 'chip', onclick: () => createFile(path) }, path))));
  }

  function mount(text: string, extensions: Extension[]): void {
    view?.destroy();
    put(stage);
    view = new EditorView({ parent: stage, state: EditorState.create({ doc: text, extensions: [basicSetup, editorTheme, EditorView.lineWrapping, ...extensions] }) });
  }

  async function open(path: string): Promise<void> {
    const text = files.get(path);
    if (!text) {
      toast(`${path} does not exist in this project.`, { error: true });
      return goto(null);
    }
    const turn = ++opening;
    const language = await languageFor(path);
    if (turn !== opening) return;
    openPath = path;
    previewing = null;
    banner.hidden = true;
    filebar.hidden = false;
    put(crumb, ...path.split('/').flatMap((part, i, all) => [h('span', { class: i === all.length - 1 ? 'leaf' : '' }, part), i < all.length - 1 && h('span', { class: 'sep' }, '/')]));
    showSaved();
    mount(text.toString(), [keymap.of(yUndoManagerKeymap), language, yCollab(text, provider.awareness, { undoManager: new Y.UndoManager(text) })]);
    shell.classList.remove('files-open');
    renderTree();
    if (tab === 'history') void renderPanel();
    if (matchMedia('(pointer: fine)').matches) view?.focus();
  }

  function replaceText(path: string, content: string): void {
    doc.transact(() => {
      let text = files.get(path);
      if (!text) files.set(path, text = new Y.Text());
      text.delete(0, text.length);
      text.insert(0, content);
    });
  }

  async function preview(path: string, entry: HistoryEntry): Promise<void> {
    let content = '';
    try {
      if (!entry.deleted) ({ content } = await api('GET', `/projects/${projectId}/file?path=${encodeURIComponent(path)}&version=${entry.version}`));
    } catch (e) { return toast(errorMessage(e), { error: true }); }
    const language = await languageFor(path);
    if (openPath !== path) return;
    previewing = entry;
    mount(content, [language, EditorState.readOnly.of(true), EditorView.editable.of(false)]);
    banner.hidden = false;
    put(banner,
      h('span', {}, entry.deleted ? `In version ${entry.version} this file was deleted.` : `Viewing version ${entry.version} from ${timeAgo(entry.created_at)}. Read-only.`),
      h('span', { class: 'spacer' }),
      !entry.deleted && h('button', { type: 'button', class: 'primary', onclick: () => {
        const before = files.get(path)?.toString() ?? '';
        replaceText(path, content);
        void open(path);
        toast(`Restored version ${entry.version} of ${path.split('/').at(-1)}.`, { action: { label: 'Undo', run: () => replaceText(path, before) } });
      } }, 'Restore this version'),
      h('button', { type: 'button', onclick: () => void open(path) }, 'Back to current'));
    void renderPanel();
  }

  // ---- files --------------------------------------------------------------

  const goto = (path: string | null): void => {
    const hash = fileHash(projectId, path);
    if (location.hash === hash) navigate(path);
    else location.hash = hash;
  };

  function navigate(path: string | null): void {
    wantedPath = path;
    if (!provider.synced) return;
    if (!path) return restingState();
    if (path !== openPath || previewing) void open(path);
  }

  function createFile(path: string): void {
    if (!validPath(path)) throw new Error(PATH_RULES);
    if (!files.has(path)) files.set(path, new Y.Text());
    goto(path);
  }

  function renameFile(from: string, to: string): void {
    if (to === from) return;
    if (!validPath(to)) throw new Error(PATH_RULES);
    if (files.has(to)) throw new Error(`${to} already exists.`);
    const wasOpen = openPath === from;
    selfChange = 'rename';
    doc.transact(() => {
      const text = new Y.Text();
      text.insert(0, files.get(from)?.toString() ?? '');
      files.set(to, text);
      files.delete(from);
    });
    selfChange = null;
    if (wasOpen) goto(to);
  }

  function deleteFile(path: string): void {
    const content = files.get(path)?.toString() ?? '';
    selfChange = 'delete';
    files.delete(path);
    selfChange = null;
    toast(`Deleted ${path}.`, { action: { label: 'Undo', run: () => {
      if (files.has(path)) return toast(`${path} exists again, so nothing was restored.`);
      replaceText(path, content);
    } } });
  }

  // The inline field used for both "new file" and "rename". One element is kept
  // across re-renders so a collaborator's change does not wipe what is being typed.
  const editInput = h('input', { class: 'tree-input', 'aria-label': 'File path', autocomplete: 'off', spellcheck: 'false' });
  const editError = h('p', { class: 'field-error', role: 'alert', hidden: true });

  function startEdit(next: Edit, value: string): void {
    edit = next;
    editInput.value = value;
    editError.hidden = true;
    renderTree();
    editInput.focus();
    if (next.kind === 'rename') editInput.setSelectionRange(value.lastIndexOf('/') + 1, value.length);
  }

  function stopEdit(): void {
    edit = null;
    renderTree();
  }

  editInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') return stopEdit();
    if (event.key !== 'Enter' || !edit) return;
    const value = editInput.value.trim();
    try {
      if (edit.kind === 'new') {
        if (files.has(value)) throw new Error(`${value} already exists.`);
        createFile(value);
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
    const top: Folder = { path: '', folders: new Map(), files: [] };
    for (const path of [...files.keys()].filter(validPath).sort((a, b) => a.localeCompare(b))) {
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
      const isOpen = !collapsed.has(child.path);
      rows.push(h('div', { class: 'row' },
        h('button', { type: 'button', class: 'row-main folder', style: indent, 'aria-expanded': String(isOpen), onclick: () => {
          if (isOpen) collapsed.add(child.path); else collapsed.delete(child.path);
          renderTree();
        } }, icon('chevron'), h('span', { class: 'name' }, name)),
        h('span', { class: 'row-actions' }, iconButton('plus', `New file in ${child.path}`, () => { collapsed.delete(child.path); startEdit({ kind: 'new' }, child.path); }))));
      if (isOpen) rows.push(...renderFolder(child, depth + 1));
    }
    for (const path of folder.files) {
      if (edit?.kind === 'rename' && edit.path === path) {
        rows.push(h('div', { class: 'row editing' }, editInput), editError);
        continue;
      }
      rows.push(h('div', { class: `row${path === openPath ? ' current' : ''}` },
        h('a', { class: 'row-main', style: indent, href: fileHash(projectId, path), title: path, 'aria-current': path === openPath ? 'page' : undefined,
          onclick: () => { if (path === openPath) navigate(path); },
          onkeydown: (event: KeyboardEvent) => {
            if (event.key === 'F2') startEdit({ kind: 'rename', path }, path);
            if (event.key === 'Delete') deleteFile(path);
          } }, icon('file'), h('span', { class: 'name' }, path.split('/').at(-1)!)),
        h('span', { class: 'row-actions' },
          iconButton('pencil', `Rename or move ${path}`, () => startEdit({ kind: 'rename', path }, path)),
          iconButton('trash', `Delete ${path}`, () => deleteFile(path)))));
    }
    return rows;
  }

  function renderTree(): void {
    rendering = true;
    const hadFocus = document.activeElement === editInput;
    const rows = renderFolder(folderTree(), 0);
    put(tree,
      h('div', { class: 'tree-head' }, h('span', {}, 'Files'),
        h('button', { type: 'button', class: 'quiet', onclick: () => startEdit({ kind: 'new' }, openPath?.includes('/') ? openPath.slice(0, openPath.lastIndexOf('/') + 1) : '') }, icon('plus'), 'New file')),
      edit?.kind === 'new' && h('div', { class: 'row editing' }, editInput),
      edit?.kind === 'new' && editError,
      ...rows,
      !rows.length && !edit && h('p', { class: 'tree-note' }, provider.synced ? 'No files yet.' : 'Loading…'));
    if (hadFocus) editInput.focus();
    rendering = false;
  }

  // ---- side panel ---------------------------------------------------------

  function showTab(next: Tab | null): void {
    tab = next;
    for (const [name, button] of Object.entries(tabButtons)) button.setAttribute('aria-pressed', String(name === tab));
    panel.hidden = !tab;
    if (tab) void renderPanel();
  }

  function panelFrame(title: string, ...body: (Node | string | false | null | undefined)[]): void {
    put(panel, h('div', { class: 'panel-head' }, h('h2', {}, title), iconButton('close', 'Close panel', () => showTab(null))), h('div', { class: 'panel-body' }, ...body));
  }

  async function refreshInfo(): Promise<void> {
    info = await api<ProjectInfo>('GET', `/projects/${projectId}`);
    version = info.project.version;
  }

  async function renderPanel(): Promise<void> {
    const showing = tab;
    if (showing === 'history') {
      const path = openPath;
      if (!path) return panelFrame('History', h('p', { class: 'note' }, 'Open a file to see its earlier versions.'));
      let entries: HistoryEntry[] = [];
      try {
        ({ history: entries } = await api('GET', `/projects/${projectId}/history?path=${encodeURIComponent(path)}`));
      } catch (e) { return panelFrame('History', h('p', { class: 'field-error' }, errorMessage(e))); }
      if (tab !== showing || path !== openPath) return;
      panelFrame('History',
        h('p', { class: 'note' }, `Versions of ${path}. A version is saved about two seconds after typing stops.`),
        h('ol', { class: 'list' },
          h('li', {}, h('button', { type: 'button', class: 'item', 'aria-current': String(!previewing), onclick: () => void open(path) },
            h('strong', {}, 'Current'), h('small', {}, 'The live file everyone is editing'))),
          ...entries.map((entry) => h('li', {}, h('button', { type: 'button', class: 'item', 'aria-current': String(previewing?.version === entry.version), onclick: () => void preview(path, entry) },
            h('strong', {}, `Version ${entry.version}${entry.deleted ? ' · deleted' : ''}`),
            h('small', {}, `${entry.authors.join(', ') || 'unknown'} · ${timeAgo(entry.created_at)}`))))),
        !entries.length && h('p', { class: 'note' }, 'Nothing saved for this file yet.'));
    } else if (showing === 'snapshots') {
      try { await refreshInfo(); } catch { /* show what we have */ }
      if (tab !== showing) return;
      panelFrame('Snapshots',
        h('p', { class: 'note' }, 'A snapshot names the project as it is right now, so a playtest or build can load exactly that state later.'),
        inlineForm({ label: 'Snapshot name', placeholder: 'playtest-1', action: 'Create', hint: 'Letters, digits, dots, dashes and underscores.', submit: async (name) => {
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
    } else if (showing === 'access') {
      let tokens: Token[] = [];
      try {
        await refreshInfo();
        if (info.isOwner) ({ tokens } = await api('GET', `/projects/${projectId}/tokens`));
      } catch { /* show what we have */ }
      if (tab !== showing) return;
      const owner = info.members.find((m) => m.owner)?.login;
      const example = revealedToken && `curl -H "Authorization: Bearer ${revealedToken}" \\\n  ${location.origin}/raw/${projectId}/manifest`;
      panelFrame('Access',
        h('h3', {}, 'People'),
        h('ul', { class: 'list' }, ...info.members.map((m) => h('li', { class: 'item static' },
          h('span', { class: 'person' }, h('span', { class: 'avatar', style: `background:${colorFor(m.login)}` }, m.login[0].toUpperCase()), m.login),
          m.owner ? h('small', {}, 'Owner') : null))),
        info.isOwner
          ? inlineForm({ label: 'Add a person', placeholder: 'their login', action: 'Add', hint: 'They need to have signed in to this server once. Members can edit every file.', submit: async (login) => {
              await api('POST', `/projects/${projectId}/members`, { login: login.toLowerCase() });
              toast(`${login} can now edit this project.`);
              await renderPanel();
            } })
          : h('p', { class: 'note' }, `Only the owner${owner ? ` (${owner})` : ''} can add people and create tokens.`),
        info.isOwner && h('h3', {}, 'Read tokens'),
        info.isOwner && h('p', { class: 'note' }, 'A token lets a machine read this project: the engine plugin, a build script. It cannot edit.'),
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
        info.isOwner && inlineForm({ label: 'New token', placeholder: 'What is it for? e.g. godot-laptop', action: 'Create', submit: async (label) => {
          ({ token: revealedToken } = await api('POST', `/projects/${projectId}/tokens`, { label }));
          await renderPanel();
        } }),
        info.isOwner && h('ul', { class: 'list' }, ...tokens.map((token) => h('li', { class: 'item static' },
          h('span', {}, h('strong', {}, token.label), h('small', {}, token.last_used_at ? `Last used ${timeAgo(token.last_used_at)}` : `Created ${timeAgo(token.created_at)}, never used`)),
          confirmButton('Revoke', 'Revoke token', async () => {
            try {
              await api('DELETE', `/projects/${projectId}/tokens/${token.id}`);
              toast(`Token ${token.label} revoked.`);
            } catch (e) { toast(errorMessage(e), { error: true }); }
            await renderPanel();
          })))));
    }
  }

  // ---- wiring -------------------------------------------------------------

  files.observe(() => {
    if (openPath && !files.has(openPath)) {
      // The open file went away. Our own rename moves on by itself; anything else returns to the resting state.
      if (!selfChange) toast(`${openPath} was deleted or moved by someone else.`);
      openPath = null;
      if (selfChange !== 'rename') goto(null);
    } else if (!openPath && provider.synced && !wantedPath && wasEmpty !== (files.size === 0)) {
      restingState();
    }
    renderTree();
  });

  let everConnected = false;
  provider.on('status', ({ status: state }: { status: string }) => {
    const live = state === 'connected';
    everConnected ||= live;
    status.textContent = live ? 'Live' : everConnected ? 'Offline' : 'Connecting…';
    status.className = `pill ${live ? 'ok' : everConnected ? 'bad' : ''}`;
    offline.hidden = live || !everConnected;
  });
  provider.on('sync', (synced: boolean) => { if (synced && !openPath) navigate(wantedPath); });
  provider.awareness.on('change', () => {
    const names = new Set<string>();
    for (const [clientId, state] of provider.awareness.getStates()) {
      if (clientId !== doc.clientID && state.user?.name) names.add(state.user.name);
    }
    put(peers, ...[...names].sort().map((name) => h('span', { class: 'avatar', style: `background:${colorFor(name)}`, title: `${name} is here` }, name[0].toUpperCase())));
  });
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && shell.classList.contains('files-open')) shell.classList.remove('files-open');
  };
  document.addEventListener('keydown', onKey);

  put(root, shell);
  restingState();

  return {
    projectId,
    navigate,
    destroy: () => {
      clearTimeout(saveTimer);
      document.removeEventListener('keydown', onKey);
      view?.destroy();
      provider.destroy();
      doc.destroy();
    },
  };
}
