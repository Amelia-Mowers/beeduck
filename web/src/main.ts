// Entry point: routing, sign-in, and the project list.
import { accountMenu, announceAccountChange, api, ApiError, fileHash, onAccountChange, type User } from './shared.ts';
import { brandMark, confirmButton, h, inlineForm, put, toast } from './ui.ts';
import { applyTheme } from './themes.ts';
import { megabytes, PLANS } from '../../shared/plans.ts';
import { openWorkspace, type Workspace } from './workspace.ts';

const app = document.querySelector<HTMLDivElement>('#app')!;
let workspace: Workspace | null = null;
let routing = 0;
/** The account the page on screen was drawn for; null when nothing private is showing. */
let shownFor: number | null = null;
let shownAs: string | null = null;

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
      h('p', { class: 'signin-intro' }, 'Edit dialogue and data with your team. See changes in your running Godot game.'),
      failed ? h('p', { class: 'field-error', role: 'alert' }, 'Sign-in did not finish. Nothing was changed; try again.') : '',
      providers.length ? h('div', { class: 'providers' }, ...providers.map((name) => h('a', { class: `signin signin-${name}`, href: `/auth/${name}` }, brandMark(name), h('span', {}, `Continue with ${PROVIDER_NAMES[name] ?? name}`)))) : '',
      devLogin ? form : '',
      !devLogin && !providers.length ? h('p', {}, 'Sign-in with Google and GitHub is not set up on this server yet. To use it locally, start it with ', h('code', {}, 'npm run dev'), '.') : '',
      providers.length ? h('p', { class: 'note' }, 'Your account is made the first time you sign in. BeeDuck keeps only a user name taken from that account. By signing in you agree to the ', h('a', { href: '/terms' }, 'terms'), '; see also ', h('a', { href: '/privacy' }, 'privacy'), '.') : '')));
  if (devLogin) form.querySelector('input')?.focus();
}

async function projectsView(user: User, limits?: { projects: number; plan: string }, sells = false): Promise<void> {
  const { projects } = await api<{ projects: { id: string; name: string; version: number; mine: number; closed: number }[] }>('GET', '/projects');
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
  const list = h('ul', { class: 'project-list' });
  const noMatches = h('p', { class: 'empty-note', hidden: true }, 'No projects match this name.');
  const filter = h('input', { type: 'search', placeholder: 'Find a project', 'aria-label': 'Find a project' });
  const showProjects = (): void => {
    const query = filter.value.trim().toLowerCase();
    const visible = projects.filter(p => p.name.toLowerCase().includes(query));
    noMatches.hidden = !projects.length || !!visible.length;
    put(list, ...visible.map(p => {
      const name = h('span', { class: 'project-name' }, p.name);
      const role = h('span', { class: 'project-role' }, p.mine ? 'Owner' : 'Shared');
      const meta = h('span', { class: 'project-meta' }, p.closed ? 'Unavailable: owner suspended' : p.version ? `Version ${p.version}` : 'Empty');
      return h('li', {}, p.closed
        ? h('div', { class: 'closed', title: 'Nothing in this project has been deleted.' }, name, role, meta)
        : h('a', { href: fileHash(p.id) }, name, role, meta));
    }));
  };
  filter.addEventListener('input', showProjects);
  showProjects();
  page(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '/' }, h('img', { src: '/logo.svg', alt: '', width: '32', height: '32' }), 'BeeDuck'),
      h('span', { class: 'spacer' }), h('a', { href: '/docs/godot' }, 'Godot guide'), accountMenu(user)),
    h('main', { class: 'projects-page' },
      h('div', { class: 'projects-title' }, h('h1', {}, 'Projects'),
        limits ? h('span', { class: 'note' }, `${owned} of ${limits.projects} owned · ${limits.plan === 'free' ? 'Free' : 'Paid'}`) : ''),
      !projects.length ? h('p', { class: 'empty-note' }, 'You have no projects yet. Create one for your game’s dialogue, data and scripts.') : '',
      limits && owned >= limits.projects
        ? h('p', { class: 'note' }, `You own ${owned} projects, the most ${limits.plan === 'free' ? 'a free account' : 'an account'} allows. Delete one to make another.`,
            ...(limits.plan === 'free' && sells ? [' ', h('a', { href: '#/plan' }, `The paid plan allows ${PLANS.paid.projects}.`)] : []))
        : h('section', { class: 'card' }, create),
      projects.length > 1 ? filter : '', list, noMatches));
  if (!projects.length) create.querySelector('input')?.focus();
}

