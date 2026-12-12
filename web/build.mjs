// Bundles the web app into web/dist, which the server serves as static files.
import { build } from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const web = import.meta.dirname;
const dist = join(web, 'dist');
await mkdir(dist, { recursive: true });
await build({
  entryPoints: [join(web, 'src/main.ts')],
  bundle: true,
  format: 'esm',
  minify: !process.argv.includes('--dev'),
  sourcemap: true,
  outfile: join(dist, 'app.js'),
});
await cp(join(web, 'index.html'), join(dist, 'index.html'));
await cp(join(web, 'src/style.css'), join(dist, 'style.css'));
await cp(join(web, 'grammars'), join(dist, 'grammars'), { recursive: true });
await cp(join(web, '../node_modules/vscode-oniguruma/release/onig.wasm'), join(dist, 'onig.wasm'));
console.log('built web/dist');
