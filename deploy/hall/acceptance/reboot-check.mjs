import {reconnectAcrossNodes} from '../gameclient-git/bridge/continuity.mjs';
import {io} from '../gameclient-git/node_modules/socket.io-client/build/esm/index.js';
import {endpoint,certificate,request} from '../gameclient-git/bridge/server.mjs';
import {json,directory,selectNode} from '../gameclient-git/bridge/games.mjs';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const dir=process.argv[2];
const players=[0,1].map(i=>({username:'demo'+i,password:'LocalTestPass777'}));
const servers=[1,2].map(i=>({...endpoint('127.0.0.1',String(42300+i),true,dir+'/cert.pem'),cluster:true}));
const admin=await request(servers[0],certificate(servers[0].cert),'login','halladmin','LabOnlyPwd999');
for(const [i,s] of servers.entries()){
 const {username,password}=players[i];
 const submitted=await request(s,certificate(s.cert),'register',username,password,username);
 assert.equal(submitted.account.status,'pending');
 const denied=await request(servers[1-i],certificate(s.cert),'login',username,password);
 assert.equal(denied.ok,false);
 const approval=await json(servers[1-i],'/api/admin/users/'+submitted.account.id+'/status',{status:'active'},null,admin.token);
 assert.equal(approval.data.ok,true);
}
console.log('pending denied, approved once across routes');
const sockets=[],logout=[];
try{
 for(const [i,s] of servers.entries()){
  const {username,password}=players[i];
  const {token}=await request(s,certificate(s.cert),'login',username,password);
  assert.ok(token,'login');assert.equal((await json(s,'/api/admin/users',null,null,token)).code,403);
  logout.push(()=>json(s,'/api/auth/logout',{},null,token));
  const chosen=await selectNode(s,token);
  console.log('seed',i+1,'selected',chosen.route);
  assert.ok(chosen.route);
  const {games}=await directory(s);
  assert.deepEqual(games.map(g=>g.id),['rento','holdem']);
  assert.ok(games.every(g=>g.online),'health');
  const {data}=await json(servers[1-i],'/api/hall/ticket',{},null,token);
  assert.ok(data.ticket,'SSO');
  const p=games[1].server;
  const {sid}=await json(p,'/api/hall/exchange',{ticket:data.ticket});
  assert.ok(sid,'exchange');
  logout.push(()=>json(p,'/api/auth/logout',{},sid));
  for(const poker of [false,true]){
   const sock=io(s.origin,{forceNew:true,autoConnect:false,reconnection:true,reconnectionDelayMax:1400,ca:certificate(s.cert),path:(poker?p.prefix:'')+'/socket.io',auth:poker?{claim:true}:{token},extraHeaders:poker?{Origin:s.origin,Cookie:sid}:{},transports:['websocket']});
   sockets.push(sock);
   reconnectAcrossNodes(sock,s,[servers[1-i]],()=>{});
   sock.on('room:state',st=>sock.last=st);
   sock.on('maps:list',a=>sock.maps=a);
   await new Promise((resolve,reject)=>sock.once('connect',resolve).once('connect_error',reject).connect());
   console.log(i+1,poker?'holdem':'rento','websocket ok');
  }
 }
 const rooms=[];
 for(const i of [0,1]){
  const a=sockets[i],b=sockets[i+2];
  const create=await a.timeout(5000).emitWithAck('room:create',i?{nickname:'test0'}:{settings:{roomName:'临时联调',visibility:'public',mapId:a.maps[0].id}});
  assert.ok(create.ok,create.error);
  const joined=await b.timeout(5000).emitWithAck('room:join',{roomCode:create.roomCode,...(i?{nickname:'test1'}:{})});
  assert.ok(joined.ok,joined.error);
  assert.equal(joined.roomCode,create.roomCode);
  console.log(i?'holdem':'rento','cross-node joined');
  assert.ok(create.roomCode.startsWith('B'));
  const start=await a.timeout(5000).emitWithAck(i?'game:start':'game:intent',i?{afterHand:0}:{type:'START_GAME'});
  assert.ok(start.ok,start.error);
  if(i){a.auth={resume:create};b.auth={resume:joined}}
  rooms.push([create,joined]);
 }
 await new Promise(r=>setTimeout(r,4000));
 if(process.env.HALL_PAIR==='1'){
   for(const name of ['SECOND','SECOND_R','SECOND_H'])process.kill(+process.env[name],'SIGTERM');
   await new Promise(r=>setTimeout(r,8000));
   for(const endpoint of ['/healthz','/play/holdem/api/health']){
     const stats=(await json(servers[0],endpoint)).data.cluster;
     assert.equal(stats.shard,'N1');
     assert.equal(stats.peer,false);
     assert.equal(stats.remoteRooms,0);
   }
   for(const [i,pair] of rooms.entries()){
     for(const [j,seat] of pair.entries()){
       const sock=sockets[j*2+i];
       assert.equal(sock.io.uri,servers[0].origin);
       const result=await sock.timeout(5000).emitWithAck('room:reconnect',seat);
       assert.equal(result.playerId,seat.playerId);
       if(i)assert.ok(sock.last.handNumber>0);else assert.notEqual(sock.last.phase,'WAITING');
     }
   }
   console.log('Pair: both active rooms and seats recovered on N1 without arbiter');
 }else{
 (await import('node:fs')).writeFileSync(dir+'/restart','1');
 await new Promise(r=>setTimeout(r,10000));
 for(const [i,pair] of rooms.entries()){
   for(const [j,seat] of pair.entries()){
    const sock=sockets[j*2+i];
    assert.ok(sock.connected);
    const result=await sock.timeout(5000).emitWithAck('room:reconnect',seat);
    assert.equal(result.playerId,seat.playerId);
   }
 }
 assert.equal((await json(servers[0],'/play/holdem/api/health')).data.rooms,2);
 console.log('restored MAIN and both active games after graceful restart');
 process.kill(+process.env.FRONT,'SIGTERM');
 console.log('stopped primary gateway');
 const started=Date.now();
 while(Date.now()-started<40000){
  if(sockets.every(s=>s.connected && s.io.uri===servers[1].origin) &&
     (await json(servers[1],'/healthz').catch(()=>null))?.data?.cluster?.shard==='N2')break;
  await new Promise(r=>setTimeout(r,250));
 }
 console.log('reconnection wait ms',Date.now()-started);
 for(const [i,pair] of rooms.entries()){
  for(const [j,seat] of pair.entries()){
   const sock=sockets[j*2+i];
   assert.ok(sock.connected,'client failed to reconnect');
   assert.equal(sock.io.uri,servers[1].origin);
   assert.equal(sock.last.roomCode,seat.roomCode);
   if(i)assert.ok(sock.last.handNumber>0);else assert.notEqual(sock.last.phase,'WAITING');
   const res=await sock.timeout(4000).emitWithAck('room:reconnect',seat);
   assert.ok(res.ok,res.error);
   assert.equal(res.playerId,seat.playerId);
  }
  console.log('N2 promoted, old sessions + seats OK',i);
 }
 }
}finally{
 for(const s of sockets)s.disconnect();
 await Promise.allSettled(logout.map(fn=>fn()));
}
