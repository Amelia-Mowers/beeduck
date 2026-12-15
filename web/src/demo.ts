import * as Y from 'yjs';
import { keyEdits, newKey } from '../../shared/talk.ts';
import { PLANS } from '../../shared/plans.ts';
import { openWorkspace, type SampleProject } from './workspace.ts';
import { EditorView } from '@codemirror/view';

const samples = {
  'harbor.bdtalk': `import "market.bdtalk" as market
data fares = "fares.csv"
var coins = 8

@harbor
Keeper: The last ferry leaves at dusk.
- Buy a ticket. [if coins >= fares.ferry.price]
    set coins -= fares.ferry.price
    Keeper: All aboard! You have {{coins}} coins left.
- Ask about the light.
    Keeper: It shines for ships that never came home.
- Walk to the market.
    => market/market
@end harbor`,
  'fares.csv': 'id,price,destination\nferry,5,Moon Bay\nskiff,3,Reed Island\n',
  'market.bdtalk': `import "harbor.bdtalk" as harbor

@market
Merchant: Fresh pears from the hills!
- Buy a pear. [if coins >= 2]
    set coins -= 2
    Merchant: Enjoy! You have {{coins}} coins left.
- Just looking.
    Merchant: Come back before dark.
@end market`,
  'design.md': `---
route: ferry
budget: 8
tags: [design, harbor]
---
# Lantern Coast

A short game about the **last ferry** out of a harbor town. The opening scene is [[harbor#harbor|the harbor]], and the stalls are in [[market|the market]]. #design

> [!tip] Try it
> Change the ferry's price in [[fares.csv#ferry|the fares table]], then come back: the numbers below follow.

## The fare

The {{route}} to {{fares[route].destination}} costs {{fares[route].price}} coins. The traveler starts with {{coins}}, so {{coins - fares[route].price}} are left for pears.

Change \`route\` at the top to \`skiff\` and this section describes the other boat.

## Every crossing

\`\`\`query
from fares.csv
where price <= budget
sort price
show destination, price, budget - price as "coins left"
count
\`\`\`

## To do

- [x] Write the keeper's greeting
- [ ] Decide what the light is for
- [ ] Price the pears

## Notes

| Place | Mood |
| --- | --- |
| Harbor | Quiet, a little sad |
| Market | Loud and warm |

This project lives in this tab until you reload.
`,
  'tasks.board': `{
  "version": 1,
  "columns": [
    { "id": "todo", "name": "To do" },
    { "id": "doing", "name": "Doing" },
    { "id": "done", "name": "Done" }
  ],
  "fields": { "priority": ["high", "medium", "low"] },
  "cards": [
    { "id": "c1", "title": "Decide what the light is for", "column": "todo", "order": "V", "priority": "high", "notes": "It is in [[design]], under To do." },
    { "id": "c2", "title": "Price the pears", "column": "todo", "order": "k", "priority": "low", "tags": ["market"] },
    { "id": "c3", "title": "The merchant's lines", "column": "doing", "order": "V", "priority": "medium", "owner": "visitor", "notes": "In [[market]]." },
    { "id": "c4", "title": "The keeper's greeting", "column": "done", "order": "V", "owner": "visitor" }
  ]
}
`,
  'lines.translation.csv': 'keys,_file,_speaker,en,fr,_stale\n',
  'crossings.view': `from fares.csv
sort price
show destination, price
as table
`
}


export async function mount(root: HTMLElement, controls: HTMLElement[], opened: SampleProject['opened']) {
  const doc = new Y.Doc();
  const files = doc.getMap<Y.Text>('files');
  const project = { id:'sample', name:'Lantern Coast', version:0 };
  const history: SampleProject['history'] = new Map();
  for (const [name,text] of Object.entries(samples)) files.set(name,new Y.Text(text));
  assignKeys();
  // Something said about the harbor scene, and two of its lines given a status, kept beside it as comments are.
  {
    const key = (line: string): string => new RegExp(`\\[([a-z0-9]+)\\] ${line}`).exec(files.get('harbor.bdtalk')!.toString())?.[1] ?? '';
    const day = Date.now() - 86_400_000;
    files.set('harbor.bdtalk.comments', new Y.Text([
      { thread: 'k3f9q2', on: { key: key('Keeper: It shines') }, by: 'dana', at: day, text: 'Keep this line. @mia can the ferry price come up here too?' },
      { reply: 'k3f9q2', by: 'mia', at: day + 3_600_000, text: 'Yes, once the fares are settled.' },
      { line: key('Keeper: The last ferry'), status: 'final', owner: 'mia', final: 'The last ferry leaves at dusk.' },
      { line: key('Keeper: It shines'), status: 'outline', owner: 'dana' },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n'));
  }
  save();
  doc.on('update', (_,origin)=>{
    if(origin!==assignKeys) queueMicrotask(assignKeys);
  });
  function assignKeys() {
    const taken = new Set<string>()
    const overrides = doc.getMap('fileTypes')
    for (const [path,text] of files) {
      if (overrides.has(path) ? overrides.get(path)!=='talk' : !path.endsWith('.bdtalk')) continue
      const edits = keyEdits(text.toString(), taken, ()=>newKey(n=>Math.floor(Math.random()*n)))
      if (edits.length) doc.transact(()=>{
        for (const {from,to,insert} of edits.reverse()) {
          if (to>from) text.delete(from,to-from)
          if (insert) text.insert(from,insert)
        }
      },assignKeys)
    }
  }
  function save() {
    const version = ++project.version
    for (const path of new Set([...history.keys(),...files.keys()])) {
      const content=files.get(path)?.toString()
      const entries=history.get(path)||[]
      if(entries.length && entries[0].content===content) continue
      entries.unshift({version, content, deleted:Number(content===undefined), authors:[version===1?'BeeDuck':'You'], created_at:Date.now()})
      history.set(path,entries.slice(0,20))
    }
    return version;
  }
  const workspace = await openWorkspace(root,{login:'visitor',id:1},project.id,'harbor.bdtalk',undefined,{
    info:{project,canEdit:true,isOwner:false,members:[],snapshots:[],limits:{...PLANS.free,plan:'free'}},
    doc,controls,history,save,opened
  });
  if (!workspace) throw Error('Unable to open sample');
  return {navigate:workspace.navigate,hasFile:(name:string)=>files.has(name),EditorView};
}
