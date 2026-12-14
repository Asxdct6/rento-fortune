import fs from 'node:fs';
import {verify} from 'node:crypto';
import {performance} from 'node:perf_hooks';

// Both nodes keep a locally configured owner. Neither can promote itself
// on a timeout. Only an offline, coordinated config change moves ownership.
function fixed(config,change){
  const {leader,term,previous=0}=config.fixedOwner;
  const ids=new Set(config.nodes.map(n=>n.id));
  if(config.nodes.length!==2 || ids.size!==2 || !ids.has(leader) || !ids.has(config.id) ||
     !Number.isSafeInteger(term) || term<1 || !Number.isSafeInteger(previous) ||
     previous<0 || previous>=term || config.etcd)throw Error('Invalid two-node ownership');
  const file=config.leaseDir+'/lease.json';
  if(fs.existsSync(file)){
    const old=JSON.parse(fs.readFileSync(file,'utf8'));
    if(old.id!==config.id || old.term>term || (old.term===term && old.leader!==leader))
      throw Error('Conflicting ownership; check the current data term');
  }
  let deadline=0,until=0;
  const live=()=>performance.now()<deadline && Date.now()<until;
  function refresh(){
    const from=Date.now();
    const next={id:config.id,leader,term,previous,from,until:from+30000,mode:'pair'};
    fs.writeFileSync(file+'.next',JSON.stringify(next),{mode:0o600,flush:true});
    fs.renameSync(file+'.next',file);
    deadline=performance.now()+30000;
    until=next.until;
  }
  // The gateway initializes its connection pool after constructing this module.
  queueMicrotask(()=>{change(leader);refresh()});
  setInterval(refresh,5000);
  return {live,control:(_req,res)=>res.writeHead(404).end()};
}

export function leases(config,change){
  if(Object.hasOwn(config,'fixedOwner'))return fixed(config,change);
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
