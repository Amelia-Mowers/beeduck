// Entry point: routing, sign-in, and the project list.
import { accountMenu, api, fileHash, type User } from './shared.ts';
import { brandMark, h, inlineForm, put } from './ui.ts';
import { applyTheme } from './themes.ts';
import { openWorkspace, type Workspace } from './workspace.ts';

const app = document.querySelector<HTMLDivElement>('#app')!;
let workspace: Workspace | null = null;
let routing = 0;

function page(...children: (Node | string)[]): void {
  workspace?.destroy();
  workspace = null;
  put(app, ...children);
}

const PROVIDER_NAMES: Record<string, string> = { github: 'GitHub', google: 'Google' };

function signInView(devLogin: boolean, providers: string[]): void {
  const form = inlineForm({
    label: 'Login name',
    placeholder: 'mia',
    action: 'Sign in',
    hint: 'Development sign-in is on for this server. Lowercase letters, digits and dashes.',
    submit: async (login) => {
      await api('POST', '/dev-login', { login: login.toLowerCase() });
      await route();
    },
  });
  // Sign-in leaves for the provider and comes back; a failed return says so in the address.
  const failed = new URLSearchParams(location.search).get('signin') === 'failed';
  if (failed) history.replaceState(null, '', location.pathname + location.hash);
  page(h('main', { class: 'signin-page' },
    h('section', { class: 'card signin-card' },
      h('a', { class: 'signin-brand', href: '/' }, h('img', { src: '/logo.svg', alt: '', width: '56', height: '56' })),
      h('h1', {}, 'Sign in to BeeDuck'),
      failed ? h('p', { class: 'field-error', role: 'alert' }, 'Sign-in did not finish. Nothing was changed; try again.') : '',
      providers.length ? h('div', { class: 'providers' }, ...providers.map((name) => h('a', { class: `signin signin-${name}`, href: `/auth/${name}` }, brandMark(name), h('span', {}, `Continue with ${PROVIDER_NAMES[name] ?? name}`)))) : '',
      devLogin ? form : '',
      !devLogin && !providers.length ? h('p', {}, 'Sign-in with Google and GitHub is not set up on this server yet. To use it locally, start it with ', h('code', {}, 'npm run dev'), '.') : '',
      providers.length ? h('p', { class: 'note' }, 'Your account is made the first time you sign in. BeeDuck keeps only a user name taken from that account. By signing in you agree to the ', h('a', { href: '/terms' }, 'terms'), '; see also ', h('a', { href: '/privacy' }, 'privacy'), '.') : '')));
  if (devLogin) form.querySelector('input')?.focus();
}

async function projectsView(user: User): Promise<void> {
  const { projects } = await api<{ projects: { id: string; name: string; version: number }[] }>('GET', '/projects');
  const create = inlineForm({
    label: 'New project',
    placeholder: 'Project name',
    action: 'Create project',
    submit: async (name) => {
      const { project } = await api('POST', '/projects', { name });
      location.hash = fileHash(project.id);
    },
  });
  page(
    h('header', { class: 'topbar' }, h('span', { class: 'brand' }, h('img', { src: '/logo.svg', alt: '', width: '22', height: '22' }), 'BeeDuck'), h('span', { class: 'spacer' }), accountMenu(user)),
    h('main', { class: 'projects-page' },
      h('h1', {}, 'Projects'),
      projects.length
        ? h('ul', { class: 'project-list' }, ...projects.map((p) => h('li', {},
            h('a', { href: fileHash(p.id) }, h('span', { class: 'project-name' }, p.name),
              h('span', { class: 'project-meta' }, p.version ? `version ${p.version}` : 'empty')))))
        : h('p', { class: 'empty-note' }, 'You have no projects yet. A project holds the files one game shares: dialogue, data, scripts.'),
      h('section', { class: 'card' }, create)));
  if (!projects.length) create.querySelector('input')?.focus();
}

async function route(): Promise<void> {
  const turn = ++routing;
  const match = /^#\/p\/([a-f0-9]+)(?:\/(.+))?$/.exec(location.hash);
  const path = match?.[2] ? match[2].split('/').map(decodeURIComponent).join('/') : null;
  // Moving between files of the open project must not rebuild the workspace.
  if (match && workspace?.projectId === match[1]) return workspace.navigate(path);

  let me: { user: User | null; devLogin: boolean; providers?: string[] };
  try {
    me = await api('GET', '/me');
  } catch (e) {
    return page(h('main', { class: 'welcome' }, h('h1', {}, 'BeeDuck'), h('p', { class: 'lede' }, (e as Error).message),
      h('button', { class: 'primary', onclick: () => void route() }, 'Try again')));
  }
  if (turn !== routing) return;
  if (!me.user) return signInView(me.devLogin, me.providers ?? []);
  if (!match) return projectsView(me.user);

  page(h('main', { class: 'welcome' }, h('p', { class: 'lede' }, 'Opening project…')));
  const opened = await openWorkspace(app, me.user, match[1], path);
  if (turn !== routing) return opened?.destroy();
  workspace = opened;
}

applyTheme();
window.addEventListener('hashchange', () => void route());
void route();
