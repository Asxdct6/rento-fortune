import {createHash} from 'node:crypto';
import {readFileSync,statSync} from 'node:fs';
import type {IncomingHttpHeaders} from 'node:http';
import type {Namespace,Socket} from 'socket.io';

const valid=/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
let cache={file:'',ino:0,time:0,value:''};
// The mirror publishes latest.json by atomic rename. Mount the directory, not the file.
export function requiredClient(env:NodeJS.ProcessEnv=process.env){
  const file=env.HALL_CLIENT_MANIFEST;
  let value=env.HALL_CLIENT_VERSION;
  if(file){
    const stat=statSync(file);
    if(cache.file===file&&stat.ino===cache.ino&&stat.mtimeMs===cache.time)return cache.value;
    value=JSON.parse(readFileSync(file,'utf8')).version;
    if(typeof value!=='string'||!valid.test(value))throw Error('Invalid desktop manifest');
    cache={file,ino:stat.ino,time:stat.mtimeMs,value};
  }
  if(value===undefined&&env.NODE_ENV==='production')throw Error('Missing desktop version policy');
  if(value!==undefined&&!valid.test(value))throw Error('Invalid HALL_CLIENT_VERSION');
  return value;
}

// Compatibility negotiation, never an authorization mechanism. Browser clients
// use the site's own served bundle. Pre-versioned desktop clients send neither header.
export function clientIssue(headers:IncomingHttpHeaders,required:string|undefined){
  const version=headers['x-gameclient-version'];
  if(!required||version===required)return;
  if(version===undefined&&headers['user-agent']?.startsWith('Mozilla/'))return;
  return {ok:false,code:'UPDATE_REQUIRED',requiredVersion:required,error:'客户端版本不匹配，请安装 v'+required+' 后重新登录'};
}
export function checkDesktop(headers:IncomingHttpHeaders){
  if(headers['x-gameclient-version']===undefined&&headers['user-agent']?.startsWith('Mozilla/'))return;
  try{return clientIssue(headers,requiredClient())}
  catch{return {ok:false,code:'VERSION_UNAVAILABLE',error:'暂时无法核对客户端版本，请稍后重试'}}
}

// Only server-sent seat snapshots grant continuity. A room number in a client
// packet is never evidence that the sender was in the match.
type Match = {version:string; seats:Set<string>};
function sessionKey(s:Socket){
  const {auth,headers}=s.handshake;
  const key=auth.token || headers.cookie || auth.matchKey;
  return typeof key==='string' && key ? createHash('sha256').update(key).digest('hex') : '';
}
function live(state:any){
  if(state.code)return state.phase==='play';
  if('handNumber' in state)return state.phase==='playing'||state.phase==='paused';
  return state.phase!=='WAITING' && state.phase!=='GAME_OVER';
}

