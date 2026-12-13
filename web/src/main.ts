// Entry point: routing, sign-in, and the project list.
import { accountMenu, announceAccountChange, api, ApiError, fileHash, onAccountChange, type User } from './shared.ts';
import { brandMark, h, inlineForm, put } from './ui.ts';
import { applyTheme } from './themes.ts';
import { openWorkspace, type Workspace } from './workspace.ts';

const app = document.querySelector<HTMLDivElement>('#app')!;
let workspace: Workspace | null = null;
let routing = 0;
/** The account the page on screen was drawn for; null when nothing private is showing. */
let shownFor: number | null = null;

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
      announceAccountChange();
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

async function projectsView(user: User, limits?: { projects: number; plan: string }): Promise<void> {
  const { projects } = await api<{ projects: { id: string; name: string; version: number; mine: number }[] }>('GET', '/projects');
  const owned = projects.filter((p) => p.mine).length;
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
      // Owned projects are what the limit counts; the list also holds projects shared with this person.
      limits && owned >= limits.projects
        ? h('p', { class: 'note' }, `You own ${owned} projects, the most ${limits.plan === 'free' ? 'a free account' : 'an account'} allows. Delete one to make another.`)
        : h('section', { class: 'card' }, create)));
  if (!projects.length) create.querySelector('input')?.focus();
}

/** Take everything private off the screen and start again from who is signed in now. */
function startOver(): void {
  shownFor = null;
  page(h('main', { class: 'welcome' }, h('p', { class: 'lede' }, 'Checking who is signed in…')));
  void route();
}

/**
 * A tab that was in the background may be showing an account that has since
 * signed out, here or in another tab. Ask again before leaving it on screen.
 * Not reaching the server says nothing either way, so the page stays.
 */
async function recheckAccount(): Promise<void> {
  if (shownFor === null) return;
  let me: { user: User | null };
  try {
    me = await api('GET', '/me');
  } catch (e) {
    if (e instanceof ApiError && e.status === 0) return;
    return startOver();
  }
  if ((me.user?.id ?? null) !== shownFor) startOver();
}

async function route(): Promise<void> {
  const turn = ++routing;
  const match = /^#\/p\/([a-f0-9]+)(?:\/(.+))?$/.exec(location.hash);
  let path: string | null = null;
  try {
    path = match?.[2] ? match[2].split('/').map(decodeURIComponent).join('/') : null;
  } catch {
    // A link cut short or mangled on the way: say so, and offer the way back.
    return page(h('main', { class: 'welcome' }, h('h1', {}, 'This link is broken'),
      h('p', { class: 'lede' }, 'The address of the file is not complete. It may have been cut short when it was copied.'),
      h('a', { class: 'button primary', href: match ? fileHash(match[1]) : '#/' }, match ? 'Open the project' : 'Back to projects')));
  }
  // Moving between files of the open project must not rebuild the workspace.
  if (match && workspace?.projectId === match[1]) return workspace.navigate(path);

  let me: { user: User | null; devLogin: boolean; providers?: string[]; limits?: { projects: number; plan: string } };
  try {
    me = await api('GET', '/me');
  } catch (e) {
    return page(h('main', { class: 'welcome' }, h('h1', {}, 'BeeDuck'), h('p', { class: 'lede' }, (e as Error).message),
      h('button', { class: 'primary', onclick: () => void route() }, 'Try again')));
  }
  if (turn !== routing) return;
  shownFor = me.user?.id ?? null;
  if (!me.user) return signInView(me.devLogin, me.providers ?? []);
  if (!match) return projectsView(me.user, me.limits);

  page(h('main', { class: 'welcome' }, h('p', { class: 'lede' }, 'Opening project…')));
  // The workspace calls back when the server says this person may no longer have the project open.
  const opened = await openWorkspace(app, me.user, match[1], path, startOver);
  if (turn !== routing) return opened?.destroy();
  workspace = opened;
}

applyTheme();
window.addEventListener('hashchange', () => void route());
// Signed out, signed in or deleted in another tab: nothing of the old account stays on this one.
onAccountChange(startOver);
// Back from the background or from the browser's page cache: check the account before carrying on.
document.addEventListener('visibilitychange', () => { if (!document.hidden) void recheckAccount(); });
window.addEventListener('pageshow', (event) => { if (event.persisted) void recheckAccount(); });
void route();
