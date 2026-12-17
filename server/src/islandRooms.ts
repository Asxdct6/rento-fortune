import { guardDesktop } from './clientPolicy.js';
import { randomBytes } from 'node:crypto';
import type { Server,Socket } from 'socket.io';
import type { AccountStore } from './accounts.js';
import { socketAuthMiddleware } from './authRoutes.js';
import { Island,seat } from './jelly.js';

export function islands(io:Server,accounts:AccountStore){
  const ns=io.of('/jelly');
  const rooms=new Map<string,Island>(), members=new Map<string,Socket>();
  guardDesktop(ns,code=>rooms.get(code)?.phase==='play');
  ns.use(socketAuthMiddleware(accounts));
  const list=()=>Array.from(rooms,([code,g])=>({code,name:g.seats[0].name,mode:g.mode,count:g.seats.length,phase:g.phase}));
  const update=(code:string,g:Island)=>ns.to(code).emit('board',{...g,code,now:Date.now()});
  ns.on('connection',s=>{
    const {id,displayName}=s.data.account;
    let code='';
    const leave=()=>{
      const g=rooms.get(code);
      if(!g)return;
      members.delete(id);s.leave(code);
      const idx=g.seats.findIndex(p=>p.id===id);
      if(g.phase!=='wait')g.seats[idx]= {...g.seats[idx],id:'ai-'+id,name:'代班果冻',bot:true};
      else g.seats.splice(idx,1);
      if(g.seats.every(p=>p.bot))rooms.delete(code);
      else {
        if(g.seats[0].bot&&g.phase==='wait')g.seats.sort((a,b)=>Number(a.bot)-Number(b.bot));
        update(code,g);
      }
      code='';ns.emit('list',list());
    };
    // A dropped transport keeps the human seat. Its existing turn deadline
    // continues to run. Explicit leave still hands control to a bot.
    s.on('disconnect',()=>{
      if(rooms.get(code)?.phase!=='play'){leave();return}
      members.delete(id);
    });
    s.emit('identity',id);s.emit('list',list());
    if(!members.has(id))for(const [key,g] of rooms){
      if(s.data.blockedMatches?.includes(key)||(s.data.resumeOnly&&s.data.resumeOnly!==key))continue;
      if(g.phase!=='play'||!g.seats.some(p=>p.id===id&&!p.bot))continue;
      code=key;members.set(id,s);s.join(code);update(code,g);break;
    }
    s.on('act',(cmd,data)=>{
      const fail=(msg:string)=>s.emit('notice',msg);
      if(!accounts.authenticate(s.handshake.auth.token))return s.disconnect(true);
      if(cmd==='leave'){leave();s.emit('back');return}
      if(cmd==='create'||cmd==='join'){
        if(code||members.has(id)||[...rooms.values()].some(g=>g.phase==='play'&&g.seats.some(p=>p.id===id)))return fail('此账号已在其他房间');
        let key=String(data);
        if(cmd==='create'){
          do {key=randomBytes(3).toString('hex').toUpperCase()}while(rooms.has(key));
          rooms.set(key,new Island());
        }
        const g=rooms.get(key);
        if(!g||g.seats.length>=6||g.phase!=='wait')return fail('房间已满或已开始');
        code=key;members.set(id,s);s.join(code);g.seats.push(seat(id,displayName));
        update(code,g);ns.emit('list',list());return;
      }
      const g=rooms.get(code);
      if(!g)return;
      if(cmd==='equip'){
        if(!g.equip(id,data?.weapon))return fail('仅备战时可更换武器');
        update(code,g);return;
      }
      if(cmd==='ghost'){
        if(!g.ghost(id,data))return fail('无法支援，请检查回合、余量或目标状态');
        ns.to(code).emit('spirits',{seq:g.seq,seats:g.seats});
        return;
      }
      if(cmd==='play'){
        if(g.seats[g.turn]?.id!==id||!g.play(data))return fail('本回合暂不可操作');
      }else{
        if(g.phase==='play'||g.seats.find(p=>!p.bot)?.id!==id)return;
        if(cmd==='bot'&&g.seats.length<6)g.seats.push(seat('ai'+randomBytes(4).toString('hex'),'果冻仔 '+g.seats.length,true));
        else if(cmd==='remove'&&g.seats.some(p=>p.bot))g.seats.splice(g.seats.findIndex(p=>p.bot),1);
        else if(cmd==='theme')g.theme=(g.theme+1)%3;
        else if(cmd==='prepare'){if(!g.prepare())return}
        else if(cmd==='start'){
          if(g.phase!=='wait')return;
          if(!g.start())return fail('组队模式需要六人，可用 AI 补满');
        }else if(!g.configure(cmd,data))return;
      }
      update(code,g);if(cmd!=='play'||String(g.phase)==='end')ns.emit('list',list());
    });
  });
  setInterval(()=>{
    const now=Date.now();
    for(const [code,g] of rooms){
      if(g.phase==='end'&&!g.seats.some(p=>members.get(p.id)?.rooms.has(code))){
        rooms.delete(code);ns.emit('list',list());continue;
      }
      if(g.phase!=='play'||now<(g.seats[g.turn].bot?g.ready+1300:g.deadline))continue;
      g.play(g.auto(),now);update(code,g);
      if(String(g.phase)==='end')ns.emit('list',list());
    }
  },400).unref();
  return ()=>rooms.size;
}
