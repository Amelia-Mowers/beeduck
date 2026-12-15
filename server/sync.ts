// Live sync. Each project is one Yjs document holding a map of path -> text,
// spoken over the standard y-websocket protocol (y-protocols sync + awareness).
// The server adds persistence, authorship, and debounced version snapshots.
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { type Db, filesAt, settingsAt, transaction, validPath } from './db.ts';
import { cleanTypes, DEFAULT_TYPES, type Settings, typeFor } from '../shared/filetypes.ts';
import { keyEdits, keysIn, newKey } from '../shared/talk.ts';
import { randomInt } from 'node:crypto';
import { validPresence } from '../shared/presence.ts';
import { compact } from './compact.ts';
import { isNotes, notesPath } from '../shared/notes.ts';
import type { TextEdit } from '../shared/board.ts';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const COMPACT_AFTER = 500;
/** People connected to one project at once. */
export const MAX_CONNECTIONS = 64;
/** How long a game's place in a dialogue is shown without the game saying it again. */
export const GAME_SEEN_MS = 45_000;
/** Bytes of shared document a project may store, history of edits included. Past this, edits are refused. */
export const MAX_DOC_BYTES = 24 * 1024 * 1024;

/** One person's live connection, whatever carries it: a `ws` socket on Node, a Socket in a Durable Object. */
export type Socket = { send(data: Uint8Array): void; close(code?: number, reason?: string): void; readonly open: boolean };

/** Total text a project may hold. Larger states are synced but not versioned. */
export const MAX_PROJECT_BYTES = 5 * 1024 * 1024;

/** `session` is the sign-in this connection was let in under; it ends when that sign-in is signed out or runs out. */
type Conn = { login: string; clientIds: Set<number>; canEdit: boolean; session: string; expiresAt: number };
export type Who = { login: string; canEdit: boolean; session: string; expiresAt: number };

/**
 * Where a person's running game is: the line of a dialogue it is showing (path and key, both "" when it is in
 * no conversation), the project's variables as the game has them, and whether its conversation can go back a line.
 */
export type GameAt = { path: string; key: string; vars?: Record<string, boolean | number | string>; seen?: string[]; back?: boolean; stack?: string[]; show?: number; walk?: { left: number; said: string } };

export class Room {
  readonly doc = new Y.Doc();
  readonly awareness = new awarenessProtocol.Awareness(this.doc);
  readonly conns = new Map<Socket, Conn>();
  private saved: Map<string, string>;
  private savedSettings: string;
  private authors = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private pendingUpdates = 0;
  private storedBytes = 0;
  private readonly db: Db;
  private readonly projectId: string;
  private readonly flushMs: number;
  /** What the project's owner may hold in it, asked each time so a change of plan applies at once. */
  private readonly limits: () => { files: number; bytes: number };
  private savedBytes = 0;
  /** The keys in each BeeDuck Talk file, as last written. A key is used once in a project. */
  private talkKeys = new Map<string, string[]>();
  private keying = false;
  /** Where each person's running game is in a dialogue, by login. Forgotten if the game goes quiet. */
  private games = new Map<string, GameAt & { timer: NodeJS.Timeout }>();
  /** Told each time a new version is recorded, so readers waiting for one can be answered. */
  recorded: (version: number) => void = () => {};

