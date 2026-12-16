// Small UI kit: element builder, icons, toasts, menus, inline forms.
// Everything renders in the page itself; nothing uses browser-native dialogs.
type Child = Node | string | null | undefined | false;
type Props = Record<string, string | boolean | ((event: any) => void) | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.replace(/^on/, ''), value);
    else if (key === 'class') el.className = String(value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  put(el, ...children);
  return el;
}

/** Replace an element's children, skipping empty values. */
export function put(el: Element, ...children: Child[]): void {
  el.replaceChildren(...children.filter((child): child is Node | string => Boolean(child)));
}

const ICONS = {
  menu: '<path d="M3 5h14M3 10h14M3 15h14"/>',
  file: '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/>',
  chevron: '<path d="M7.5 5l5 5-5 5"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  pencil: '<path d="M13.5 3.5l3 3L7 16l-4 1 1-4z"/>',
  trash: '<path d="M4 6h12M8 6V4h4v2M6 6l.7 10.5h6.6L14 6"/>',
  clock: '<circle cx="10" cy="10" r="7"/><path d="M10 6v4l2.5 2"/>',
  search: '<circle cx="9" cy="9" r="5.5"/><path d="M13.2 13.2L17 17"/>',
  link: '<path d="M8.5 11.5a3.5 3.5 0 005 0l2.5-2.5a3.5 3.5 0 00-5-5l-1 1"/><path d="M11.5 8.5a3.5 3.5 0 00-5 0L4 11a3.5 3.5 0 005 5l1-1"/>',
  tag: '<path d="M3 3h6l8 8-6 6-8-8z"/><circle cx="6.5" cy="6.5" r="1"/>',
  people: '<circle cx="7.5" cy="7" r="3"/><path d="M2 17c0-3 2.5-5 5.5-5s5.5 2 5.5 5"/><path d="M13 4.5a3 3 0 010 5.5M15 12.5c1.8.6 3 2.2 3 4.5"/>',
  close: '<path d="M5 5l10 10M15 5L5 15"/>',
  comment: '<path d="M3.5 4.5h13v9h-7l-3.5 3v-3h-2.5z"/>',
  send: '<path d="M3.5 16.5l14-6.5-14-6.5 2.5 6.5z"/><path d="M6 10h7"/>',
  download: '<path d="M10 3v10M6 9.5l4 4 4-4M4 17h12"/>',
  copy: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M13 7V4.5A1.5 1.5 0 0011.5 3h-7A1.5 1.5 0 003 4.5v7A1.5 1.5 0 004.5 13H7"/>',
  check: '<path d="M4 10.5l4 4 8-9"/>',
  braces: '<path d="M7.5 3.5c-2 0-2 1.5-2 3s0 3-2 3.5c2 .5 2 2 2 3.5s0 3 2 3M12.5 3.5c2 0 2 1.5 2 3s0 3 2 3.5c-2 .5-2 2-2 3.5s0 3-2 3"/>',
} as const;