type Account = {
  login: string; provider: string; plan: 'free' | 'paid'; admin: number; created_at: number; projects: number;
  seen_at: number | null; files: number; bytes: number; suspended: boolean; subscribed: boolean; billing_status: string | null; paid_until: number | null; cancels: boolean;
};
const shortDay = (time: number): string => new Date(time).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
/** A size of text, small or large. */
const textSize = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : megabytes(bytes));
/** What an account's subscription is doing, in a few words. */
function subscriptionState(account: Account): string {
  if (!account.subscribed) return account.billing_status === 'canceled' ? 'Ended' : '';
  const until = account.paid_until ? shortDay(account.paid_until) : '';
  if (account.cancels) return `Ends ${until}`;
  if (account.billing_status === 'past_due') return 'Payment failed, retrying';
  return until ? `Renews ${until}` : 'Active';
}

/** The admin page: every account on this server, and what each is allowed. */
async function adminView(user: User): Promise<void> {
  const { accounts, total, plans, sells } = await api<{ accounts: Account[]; total: number; plans: boolean; sells: boolean }>('GET', '/accounts');
  const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const change = async (login: string, body: { plan?: string; admin?: boolean; suspended?: boolean }): Promise<void> => {
    try { await api('PATCH', `/accounts/${encodeURIComponent(login)}`, body); await adminView(user); }
    catch (e) { error.textContent = (e as Error).message; error.hidden = false; }
  };
  const filter = h('input', { type: 'search', id: 'account-filter', placeholder: 'Find a login', autocomplete: 'off', spellcheck: 'false', oninput: () => {
    for (const row of body.children) (row as HTMLElement).hidden = !(row as HTMLElement).dataset.login!.includes(filter.value.trim().toLowerCase());
  } });
  const body = h('tbody', {}, ...accounts.map((account) => {
    const plan = h('select', { 'aria-label': `Plan for ${account.login}`, disabled: Boolean(account.admin) || account.subscribed, title: account.admin ? 'Admins always have the paid limits' : account.subscribed ? 'This account pays for its plan' : '', onchange: () => void change(account.login, { plan: plan.value }) },
      h('option', { value: 'free' }, 'Free'), h('option', { value: 'paid' }, 'Paid'));
    plan.value = account.admin ? 'paid' : account.plan;
    const state = subscriptionState(account);
    const admin = h('input', { type: 'checkbox', 'aria-label': `${account.login} is an admin`, checked: Boolean(account.admin), disabled: account.login === user.login,
      title: account.login === user.login ? 'You cannot remove your own admin rights' : '', onchange: () => void change(account.login, { admin: admin.checked }) });
    // The day last used is kept as a day in UTC, so it is shown as that day wherever the admin is.
    return h('tr', { 'data-login': account.login.toLowerCase() },
      h('th', { scope: 'row' }, account.login, account.login === user.login ? h('span', { class: 'pill' }, 'you') : '', account.suspended ? h('span', { class: 'pill bad' }, 'suspended') : ''),
      h('td', {}, PROVIDER_NAMES[account.provider] ?? account.provider),
      h('td', {}, shortDay(account.created_at)),
      h('td', {}, account.seen_at ? new Date(account.seen_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : h('span', { class: 'faint' }, 'Not lately')),
      h('td', { class: 'num' }, String(account.projects)),
      h('td', { class: 'num' }, account.files ? `${textSize(account.bytes)} in ${account.files.toLocaleString()} ${account.files === 1 ? 'file' : 'files'}` : h('span', { class: 'faint' }, 'None')),
      h('td', {}, plan),
      ...(sells ? [h('td', {}, state ? (account.billing_status === 'past_due' ? h('span', { class: 'pill bad' }, state) : state) : h('span', { class: 'faint' }, 'None'))] : []),
      h('td', {}, admin),
      // An admin is not suspended: their rights are removed first, which is a decision of its own.
      h('td', {}, account.admin ? '' : account.suspended
        ? h('button', { type: 'button', class: 'quiet', onclick: () => void change(account.login, { suspended: false }) }, 'Restore')
        : confirmButton('Suspend', `Suspend ${account.login}`, () => change(account.login, { suspended: true }))));
  }));
  page(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/' }, h('img', { src: '/logo.svg', alt: '', width: '22', height: '22' }), 'BeeDuck'), h('span', { class: 'spacer' }), accountMenu(user)),
    h('main', { class: 'admin-page' },
      h('p', {}, h('a', { href: '#/' }, 'Projects'), ' / Accounts'),
      h('h1', {}, 'Accounts'),
      h('p', { class: 'note' }, `${total === 1 ? '1 account' : `${total} accounts`}, ${accounts.filter((a) => a.plan === 'paid' && !a.admin).length} paid${sells ? ` (${accounts.filter((a) => a.subscribed).length} by subscription)` : ''}, ${accounts.filter((a) => a.admin).length} admin.`,
        accounts.some((a) => a.suspended) ? ` ${accounts.filter((a) => a.suspended).length} suspended.` : '',
        plans ? ' Admins always have the paid limits.' : ' This server does not hold accounts to the free limits, so plans change nothing here.',
        total > accounts.length ? ` Showing the newest ${accounts.length}.` : ''),
      h('label', { for: 'account-filter', class: 'sr-only' }, 'Find a login'), filter,
      h('p', { class: 'note' }, 'Suspending an account stops it being used and closes the projects it owns to everyone, games included. Nothing is deleted, and Restore puts it all back.',
        sells ? ' A subscription keeps running. The account can still cancel it or delete itself, and you can cancel or refund it in Stripe.' : ''),
      error,
      h('div', { class: 'table-scroll' }, h('table', { class: 'accounts' },
        h('thead', {}, h('tr', {}, ...['Login', 'Signs in with', 'Joined', 'Last used', 'Projects', 'Text in files', 'Plan', ...(sells ? ['Subscription'] : []), 'Admin', 'Access'].map((name) => h('th', { scope: 'col', class: name === 'Projects' || name === 'Text in files' ? 'num' : '' }, name)))),
        body))));
}

/** The account's user name, and the way to change it. */
function accountView(user: User): void {
  page(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/' }, h('img', { src: '/logo.svg', alt: '', width: '22', height: '22' }), 'BeeDuck'), h('span', { class: 'spacer' }), accountMenu(user)),
    h('main', { class: 'plan-page account-page' },
      h('p', {}, h('a', { href: '#/' }, 'Projects'), ' / User name'),
      h('h1', {}, 'User name'),
      h('section', { class: 'card' },
        inlineForm({
          label: 'Your user name', value: user.login, action: 'Save',
          hint: '2 to 30 lowercase letters, digits and dashes.',
          submit: async (value) => {
            const login = value.toLowerCase();
            if (login === user.login) return;
            const changed = await api<{ user: User }>('PUT', '/me', { login });
            // Every tab of this browser starts again under the new name, this one included.
            announceAccountChange();
            toast(`You are now ${changed.user.login}.`);
            startOver();
          },
        })),
      h('p', { class: 'note' }, 'Teammates see this name on your cursor, in history and in Access, and add you to projects by it.'),
      h('p', { class: 'note' }, 'A name you leave stays yours. Nobody else can take it, it still finds you when someone adds you to a project, and you can go back to it.')));
}

/** What a suspended account sees in place of its projects. */
function suspendedView(user: User): void {
  page(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/' }, h('img', { src: '/logo.svg', alt: '', width: '22', height: '22' }), 'BeeDuck'), h('span', { class: 'spacer' }), accountMenu(user)),
    h('main', { class: 'welcome' },
      h('h1', {}, 'This account is suspended'),
      h('p', { class: 'lede' }, 'The people who run this server have suspended it, so its projects are closed to everyone for now. Nothing has been deleted.'),
      h('p', {}, 'If you think this is a mistake, write to them. On beeduck.app the address is in the ', h('a', { href: '/terms' }, 'terms'), '.'),
      h('p', {}, 'You can still see or cancel a subscription under ', h('a', { href: '#/plan' }, 'Plan'), ', and delete the account from the account menu.')));
}

type Billing = {
  available: boolean; test?: boolean; plan: 'free' | 'paid'; subscribed?: boolean; status?: string | null; until?: number | null; cancels?: boolean;
  prices?: { monthly: { amount: number; currency: string }; yearly: { amount: number; currency: string } } | null;
  limits?: { projects: number; files: number; bytes: number; editors: number };
};

/** The account's plan: what it allows, what the paid plan costs, and the way to Stripe to pay or to manage. */
async function planView(user: User, back: boolean): Promise<void> {
  const turn = routing;
  // Back from paying: Stripe's word may not have arrived yet, so ask it directly once, then look a few more times.
  // Each visit asks Stripe again, so the page is right even if one of its messages was missed.
  let billing = await api<Billing>('GET', '/billing?recheck=1');
  if (turn !== routing) return;
  const money = (price: { amount: number; currency: string }): string => new Intl.NumberFormat(undefined, { style: 'currency', currency: price.currency.toUpperCase() }).format(price.amount / 100);
  const day = (time: number): string => new Date(time).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const go = (path: string, body: unknown) => async (event: Event): Promise<void> => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try { location.href = (await api<{ url: string }>('POST', path, body)).url; }
    catch (e) { error.textContent = (e as Error).message; error.hidden = false; button.disabled = false; }
  };
  const allows = (limits: NonNullable<Billing['limits']>): HTMLElement => h('ul', { class: 'plan-allows' },
    h('li', {}, `${limits.projects} projects`), h('li', {}, `${limits.files.toLocaleString()} files and ${megabytes(limits.bytes)} of text in each project`),
    h('li', {}, `${limits.editors} people who can edit each project, you included`), h('li', {}, 'Any number of people who only view'));
  const paid = billing.plan === 'paid';
  const waiting = back && !billing.subscribed && billing.available;
  const state = paid
    ? billing.subscribed
      ? billing.cancels && billing.until ? `Paid until ${day(billing.until)}. The subscription is cancelled and will not renew; after that day the account is free again and keeps everything it has.`
        : billing.status === 'past_due' ? 'The last payment did not go through. Stripe will try again; update the card under Manage subscription to keep the plan.'
          : billing.until ? `Renews on ${day(billing.until)}.` : 'Your subscription is active.'
      : 'Set by the people who run this server. There is nothing to pay.'
    : 'Free, with no time limit.';
  page(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/' }, h('img', { src: '/logo.svg', alt: '', width: '22', height: '22' }), 'BeeDuck'), h('span', { class: 'spacer' }), accountMenu(user)),
    h('main', { class: 'plan-page' },
      h('p', {}, h('a', { href: '#/' }, 'Projects'), ' / Plan'),
      h('h1', {}, 'Plan'),
      h('section', { class: 'card plan-card' },
        h('h2', {}, paid ? 'Paid' : 'Free', h('span', { class: 'pill ok' }, 'Your plan')),
        h('p', { role: 'status' }, waiting ? 'Thank you. Waiting for the payment to be confirmed; this takes a few seconds.' : state),
        billing.limits ? allows(billing.limits) : '',
        paid && billing.subscribed ? h('div', { class: 'field-row' }, h('button', { type: 'button', onclick: go('/billing-portal', {}) }, 'Manage subscription')) : '',
        paid && billing.subscribed ? h('p', { class: 'note' }, 'Opens Stripe, where you can change the card, switch between monthly and yearly, or cancel.') : ''),
      // An admin trying the sandbox sees the way to pay although the account is already paid.
      !billing.subscribed && billing.available && billing.prices && (!paid || billing.test) ? h('section', { class: 'card plan-card' },
        h('h2', {}, paid ? 'Try the checkout' : 'Paid'),
        h('p', {}, 'For a larger game or a larger team. Only the owner of a project pays; the people you invite do not.'),
        allows(PLANS.paid),
        h('div', { class: 'field-row' },
          h('button', { type: 'button', class: 'primary', onclick: go('/billing-checkout', { period: 'monthly' }) }, `${money(billing.prices.monthly)} a month`),
          h('button', { type: 'button', onclick: go('/billing-checkout', { period: 'yearly' }) }, `${money(billing.prices.yearly)} a year`)),
        h('p', { class: 'note' }, 'You pay on a page run by Stripe, which sells the subscription and adds any sales tax or VAT for your country. Cancel at any time; the account goes back to free and keeps everything it has.',
          billing.test ? ' This server is in Stripe’s test mode: no real money moves, and only admins see this.' : '')) : '',
      !paid && !billing.available ? h('p', { class: 'note' }, 'Paid plans are not on sale yet.') : '',
      error));
  if (waiting) {
    for (let tries = 0; tries < 10 && turn === routing; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      billing = await api<Billing>('GET', '/billing?recheck=1').catch(() => billing);
      if (billing.subscribed && turn === routing) { history.replaceState(null, '', '#/plan'); return planView(user, false); }
    }
  }
}

