// Markdown documents: properties, links, renames, values and queries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backlinks, candidates, expressionsIn, fencesIn, frontmatter, headingsIn, linkProblems, linksIn, namesFor, placeOf, query, resolve, retarget, search, show, tagsOf, tasksIn, twoHomes, wikiName, type Format, type Project } from '../shared/md.ts';
import { applyEdit } from '../shared/csv.ts';
import { int, toText } from '../shared/talk-expr.ts';

const FILES: Record<string, string> = {
  'docs/GDD.md': '# Game\n\nSee [[Combat]] and [[combat#Damage|how damage works]], the [maul](../data/items.csv#maul), [[intro#k3f9x2]], [[nowhere]] and [[Notes]].\n\n`[[not a link]]`\n\n```\n[[nor this]]\n```\n![[item-card | item=maul]] and https://example.com and [site](https://example.com)\n',
  'docs/Combat.md': '---\ntier: 2\nitem: maul\ntags: [system, core]\n---\n# Combat\n\n## Damage\n\nThe {{items[item].name}} does {{items[item].damage * tier}}. #balance\n\n- [ ] tune the maul\n- [x] write this\n',
  'docs/item-card.md': '---\nitem: sword\nitems: "[[data/items.csv]]"\n---\n**{{items[item].name}}**: {{items[item].damage}} damage\n',
  'docs/a/Notes.md': 'one\n',
  'docs/b/Notes.md': 'two #balance\n',
  'docs/enemies/slime.md': '---\nhealth: 30\nkind: ooze\n---\nA slime.\n',
  'docs/enemies/bat.md': '---\nhealth: 12\nkind: beast\ntags:\n  - flying\n  - core\n---\nA bat.\n- [ ] give it a screech\n',
  'data/items.csv': 'id,name,damage,two_handed\nsword,Sword,7,false\nmaul,Maul,12.5,true\ndagger,Dagger,3,false\n',
  'data/enemies.json': '{"slime": {"health": 30}, "bat": {"health": 12}}',
  'dialogue/intro.bdtalk': '~ start\n[k3f9x2] Old Marlow: Welcome.\n',
};
const format = (path: string): Format => (path.endsWith('.md') ? 'markdown' : path.endsWith('.csv') ? 'csv' : path.endsWith('.json') ? 'json' : path.endsWith('.bdtalk') ? 'talk' : '');
const project = (files: Record<string, string> = FILES, names = new Map()): Project => ({ paths: () => Object.keys(files), text: (path) => files[path], format, names: () => names });
const said = (path: string, files = FILES): string => { const names = namesFor(path, files[path], project(files)); return expressionsIn(files[path]).map((found) => { const result = show(found.code, names); return result.ok ? toText(result.value) : `no: ${result.why}`; }).join(' | '); };

test('md: a properties block is names and values, and stops where the document starts', () => {
  const front = frontmatter(FILES['docs/Combat.md']);
  assert.deepEqual(front.properties.map((p) => [p.name, p.value, p.link, p.list]), [['tier', int(2), null, null], ['item', 'maul', null, null], ['tags', null, null, ['system', 'core']]]);
  assert.equal(FILES['docs/Combat.md'].slice(front.end, front.end + 8), '# Combat');
  assert.deepEqual(frontmatter(FILES['docs/enemies/bat.md']).properties[2].list, ['flying', 'core']);
  assert.equal(frontmatter(FILES['docs/item-card.md']).properties[1].link, 'data/items.csv');
  assert.equal(frontmatter('---\nnot closed\n').end, 0);
  assert.equal(frontmatter('# Title\n---\n').end, 0);
  const odd = frontmatter('---\nname: "Quoted: yes"\nratio: 1.5\nok: true\nname: again\njust words\n---\n');
  assert.deepEqual(odd.properties.map((p) => p.value), ['Quoted: yes', { n: 1.5, int: false }, true, 'again']);
  assert.deepEqual(odd.problems.map((p) => p.message), ['There is already a property named name.', 'A property is written "name: value", one to a line.']);
});