  constructor(db: Db, projectId: string, flushMs: number, limits: () => { files: number; bytes: number } = () => ({ files: Infinity, bytes: Infinity })) {
    this.limits = limits;
    this.db = db;
    this.projectId = projectId;
    this.flushMs = flushMs;
    this.awareness.setLocalState(null);

    const rows = db.prepare('SELECT data FROM doc_updates WHERE project_id = ? ORDER BY seq').all(projectId) as { data: Uint8Array | ArrayBuffer }[];
    for (const row of rows) { Y.applyUpdate(this.doc, new Uint8Array(row.data)); this.storedBytes += row.data.byteLength; }
    this.pendingUpdates = rows.length;
    if (rows.length > 1) this.compact();

    const { version } = db.prepare('SELECT version FROM projects WHERE id = ?').get(projectId) as { version: number };
    this.saved = filesAt(db, projectId, version);
    for (const content of this.saved.values()) this.savedBytes += Buffer.byteLength(content);
    this.savedSettings = JSON.stringify(settingsAt(db, projectId, version));

    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      db.prepare('INSERT INTO doc_updates (project_id, data) VALUES (?, ?)').run(projectId, update);
      this.storedBytes += update.byteLength;
      if (++this.pendingUpdates > COMPACT_AFTER) this.compact();
      const from = this.conns.get(origin as Socket);
      if (from) this.authors.add(from.login);
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeUpdate(encoder, update);
      this.broadcast(encoding.toUint8Array(encoder), origin);
      this.scheduleFlush();
    });

    // Keys in dialogue files are written here and nowhere else, so two people who add
    // the same line at the same moment get two lines with two keys.
    this.doc.getMap('files').observeDeep((events) => {
      const paths = new Set<string>();
      let whole = false;
      for (const event of events) {
        if (event.target === this.doc.getMap('files')) whole = true; // a file was added, removed or renamed
        else if (typeof event.path[0] === 'string') paths.add(event.path[0]);
      }
      this.writeKeys(whole ? null : paths);
    });
    const retype = (): void => this.writeKeys(null);
    this.doc.getMap('settings').observe(retype);
    this.doc.getMap('fileTypes').observe(retype);
    this.writeKeys(null);

    this.awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      const conn = this.conns.get(origin as Socket);
      if (conn) {
        for (const id of added) conn.clientIds.add(id);
        for (const id of removed) conn.clientIds.delete(id);
      }
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...added, ...updated, ...removed]));
      this.broadcast(encoding.toUint8Array(encoder), null);
    });
  }

  private broadcast(message: Uint8Array, except: unknown): void {
    const now = Date.now();
    for (const [ws, conn] of [...this.conns]) {
      if (now >= conn.expiresAt) { this.end(ws, 'session ended'); continue; }
      if (ws !== except && ws.open) ws.send(message);
    }
  }

  private compact(): void {
    const state = Y.encodeStateAsUpdate(this.doc);
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM doc_updates WHERE project_id = ?').run(this.projectId);
      this.db.prepare('INSERT INTO doc_updates (project_id, data) VALUES (?, ?)').run(this.projectId, state);
    });
    this.pendingUpdates = 1;
    this.storedBytes = state.byteLength;
  }

  private scheduleFlush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.flushMs);
  }

  /**
   * Make the keys right in the dialogue files that changed (all of them when
   * `paths` is null): a key on every line a conversation can stop on, each
   * used once in the project. What this writes goes out to everyone like any
   * other edit.
   */
  private writeKeys(paths: Set<string> | null): void {
    if (this.keying) return;
    this.keying = true;
    try {
      const files = this.doc.getMap('files');
      const settings = this.currentSettings();
      const isTalk = (path: string): boolean => validPath(path) && files.get(path) instanceof Y.Text && typeFor(path, settings).format === 'talk';
      if (paths === null) {
        paths = new Set([...files.keys()].filter(isTalk));
        // Files as they stand come first, so a line that already has a key keeps it.
        this.talkKeys = new Map([...paths].map((path) => [path, []]));
      }
      for (const path of [...paths].sort()) {
        if (!isTalk(path)) { this.talkKeys.delete(path); continue; }
        const text = files.get(path) as Y.Text;
        const content = text.toString();
        const taken = new Set<string>();
        for (const [other, keys] of this.talkKeys) if (other !== path) for (const key of keys) taken.add(key);
        const edits = keyEdits(content, taken, () => newKey(randomInt));
        if (edits.length > 0) {
          this.doc.transact(() => {
            // Last first, so each edit's place is still where it was read.
            for (const edit of edits.toReversed()) {
              if (edit.to > edit.from) text.delete(edit.from, edit.to - edit.from);
              if (edit.insert) text.insert(edit.from, edit.insert);
            }
          }, this);
        }
        this.talkKeys.set(path, keysIn(text.toString()));
      }
    } finally {
      this.keying = false;
    }
  }

  /** The files as they stand in the live document. */
  currentFiles(): Map<string, string> {
    const files = new Map<string, string>();
    for (const [path, value] of this.doc.getMap('files')) {
      if (validPath(path) && value instanceof Y.Text) files.set(path, value.toString());
    }
    return files;
  }

  /**
   * The file types and per-file choices in the live document. Clients write
   * them, so they are checked here: a table that does not validate counts as
   * the defaults, and choices for missing files or types are dropped.
   */
  currentSettings(files: Map<string, string> = this.currentFiles()): Settings {
    let types = DEFAULT_TYPES;
    const stored = this.doc.getMap('settings').get('types');
    if (typeof stored === 'string' && stored.length < 64_000) {
      try { types = cleanTypes(JSON.parse(stored)); } catch { /* keep the defaults */ }
    }
    const ids = new Set(types.map((type) => type.id));
    const overrides: Record<string, string> = {};
    for (const [path, id] of [...this.doc.getMap('fileTypes')].sort(([a], [b]) => a.localeCompare(b))) {
      if (files.has(path) && typeof id === 'string' && ids.has(id)) overrides[path] = id;
    }
    return { types, overrides };
  }

  /** Put files into the project as one person's work and record the version. For a project made from a folder. */
  seed(files: Map<string, string>, login: string): number {
    this.authors.add(login);
    this.doc.transact(() => {
      const map = this.doc.getMap('files');
      for (const [path, content] of files) {
        const text = new Y.Text();
        text.insert(0, content);
        map.set(path, text);
      }
    });
    return this.flush();
  }

  /**
   * Write to the comments kept beside a file, for someone who may comment but not edit.
   * `make` is given the comments as they are and says what to change. False if the file is not there.
   */
  comment(login: string, path: string, make: (source: string) => TextEdit[]): boolean {
    const map = this.doc.getMap<Y.Text>('files');
    if (!map.has(path) || isNotes(path)) return false;
    this.authors.add(login);
    this.doc.transact(() => {
      let text = map.get(notesPath(path));
      if (!text) { text = new Y.Text(); map.set(notesPath(path), text); }
      for (const change of [...make(text.toString())].sort((a, b) => b.from - a.from)) {
        if (change.to > change.from) text.delete(change.from, change.to - change.from);
        if (change.insert) text.insert(change.from, change.insert);
      }
    });
    return true;
  }
  /** The text of a file as it is now, or undefined. */
  textOf(path: string): string | undefined {
    return this.doc.getMap<Y.Text>('files').get(path)?.toString();
  }

  /** Record a new project version if any file or file type differs from the last one. Returns the current version. */
  flush(): number {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const current = this.currentFiles();
    const changed: [string, string | null][] = [];
    let bytes = 0;
    for (const [path, content] of current) {
      bytes += Buffer.byteLength(content);
      if (this.saved.get(path) !== content) changed.push([path, content]);
    }
    for (const path of this.saved.keys()) {
      if (!current.has(path)) changed.push([path, null]);
    }
    const project = this.db.prepare('SELECT version FROM projects WHERE id = ?').get(this.projectId) as { version: number };
    const settings = JSON.stringify(this.currentSettings(current));
    const settingsChanged = settings !== this.savedSettings;
    if ((changed.length === 0 && !settingsChanged) || bytes > MAX_PROJECT_BYTES) return project.version;
    // Past the owner's limits a project can be edited and trimmed, but not grown: a state with more files or
    // more text than the last recorded one is not recorded. The editor stops this before it gets here.
    const limits = this.limits();
    // Comments kept beside a file are not files of their own to count.
    const counted = (all: Map<string, string>): number => [...all.keys()].filter((path) => !isNotes(path)).length;
    if ((counted(current) > limits.files && counted(current) > counted(this.saved)) || (bytes > limits.bytes && bytes > this.savedBytes)) return project.version;

    const version = project.version + 1;
    transaction(this.db, () => {
      this.db.prepare('UPDATE projects SET version = ? WHERE id = ?').run(version, this.projectId);
      this.db.prepare('INSERT INTO versions (project_id, version, authors, created_at) VALUES (?, ?, ?, ?)')
        .run(this.projectId, version, JSON.stringify([...this.authors].sort()), Date.now());
      const insert = this.db.prepare('INSERT INTO file_versions (project_id, version, path, content) VALUES (?, ?, ?, ?)');
      for (const [path, content] of changed) insert.run(this.projectId, version, path, content);
      if (settingsChanged) this.db.prepare('INSERT INTO settings_versions (project_id, version, content) VALUES (?, ?, ?)').run(this.projectId, version, settings);
    });
    this.saved = current;
    this.savedBytes = bytes;
    this.savedSettings = settings;
    this.recorded(version);
    this.authors.clear();
    return version;
  }

  /** Add a connection. Returns the function to hand each message that arrives on it. */
  connect(ws: Socket, who: Who): (data: Uint8Array) => void {
    const conn: Conn = { ...who, clientIds: new Set() };
    this.conns.set(ws, conn);
    const receive = (data: Uint8Array): void => {
      // A connection that was signed out, removed or closed gets nothing more done for it.
      if (this.conns.get(ws) !== conn) return;
      if (Date.now() >= conn.expiresAt) return this.end(ws, 'session ended');
      try {
        const decoder = decoding.createDecoder(data);
        const encoder = encoding.createEncoder();
        const type = decoding.readVarUint(decoder);
        if (type === MESSAGE_SYNC) {
          // The operation is read once, here, and each kind is handled by name: what is
          // checked is exactly what is carried out, however the bytes were written.
          const operation = decoding.readVarUint(decoder);
          if (operation === syncProtocol.messageYjsSyncStep1) {
            // Asking for the document: allowed to everyone, in a full project too. It cannot change anything.
            encoding.writeVarUint(encoder, MESSAGE_SYNC);
            syncProtocol.readSyncStep1(decoder, encoder, this.doc);
            ws.send(encoding.toUint8Array(encoder));
          } else if (operation === syncProtocol.messageYjsSyncStep2 || operation === syncProtocol.messageYjsUpdate) {
            // A change. A viewer's is dropped; nobody's is taken once the project is full.
            if (!conn.canEdit) return;
            if (this.storedBytes + data.byteLength > MAX_DOC_BYTES) return ws.close(1009, 'project is full');
            syncProtocol.readSyncStep2(decoder, this.doc, ws);
          } else {
            throw new Error('unknown operation');
          }
        } else if (type === MESSAGE_AWARENESS) {
          if (data.byteLength > 16 * 1024) return ws.close(1009, 'presence too large');
          const update = decoding.readVarUint8Array(decoder);
          // Checked before anyone else is told: what is refused here never reaches another person.
          if (!this.presenceAllowed(update, conn)) return this.end(ws, 'bad presence');
          awarenessProtocol.applyAwarenessUpdate(this.awareness, update, ws);
        }
      } catch {
        ws.close(1003, 'bad message');
      }
    };

    const hello = encoding.createEncoder();
    encoding.writeVarUint(hello, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(hello, this.doc);
    ws.send(encoding.toUint8Array(hello));
    const states = this.awareness.getStates();
    if (states.size > 0) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]));
      ws.send(encoding.toUint8Array(encoder));
    }
    return receive;
  }

  disconnect(ws: Socket): void {
    const conn = this.conns.get(ws);
    if (!conn) return;
    awarenessProtocol.removeAwarenessStates(this.awareness, [...conn.clientIds], null);
    this.conns.delete(ws);
  }

  /**
   * Whether a presence message may be passed on. A person speaks only for
   * their own carets: under their own name and colours, a handful at most,
   * and never under a number another connection is using.
   *
   * The usual client also sends back what it was just told about other people.
   * That is old news here, changes nothing, and is passed over; only what
   * would change someone's presence is judged.
   */
  private presenceAllowed(update: Uint8Array, conn: Conn): boolean {
    const decoder = decoding.createDecoder(update);
    const entries = decoding.readVarUint(decoder);
    if (entries > MAX_CONNECTIONS * 8) return false;
    const mine = new Set(conn.clientIds);
    for (let i = 0; i < entries; i++) {
      const id = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const state: unknown = JSON.parse(decoding.readVarString(decoder));
      const known = this.awareness.meta.get(id);
      const news = !known || clock > known.clock || (clock === known.clock && state === null && this.awareness.getStates().has(id));
      if (!news) continue;
      if (!validPresence(state, conn.login)) return false;
      for (const other of this.conns.values()) if (other !== conn && other.clientIds.has(id)) return false;
      mine.add(id);
    }
    return mine.size <= 8 && !decoding.hasContent(decoder);
  }

  private end(ws: Socket, reason: string): void {
    this.disconnect(ws);
    ws.close(1008, reason);
  }

  /** End every connection made under one sign-in, as when it is signed out. */
  kickSession(session: string): void {
    for (const [ws, conn] of [...this.conns]) if (conn.session === session) this.end(ws, 'signed out');
  }

  /** End every connection of one member, as when they are removed from the project. */
  kick(login: string, reason = 'removed from the project'): void {
    for (const [ws, conn] of [...this.conns]) {
      if (conn.login !== login) continue;
      this.disconnect(ws);
      ws.close(1008, reason);
    }
  }

  /**
   * A person's running game is on this line of a dialogue file, or (null) in no conversation.
   * Everyone with the project open is shown it, as the server's own presence.
   */
  game(login: string, at: GameAt | null): void {
    const old = this.games.get(login);
    if (old) clearTimeout(old.timer);
    if (at) this.games.set(login, { ...at, timer: setTimeout(() => this.game(login, null), GAME_SEEN_MS) });
    else if (!old) return;
    else this.games.delete(login);
    const games = Object.fromEntries([...this.games].map(([name, { timer: _timer, ...game }]) => [name, game]));
    this.awareness.setLocalState(this.games.size > 0 ? { games } : null);
  }

  /** How many editors a person has open on this project. */
  editors(login: string): number {
    return [...this.conns.values()].filter((conn) => conn.login === login).length;
  }

  close(): void {
    for (const game of this.games.values()) clearTimeout(game.timer);
    this.flush();
    this.compact();
    for (const ws of this.conns.keys()) ws.close(1001, 'server closing');
    this.awareness.destroy();
    this.doc.destroy();
  }
}

