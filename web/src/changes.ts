// A version of a file shown as the change it made: lines it added are marked,
// and lines it took away are shown where they were, struck through.
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import { StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { type DecorationSet } from '@codemirror/view';
import { changedSpan, type Change } from '../../shared/diff.ts';

class Removed extends WidgetType {
  readonly lines: string[];
  constructor(lines: string[]) { super(); this.lines = lines; }
  eq(other: Removed): boolean { return other.lines.length === this.lines.length && other.lines.every((line, i) => line === this.lines[i]); }
  toDOM(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'change-removed';
    box.setAttribute('aria-label', this.lines.length === 1 ? 'A line that was taken out' : `${this.lines.length} lines that were taken out`);
    for (const line of this.lines) {
      const row = document.createElement('div');
      row.textContent = line === '' ? ' ' : line;
      box.append(row);
    }
    return box;
  }
  ignoreEvent(): boolean { return true; }
}

/** Decorations for the text of the newer version, given the changes that made it from the older one. */
export function shownChanges(changes: Change[]): Extension {
  // The text shown is read-only, so the marks are worked out once. A field, because a plugin may not add blocks.
  const marksFor = (state: EditorState): DecorationSet => {
    const doc = state.doc;
    const marks: Range<Decoration>[] = [];
    for (const change of changes) {
      const first = Math.min(doc.lines, change.at + 1);
      // What was taken out stands above the line that came after it; at the very end, below the last line.
      if (change.removed.length) {
        const below = change.at >= doc.lines;
        const at = below ? doc.length : doc.line(first).from;
        marks.push(Decoration.widget({ widget: new Removed(change.removed), block: true, side: below ? 1 : -1 }).range(at));
      }
      for (let n = 0; n < change.added; n++) {
        const line = doc.line(change.at + 1 + n);
        marks.push(Decoration.line({ class: 'change-added' }).range(line.from));
        // One line rewritten into one line: mark the words that differ.
        if (change.added === 1 && change.removed.length === 1 && line.length > 0) {
          const span = changedSpan(change.removed[0], line.text);
          if (span.to > span.from && (span.from > 0 || span.to < line.length)) marks.push(Decoration.mark({ class: 'change-words' }).range(line.from + span.from, line.from + span.to));
        }
      }
    }
    return Decoration.set(marks, true);
  };
  return StateField.define<DecorationSet>({ create: marksFor, update: (value, tr) => (tr.docChanged ? marksFor(tr.state) : value), provide: (field) => EditorView.decorations.from(field) });
}