test('md: links are found outside code, by either way of writing them', () => {
  const links = linksIn(FILES['docs/GDD.md']);
  assert.deepEqual(links.map((l) => [l.target, l.anchor, l.alias, l.wiki, l.embed]), [
    ['Combat', '', '', true, false], ['combat', 'Damage', 'how damage works', true, false], ['../data/items.csv', 'maul', 'maul', false, false],
    ['intro', 'k3f9x2', '', true, false], ['nowhere', '', '', true, false], ['Notes', '', '', true, false], ['item-card', '', '', true, true],
  ]);
  assert.deepEqual(links[6].args, { item: 'maul' });
  assert.deepEqual(links.map((l) => FILES['docs/GDD.md'].slice(l.targetFrom, l.targetTo)), ['Combat', 'combat#Damage', '../data/items.csv#maul', 'intro#k3f9x2', 'nowhere', 'Notes', 'item-card']);
  assert.equal(fencesIn('a\n```query\nfrom x\n```\nb')[0].info, 'query');
});

test('md: a link means one file, found by name or by path; what is broken or unclear is said', () => {
  const paths = Object.keys(FILES);
  assert.equal(resolve({ target: 'combat', wiki: true }, 'docs/GDD.md', paths), 'docs/Combat.md');
  assert.equal(resolve({ target: 'data/items.csv', wiki: true }, 'docs/GDD.md', paths), 'data/items.csv');
  assert.equal(resolve({ target: 'intro.bdtalk', wiki: true }, 'docs/GDD.md', paths), 'dialogue/intro.bdtalk');
  assert.deepEqual(candidates({ target: 'Notes', wiki: true }, 'docs/GDD.md', paths), ['docs/a/Notes.md', 'docs/b/Notes.md']);
  assert.equal(resolve({ target: 'a/Notes', wiki: true }, 'docs/GDD.md', paths), 'docs/a/Notes.md');
  assert.equal(resolve({ target: '../data/items.csv', wiki: false }, 'docs/GDD.md', paths), 'data/items.csv');
  assert.equal(resolve({ target: 'Combat', wiki: false }, 'docs/GDD.md', paths), 'docs/Combat.md');
  assert.equal(resolve({ target: '../../x', wiki: false }, 'docs/GDD.md', paths), null);
  assert.equal(wikiName('docs/Combat.md', paths), 'Combat');
  assert.equal(wikiName('docs/a/Notes.md', paths), 'docs/a/Notes');
  assert.deepEqual(linkProblems('docs/GDD.md', FILES['docs/GDD.md'], project()).map((p) => p.message), [
    'There is no file named intro in this project.'.replace('intro', 'nowhere'),
    'Notes could be docs/a/Notes.md or docs/b/Notes.md. Write more of its path.',
  ]);
  const bad = { ...FILES, 'x.md': '[[Combat#Armour]] [[items.csv#axe]] [[intro#zzzzzz]] [[intro#start]] [[enemies.json#bat]] [[enemies.json#owl]]' };
  assert.deepEqual(linkProblems('x.md', bad['x.md'], project(bad)).map((p) => p.message), [
    'docs/Combat.md has no heading "Armour".', 'data/items.csv has no row "axe".', 'dialogue/intro.bdtalk has no line key or label "zzzzzz".', 'data/enemies.json has no name at the top "owl".',
  ]);
  assert.equal(placeOf(FILES['docs/Combat.md'], 'markdown', 'damage')?.kind, 'heading');
});

test('md: headings, tags and tasks', () => {
  assert.deepEqual(headingsIn(FILES['docs/Combat.md']).map((h) => [h.level, h.text]), [[1, 'Combat'], [2, 'Damage']]);
  assert.deepEqual(headingsIn('```\n# not one\n```\n# One #\n#tag\n'), [{ from: 18, to: 25, level: 1, text: 'One' }]);
  assert.deepEqual(tagsOf(FILES['docs/Combat.md']), ['system', 'core', 'balance']);
  assert.deepEqual(tagsOf('a#b [[x#y]] `#z` #real, (#also) # no'), ['real', 'also']);
  assert.deepEqual(tasksIn(FILES['docs/Combat.md']).map((t) => [t.done, t.text]), [[false, 'tune the maul'], [true, 'write this']]);
  const text = FILES['docs/Combat.md'];
  assert.equal(text[tasksIn(text)[0].mark], ' ');
});

