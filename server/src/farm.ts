import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { io as connect } from 'socket.io-client';
import type { Server, Socket } from 'socket.io';

const load=()=>({cpu:os.loadavg()[0]/Math.max(1,os.availableParallelism()),free:os.freemem()});
type Game='rento'|'holdem';
type Row={roomCode:string};
type RecordRow={code:string; accounts?:string[][]; state?:{phase:string}; table?:{players:any[];phase?:string}; left?:string[]};
type Manager={
  remotePlaying:(code:string)=>boolean; shard:string; reserved:Set<string>; remoteRows:()=>any[]; listRooms():Row[];
  checkpoint():RecordRow[]; recover(rows:any[]):void;
};
type Config={id:string; prefix:string; origin:string; cert:string; secret:string; peer:string; peers?:string[]; quorum?:boolean; term:number};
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
      channel.emit('pulse',process.memoryUsage().rss,load());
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

  type WorkerState={id:string;socket:Socket;rows:RecordRow[];list:Row[];pulse:number;copy:number;
    rss:number;pending:number;last:string;cpu:number;free:number;rtt:number;sent:number};
  const workers=new Map<string,WorkerState>();
  const allowed=cfg.peers??[cfg.peer];
  const all=()=>[...workers.values()];
  let seq=0;
  const bound=new Map<string,WorkerState>();
  const requests=new Map<number,{owner:WorkerState;id:string;event:string;ack?:Function;time:number}>();
  const ns=io.of('/compute');
  const filename=disk(dir);
  if(hasCheckpoint(dir)){
    const saved=read(filename);
    if(saved.game!==game||saved.version!==1) throw Error('Invalid room checkpoint');
    manager.recover(saved.rows);
  }
  manager.remotePlaying=code=>{
    const row=all().flatMap(w=>w.rows).find(r=>r.code===code);
    if(!row)return false;
    return poker ? ['playing','paused'].includes(row.table?.phase??'')
      : !!row.state && !['WAITING','GAME_OVER'].includes(row.state.phase);
  };
  manager.remoteRows=()=>all().flatMap(w=>w.list);
  let closing=false;
  let previous='',previousCopy='',lastBundle=0;
  const checkpoint=()=>{
    if(closing)return [];
    const rows=[...manager.checkpoint(),...all().flatMap(w=>w.rows)];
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
    if((!workers.size && !cfg.quorum) || Date.now()-lastBundle<950)return;
    lastBundle=Date.now();
    const content=JSON.stringify({game,term:cfg.term,rows,files:files(dir)});
    let compressed:Buffer|undefined;
    const bytes=()=>compressed??=gzipSync(content,{level:1});
    if(cfg.quorum)write(path.join(process.env.FARM_QUORUM_DIR!,game+'-'+cfg.term+'.beat'),String(Date.now()));
    if(cfg.quorum && content!==previousCopy){
      write(path.join(process.env.FARM_QUORUM_DIR!,game+'-'+cfg.term+'.gz'),bytes());
      previousCopy=content;
    }
    for(const w of all()){
      if(w.last===content && Date.now()-w.copy<3500)continue;
      const done=(err:unknown)=>{if(!err){w.copy=Date.now();w.last=content}};
      if(w.last===content)w.socket.timeout(4500).emit('unchanged',done);
      else w.socket.timeout(4500).emit('mirror',bytes(),done);
    }
  };
  const leave=(id:string)=>{
    const w=bound.get(id);
    bound.delete(id);
    w?.socket.emit('op',{id,event:'detach'});
  };
  function takeover(w:WorkerState){
    if(closing||workers.get(w.id)!==w)return;
    workers.delete(w.id);
    manager.recover(w.rows);
    checkpoint();
    for(const [key,req] of requests)if(req.owner===w){
      requests.delete(key);
      req.ack?.({ok:false,error:'线路恢复中，请确认房间状态'});
    }
    for(const [id,owner] of bound)if(owner===w){
      bound.delete(id);
      io.sockets.sockets.get(id)?.conn.close();
    }
    io.emit(listing,manager.listRooms());
    w.socket.disconnect(true);
  }
  ns.use((s,next)=>{
    const auth=s.handshake.auth;
    if(!allowed.includes(auth.id) || auth.term!==cfg.term || typeof auth.secret!=='string' ||
       !timingSafeEqual(hash(auth.secret),hash(cfg.secret)) || workers.has(auth.id)) return next(Error('denied'));
    next();
  });
  ns.on('connection',s=>{
    const workerId=s.handshake.auth.id;
    if(workers.has(workerId)){s.disconnect(true);return}
    const w:WorkerState={id:workerId,socket:s,rows:[],list:[],pulse:Date.now(),copy:0,rss:0,pending:0,last:'',cpu:0,free:Infinity,rtt:0,sent:Date.now()};
    workers.set(workerId,w);
    s.on('disconnect',()=>takeover(w));
    s.on('pulse',(rss,metrics)=>{
      w.pulse=Date.now();w.rss=Number(rss);w.cpu=metrics?.cpu??0;w.free=metrics?.free??Infinity;
      w.rtt=w.pulse-w.sent;
    });
    s.on('batch',(buf:Buffer)=>{
      if(closing||workers.get(workerId)!==w)return;
      const msg=unpack(buf);
      const changed=JSON.stringify(msg.list)!==JSON.stringify(w.list);
      w.rows=msg.rows;w.list=msg.list;
      for(const entry of msg.journal)commit?.(entry);
      checkpoint(); // Commit before forwarding any events or successful acknowledgements.
      if(changed)io.emit(listing,manager.listRooms());
      for(const [id,name,args] of msg.events){
        if(bound.get(id)!==w)continue;
        io.sockets.sockets.get(id)?.emit(name,...args);
        if(['room:closed','room:kicked','room:replaced'].includes(name))leave(id);
      }
      if(msg.reply){
        const {seq:rid,answer,id,bound:seated}=msg.reply;
        const req=requests.get(rid);
        if(!req||req.owner!==w||req.id!==id)return;
        requests.delete(rid);
        if(req.event==='room:create')w.pending--;
        if(!seated)leave(id);
        req.ack?.(answer);
      }
    });
    s.emit('ready',manager.checkpoint().map(row=>row.code));
    s.emit('pulse');
  });
  setInterval(()=>{
    for(const w of all()){
      if(Date.now()-w.pulse>5500 || [...requests.values()].some(r=>r.owner===w && Date.now()-r.time>6000)){
        takeover(w);continue;
      }
      w.sent=Date.now();w.socket.emit('pulse');
    }
    replicate();
  },1000);
  setInterval(checkpoint,300);
  const onRemote=(code:string)=>all().find(w=>w.rows.some(r=>r.code===code));
  const fresh=(w:WorkerState)=>!!w.copy && Date.now()-w.copy<8500;
  const choose=()=>{
    const local=manager.checkpoint().filter(r=>r.code!=='MAIN').length;
    const penalty=(m:{cpu:number;free:number})=>Math.min(3,Math.floor(m.cpu))+(m.free<100*1024*1024?3:0);
    const score=(w:WorkerState)=>w.rows.length+w.pending+penalty(w)+Math.floor(w.rtt/400);
    const best=all().filter(w=>fresh(w)&&w.rss<220*1024*1024).sort((a,b)=>score(a)-score(b)||a.id.localeCompare(b.id))[0];
    return best && score(best)<=local+penalty(load())?best:undefined;
  };
  io.on('connection',socket=>{
    const id=socket.id;
    const auth=socket.handshake.auth;
    const user=socket.data.user?.id || socket.data.account?.id;
    const resume=auth?.resume?.roomCode;
    const ownsRemote=user && all().find(w=>w.rows.some(r=>poker?r.table?.players.some(p=>p.userId===user && !p.connected)
      :r.accounts?.some(([pid,uid])=>uid===user && !r.left?.includes(pid))));
    const dispatch=(w:WorkerState,event:string,args:any[],ack?:Function)=>{
      if(event==='room:create')w.pending++;
      const rid=++seq;
      requests.set(rid,{owner:w,id,event,ack,time:Date.now()});
      bound.set(id,w);
      w.socket.emit('op',{id,event,args,seq:rid,data:{blockedMatches:socket.data.blockedMatches,resumeOnly:socket.data.resumeOnly,account:socket.data.account,user:socket.data.user,sessionId:socket.data.sessionId},
        auth:event==='attach'?{resume:auth?.resume,claim:auth?.claim}:{}});
    };
    socket.on('disconnect',()=>leave(id));
    socket.use(([event,...args],next)=>{
      if(process.env.FARM_QUORUM_DIR && ['room:create','room:join','game:start'].includes(event)){
        const drain=fs.statSync(path.join(process.env.FARM_QUORUM_DIR,'drain-'+game),{throwIfNoEntry:false});
        if(drain && Date.now()-drain.mtimeMs<300000){
          const reply=args.at(-1);
          if(typeof reply==='function')reply({ok:false,error:'游戏正在更新，请稍后重试'});
          return;
        }
      }
      if(!workers.size || event==='net:ping' || event===listing || event==='maps:list')return next();
      const code=typeof args[0]?.roomCode==='string'?args[0].roomCode.trim().toUpperCase():'';
      const ack=typeof args.at(-1)==='function'?args.pop():undefined;
      let w=bound.get(id);
      if(!w){
        if(socket.rooms.size>1)return next();
        if(event==='room:create'){
          if(args[0]?.customMap || (!poker && fs.existsSync(path.join(dir,'maps')) && fs.readdirSync(path.join(dir,'maps')).some(f=>f.endsWith('.json'))) || !(w=choose()))return next();
        }else if(!['room:join','room:reconnect','room:leave'].includes(event) || !(w=onRemote(code)))return next();
      }
      if(args.length>1 || typeof event!=='string'||!event.includes(':')||event.length>90)return;
      dispatch(w,event,args,ack);
    });
    register(socket);
    const only=socket.data.resumeOnly||resume;
    const owner=only?onRemote(only):ownsRemote;
    if(owner && socket.rooms.size===1)dispatch(owner,'attach',[]);
  });
  return ()=>({shard:cfg.id,term:cfg.term,remoteRooms:all().reduce((sum,w)=>sum+w.rows.length,0),
    peer:workers.size>0,replicated:workers.size>0 && all().every(fresh),
    workers:all().map(w=>({id:w.id,rooms:w.rows.length,replicated:fresh(w)}))});
}

export function transport(){return new Link()}
