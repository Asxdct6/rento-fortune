// Run once against a new, isolated cluster using private offline exports.
import fs from 'node:fs';
import path from 'node:path';
import {seed} from './quorum.mjs';
const [config,rento,holdem]=process.argv.slice(2);
if(!holdem)throw Error('Usage: node seed-quorum.mjs node.json rento-export holdem-export');
const cfg=JSON.parse(fs.readFileSync(config,'utf8'));
const bundles={};
for(const [game,base] of Object.entries({rento,holdem})){
  const files={};
  function walk(rel){
    for(const entry of fs.readdirSync(path.join(base,rel),{withFileTypes:true})){
      const name=path.join(rel,entry.name);
      if(entry.isDirectory()&&(name==='maps'||name.startsWith('maps/')))walk(name);
      if(entry.isFile()&&/^(accounts|users|seasons|demos|ledger-[A-Z0-9_]+|maps\/.+)\.json$/.test(name)){
        const text=fs.readFileSync(path.join(base,name),'utf8');
        JSON.parse(text);
        files[name]=text;
      }
    }
  }
  walk('');
  const file=path.join(base,'farm-state.json');
  const snapshot=JSON.parse(fs.readFileSync(file,'utf8'));
  if(snapshot.version!==1||snapshot.game!==game||!Array.isArray(snapshot.rows)||
     snapshot.rows.some(r=>game!=='holdem'||r.code!=='MAIN'||r.table?.players?.some(p=>p)))
    throw Error('Expected offline, idle game export');
  const users=JSON.parse(files[game==='rento'?'accounts.json':'users.json']).users;
  if(!Array.isArray(users)||!users.length)throw Error('Empty account export');
  console.log(game,users.length,'accounts');
  bundles[game]={game,term:0,files,rows:snapshot.rows};
}
await seed(cfg,bundles);
console.log('Quorum initialized');