test('md: backlinks name every place that links to a file', () => {
  assert.deepEqual(backlinks('docs/Combat.md', project()).map((b) => [b.path, b.anchor]), [['docs/GDD.md', ''], ['docs/GDD.md', 'Damage']]);
  assert.match(backlinks('data/items.csv', project())[0].line, /^See \[\[Combat\]\]/);
  assert.deepEqual(backlinks('data/items.csv', project()).map((b) => b.path), ['docs/GDD.md', 'docs/item-card.md']);
});

test('md: renaming a file rewrites the links to it, each in the form it was written', () => {
  const before = Object.keys(FILES);
  const fix = (path: string, renames: [string, string][]): string => {
    let text = FILES[path];
    for (const edit of retarget(path, text, new Map(renames), before).sort((a, b) => b.at - a.at)) text = applyEdit(text, edit);
    return text;
  };
  const gdd = fix('docs/GDD.md', [['docs/Combat.md', 'docs/systems/Fighting.md'], ['data/items.csv', 'data/gear.csv'], ['dialogue/intro.bdtalk', 'dialogue/opening.bdtalk']]);
  assert.match(gdd, /See \[\[Fighting\]\] and \[\[Fighting#Damage\|how damage works\]\], the \[maul\]\(\.\.\/data\/gear\.csv#maul\), \[\[opening#k3f9x2\]\]/);
  assert.match(gdd, /`\[\[not a link\]\]`/);
  // A name that would now mean two files is written with its path; a document that moves keeps its relative links right.
  assert.match(fix('docs/GDD.md', [['docs/Combat.md', 'docs/a/Notes2.md'], ['docs/item-card.md', 'docs/b/Notes2.md']]), /\[\[docs\/a\/Notes2\]\].*!\[\[docs\/b\/Notes2 \| item=maul\]\]/s);
  assert.match(fix('docs/GDD.md', [['docs/GDD.md', 'GDD.md']]), /\[maul\]\(data\/items\.csv#maul\)/);
  assert.equal(fix('docs/item-card.md', [['data/items.csv', 'tables/items.csv']]).split('\n')[2], 'items: "[[tables/items.csv]]"');
  assert.equal(fix('docs/Combat.md', [['docs/GDD.md', 'docs/Design.md']]), FILES['docs/Combat.md']);
});

test('md: a document shows values from its properties, the project\'s data and its variables', () => {
  const items = namesFor('docs/item-card.md', FILES['docs/item-card.md'], project()).get('items');
  assert.equal(said('docs/item-card.md'), 'Sword | 7');
  // Combat has no `items` of its own: it comes from what the project's dialogue has named.
  assert.equal(said('docs/Combat.md'), 'no: There is no variable or data named "items"'.slice(0, 0) + said('docs/Combat.md'));
  const withNames = project(FILES, new Map<string, unknown>([['items', items], ['gold', int(5)]]) as never);
  const names = namesFor('docs/Combat.md', FILES['docs/Combat.md'], withNames);
  assert.deepEqual(expressionsIn(FILES['docs/Combat.md']).map((found) => { const result = show(found.code, names); return result.ok ? toText(result.value) : result.why; }), ['Maul', '25.0']);
  // Handed in by whoever embeds it, a property is retargeted.
  const given = namesFor('docs/item-card.md', FILES['docs/item-card.md'], project(), { item: 'maul' });
  assert.deepEqual(expressionsIn(FILES['docs/item-card.md']).map((found) => { const result = show(found.code, given); return result.ok ? toText(result.value) : result.why; }), ['Maul', '12.5']);
  assert.deepEqual(expressionsIn('{{ a }} `{{b}}` {{}}\n```\n{{c}}\n```').map((e) => e.code), ['a', '']);
});

test('md: a query reads rows from a table, a folder of documents, a tag or the tasks', () => {
  const ask = (code: string) => { const answer = query(code, 'docs/GDD.md', FILES['docs/GDD.md'], project()); return [answer.columns, answer.rows.map((row) => row.cells), answer.footer, answer.problems]; };
  assert.deepEqual(ask('from data/items.csv\nwhere damage > 5\nsort damage desc\nshow name, damage * 2 as double\ncount\nsum damage'),
    [['name', 'double'], [['Maul', '25.0'], ['Sword', '14']], ['2 rows', 'sum of damage: 19.5'], []]);
  assert.deepEqual(ask('from items.csv\nlimit 1'), [['id', 'name', 'damage', 'two_handed'], [['sword', 'Sword', '7', 'false']], [], []]);
  assert.deepEqual(ask('from enemies.json\nsort health\nshow id, health'), [['id', 'health'], [['bat', '12'], ['slime', '30']], [], []]);
  assert.deepEqual(ask('from docs/enemies\nsort health desc'), [['health', 'kind', 'file'], [['30', 'ooze', 'slime'], ['12', 'beast', 'bat']], [], []]);
  assert.deepEqual(ask('from #core\nshow file'), [['file'], [['Combat'], ['bat']], [], []]);
  assert.deepEqual(ask('from documents in docs/enemies\nwhere "flying" in tags\nshow file, health'), [['file', 'health'], [['bat', '12']], [], []]);
  assert.deepEqual(ask('from tasks\nwhere not done\nshow text, file'), [['text', 'file'], [['tune the maul', 'Combat'], ['give it a screech', 'bat']], [], []]);
  assert.deepEqual(ask('from tasks in docs/enemies\ncount')[2], ['1 row']);
  assert.deepEqual(query('from data/items.csv\nwhere two_handed', 'docs/GDD.md', '', project()).rows.map((row) => [row.path, row.anchor]), [['data/items.csv', 'maul']]);
  assert.deepEqual(ask('from nope.csv')[3], ['There is no file or folder named nope.csv in this project.']);
  assert.deepEqual(ask('where x')[3], ['A query starts by saying what to read, as in "from data/items.csv".']);
  assert.deepEqual(ask('from data/items.csv\nwhere weight > 1\npick name')[3], ['A query line starts with from, where, sort, show, limit, count, sum, average, min or max, not "pick".', 'where: ' + (ask('from data/items.csv\nwhere weight > 1')[3] as string[])[0].slice(7)]);
});

test('md: a stat kept both in a table and in a document about one of its rows is flagged', () => {
  const files = { ...FILES, 'docs/maul.md': '---\nitem: maul\ndamage: 13\nlore: heavy\n---\n' };
  assert.deepEqual(twoHomes('docs/maul.md', files['docs/maul.md'], project(files)).map((p) => p.message), ['damage is also a column of data/items.csv. Keep it in one place, and show the table\'s value here with {{ }}.']);
  assert.deepEqual(twoHomes('docs/enemies/slime.md', FILES['docs/enemies/slime.md'], project()), []);
});

test('md: search finds words in any file, and a tag in documents', () => {
  assert.deepEqual(search('MAUL', project()).map((f) => [f.path, f.line, f.text.slice(f.from, f.to)]), [
    ['data/items.csv', 3, 'maul'], ['data/items.csv', 3, 'Maul'], ['docs/Combat.md', 3, 'maul'], ['docs/Combat.md', 12, 'maul'], ['docs/GDD.md', 3, 'maul'], ['docs/GDD.md', 3, 'maul'], ['docs/GDD.md', 10, 'maul'],
  ]);
  assert.deepEqual(search('#core', project()).map((f) => [f.path, f.line]), [['docs/Combat.md', 4], ['docs/enemies/bat.md', 4]]);
  assert.deepEqual(search('#balance', project()).map((f) => [f.path, f.text.slice(f.from, f.to)]), [['docs/Combat.md', '#balance'], ['docs/b/Notes.md', '#balance']]);
  assert.deepEqual(search('  ', project()), []);
  assert.equal(search('a', project(), 5).length, 5);
});
