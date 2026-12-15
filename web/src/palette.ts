// Shared appearance settings. The website uses Arcade in the app's preferred light or dark mode.
type Palette = {
  bg: string; panel: string; surface: string; line: string; ink: string; muted: string;
  accent: string; accentInk: string; danger: string; ok: string;
  comment: string; string: string; number: string; keyword: string; fn: string; name: string; variable: string;
};

export type Mode = 'auto' | 'light' | 'dark';
type Family = { label: string; light: Palette; dark: Palette };

export const FAMILIES: Record<string, Family> = {
  arcade: {
    label: 'Arcade',
    light: {
      bg: '#fffef9', panel: '#faf5e9', surface: '#ffffff', line: '#dfdacd', ink: '#222d31', muted: '#586366',
      accent: '#ffc544', accentInk: '#242120', danger: '#a42939', ok: '#087864',
      comment: '#606d73', string: '#605704', number: '#854185', keyword: '#ae3a41', fn: '#06705c', name: '#076f62', variable: '#a44215',
    },
    dark: {
      bg: '#19222c', panel: '#1e2934', surface: '#232f3b', line: '#384653', ink: '#fff7e6', muted: '#afbdc9',
      accent: '#ffc544', accentInk: '#242120', danger: '#ff9393', ok: '#80e6bf',
      comment: '#b2bacc', string: '#ffdb93', number: '#dab0ff', keyword: '#ff99ac', fn: '#89e7ce', name: '#77e1bd', variable: '#ffb184',
    },
  },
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

const DEFAULT_FAMILY = 'arcade';
const STORAGE_KEY = 'beeduck.theme';
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

export type ThemeChoice = { family: string; mode: Mode };

export function currentTheme(): ThemeChoice {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      family: Object.hasOwn(FAMILIES, stored.family) ? stored.family : DEFAULT_FAMILY,
      mode: ['auto', 'light', 'dark'].includes(stored.mode) ? stored.mode : 'auto',
    };
  } catch {
    return { family: DEFAULT_FAMILY, mode: 'auto' };
  }
}

export function applyTheme(choice: ThemeChoice = currentTheme()): boolean {
  const dark = choice.mode === 'dark' || (choice.mode === 'auto' && systemDark.matches);
  const palette = FAMILIES[choice.family][dark ? 'dark' : 'light'];
  const root = document.documentElement;
  for (const [key, value] of Object.entries(palette)) root.style.setProperty(`--${key}`, value);
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.dataset.theme = `${choice.family}-${dark ? 'dark' : 'light'}`;
  return dark;
}

export function saveTheme(choice: ThemeChoice): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(choice)); } catch { /* private mode: apply for this visit only */ }
}

export function setTheme(choice: ThemeChoice): void {
  saveTheme(choice);
  applyTheme(choice);
}
