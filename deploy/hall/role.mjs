// One supervisor per game. A follower only runs simulations and cannot accept public logins.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {gunzipSync} from 'node:zlib';
import {performance} from 'node:perf_hooks';
const [game,entry]=process.argv.slice(2);
const cfg=JSON.parse(fs.readFileSync(process.env.HALL_CONFIG,'utf8'));
const root=cfg.data;
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
function atomic(f,value){
  fs.writeFileSync(f+'.next',value,{mode:0o600,flush:true});
  fs.renameSync(f+'.next',f);
}
function promote(lease){
  const dest=path.join(root,'term-'+lease.term);
  if(fs.existsSync(dest))return dest;
  if(!cfg.etcd && lease.term===1)throw Error('Missing initial game data');
  const data=JSON.parse(gunzipSync(fs.readFileSync(cfg.etcd?cfg.leaseDir+'/'+game+'-restore.gz':root+'/replica.gz'),{maxOutputLength:128*1024*1024}));
  if((cfg.etcd?data.term>lease.previous:data.term!==lease.previous) || data.game!==game || !data.files[game==='rento'?'accounts.json':'users.json'])
    throw Error('Missing matching replica');
  const staging=fs.mkdtempSync(root+'/restore-');
  for(const [name,text] of Object.entries(data.files)){
    const target=path.resolve(staging,name);
    if(!target.startsWith(staging+'/')||!name.endsWith('.json'))throw Error('Invalid replica path');
    fs.mkdirSync(path.dirname(target),{recursive:true});
    atomic(target,text);
  }
  atomic(staging+'/farm-state.json',JSON.stringify({version:1,game,rows:data.rows}));
  fs.renameSync(staging,dest);
  return dest;
}
let child,mode='',seen=0,deadline=0;
function step(){
  let lease;
  try{lease=read(cfg.leaseDir+'/lease.json')}catch{}
  if(lease && seen!==lease.from){
    seen=lease.from;
    deadline=performance.now()+Math.min(31000,lease.until-Date.now());
  }
  const valid=lease && lease.until>Date.now() && performance.now()<deadline;
  const leader=valid && lease.leader===cfg.id;
  const next=valid?(leader?'primary':'worker')+lease.term:'';
  if(child && next!==mode){child.kill('SIGKILL');return}
  if(!valid)return;
  if(!child){
    mode=next;
    const peer=cfg.nodes.find(n=>leader?n.id!==cfg.id:n.id===lease.leader);
    const dir=leader?promote(lease):root+'/compute';
    fs.mkdirSync(dir,{recursive:true});
    const configFile=root+'/node.json';
    atomic(configFile,JSON.stringify({id:cfg.id,peers:cfg.nodes.filter(n=>n.id!==cfg.id).map(n=>n.id),quorum:!!cfg.etcd,peer:peer.id,term:lease.term,origin:peer.origin,
      cert:peer.cert,prefix:cfg.prefix,secret:cfg.secret}));
    child=spawn(process.execPath,[entry],{stdio:'inherit',env:{...process.env,DATA_DIR:dir,
      FARM_QUORUM_DIR:cfg.leaseDir,FARM_CONFIG:configFile,FARM_ROLE:leader?'primary':'worker',FARM_MIRROR:root}});
    child.on('exit',()=>{child=null});
    console.log(game,'role',mode);
  }
  if(!leader){
    try{
      const mark=read(root+'/synced.json');
      if(mark.term===lease.term)atomic(cfg.leaseDir+'/'+game+'.json',JSON.stringify(mark));
    }catch{}
  }
}
const timer=setInterval(step,500);
process.on('SIGTERM',()=>{clearInterval(timer);child?.kill('SIGTERM');setTimeout(()=>process.exit(),1200)});
