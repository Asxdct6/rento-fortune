import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { io as connect } from 'socket.io-client';
import type { Server, Socket } from 'socket.io';

type Game='rento'|'holdem';
type Row={roomCode:string};
type RecordRow={code:string; accounts?:string[][]; table?:{players:any[]}; left?:string[]};
type Manager={
  shard:string; reserved:Set<string>; remoteRows:()=>any[]; listRooms():Row[];
  checkpoint():RecordRow[]; recover(rows:any[]):void;
};
type Config={id:string; prefix:string; origin:string; cert:string; secret:string; peer:string; term:number};
const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest();
const read=(f:string)=>JSON.parse(fs.readFileSync(f,'utf8'));
const pack=(data:unknown)=>gzipSync(JSON.stringify(data),{level:1});
const unpack=(data:Buffer)=>JSON.parse(gunzipSync(data,{maxOutputLength:128*1024*1024}).toString());
const write=(file:string,data:Buffer|string)=>{
  fs.writeFileSync(file+'.next',data,{mode:0o600,flush:true});
  fs.renameSync(file+'.next',file);
};
const configured=process.env.FARM_CONFIG;
export const config:Config|undefined=configured?read(configured):undefined;
export const worker=!!config && process.env.FARM_ROLE==='worker';
const mirror=process.env.FARM_MIRROR || '';
const snapshotName='farm-state.json';
const disk=(dir:string)=>path.join(dir,snapshotName);
export function hasCheckpoint(dir:string){return !!config && !worker && fs.existsSync(disk(dir));}

// The public Socket.IO server always authenticates players. Workers only see the
// authenticated identity, never a player's bearer token, password or cookie.
class Link {
  readonly sockets={sockets:new Map<string,Seat>()};
  events:any[]=[];
  journal:any[]=[];
  emit(_event:string,..._args:unknown[]){}
  to(room:string){
    return {emit:(name:string,...args:any[])=>{
      for(const s of this.sockets.sockets.values()) if(s.id===room || s.rooms.has(room)) s.emit(name,...args);
    }};
  }
}
class Seat {
  rooms=new Set<string>();
  input=new EventEmitter();
  recovered=false;
  handshake:{auth:any};
  constructor(public id:string,public data:any,auth:any,private link:Link){this.handshake={auth}}
  on(event:string,cb:(...args:any[])=>void){this.input.on(event,cb)}
  join(code:string){this.rooms.add(code)}
  leave(code:string){this.rooms.delete(code)}
  emit(event:string,...args:any[]){
    if(!['rooms:list','room:list','maps:list'].includes(event)) this.link.events.push([this.id,event,args]);
  }
}

function files(dir:string){
  const out:Record<string,string>={};
  function walk(rel:string){
    for(const item of fs.readdirSync(path.join(dir,rel),{withFileTypes:true})){
      const name=path.join(rel,item.name);
      if(item.isDirectory() && (name==='maps'||name.startsWith('maps/'))) walk(name);
      if(item.isFile() && /^(accounts|users|seasons|demos|ledger-[A-Z0-9_]+|maps\/.+)\.json$/.test(name))
        out[name]=fs.readFileSync(path.join(dir,name),'utf8');
    }
  }
  walk('');
  return out;
}

