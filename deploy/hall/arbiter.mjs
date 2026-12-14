// This process only exchanges lease metadata. A single instance owns state.json.
import fs from 'node:fs';
import https from 'node:https';
import {sign} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
const cfg=JSON.parse(fs.readFileSync('arbiter.json','utf8'));
const key=fs.readFileSync('sign.key');
const ttl=cfg.ttl||24000;
const state=JSON.parse(fs.readFileSync('state.json','utf8'));
function save(){
  fs.writeFileSync('state.next',JSON.stringify(state),{mode:0o600,flush:true});
  fs.renameSync('state.next','state.json');
}
function rpc(node,grant){
  const now=Date.now();
  const lease={id:node.id,leader:state.leader,term:state.term,from:now,
    until:grant?now+ttl:0,previous:state.previous||0};
  const msg=Buffer.from(JSON.stringify(lease)).toString('base64url');
  const signature=sign(null,Buffer.from(msg),key).toString('base64url');
  return new Promise(resolve=>{
    const req=https.request(node.origin+'/_hall/lease',{ca:node.cert,method:'POST',agent:false,
      headers:{'x-hall-lease':msg,'x-hall-signature':signature},signal:AbortSignal.timeout(2300)},res=>{
      let body='';
      res.on('data',buf=>{body+=buf});
      res.on('error',()=>resolve(null));
      res.on('end',()=>{
        try{
          const result=JSON.parse(body);
          resolve(res.statusCode===200 && result.id===node.id && Math.abs(Date.now()-result.time)<3500?result:null);
        }catch{resolve(null)}
      });
    });
    req.on('error',()=>resolve(null));
    req.end();
  });
}
let errors=0;
while(true){
  const leader=cfg.nodes.find(n=>n.id===state.leader);
  const peer=cfg.nodes.find(n=>n.id!==state.leader);
  const grant=!state.draining;
  // Persist the maximum possible expiry before sending a lease, even if a reply is lost.
  if(grant){state.ceiling=Date.now()+ttl+500;save()}
  const [active,standby]=await Promise.all([rpc(leader,grant),rpc(peer,grant)]);
  const now=Date.now();
  if(active && (!state.draining || active.healthy)){
    state.seen=now;
    state.draining=false;
    errors=0;
  }else if(++errors>=3 && !state.draining){
    state.draining=true;
    console.log(new Date(),'draining',state.leader);
  }
  if(state.draining && now>state.ceiling+5000){
    if(active){state.draining=false;errors=0}
    else if(standby && state.seen && standby.term===state.term && standby.synced>=state.seen-8000){
      state.previous=state.term;
      state.term++;
      state.leader=peer.id;
      state.draining=false;
      state.seen=0;
      errors=0;
      console.log(new Date(),'promoted',state.leader,state.term);
    }
  }
  save();
  await delay(cfg.period||3000);
}
