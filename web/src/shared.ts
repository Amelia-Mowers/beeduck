// Pieces every screen uses: the API client, the account menu, path rules.
import { h, menuButton, toast, errorMessage, confirmButton } from './ui.ts';
import { currentTheme, FAMILIES, setTheme, type Mode } from './themes.ts';

export type User = { id: number; login: string };

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

export const PATH_RULES = 'Use names separated by "/", for example data/enemies.json. No "..", backslashes or empty parts.';

export function validPath(path: string): boolean {
  return path.length > 0 && path.length <= 200 && !/[\u0000-\u001f\\]/.test(path)
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.trim() === part);
}

export function colorFor(login: string): string {
  let hash = 0;
  for (const char of login) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${hash % 360} 60% 40%)`;
}

export const fileHash = (projectId: string, path?: string | null): string =>
  `#/p/${projectId}${path ? `/${path.split('/').map(encodeURIComponent).join('/')}` : ''}`;

/** The account button: who is signed in, appearance, sign out. */
export function accountMenu(user: User): HTMLElement {
  const trigger = h('button', { type: 'button', class: 'account', title: 'Account and appearance' },
    h('span', { class: 'avatar', style: `background:${colorFor(user.login)}` }, user.login[0].toUpperCase()),
    h('span', { class: 'label' }, user.login));
  return menuButton(trigger, (close) => {
    const group = <T extends string>(legend: string, options: [T, string][], selected: T, pick: (value: T) => void): HTMLElement =>
      h('div', { class: 'menu-group', role: 'group', 'aria-label': legend },
        h('div', { class: 'menu-legend' }, legend),
        h('div', { class: 'choices' }, ...options.map(([value, label]) => {
          const button = h('button', { type: 'button', 'aria-pressed': String(value === selected), onclick: () => {
            pick(value);
            for (const other of button.parentElement!.children) other.setAttribute('aria-pressed', String(other === button));
          } }, label);
          return button;
        })));
    const theme = currentTheme();
    return [
      h('div', { class: 'menu-title' }, `Signed in as ${user.login}`),
      group('Theme', Object.entries(FAMILIES).map(([key, family]) => [key, family.label] as [string, string]), theme.family,
        (family) => setTheme({ ...currentTheme(), family })),
      group<Mode>('Appearance', [['auto', 'Match system'], ['light', 'Light'], ['dark', 'Dark']], theme.mode,
        (mode) => setTheme({ ...currentTheme(), mode })),
      h('button', { type: 'button', class: 'menu-item', onclick: async () => {
        close();
        try {
          await api('POST', '/logout');
          location.hash = '#/';
          location.reload();
        } catch (e) { toast(errorMessage(e), { error: true }); }
      } }, 'Sign out'),
      h('div', { class: 'menu-links' }, h('a', { href: '/privacy' }, 'Privacy'), h('a', { href: '/terms' }, 'Terms')),
      h('div', { class: 'menu-danger' },
        confirmButton('Delete account…', 'Delete account and my projects', async () => {
          try {
            await api('DELETE', '/me');
            location.href = '/';
          } catch (e) { toast(errorMessage(e), { error: true }); }
        })),
    ];
  });
}
