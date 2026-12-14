// Deploy to Cloudflare and see it arrive: `npm run deploy`.
//
// Deploys the commit that is checked out, marked with its hash, then asks the
// live server which build it is until it answers with that hash. The pages and
// the server are separate things on Cloudflare; this is what says both changed.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const stop = (message) => { console.error(`Not deployed: ${message}`); process.exit(1); };

// What goes live is the working folder, so it has to be exactly a commit of main.
if (git('branch', '--show-current') !== 'main') stop('this is not the main branch.');
if (git('status', '--porcelain') !== '') stop('there are changes that are not committed.');
const build = git('rev-parse', '--short=12', 'HEAD');
const site = /"BEEDUCK_URL":\s*"([^"]+)"/.exec(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'))?.[1];
if (!site) stop('wrangler.jsonc does not say where the site is (BEEDUCK_URL).');

const run = (command, args) => { if (spawnSync(command, args, { cwd: root, stdio: 'inherit' }).status !== 0) process.exit(1); };
run('node', ['web/build.mjs']);
run(join(root, 'node_modules/.bin/wrangler'), ['deploy', '--var', `BEEDUCK_BUILD:${build}`]);

const started = Date.now();
for (;;) {
  const live = await fetch(`${site}/api/health`).then((res) => res.json(), () => ({}));
  const seconds = Math.round((Date.now() - started) / 1000);
  if (live.build === build) { console.log(`Live: ${site} is serving build ${build} (${seconds} s after the upload).`); break; }
  if (seconds > 120) {
    console.error(`Uploaded, but after ${seconds} s ${site} still answers as build ${live.build ?? 'unknown'}, not ${build}. The server has not taken the new code.`);
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