/**
 * A command-line tool is asking for a read token, and this is where the
 * project's owner answers. The page says exactly what is asked and shows the
 * code the tool printed, so a link sent by someone else is not approved by habit.
 */
async function linkView(user: User, code: string): Promise<void> {
  const shell = (...children: (Node | string)[]): void => page(
    h('header', { class: 'topbar' }, h('a', { class: 'brand', href: '#/' }, h('img', { src: '/logo.svg', alt: '', width: '22', height: '22' }), 'BeeDuck'), h('span', { class: 'spacer' }), accountMenu(user)),
    h('main', { class: 'welcome link-page' }, ...children));
  let link: { project: { id: string; name: string } | null; create?: { name: string; files: number; bytes: number }; connect?: boolean; projects?: { id: string; name: string }[]; state: string };
  try {
    link = await api('GET', `/link?code=${encodeURIComponent(code)}`);
  } catch (e) {
    return shell(h('h1', {}, 'Nothing to approve'), h('p', { class: 'lede' }, (e as Error).message), h('a', { class: 'button', href: '#/' }, 'Back to projects'));
  }
  const pretty = `${code.slice(0, 4)}-${code.slice(4)}`;
  if (link.connect) {
    // A game engine's editor asking to be connected: this person chooses which of their projects, or makes one.
    const projects = link.projects ?? [];
    if (link.state !== 'pending') {
      return shell(h('h1', {}, link.state === 'approved' ? 'Connected' : 'Refused'),
        h('p', { class: 'lede' }, link.state === 'approved' ? `The editor showing ${pretty} is now connected to ${link.project?.name ?? 'the project'} with a read token of yours. Go back to it; you can close this page.` : `The request ${pretty} was refused. No token was made.`),
        link.state === 'approved' && link.project ? h('a', { class: 'button', href: fileHash(link.project.id) }, 'Open the project') : h('a', { class: 'button', href: '#/' }, 'Go to your projects'));
    }
    const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
    const NEW = '';
    const choice = h('select', { id: 'link-project', 'aria-label': 'Project' },
      ...projects.map((project) => h('option', { value: project.id }, project.name)),
      h('option', { value: NEW }, 'A new project…')) as HTMLSelectElement;
    const name = h('input', { type: 'text', id: 'link-new-name', maxlength: '80', placeholder: 'Name of the new project', 'aria-label': 'Name of the new project' }) as HTMLInputElement;
    const naming = h('div', { class: 'field-row' }, name);
    const show = (): void => { naming.hidden = choice.value !== NEW; };
    choice.addEventListener('change', () => { show(); if (!naming.hidden) name.focus(); });
    show();
    const answer = async (path: string): Promise<void> => {
      try {
        if (path === '/link-approve' && choice.value === NEW && name.value.trim() === '') throw new Error('Give the new project a name.');
        await api('POST', path, path === '/link-deny' ? { code } : choice.value === NEW ? { code, name: name.value.trim() } : { code, project: choice.value });
        await linkView(user, code);
      } catch (e) { error.textContent = (e as Error).message; error.hidden = false; }
    };
    return shell(h('h1', {}, 'Connect your game to a project?'),
      h('p', { class: 'lede' }, 'The BeeDuck addon in a game editor asked to be connected. Choose the project the game should read. If you approve, the editor gets a read token of yours for it: it can read every file and version of that project, and cannot change anything.'),
      h('p', {}, 'Approve only if you just chose ', h('b', {}, 'Connect'), ' in the editor yourself and it shows this code.'),
      h('p', { class: 'link-code', 'aria-label': `Code ${code.split('').join(' ')}` }, pretty),
      h('label', { class: 'link-choice', for: 'link-project' }, 'Project'),
      h('div', { class: 'field-row' }, choice),
      naming,
      h('p', { class: 'note' }, 'You can take the token away at any time in the project’s Access panel, where it is listed as “Game editor”.'),
      error,
      h('div', { class: 'field-row' },
        h('button', { type: 'button', class: 'primary', onclick: () => void answer('/link-approve') }, 'Connect'),
        h('button', { type: 'button', onclick: () => void answer('/link-deny') }, 'Refuse')));
  }
  if (link.create) {
    // Not a request to read a project that exists: one to make a new project, as this person's, from a folder on the computer the tool runs on.
    const { name, files, bytes } = link.create;
    const what = `${files.toLocaleString()} ${files === 1 ? 'file' : 'files'} (${textSize(bytes)})`;
    if (link.state !== 'pending') {
      return shell(h('h1', {}, link.state === 'approved' ? 'Approved' : 'Refused'),
        h('p', { class: 'lede' }, link.state === 'approved' ? `The command-line tool showing ${pretty} is now sending ${what} to make ${name}. It will be in your projects in a moment. You can close this page.` : `The request ${pretty} was refused. Nothing was sent and no project was made.`),
        h('a', { class: 'button', href: '#/' }, 'Go to your projects'));
    }
    const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
    const answer = async (path: string): Promise<void> => {
      try { await api('POST', path, { code }); await linkView(user, code); }
      catch (e) { error.textContent = (e as Error).message; error.hidden = false; }
    };
    return shell(h('h1', {}, 'Make a project from a folder?'),
      h('p', { class: 'lede' }, 'A command-line tool asked to make a new project named ', h('b', {}, name), ' from ', h('b', {}, what), ' on the computer it runs on. If you approve, it sends those files, the project is yours, and the tool gets a read token of yours for it.'),
      h('p', {}, 'Approve only if you just ran ', h('code', {}, 'beeduck init --create'), ' yourself and the terminal shows this code.'),
      h('p', { class: 'link-code', 'aria-label': `Code ${code.split('').join(' ')}` }, pretty),
      h('p', { class: 'note' }, 'Nothing has been sent yet. Afterwards you can delete the project, or take the token away in its Access panel, where it is listed as “Command line”.'),
      error,
      h('div', { class: 'field-row' },
        h('button', { type: 'button', class: 'primary', onclick: () => void answer('/link-approve') }, 'Approve'),
        h('button', { type: 'button', onclick: () => void answer('/link-deny') }, 'Refuse')));
  }
  if (link.state !== 'pending') {
    return shell(h('h1', {}, link.state === 'approved' ? 'Approved' : 'Refused'),
      h('p', { class: 'lede' }, link.state === 'approved' ? `The command-line tool showing ${pretty} now has a read token for ${link.project!.name}. You can close this page.` : `The request ${pretty} was refused. No token was made.`),
      h('a', { class: 'button', href: fileHash(link.project!.id) }, 'Open the project'));
  }
  const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const answer = async (path: string): Promise<void> => {
    try { await api('POST', path, { code }); await linkView(user, code); }
    catch (e) { error.textContent = (e as Error).message; error.hidden = false; }
  };
  shell(h('h1', {}, 'Give a command-line tool a read token?'),
    h('p', { class: 'lede' }, 'A command-line tool asked to read ', h('b', {}, link.project!.name), '. If you approve, it gets a read token of yours: it can read every file and version of this project, and cannot change anything.'),
    h('p', {}, 'Approve only if you just ran ', h('code', {}, 'beeduck login'), ' yourself and the terminal shows this code. A teammate should approve their own, signed in as themselves.'),
    h('p', { class: 'link-code', 'aria-label': `Code ${code.split('').join(' ')}` }, pretty),
    h('p', { class: 'note' }, 'You can take the token away at any time in the project’s Access panel, where it is listed as “Command line”.'),
    error,
    h('div', { class: 'field-row' },
      h('button', { type: 'button', class: 'primary', onclick: () => void answer('/link-approve') }, 'Approve'),
      h('button', { type: 'button', onclick: () => void answer('/link-deny') }, 'Refuse')));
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
  // Another account, or the same one under a new name (changed on another device).
  if ((me.user?.id ?? null) !== shownFor || (me.user?.login ?? null) !== shownAs) startOver();
}

