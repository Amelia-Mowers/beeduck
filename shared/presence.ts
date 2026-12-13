// How a person shows to the others in a project: their colour comes from their
// login and from nothing they send, so the server can check it and every
// browser can work it out for itself.

export function colorFor(login: string): string {
  let hash = 0;
  for (const char of login) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 60% 40%)`;
}

/** The same colour, faint: for a selection behind text. */
export const lightFor = (login: string): string => colorFor(login).replace('40%)', '40% / .25)');

const only = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));
const count = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000;

/**
 * Whether one person's presence is fit to show to the others: their own name
 * and colours and nobody else's, a caret, a table cell, and nothing more.
 * `null` is someone leaving.
 */
export function validPresence(state: unknown, login: string): boolean {
  if (state === null) return true;
  if (!only(state, ['user', 'cursor', 'cell'])) return false;
  const { user, cursor, cell } = state;
  if (user !== undefined) {
    if (!only(user, ['name', 'color', 'colorLight']) || user.name !== login) return false;
    if (user.color !== undefined && user.color !== colorFor(login)) return false;
    if (user.colorLight !== undefined && user.colorLight !== lightFor(login)) return false;
  }
  if (cursor !== undefined && cursor !== null && !(only(cursor, ['anchor', 'head']) && only(cursor.anchor, ['type', 'tname', 'item', 'assoc']) && only(cursor.head, ['type', 'tname', 'item', 'assoc']))) return false;
  if (cell !== undefined && cell !== null && !(only(cell, ['path', 'row', 'column']) && typeof cell.path === 'string' && cell.path.length <= 200 && count(cell.row) && count(cell.column))) return false;
  return true;
}
