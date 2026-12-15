// The site's code samples are coloured when it is built. Colouring must never change what a sample says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error a build script, written as plain JavaScript
import { highlightPage } from '../web/highlight.mjs';

const site = join(import.meta.dirname, '../web/site');
const pages = ['index.html', ...readdirSync(join(site, 'docs')).filter((name) => name.endsWith('.html')).map((name) => `docs/${name}`)];
const samples = (html: string): string[] => [...html.matchAll(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/g)].map((found) => found[1]);
const plain = (html: string): string => html.replace(/<span class="hl-[a-z]+">([\s\S]*?)<\/span>/g, '$1');

test('site: every code sample is coloured, and says exactly what it said before', () => {
  let coloured = 0;
  for (const page of pages) {
    const before = readFileSync(join(site, page), 'utf8');
    const after = highlightPage(before) as string;
    // A bare > in a page's source comes out written as &gt;, which says the same thing.
    const same = (html: string): string => html.replace(/&gt;/g, '>');
    assert.deepEqual(samples(after).map(plain).map(same), samples(before).map(same), page);
    assert.equal(same(plain(after)), same(before), `${page}: nothing outside the samples changed`);
    for (const sample of samples(after)) if (sample.includes('<span class="hl-')) coloured++;
  }
  // Two samples stay plain: a web server's settings file, in a format of its own, and a CSV table.
  assert.equal(coloured, pages.reduce((sum, page) => sum + samples(readFileSync(join(site, page), 'utf8')).length, 0) - 2);
});

test('site: a dialogue sample is coloured as the editor reads it, and a language nobody knows is an error', () => {
  const out = highlightPage('<pre><code class="lang-talk">Guard: [#stern] Halt {{gold}}.\n- Go. [if a &gt; 1] =&gt; END\n$&gt; x += 1</code></pre>') as string;
  assert.match(out, /<span class="hl-speaker">Guard:<\/span> <span class="hl-tag">\[#stern\]<\/span> Halt <span class="hl-code">\{\{gold\}\}<\/span>\./);
  assert.match(out, /<span class="hl-code">\[if a &gt; 1\]<\/span> <span class="hl-keyword">=&gt;<\/span> <span class="hl-target">END<\/span>/);
  assert.match(out, /<span class="hl-keyword">\$&gt;<\/span> <span class="hl-code">x \+= 1<\/span>/);
  assert.throws(() => highlightPage('<pre><code class="lang-cobol">x</code></pre>'), /cannot colour/);
});
