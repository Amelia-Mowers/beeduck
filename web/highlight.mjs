// Colours the code samples of the site when it is built, so the pages need no
// script to show them. A sample says what it is: <pre><code class="lang-talk">.
// Dialogue samples go through the same parser the editor uses, so the site
// colours a line exactly as the editor would.
import { readLine } from '../shared/talk.ts';

const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescape = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const span = (kind, text) => (text === '' ? '' : `<span class="hl-${kind}">${escape(text)}</span>`);

/** Colour by rules, each a pattern and what a match is. The first rule to match at a place wins. */
function byRules(text, rules) {
  const pattern = new RegExp(rules.map(([source]) => `(${source.source})`).join('|'), 'gm');
  let out = '';
  let at = 0;
  for (const found of text.matchAll(pattern)) {
    if (found[0] === '') continue;
    out += escape(text.slice(at, found.index));
    // Which rule matched: its own group is the first that is set. Rules have no groups of their own.
    const rule = rules[found.slice(1).findIndex((group) => group !== undefined)];
    out += span(rule[1], found[0]);
    at = found.index + found[0].length;
  }
  return out + escape(text.slice(at));
}

const GD_KEYWORDS = 'if|elif|else|for|while|match|when|break|continue|pass|return|class|class_name|extends|is|in|as|and|or|not|self|super|signal|func|static|const|enum|var|await|preload|load|void|true|false|null';
const gdscript = (text) => byRules(text, [
  [/#.*$/, 'comment'],
  [/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/, 'string'],
  [/@[a-z_]+/, 'attr'],
  [/\$[A-Za-z_][A-Za-z0-9_/]*/, 'string'],
  [new RegExp(`\\b(?:${GD_KEYWORDS})\\b`), 'keyword'],
  [/\b[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*\b/, 'type'],
  [/\b(?:int|float|bool)\b/, 'type'],
  [/\b[a-z_][A-Za-z0-9_]*(?=\()/, 'fn'],
  [/\b\d+(?:\.\d+)?\b/, 'number'],
]);

const shell = (text) => byRules(text, [
  [/(?:^|(?<=\s))#.*$/, 'comment'],
  [/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/, 'string'],
  [/(?:^|(?<=&& ))(?:sudo )?[A-Za-z_][A-Za-z0-9_.-]*(?==)/, 'attr'],
  [/(?:^|(?<=&& ))(?:sudo )?[a-z][a-z0-9-]*/, 'fn'],
  [/(?<=\s)--?[a-z][a-z-]*/, 'attr'],
]);

const json = (text) => byRules(text, [
  [/"(?:[^"\\\n]|\\.)*"(?=\s*:)/, 'attr'],
  [/"(?:[^"\\\n]|\\.)*"/, 'string'],
  [/\b(?:true|false|null)\b/, 'keyword'],
  [/-?\b\d+(?:\.\d+)?\b/, 'number'],
]);

const yaml = (text) => byRules(text, [
  [/#.*$/, 'comment'],
  [/^\s*(?:- )?[A-Za-z_][A-Za-z0-9_-]*(?=:)/, 'attr'],
  [/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/, 'string'],
  [/\$\{\{.*?\}\}/, 'keyword'],
]);

const ini = (text) => byRules(text, [
  [/^[#;].*$/, 'comment'],
  [/^\[[^\]\n]*\]$/, 'keyword'],
  [/^[A-Za-z][A-Za-z0-9]*(?==)/, 'attr'],
]);

/** A BeeDuck document: Markdown, with links, values, properties and the lines of a query. */
const markdown = (text) => byRules(text, [
  [/^(?:---|```.*)$/, 'markup'],
  [/^#{1,6} .*$/, 'section'],
  [/!?\[\[[^\]\n]*\]\]/, 'target'],
  [/\{\{.*?\}\}/, 'code'],
  [/^(?:from|where|sort|show|limit|count|sum|average|min|max)\b/, 'keyword'],
  [/^[A-Za-z_][A-Za-z0-9_-]*(?=: )/, 'attr'],
  [/\*\*[^*\n]+\*\*/, 'speaker'],
  [/"(?:[^"\\\n]|\\.)*"/, 'string'],
  [/\|/, 'markup'],
]);

/** BeeDuck Talk, by the editor's own reading of each line. */
function talk(text) {
  let from = 0;
  return text.split('\n').map((raw, number) => {
    const line = readLine(raw, number, from);
    let out = '';
    let at = from;
    for (const part of [...line.spans].sort((a, b) => a.from - b.from)) {
      if (part.from < at) continue;
      out += escape(raw.slice(at - from, part.from - from)) + span(part.kind, raw.slice(part.from - from, part.to - from));
      at = part.to;
    }
    out += escape(raw.slice(at - from));
    from += raw.length + 1;
    return out;
  }).join('\n');
}

const LANGUAGES = { talk, gdscript, sh: shell, json, yaml, ini, markdown };

/** A page with every sample that names its language coloured. */
export function highlightPage(html) {
  return html.replace(/<code class="lang-([a-z]+)">([\s\S]*?)<\/code>/g, (whole, language, body) => {
    const colour = LANGUAGES[language];
    if (!colour) throw new Error(`A code sample says it is "${language}", which the site cannot colour. Known: ${Object.keys(LANGUAGES).join(', ')}`);
    return `<code class="lang-${language}">${colour(unescape(body))}</code>`;
  });
}
