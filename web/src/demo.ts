import * as Y from 'yjs';
import { keyEdits, newKey } from '../../shared/talk.ts';
import { PLANS } from '../../shared/plans.ts';
import { openWorkspace, type SampleProject } from './workspace.ts';
import { EditorView } from '@codemirror/view';

const samples = {
  'harbor.bdtalk': `data fares = "fares.csv"
var coins = 8

@harbor
Keeper: The last ferry leaves at dusk.
- Buy a ticket. [if coins >= fares.ferry.price]
    set coins -= fares.ferry.price
    Keeper: All aboard! You have {{coins}} coins left.
- Ask about the light.
    Keeper: It shines for ships that never came home.
@end harbor`,
  'fares.csv': 'id,price,destination\nferry,5,Moon Bay\nskiff,3,Reed Island\n',
  'market.bdtalk': `@market
Merchant: Fresh pears from the hills!
- Buy a pear. [if coins >= 2]
    set coins -= 2
    Merchant: Enjoy! You have {{coins}} coins left.
- Just looking.
    Merchant: Come back before dark.
@end market`,
  'notes.txt': 'Lantern Coast\n\nChange the ferry price in fares.csv, then return to harbor.bdtalk. A ticket costs more than the traveler has if you set the fare above 8.\n\nTry changing coins in the preview, or place the cursor on a line and choose From cursor.\n\nThis project lives in this tab until you reload.'
}


export async function mount(root: HTMLElement, controls: HTMLElement[], opened: SampleProject['opened']) {
  const doc = new Y.Doc();
  const files = doc.getMap<Y.Text>('files');
  const project = { id:'sample', name:'Lantern Coast', version:0 };
  const history: SampleProject['history'] = new Map();
  for (const [name,text] of Object.entries(samples)) files.set(name,new Y.Text(text));
  assignKeys();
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