export function guardDesktop(ns:Namespace, inProgress:(code:string)=>boolean){
  if(process.env.NODE_ENV!=='production'&&!process.env.HALL_CLIENT_MANIFEST&&!process.env.HALL_CLIENT_VERSION)return;
  const matches=new Map<string,Match>();
  const playing=new Map<Socket,string>();
  const waiting=new Set<Socket>();
  const versionOf=(s:Socket)=>s.handshake.headers['x-gameclient-version'] as string|undefined;
  function active(code:string){
    const match=matches.get(code);
    if(match && !inProgress(code)){matches.delete(code);return}
    return match;
  }
  const reject=(s:Socket,issue:NonNullable<ReturnType<typeof checkDesktop>>)=>{
    s.emit('client:version',issue);
    s.disconnect(true);
  };
  let current:string|undefined;
  function refresh(){
    let latest;
    try{latest=requiredClient()}catch{return}
    if(latest===current)return;
    current=latest;
    // Only waiting seats must be cleared before a different build starts.
    for(const peer of ns.sockets.values()){
      if(!waiting.has(peer))continue;
      const issue=clientIssue(peer.handshake.headers,latest);
      if(issue)reject(peer,issue);
    }
  }
  ns.use((s,next)=>{
    refresh();
    const version=versionOf(s),key=sessionKey(s);
    const issue=checkDesktop(s.handshake.headers);
    const requested=s.handshake.auth.resume?.roomCode || s.data.roomCode;
    const blocked:string[]=[];
    let resume='';
    for(const code of matches.keys()){
      const match=active(code);
      if(!match)continue;
      if(version && version!==match.version)blocked.push(code);
      if(key && match.version===version && match.seats.has(key) && (!requested||requested===code))resume=code;
    }
    if(issue&&!resume)return next(Object.assign(Error(issue.error),{data:issue}));
    if(requested&&blocked.includes(requested))return next(Error('原对局仍在使用其他版本，请等待结算'));
    // Auto-resume runs inside the room manager, possibly on a worker.
    s.data.blockedMatches=blocked;
    s.data.resumeOnly=issue?resume:undefined;
    if(resume)playing.set(s,resume);
    s.once('disconnect',()=>{playing.delete(s);waiting.delete(s)});
    s.onAnyOutgoing((name,state)=>{
      if(['room:closed','room:kicked','room:replaced','back'].includes(name)){
        playing.delete(s);waiting.delete(s);return;
      }
      if(name!=='room:state'&&name!=='board')return;
      const code=state.roomCode||state.code;
      playing.set(s,code);
      waiting.delete(s);
      if(!live(state)){
        matches.delete(code);
        if(state.phase==='WAITING'||state.phase==='wait'||(state.phase==='lobby'&&!state.handNumber))waiting.add(s);
        const pending=checkDesktop(s.handshake.headers);
        if(pending)queueMicrotask(()=>s.connected&&s.emit('client:pending',pending));
        return;
      }
      if(!version)return;
      let match=matches.get(code);
      if(!match){match={version,seats:new Set()};matches.set(code,match)}
      if(version===match.version && key)match.seats.add(key);
    });
    s.use(([event,arg,...rest],allow)=>{
      const code=playing.get(s)||'';
      const target=typeof arg?.roomCode==='string'?arg.roomCode.trim().toUpperCase():'';
      const ack=rest.at(-1);
      const deny=(error:string)=>{if(typeof ack==='function')ack({ok:false,error})};
      if(event==='net:ping')return allow();
      if(event==='room:leave'||(event==='act'&&arg==='leave')){
        if(target&&target!==code&&checkDesktop(s.handshake.headers))return deny('仅能离开当前对局');
        const match=active(code);
        if(key)match?.seats.delete(key);
        const pending=checkDesktop(s.handshake.headers);
        if(pending)s.emit('client:pending',pending);
        playing.delete(s);waiting.delete(s);
        return allow();
      }
      const match=active(code);
      if(match && match.version===version){
        if(event==='room:reconnect'&&target===code)return allow();
        if(event==='game:intent'&&arg?.type!=='START_GAME')return allow();
        if(event==='act'&&(arg==='play'||arg==='ghost'))return allow();
        if(['game:start','game:action','game:toggle_pause','game:set_away','game:rebuy','game:reveal_hand',
            'game:preaction','game:end_match','game:stop','room:emote','room:ledger','chat:send'].includes(event))return allow();
      }
      refresh();
      const problem=checkDesktop(s.handshake.headers);
      if(problem){
        if(match && match.version===version)return deny('请先完成当前对局，更新后再开始新游戏');
        if(s.connected)reject(s,problem);
        return;
      }
      // A settled table can be reused by a new host. Let the old players
      // read their results until someone actually starts a different match.
      const starting=event==='game:start'||event==='game:restart'||
        (event==='game:intent'&&arg?.type==='START_GAME')||(event==='act'&&arg==='start');
      if(starting&&code&&!match){
        for(const [peer,room] of playing){
          if(peer===s||room!==code)continue;
          const stale=checkDesktop(peer.handshake.headers);
          if(stale?.code==='UPDATE_REQUIRED')reject(peer,stale);
        }
      }
      if(event==='room:join'||event==='room:reconnect'){
        const other=active(target);
        if(version&&other&&version!==other.version)return deny('该房间正在使用其他版本，请等待结算');
      }
      allow();
    });
    next();
  });
}
