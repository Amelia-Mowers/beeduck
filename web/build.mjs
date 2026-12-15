// Bundles the web app into web/dist, which the server serves as static files.
import { build } from 'esbuild';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PACKAGED } from './grammars.mjs';

const web = import.meta.dirname;
const modules = join(web, '../node_modules');

/** Collect every grammar into `out` as <id>.wasm, <id>.scm and <id>.injections.scm, with an index.json listing them. */
export async function buildGrammars(out) {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const index = [];
  for (const grammar of PACKAGED) {
    const from = grammar.local ? join(web, 'grammars') : modules;
    await cp(join(from, grammar.wasm), join(out, `${grammar.id}.wasm`));
    const queries = await Promise.all(grammar.queries.map((file) => readFile(join(from, file), 'utf8')));
    await writeFile(join(out, `${grammar.id}.scm`), queries.join('\n'));
    const injections = await Promise.all((grammar.injections ?? []).map((file) => readFile(join(from, file), 'utf8')));
    await writeFile(join(out, `${grammar.id}.injections.scm`), injections.join('\n'));
    index.push({ id: grammar.id, name: grammar.name });
  }
  index.sort((a, b) => a.name.localeCompare(b.name));
  await writeFile(join(out, 'index.json'), JSON.stringify(index));
  await cp(join(modules, 'web-tree-sitter/web-tree-sitter.wasm'), join(out, 'web-tree-sitter.wasm'));
  return index;
}

if (import.meta.main) {
  const dist = join(web, 'dist');
  await mkdir(dist, { recursive: true });
  await build({
    entryPoints: { app: join(web, 'src/main.ts'), demo: join(web, 'src/demo.ts'), home: join(web, 'site/home.js') },
    bundle: true,
    format: 'esm',
    external: ['/demo.js'],
    minify: !process.argv.includes('--dev'),
    sourcemap: true,
    outdir: dist,
  });
  // The small site script applies the palette before paint. The editor loads on approach.
  await build({
    entryPoints: [join(web, 'site/site.js')], bundle: true, format: 'iife',
    minify: !process.argv.includes('--dev'), outfile: join(dist, 'site.js'),
  });
  // The site is the root page; the app is the page at /app.
  await cp(join(web, 'app.html'), join(dist, 'app.html'));
  for (const file of ['index.html', 'privacy.html', 'terms.html', 'site.css', 'home.css', 'docs.css', 'clips', 'poster.jpg', 'preview.png', 'documents.png', 'documents-page.png', 'board-page.png', 'translation-page.png', 'trailer.mp4', 'docs']) await cp(join(web, 'site', file), join(dist, file), { recursive: true });
  // Code samples are coloured here, once, so the pages show them without running anything.
  const { highlightPage } = await import('./highlight.mjs');
  const { layoutPage } = await import('./docs-layout.mjs');
  for (const page of ['index.html', ...(await readdir(join(web, 'site/docs'))).filter((name) => name.endsWith('.html')).map((name) => `docs/${name}`)]) {
    const shown = highlightPage(await readFile(join(dist, page), 'utf8'));
    await writeFile(join(dist, page), page.startsWith('docs/') ? layoutPage(shown, page.slice(5, -5)) : shown);
  }
  // The Godot addon as a download: a zip holding addons/beeduck, ready to drop into a game's folder.
  const { zip } = await import('../server/zip.ts');
  const addon = join(web, '../godot/addons/beeduck');
  const addonFiles = new Map();
  for (const name of (await readdir(addon)).sort()) {
    if (!name.endsWith('.uid')) addonFiles.set(`addons/beeduck/${name}`, await readFile(join(addon, name), 'utf8'));
  }
  await writeFile(join(dist, 'beeduck-godot-addon.zip'), zip(addonFiles));
  // Cloudflare serves these files itself and reads the headers for them from this list; the Node server adds the same ones.
  const { PAGE_HEADERS, HTTPS_ONLY } = await import('../shared/headers.ts');
  await writeFile(join(dist, '_headers'), `/*\n${Object.entries({ ...PAGE_HEADERS, ...HTTPS_ONLY }).map(([name, value]) => `  ${name}: ${value}`).join('\n')}\n`);
  await cp(join(web, 'src/style.css'), join(dist, 'style.css'));
  await cp(join(web, '../assets/logo.svg'), join(dist, 'logo.svg'));
  // The typefaces ship with the app, so it looks the same on every machine.
  for (const [family, file] of [['nunito', 'nunito'], ['jetbrains-mono', 'jetbrains-mono']]) {
    for (const part of ['latin', 'latin-ext']) {
      await cp(join(web, `../node_modules/@fontsource-variable/${family}/files/${file}-${part}-wght-normal.woff2`), join(dist, `fonts/${file}-${part}.woff2`));
    }
    await cp(join(web, `../node_modules/@fontsource-variable/${family}/LICENSE`), join(dist, `fonts/${file}-LICENSE.txt`));
  }
  await rm(join(dist, 'onig.wasm'), { force: true });
  const grammars = await buildGrammars(join(dist, 'grammars'));
  console.log(`built web/dist with ${grammars.length} grammars: ${grammars.map((grammar) => grammar.id).join(', ')}`);
}
