// Colour themes. Each family is an open, MIT-licensed palette with a light and
// a dark variant: Gruvbox (Pavel Pertsev), Solarized (Ethan Schoonover),
// Catppuccin, and Rosé Pine. The choice is stored per browser.
import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';

type Palette = {
  bg: string; panel: string; surface: string; line: string; ink: string; muted: string;
  accent: string; accentInk: string; danger: string; ok: string;
  comment: string; string: string; number: string; keyword: string; fn: string; name: string; variable: string;
};

export type Mode = 'auto' | 'light' | 'dark';
type Family = { label: string; light: Palette; dark: Palette };

export const FAMILIES: Record<string, Family> = {
  gruvbox: {
    label: 'Gruvbox',
    light: {
      bg: '#fbf1c7', panel: '#ebdbb2', surface: '#f9f5d7', line: '#d5c4a1', ink: '#3c3836', muted: '#7c6f64',
      accent: '#d79921', accentInk: '#282828', danger: '#9d0006', ok: '#79740e',
      comment: '#928374', string: '#79740e', number: '#8f3f71', keyword: '#9d0006', fn: '#427b58', name: '#076678', variable: '#af3a03',
    },
    dark: {
      bg: '#282828', panel: '#3c3836', surface: '#32302f', line: '#504945', ink: '#ebdbb2', muted: '#a89984',
      accent: '#fabd2f', accentInk: '#282828', danger: '#fb4934', ok: '#b8bb26',
      comment: '#928374', string: '#b8bb26', number: '#d3869b', keyword: '#fb4934', fn: '#8ec07c', name: '#83a598', variable: '#fe8019',
    },
  },
  solarized: {
    label: 'Solarized',
    light: {
      bg: '#fdf6e3', panel: '#eee8d5', surface: '#fffbf0', line: '#ddd6c1', ink: '#586e75', muted: '#93a1a1',
      accent: '#b58900', accentInk: '#fdf6e3', danger: '#dc322f', ok: '#859900',
      comment: '#93a1a1', string: '#2aa198', number: '#d33682', keyword: '#859900', fn: '#6c71c4', name: '#268bd2', variable: '#cb4b16',
    },
    dark: {
      bg: '#002b36', panel: '#073642', surface: '#00323f', line: '#0f4a58', ink: '#93a1a1', muted: '#657b83',
      accent: '#b58900', accentInk: '#002b36', danger: '#dc322f', ok: '#859900',
      comment: '#586e75', string: '#2aa198', number: '#d33682', keyword: '#859900', fn: '#6c71c4', name: '#268bd2', variable: '#cb4b16',
    },
  },
  catppuccin: {
    label: 'Catppuccin',
    light: {
      bg: '#eff1f5', panel: '#e6e9ef', surface: '#ffffff', line: '#ccd0da', ink: '#4c4f69', muted: '#6c6f85',
      accent: '#df8e1d', accentInk: '#1e1e2e', danger: '#d20f39', ok: '#40a02b',
      comment: '#9ca0b0', string: '#40a02b', number: '#fe640b', keyword: '#8839ef', fn: '#179299', name: '#1e66f5', variable: '#d20f39',
    },
    dark: {
      bg: '#1e1e2e', panel: '#181825', surface: '#313244', line: '#45475a', ink: '#cdd6f4', muted: '#a6adc8',
      accent: '#f9e2af', accentInk: '#1e1e2e', danger: '#f38ba8', ok: '#a6e3a1',
      comment: '#6c7086', string: '#a6e3a1', number: '#fab387', keyword: '#cba6f7', fn: '#94e2d5', name: '#89b4fa', variable: '#f38ba8',
    },
  },
  rosepine: {
    label: 'Rosé Pine',
    light: {
      bg: '#faf4ed', panel: '#f2e9e1', surface: '#fffaf3', line: '#dfdad9', ink: '#575279', muted: '#797593',
      accent: '#ea9d34', accentInk: '#191724', danger: '#b4637a', ok: '#286983',
      comment: '#9893a5', string: '#ea9d34', number: '#d7827e', keyword: '#286983', fn: '#907aa9', name: '#56949f', variable: '#b4637a',
    },
    dark: {
      bg: '#191724', panel: '#1f1d2e', surface: '#26233a', line: '#403d52', ink: '#e0def4', muted: '#908caa',
      accent: '#f6c177', accentInk: '#191724', danger: '#eb6f92', ok: '#9ccfd8',
      comment: '#6e6a86', string: '#f6c177', number: '#ebbcba', keyword: '#31748f', fn: '#c4a7e7', name: '#9ccfd8', variable: '#eb6f92',
    },
  },
};

const DEFAULT_FAMILY = 'gruvbox';
const STORAGE_KEY = 'beeduck.theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

export type ThemeChoice = { family: string; mode: Mode };

export function currentTheme(): ThemeChoice {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      family: stored.family in FAMILIES ? stored.family : DEFAULT_FAMILY,
      mode: ['auto', 'light', 'dark'].includes(stored.mode) ? stored.mode : 'auto',
    };
  } catch {
    return { family: DEFAULT_FAMILY, mode: 'auto' };
  }
}

export function applyTheme(choice: ThemeChoice = currentTheme()): void {
  const dark = choice.mode === 'dark' || (choice.mode === 'auto' && systemDark.matches);
  const palette = FAMILIES[choice.family][dark ? 'dark' : 'light'];
  const root = document.documentElement;
  for (const [key, value] of Object.entries(palette)) root.style.setProperty(`--${key}`, value);
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.dataset.theme = `${choice.family}-${dark ? 'dark' : 'light'}`;
}

export function setTheme(choice: ThemeChoice): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(choice)); } catch { /* private mode: apply for this visit only */ }
  applyTheme(choice);
}

systemDark.addEventListener('change', () => applyTheme());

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
