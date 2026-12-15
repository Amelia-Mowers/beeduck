// The documentation's frame, made once at build: a side bar listing the
// chapters with the sections of the one being read under it, an id on every
// heading, and a link on to the next chapter. A page only writes its content.

/** The chapters, in the order a new reader wants them. */
export const CHAPTERS = [
  ['godot', 'Get started'],
  ['dialogue', 'Dialogue'],
  ['documents', 'Documents'],
  ['boards', 'Boards'],
  ['views', 'Views'],
  ['translations', 'Translations'],
  ['comments', 'Comments and line status'],
  ['scripts', 'Scripts'],
  ['releases', 'Releases and playtests'],
  ['godot-reference', 'Addon reference'],
  ['self-hosting', 'Run your own server'],
];

const plain = (html) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const slug = (text) => text.toLowerCase().replace(/&[a-z]+;/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** A docs page with its frame. `name` is the file's name without .html. */
export function layoutPage(html, name) {
  const used = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((found) => found[1]));
  const sections = [];
  html = html.replace(/<(h2|h3)(\s[^>]*)?>([\s\S]*?)<\/\1>/g, (whole, tag, attrs = '', inner) => {
    let id = /\sid="([^"]+)"/.exec(attrs)?.[1];
    if (!id) {
      id = slug(plain(inner)) || 'section';
      for (let n = 2; used.has(id); n++) id = `${slug(plain(inner))}-${n}`;
      used.add(id);
      attrs += ` id="${id}"`;
    }
    if (tag === 'h2') sections.push([id, plain(inner)]);
    return `<${tag}${attrs}>${inner}</${tag}>`;
  });
  const chapters = CHAPTERS.map(([file, title]) => {
    if (file !== name) return `<li><a href="/docs/${file}">${title}</a></li>`;
    const list = sections.map(([id, title]) => `<li><a href="#${id}">${title}</a></li>`).join('');
    return `<li><a href="/docs/${file}" aria-current="page">${title}</a><ul class="sections">${list}</ul></li>`;
  }).join('');
  const side = `<details class="side" open><summary>Contents</summary><nav aria-label="Documentation"><ul class="chapters">${chapters}</ul></nav></details>`;
  const at = CHAPTERS.findIndex(([file]) => file === name);
  const link = (chapter, label, cls) => (chapter ? `<a class="${cls}" href="/docs/${chapter[0]}"><span>${label}</span>${chapter[1]}</a>` : '<span></span>');
  const turn = `<p class="turn">${link(CHAPTERS[at - 1], 'Before', 'back')}${link(CHAPTERS[at + 1], 'Next', 'on')}</p>`;
  return html
    .replace('<main class="doc">', `<div class="docs">${side}<main class="doc">`)
    .replace('</main>', `${turn}</main></div>`);
}
