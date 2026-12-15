// What changed between two versions of a text, by line. Used to show a version
// in the history as the change it made.

/** A run of lines of `after`, from line `at` (0-based), that replaced the lines `removed` of `before`. */
export type Change = { at: number; added: number; removed: string[] };

/** The changes that turn `before` into `after`, in order. Lines are compared whole. */
export function lineChanges(before: string, after: string): Change[] {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail), y = b.slice(head, b.length - tail);
  const changes: Change[] = [];
  const push = (at: number, added: number, removed: string[]): void => {
    const last = changes[changes.length - 1];
    if (last && last.at + last.added === at) { last.added += added; last.removed.push(...removed); } else changes.push({ at, added, removed: [...removed] });
  };
  // Two very long middles are not lined up: the whole middle is shown as replaced.
  if (x.length * y.length > 4_000_000) { if (x.length || y.length) changes.push({ at: head, added: y.length, removed: x }); return changes; }
  // The longest run of lines in common, by the table every textbook has.
  const width = y.length + 1;
  const table = new Uint32Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
    table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  }
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; continue; }
    const removed: string[] = [];
    const from = j;
    while ((i < x.length || j < y.length) && !(i < x.length && j < y.length && x[i] === y[j])) {
      if (j < y.length && (i === x.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) j++;
      else removed.push(x[i++]);
    }
    push(head + from, j - from, removed);
  }
  return changes;
}

/** How many lines a set of changes added and took away. */
export function changeSize(changes: Change[]): { added: number; removed: number } {
  return { added: changes.reduce((sum, change) => sum + change.added, 0), removed: changes.reduce((sum, change) => sum + change.removed.length, 0) };
}

/** Where two lines differ: what they share at each end is left out. For marking the changed words of a rewritten line. */
export function changedSpan(before: string, after: string): { from: number; to: number } {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  return { from: head, to: after.length - tail };
}