export function startFarm(game:Game,io:Server,dir:string,manager:Manager,register:(socket:Socket)=>void,link:Link,commit?:(entry:any)=>void):()=>{remoteRooms?:number;[key:string]:unknown}{
  if(!config){io.on('connection',register);return ()=>({})}
  const cfg=config;
  if(!/^[a-f0-9]{64}$/.test(cfg.secret)||!/^https:\/\//.test(cfg.origin)) throw Error('Invalid cluster configuration');
  manager.shard=cfg.prefix;
  const poker=game==='holdem';
  const listing=poker?'room:list':'rooms:list';
  if(worker){
    const channel=connect(cfg.origin+'/compute',{
      path:(poker?'/play/holdem':'')+'/socket.io',auth:{secret:cfg.secret,id:cfg.id,term:cfg.term},
      extraHeaders:{Origin:cfg.origin},forceNew:true,transports:['websocket'],ca:cfg.cert,reconnection:false,timeout:6000
    });
    let active=false,last='',lastPing=Date.now();
    const publish=(reply?:any)=>{
      if(!active) return;
      const rows=manager.checkpoint();
      const payload=JSON.stringify({rows,list:manager.listRooms()});
      if(payload!==last || link.events.length || link.journal.length || reply){
        write(disk(dir),payload);
        channel.emit('batch',pack({rows,list:manager.listRooms(),events:link.events.splice(0),journal:link.journal.splice(0),reply}));
        last=payload;
      }
    };
    channel.on('ready',(codes:string[])=>{
      manager.reserved=new Set(codes);
      active=true;
      publish();
    });
    let mirrored=false;
    channel.on('unchanged',(ack:()=>void)=>{
      if(!mirrored)return;
      write(path.join(mirror,'synced.json'),JSON.stringify({term:cfg.term,synced:Date.now()}));
      ack();
    });
    channel.on('mirror',(buf:Buffer,ack:()=>void)=>{
      const data=unpack(buf);
      if(data.term!==cfg.term || data.game!==game || !Array.isArray(data.rows)) throw Error('Invalid replica');
      write(path.join(mirror,'replica.gz'),buf);
      mirrored=true;
      write(path.join(mirror,'synced.json'),JSON.stringify({term:cfg.term,synced:Date.now()}));
      ack();
    });
    channel.on('pulse',()=>{
      lastPing=Date.now();
      channel.emit('pulse',process.memoryUsage().rss);
    });
    channel.on('op',({id,data,auth,event,args,seq})=>{
      if(!active)return;
      let sock=link.sockets.sockets.get(id);
      if(event==='detach'){
        sock?.input.emit('disconnect');
        link.sockets.sockets.delete(id);
        publish();
        return;
      }
      if(!sock){
        sock=new Seat(id,data,auth,link);
        link.sockets.sockets.set(id,sock);
        register(sock as unknown as Socket);
      }
      let answer:any;
      try{
        if(event!=='attach' && !sock.input.emit(event,...args,(r:unknown)=>{answer=r}))
          answer={ok:false,error:'不支持该操作'};
      }catch{answer={ok:false,error:'房间操作失败'}}
      publish({id,seq,answer,bound:sock.rooms.size>0});
    });
    setInterval(()=>{
      if(Date.now()-lastPing>9000) process.exit(1);
      publish();
    },250);
    channel.on('disconnect',()=>process.exit(1));
    channel.on('connect_error',()=>process.exit(1));
    return ()=>({worker:true});
  }

  let peer:Socket|undefined;
  let remote:RecordRow[]=[],list:Row[]=[];
  let lastPulse=0,lastCopy=0,remoteRSS=0,seq=0,preferPeer=true,pendingCreates=0;
  const bound=new Set<string>();
  const requests=new Map<number,{id:string;event:string;ack?:Function;time:number}>();
  const ns=io.of('/compute');
  const filename=disk(dir);
  if(hasCheckpoint(dir)){
    const saved=read(filename);
    if(saved.game!==game||saved.version!==1) throw Error('Invalid room checkpoint');
    manager.recover(saved.rows);
  }
  manager.remoteRows=()=>list;
  let closing=false;
  let previous='',previousCopy='',lastBundle=0;
  const checkpoint=()=>{
    if(closing)return [];
    const rows=[...manager.checkpoint(),...remote];
    const text=JSON.stringify({game,version:1,rows});
    if(text!==previous){write(filename,text);previous=text}
    return rows;
  };
  // Freeze the last combined snapshot before either game clears its in-memory registry.
  const freeze=()=>{checkpoint();closing=true};
  process.prependOnceListener('SIGTERM',freeze);
  process.prependOnceListener('SIGINT',freeze);
  const replicate=()=>{
    if(closing)return;
    const rows=checkpoint();
    if(!peer || !lastPulse || Date.now()-lastBundle<950) return;
    lastBundle=Date.now();
    const bundle={game,term:cfg.term,rows,files:files(dir)};
    const content=JSON.stringify(bundle);
    if(previousCopy===content && Date.now()-lastCopy<3500)return;
    const target=peer;
    const done=(err:unknown)=>{
      if(!err && peer===target){lastCopy=Date.now();previousCopy=content}
    };
    if(previousCopy===content)target.timeout(4500).emit('unchanged',done);
    else target.timeout(4500).emit('mirror',gzipSync(content,{level:1}),done);
  };
  const leave=(id:string)=>{
    if(bound.delete(id))peer?.emit('op',{id,event:'detach'});
  };
  function takeover(target:Socket){
    if(closing||peer!==target)return;
    peer=undefined;lastPulse=0;lastCopy=0;pendingCreates=0;
    const stale=remote; remote=[];list=[];
    manager.recover(stale);
    checkpoint();
    for(const req of requests.values()) req.ack?.({ok:false,error:'线路恢复中，请确认房间状态'});
    requests.clear();
    for(const id of bound) io.sockets.sockets.get(id)?.conn.close();
    bound.clear();
    io.emit(listing,manager.listRooms());
    target.disconnect(true);
  }
  ns.use((s,next)=>{
    const auth=s.handshake.auth;
    if(auth.id!==cfg.peer || auth.term!==cfg.term || typeof auth.secret!=='string' ||
       !timingSafeEqual(hash(auth.secret),hash(cfg.secret)) || peer) return next(Error('denied'));
    next();
  });
  ns.on('connection',s=>{
    if(peer){s.disconnect(true);return}
    peer=s;lastPulse=Date.now();previousCopy='';
    s.on('disconnect',()=>takeover(s));
    s.on('pulse',rss=>{if(peer===s){lastPulse=Date.now();remoteRSS=Number(rss)}});
    s.on('batch',(buf:Buffer)=>{
      if(closing||s!==peer)return;
      const msg=unpack(buf);
      const changed=JSON.stringify(msg.list)!==JSON.stringify(list);
      remote=msg.rows;list=msg.list;
      for(const entry of msg.journal)commit?.(entry);
      checkpoint(); // Commit before forwarding any events or successful acknowledgements.
      if(changed)io.emit(listing,manager.listRooms());
      for(const [id,name,args] of msg.events){
        if(!bound.has(id))continue;
        io.sockets.sockets.get(id)?.emit(name,...args);
        if(['room:closed','room:kicked','room:replaced'].includes(name))leave(id);
      }
      if(msg.reply){
        const {seq:rid,answer,id,bound:seated}=msg.reply;
        const req=requests.get(rid);
        if(!req||req.id!==id)return;
        requests.delete(rid);
        if(req.event==='room:create')pendingCreates--;
        if(!seated)leave(id);
        req.ack?.(answer);
      }
    });
    s.emit('ready',manager.checkpoint().map(row=>row.code));
    s.emit('pulse');
  });
  setInterval(()=>{
    if(peer && (Date.now()-lastPulse>5500 || [...requests.values()].some(r=>Date.now()-r.time>6000))) takeover(peer);
    peer?.emit('pulse');
    replicate();
  },1000);
  setInterval(checkpoint,300);
  const onRemote=(code:string)=>remote.some(r=>r.code===code);
  const choose=()=>{
    if(!peer || !lastCopy || Date.now()-lastCopy>8500 || remoteRSS>220*1024*1024)return false;
    const local=manager.checkpoint().filter(r=>r.code!=='MAIN').length;
    const other=remote.length+pendingCreates;
    if(local!==other)return local>other;
    preferPeer=!preferPeer;
    return !preferPeer;
  };
  io.on('connection',socket=>{
    const id=socket.id;
    const auth=socket.handshake.auth;
    const user=socket.data.user?.id || socket.data.account?.id;
    const resume=auth?.resume?.roomCode;
    const ownsRemote=user && remote.some(r=>poker?r.table?.players.some(p=>p.userId===user && !p.connected)
      :r.accounts?.some(([pid,uid])=>uid===user && !r.left?.includes(pid)));
    const dispatch=(event:string,args:any[],ack?:Function)=>{
      if(!peer)return;
      if(event==='room:create')pendingCreates++;
      const rid=++seq;
      requests.set(rid,{id,event,ack,time:Date.now()});
      bound.add(id);
      peer.emit('op',{id,event,args,seq:rid,data:{account:socket.data.account,user:socket.data.user,sessionId:socket.data.sessionId},
        auth:event==='attach'?{resume:auth?.resume,claim:auth?.claim}:{}});
    };
    socket.on('disconnect',()=>leave(id));
    socket.use(([event,...args],next)=>{
      if(!peer || event==='net:ping' || event===listing || event==='maps:list')return next();
      const code=typeof args[0]?.roomCode==='string'?args[0].roomCode.trim().toUpperCase():'';
      const ack=typeof args.at(-1)==='function'?args.pop():undefined;
      if(!bound.has(id)){
        if(socket.rooms.size>1)return next();
        if(event==='room:create'){
          if(args[0]?.customMap || (!poker && fs.existsSync(path.join(dir,'maps')) && fs.readdirSync(path.join(dir,'maps')).some(f=>f.endsWith('.json'))) || !choose())return next();
        }else if(!['room:join','room:reconnect','room:leave'].includes(event) || !onRemote(code))return next();
      }
      if(args.length>1 || typeof event!=='string'||!event.includes(':')||event.length>90)return;
      dispatch(event,args,ack);
    });
    register(socket);
    if(peer && socket.rooms.size===1 && (resume?onRemote(resume):ownsRemote))dispatch('attach',[]);
  });
  return ()=>({shard:cfg.id,remoteRooms:remote.length,peer:!!peer,replicated:!!lastCopy && Date.now()-lastCopy<8500});
}

export function transport(){return new Link()}