export function icon(name: keyof typeof ICONS): HTMLElement {
  const span = h('span', { class: 'icon', 'aria-hidden': 'true' });
  span.innerHTML = `<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return span;
}

const BRANDS: Record<string, string> = {
  github: '<svg viewBox="0 0 16 16" width="20" height="20" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>',
  google: '<svg viewBox="0 0 48 48" width="20" height="20"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>',
};

/** The mark of a sign-in provider, as that provider draws it. */
export function brandMark(name: string): HTMLElement {
  const span = h('span', { class: 'brand-mark', 'aria-hidden': 'true' });
  span.innerHTML = BRANDS[name] ?? '';
  return span;
}

/** A button that shows only an icon; the label is its accessible name and tooltip. */
export function iconButton(name: keyof typeof ICONS, label: string, onclick: (event: MouseEvent) => void, cls = ''): HTMLButtonElement {
  return h('button', { class: `icon-button ${cls}`, type: 'button', title: label, 'aria-label': label, onclick }, icon(name));
}

// ---- toasts ---------------------------------------------------------------

let toasts: HTMLElement | null = null;

/** A short message at the bottom of the page, optionally with one action such as Undo. */
export function toast(message: string, options: { action?: { label: string; run: () => void }; error?: boolean } = {}): void {
  if (!toasts?.isConnected) document.body.append(toasts = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' }));
  const dismiss = (): void => el.remove();
  const el = h('div', { class: `toast${options.error ? ' error' : ''}` },
    h('span', {}, message),
    options.action && h('button', { type: 'button', class: 'toast-action', onclick: () => { options.action!.run(); dismiss(); } }, options.action.label),
    iconButton('close', 'Dismiss', dismiss));
  toasts.append(el);
  setTimeout(dismiss, options.action ? 10_000 : options.error ? 8_000 : 4_000);
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---- menus ----------------------------------------------------------------

/** A button that opens a small panel beneath it. Closes on Escape, outside click, or leaving focus. */
export function menuButton(trigger: HTMLButtonElement, build: (close: () => void) => Child[]): HTMLElement {
  const panel = h('div', { class: 'menu', hidden: true });
  const wrap = h('span', { class: 'menu-wrap' }, trigger, panel);
  const close = (): void => {
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
    document.removeEventListener('focusin', outside, true);
  };
  const escape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    close();
    trigger.focus();
  };
  const outside = (event: Event): void => { if (!wrap.contains(event.target as Node)) close(); };
  panel.setAttribute('role', 'group');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('click', () => {
    if (!panel.hidden) return close();
    put(panel, ...build(close));
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('focusin', outside, true);
  });
  return wrap;
}

// ---- inline forms ---------------------------------------------------------

let nextId = 0;

/**
 * One text field and a submit button, with the error shown underneath.
 * `submit` throws to report a problem; on success the field clears.
 */
export function inlineForm(options: {
  label: string; placeholder?: string; action: string;
  /** What the field holds to begin with, when it changes something that exists. */
  value?: string; submit: (value: string) => Promise<void> | void; hint?: string;
  /** Another control to sit between the field and the button, such as a choice that goes with the value. */
  extra?: HTMLElement;
}): HTMLFormElement {
  const id = `field-${++nextId}`;
  const input = h('input', { id, placeholder: options.placeholder, autocomplete: 'off', spellcheck: 'false' });
  if (options.value !== undefined) input.value = options.value;
  const error = h('p', { class: 'field-error', role: 'alert', hidden: true });
  const button = h('button', { class: 'primary', type: 'submit' }, options.action);
  return h('form', { class: 'inline-form', onsubmit: async (event: Event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!value) return input.focus();
    button.disabled = true;
    try {
      await options.submit(value);
      if (options.value === undefined) input.value = '';
      error.hidden = true;
    } catch (e) {
      error.textContent = errorMessage(e);
      error.hidden = false;
      input.focus();
    } finally {
      button.disabled = false;
    }
  } },
    h('label', { for: id }, options.label),
    h('div', { class: 'field-row' }, input, options.extra, button),
    options.hint && h('p', { class: 'field-hint' }, options.hint),
    error);
}

/** A destructive button that asks once more in place before acting. */
export function confirmButton(label: string, confirmLabel: string, run: () => void | Promise<void>): HTMLElement {
  const wrap = h('span', { class: 'confirm' });
  const idle = (): void => put(wrap, h('button', { type: 'button', class: 'quiet danger', onclick: armed }, label));
  const armed = (): void => {
    const yes = h('button', { type: 'button', class: 'danger-fill', onclick: () => void run() }, confirmLabel);
    put(wrap, yes, h('button', { type: 'button', class: 'quiet', onclick: idle }, 'Cancel'));
    yes.focus();
  };
  idle();
  return wrap;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** "3 minutes ago", "yesterday", or a date for anything older than a week. */
export function timeAgo(timestamp: number): string {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 45) return 'just now';
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (seconds < 3600) return format.format(-Math.round(seconds / 60), 'minute');
  if (seconds < 86_400) return format.format(-Math.round(seconds / 3600), 'hour');
  if (seconds < 7 * 86_400) return format.format(-Math.round(seconds / 86_400), 'day');
  return new Date(timestamp).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
