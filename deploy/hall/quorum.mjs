// The etcd lease outlives the local serving window. All snapshot writes and
// changes of ownership are fenced by compare-and-swap in the same Raft log.
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import {performance} from 'node:perf_hooks';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {gunzipSync,gzipSync} from 'node:zlib';
const games=['rento','holdem'];
const enc=s=>Buffer.from(s).toString('base64');
const key=k=>enc('/hall/v1/'+k);
const get=k=>({request_range:{key:key(k)}});
const put=(k,value,lease)=>({request_put:{key:key(k),value:enc(value),lease}});
const rev=(k,v)=>({key:key(k),target:'MOD',result:'EQUAL',mod_revision:v??'0'});
const decode=v=>JSON.parse(Buffer.from(v.value,'base64').toString());
function client(cfg){
  const url=new URL(cfg.etcd);
  if(!['127.0.0.1','localhost'].includes(url.hostname))throw Error('Local etcd endpoint required');
  const tls=url.protocol==='https:';
  if(!tls && !cfg.localLab)throw Error('Client TLS required');
  const opts=tls?Object.fromEntries(['ca','cert','key'].map(k=>[k,fs.readFileSync(cfg.etcdTLS[k])])):{};
  return (method,data)=>new Promise((resolve,reject)=>{
    const req=(tls?https:http).request(new URL('/v3/'+method,url),{...opts,method:'POST',
      headers:{'content-type':'application/json'},signal:AbortSignal.timeout(2200)},res=>{
      let body='';
      res.on('data',b=>body+=b);
      res.on('error',reject);
      res.on('end',()=>{
        try{
          const r=JSON.parse(body);
          if(res.statusCode!==200||r.error)throw Error('etcd '+method+' failed '+res.statusCode);
          resolve(r);
        }catch(e){reject(e)}
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify(data));
  });
}
function atomic(file,data){
  fs.writeFileSync(file+'.next',data,{mode:0o600,flush:true});
  fs.renameSync(file+'.next',file);
}
// Offline bootstrap only. Never implicitly initialize an empty or lost cluster.
export async function seed(cfg,bundles){
  for(const game of games){
    const b=bundles[game];
    if(b.game!==game||b.term!==0||!Array.isArray(b.rows)||!b.files[game==='rento'?'accounts.json':'users.json'])
      throw Error('Invalid initial snapshot');
  }
  const r=await client(cfg)('kv/txn',{compare:['head','owner',...games].map(k=>rev(k)),
    success:[put('head','0'),...games.map(g=>put(g,gzipSync(JSON.stringify(bundles[g]))))]});
  if(!r.succeeded)throw Error('Already initialized');
}
export function leases(cfg,change){
  const rpc=client(cfg);
  const id=cfg.id, instance=randomUUID(), dir=cfg.leaseDir+'/';
  const ttl=cfg.localLab?7:18, windowMs=cfg.localLab?3300:8500;
  let current,deadline=0,previous={},lastError='',started=0;
  const live=()=>!!current && performance.now()<deadline && Date.now()<current.until;
  function expire(){
    if(current&&!live()){current=null;change(null)}
  }
  setInterval(expire,100);
  function serve(record,start){
    const until=start.wall+windowMs;
    if(until<=Date.now()||performance.now()>=start.mono+windowMs)return;
    const changed=current?.term!==record.term||current?.leader!==record.leader;
    const lease={...record,from:start.wall,until};
    atomic(dir+'lease.json',JSON.stringify(lease));
    deadline=start.mono+windowMs;
    current=lease;
    if(changed)change(lease.leader);
  }
  async function tick(){
    const start={wall:Date.now(),mono:performance.now()};
    const {responses}=await rpc('kv/txn',{success:[get('head'),get('owner')]});
    const [head,lock]=responses.map(x=>x.response_range.kvs?.[0]);
    if(!head)throw Error('Uninitialized quorum');
    const term=decode(head);
    const record=lock?decode(lock):null;
    if(record && record.instance!==instance){
      // A restarted owner cannot reuse its old lease.
      if(record.leader!==id && cfg.nodes.some(n=>n.id===record.leader))serve(record,start);
      return;
    }
    const next=record??{leader:id,term:term+1,previous:term,instance};
    const updates=[],cache={};
    if(!lock){
      const r=await rpc('kv/txn',{compare:[rev('head',head.mod_revision),rev('owner')],success:games.map(get)});
      if(!r.succeeded)return;
      games.forEach((g,i)=>{
        const raw=Buffer.from(r.responses[i].response_range.kvs[0].value,'base64');
        const b=JSON.parse(gunzipSync(raw,{maxOutputLength:128*1024*1024}));
        if(b.game!==g||b.term>term)throw Error('Snapshot mismatch');
        atomic(dir+g+'-restore.gz',raw);
      });
      updates.push(put('head',String(next.term)));
    }else{
      for(const g of games){
        const file=dir+g+'-'+term+'.gz';
        const stat=fs.statSync(file,{throwIfNoEntry:false});
        const beat=fs.statSync(dir+g+'-'+term+'.beat',{throwIfNoEntry:false});
        if(beat && Date.now()-beat.mtimeMs>8500)throw Error('Game heartbeat expired');
        if(!stat){
          if(performance.now()-started>15000)throw Error('Missing game snapshot');
          continue;
        }
        const signature=[term,stat.ino,stat.mtimeMs].join('/');
        if(signature===previous[g])continue;
        cache[g]=signature;
        updates.push(put(g,fs.readFileSync(file)));
      }
    }
    const lease=await rpc('lease/grant',{TTL:ttl});
    if(!lease.ID)throw Error('No lease');
    const commit=await rpc('kv/txn',{compare:[rev('owner',lock?.mod_revision),rev('head',head.mod_revision)],
      success:[...updates,put('owner',JSON.stringify(next),lease.ID)]});
    if(!commit.succeeded)return;
    if(!lock){previous={};started=performance.now()}
    Object.assign(previous,cache);
    serve(next,start);
  }
  (async()=>{
    for(;;){
      try{await tick();lastError=''}
      catch(e){if(lastError!==e.message)console.error('Quorum unavailable:',e.message);lastError=e.message}
      await sleep((cfg.localLab?450:1500)+Math.random()*200);
    }
  })();
  return {live};
}