async function route(): Promise<void> {
  const turn = ++routing;
  // A link from the game to a line ends in ?at= and the line's key: kept for the editor, and taken off the address.
  const line = /^(#\/p\/[a-f0-9]+\/.+)\?at=([A-Za-z0-9@._\/%-]{1,200})$/.exec(location.hash);
  if (line) { sessionStorage.setItem('beeduck-at', decodeURIComponent(line[2])); history.replaceState(null, '', location.pathname + line[1]); }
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

  let me: { user: User | null; suspended?: boolean; sells?: boolean; admin?: boolean; devLogin: boolean; providers?: string[]; limits?: { projects: number; plan: string } };
  try {
    me = await api('GET', '/me');
  } catch (e) {
    return page(h('main', { class: 'welcome' }, h('h1', {}, 'BeeDuck'), h('p', { class: 'lede' }, (e as Error).message),
      h('button', { class: 'primary', onclick: () => void route() }, 'Try again')));
  }
  if (turn !== routing) return;
  shownFor = me.user?.id ?? null;
  shownAs = me.user?.login ?? null;
  // A request from a command-line tool survives the trip through sign-in, which loses the address.
  const asked = /^#\/link\/([A-Za-z0-9-]{8,9})$/.exec(location.hash)?.[1] ?? sessionStorage.getItem('beeduck-link');
  if (!me.user) {
    if (asked) sessionStorage.setItem('beeduck-link', asked);
    return signInView(me.devLogin, me.providers ?? []);
  }
  if (asked && (location.hash.startsWith('#/link/') || !match)) {
    sessionStorage.removeItem('beeduck-link');
    const code = asked.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (location.hash !== `#/link/${code}`) history.replaceState(null, '', `#/link/${code}`);
    return linkView(me.user, code);
  }
  me.user.admin = Boolean(me.admin);
  // A suspended account sees why, and keeps the ways out: its subscription and deleting itself.
  if (me.suspended && !location.hash.startsWith('#/plan')) return suspendedView(me.user);
  if (location.hash === '#/account') return accountView(me.user);
  if (location.hash === '#/plan' || location.hash === '#/plan/thanks') return planView(me.user, location.hash.endsWith('thanks'));
  // The admin page exists only for admins; for anyone else the address is just the project list.
  if (location.hash === '#/admin' && me.admin) return adminView(me.user);
  if (!match) return projectsView(me.user, me.limits, Boolean(me.sells));

  page(h('main', { class: 'welcome' }, h('p', { class: 'lede' }, 'Opening project…')));
  // The workspace calls back when the server says this person may no longer have the project open.
  const opened = await openWorkspace(app, me.user, match[1], path, startOver);
  if (turn !== routing) return opened?.destroy();
  workspace = opened;
}

applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());
window.addEventListener('storage', event => { if (event.key === 'beeduck.theme') applyTheme(); });
window.addEventListener('hashchange', () => void route());
// Signed out, signed in or deleted in another tab: nothing of the old account stays on this one.
onAccountChange(startOver);
// Back from the background or from the browser's page cache: check the account before carrying on.
document.addEventListener('visibilitychange', () => { if (!document.hidden) void recheckAccount(); });
window.addEventListener('pageshow', (event) => { if (event.persisted) void recheckAccount(); });
void route();
