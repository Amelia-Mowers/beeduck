import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

export { currentTheme, FAMILIES, setTheme, type Mode, applyTheme } from './palette.ts';

/** Editor colours, all read from the CSS variables so a theme switch needs no editor rebuild. */
export const editorTheme: Extension = [
  EditorView.theme({
    '&': { color: 'var(--ink)', backgroundColor: 'var(--bg)' },
    '.cm-content': { caretColor: 'var(--ink)' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--ink)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
      { backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent)' },
    '.cm-gutters': { backgroundColor: 'var(--panel)', color: 'var(--muted)', borderRight: '1px solid var(--line)' },
    '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--panel) 60%, transparent)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--line)', color: 'var(--ink)' },
    '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--ok) 25%, transparent)' },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: 'color-mix(in srgb, var(--ok) 35%, transparent)', color: 'inherit' },
    '.cm-panels, .cm-tooltip': { backgroundColor: 'var(--panel)', color: 'var(--ink)', border: '1px solid var(--line)' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--panel)', color: 'var(--muted)', border: 'none' },
  }),
  syntaxHighlighting(HighlightStyle.define([
    { tag: [tags.comment, tags.meta], color: 'var(--comment)', fontStyle: 'italic' },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--string)' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--number)' },
    { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: 'var(--keyword)' },
    { tag: [tags.function(tags.variableName), tags.tagName, tags.attributeName], color: 'var(--fn)' },
    { tag: [tags.propertyName, tags.typeName, tags.className, tags.definition(tags.variableName)], color: 'var(--name)' },
    { tag: [tags.variableName, tags.labelName], color: 'var(--variable)' },
    { tag: [tags.punctuation, tags.separator, tags.bracket], color: 'var(--muted)' },
    { tag: tags.invalid, color: 'var(--danger)' },
  ])),
];