export class Rooms {
  private readonly rooms = new Map<string, Room>();
  private readonly db: Db;
  private readonly flushMs: number;
  private readonly limitsOf: (projectId: string) => { files: number; bytes: number };
  /** Told each time any project records a new version. */
  recorded: (projectId: string, version: number) => void = () => {};

  constructor(db: Db, flushMs: number, limitsOf: (projectId: string) => { files: number; bytes: number } = () => ({ files: Infinity, bytes: Infinity })) {
    this.db = db;
    this.flushMs = flushMs;
    this.limitsOf = limitsOf;
  }

  open(projectId: string): Room {
    let room = this.rooms.get(projectId);
    if (!room) this.rooms.set(projectId, room = new Room(this.db, projectId, this.flushMs, () => this.limitsOf(projectId)));
    room.recorded = (version) => { this.recorded(projectId, version); this.tidy(projectId); };
    return room;
  }

  get(projectId: string): Room | undefined {
    return this.rooms.get(projectId);
  }

  /** When each project's history was last thinned. */
  private tidied = new Map<string, number>();
  /** Thin a project's old history: when its last editor leaves, and no more than once an hour while it is being edited. */
  private tidy(projectId: string, leaving = false): void {
    const now = Date.now();
    if (leaving) this.tidied.delete(projectId);
    else {
      const last = this.tidied.get(projectId);
      if (last === undefined || now - last < 60 * 60 * 1000) { if (last === undefined) this.tidied.set(projectId, now); return; }
      this.tidied.set(projectId, now);
    }
    try { compact(this.db, projectId, now); } catch (error) { console.error(`could not thin the history of ${projectId}`, error); }
  }

  /** End every live connection made under one sign-in, in whatever project. */
  kickSession(session: string): void {
    for (const room of this.rooms.values()) room.kickSession(session);
  }

  /** Drop a connection, and the room with it once nobody is left. */
  leave(projectId: string, ws: Socket): void {
    const room = this.rooms.get(projectId);
    if (!room) return;
    room.disconnect(ws);
    if (room.conns.size === 0) {
      room.close();
      this.rooms.delete(projectId);
      this.tidy(projectId, true);
    }
  }

  /** Close a project's room without recording anything more, as when the project is deleted. */
  drop(projectId: string, reason = 'project deleted'): void {
    const room = this.rooms.get(projectId);
    if (!room) return;
    this.rooms.delete(projectId);
    for (const ws of [...room.conns.keys()]) { room.disconnect(ws); ws.close(1001, reason); }
    room.game('', null);
    room.awareness.destroy();
    room.doc.destroy();
  }

  closeAll(): void {
    for (const room of this.rooms.values()) room.close();
    this.rooms.clear();
  }
}
