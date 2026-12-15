// What is noted about a file, shown in the margin of its text: a stripe in
// the colour of each dialogue line's status, a mark where a comment is, and
// a tint on words a comment quotes. The workspace works out where; this
// draws it, and keeps the places right while the text is typed in.
import { RangeSet, RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, gutter, GutterMarker } from '@codemirror/view';

export type Marks = {
  /** By the start of a line: its status. */
  stripes: { at: number; color: string; title: string; changed: boolean }[];
  /** By the start of a line: how many open comments are on it. */
  threads: { at: number; count: number }[];
  /** Words a comment is about. */
  quotes: { from: number; to: number }[];
};
export const setMarks = StateEffect.define<Marks>();

class Mark extends GutterMarker {
  readonly color: string; readonly title: string; readonly changed: boolean; readonly count: number;
  constructor(color: string, title: string, changed: boolean, count: number) { super(); this.color = color; this.title = title; this.changed = changed; this.count = count; }
  eq(other: Mark): boolean { return other.color === this.color && other.title === this.title && other.changed === this.changed && other.count === this.count; }
  toDOM(): Node {
    const box = document.createElement('span');
    box.className = 'note-mark';
    if (this.color) {
      const stripe = box.appendChild(document.createElement('span'));
      stripe.className = `note-stripe status-${this.color}${this.changed ? ' changed' : ''}`;
    }
    if (this.count) {
      const bubble = box.appendChild(document.createElement('span'));
      bubble.className = 'note-bubble';
      bubble.textContent = String(this.count);
    }
    box.title = [this.title, this.count ? `${this.count} ${this.count === 1 ? 'comment' : 'comments'}` : ''].filter(Boolean).join(' · ');
    return box;
  }
}

type Drawn = { gutter: RangeSet<GutterMarker>; quotes: DecorationSet };
const none: Drawn = { gutter: RangeSet.empty, quotes: Decoration.none };
const quoted = Decoration.mark({ class: 'note-quote' });

function draw(marks: Marks, length: number): Drawn {
  const lines = new Map<number, { color: string; title: string; changed: boolean; count: number }>();
  for (const stripe of marks.stripes) if (stripe.at <= length) lines.set(stripe.at, { ...stripe, count: 0 });
  for (const thread of marks.threads) if (thread.at <= length) lines.set(thread.at, { ...(lines.get(thread.at) ?? { color: '', title: '', changed: false }), count: thread.count });
  const builder = new RangeSetBuilder<GutterMarker>();
  for (const [at, line] of [...lines].sort((a, b) => a[0] - b[0])) builder.add(at, at, new Mark(line.color, line.title, line.changed, line.count));
  return { gutter: builder.finish(), quotes: Decoration.set(marks.quotes.filter((quote) => quote.to > quote.from && quote.to <= length).map((quote) => quoted.range(quote.from, quote.to)), true) };
}

const field = StateField.define<Drawn>({
  create: () => none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setMarks)) return draw(effect.value, tr.newDoc.length);
    return tr.docChanged ? { gutter: value.gutter.map(tr.changes), quotes: value.quotes.map(tr.changes) } : value;
  },
  provide: (self) => EditorView.decorations.from(self, (value) => value.quotes),
});

/** The margin and the tint. `clicked` is told the start of a line whose mark was clicked. */
export function noteMarks(clicked: (lineFrom: number) => void): Extension {
  return [field, gutter({ class: 'note-gutter', markers: (view) => view.state.field(field).gutter,
    domEventHandlers: { mousedown: (view, line) => { if (view.state.field(field).gutter.size === 0) return false; clicked(line.from); return true; } } })];
}
