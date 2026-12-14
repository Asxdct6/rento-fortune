import fs from 'node:fs';
import {verify} from 'node:crypto';
import {performance} from 'node:perf_hooks';

export function leases(config,change){
  const file=config.leaseDir+'/lease.json';
  let current=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
  let deadline=0,enabled=false;
  const live=()=>!!current && current.until>Date.now() && performance.now()<deadline;
  function check(){
    const active=live();
    if(active!==enabled){enabled=active;change(active?current.leader:null)}
  }
  setInterval(check,200);
  function control(req,res){
    const deny=()=>res.writeHead(403).end();
    if(req.method!=='POST')return deny();
    const msg=req.headers['x-hall-lease'],sig=req.headers['x-hall-signature'];
    if(!msg || !sig || !verify(null,Buffer.from(msg),config.publicKey,Buffer.from(sig,'base64url')))return deny();
    const next=JSON.parse(Buffer.from(msg,'base64url').toString());
    const now=Date.now();
    if(next.id!==config.id || Math.abs(next.from-now)>3200 || next.until>now+31000 ||
        !config.nodes.some(n=>n.id===next.leader) || (current && (next.term<current.term ||
        next.from<=current.from || (next.term===current.term && next.leader!==current.leader))))return deny();
    if(next.until>now){
      fs.writeFileSync(file+'.next',JSON.stringify(next),{mode:0o644,flush:true});
      fs.renameSync(file+'.next',file);
      const changed=next.term!==current?.term;
      current=next;
      deadline=performance.now()+next.until-now;
      if(changed && enabled){enabled=false;change(null)}
      check();
    }
    const marks=['rento','holdem'].map(game=>{
      try{return JSON.parse(fs.readFileSync(config.leaseDir+'/'+game+'.json','utf8'))}
      catch{return {}}
    });
    const valid=marks.every(m=>m.term===current?.term && Number.isFinite(m.synced));
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
    res.end(JSON.stringify({id:config.id,time:now,term:current?.term,healthy:live(),
      synced:valid?Math.min(...marks.map(m=>m.synced)):0}));
  }
  return {live,control};
}
