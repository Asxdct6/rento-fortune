import https from 'node:https';
import {readFileSync} from 'node:fs';

const read = file => readFileSync(file, 'utf8');
const config = JSON.parse(read('node.json'));
const tls = {key:read('/tls/key.pem'), cert:read('/tls/cert.pem')};
let edge = Boolean(config.upstream);
let ca = config.leaseDir ? null : edge ? read('upstream.crt') : tls.cert;
const peers = new Set();
const leases = config.leaseDir ? (await import(config.etcd?'./quorum.mjs':'./lease.mjs')).leases(config,leader=>{
  for(const socket of peers) socket.destroy();
  pool.destroy();
  edge=leader!==config.id;
  const node=config.nodes.find(n=>n.id===leader);
  config.upstream=node?.host;
  if(config.etcd)config.upstreamPort=node?.port;
  ca=edge?node?.cert:config.backendCert;
}) : null;
const pool = new https.Agent({keepAlive:true,maxFreeSockets:16});
const pokerPath = '/play/holdem';

function route(req, legacy, upgrade) {
  if(leases && !leases.live()) throw Error('Lease expired');
  const path = req.url;
  if (!path.startsWith('/') || path.startsWith('//')) throw Error('Invalid path');
  const prefixed = path.startsWith(pokerPath+'/');
  const poker = legacy || prefixed;
  const stripped = prefixed ? path.slice(pokerPath.length) : path;
  const host = edge ? config.upstream : '127.0.0.1';
  const port = edge ? (config.upstreamPort||3001) : poker ? (config.pokerPort||13000) : (config.rentoPort||13001);
  const headers = {...req.headers};
  for (const h of ['connection','upgrade','proxy-authorization','proxy-connection','forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','keep-alive','te','trailer']) delete headers[h];
  if (!headers.host || (headers.origin && headers.origin !== 'https://'+headers.host)) throw Error('Origin');
  if (upgrade) {
    if (req.method !== 'GET' || !stripped.startsWith('/socket.io/') || req.headers.upgrade?.toLowerCase() !== 'websocket') throw Error('Upgrade');
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
  }
  return {hostname:host,port,ca,agent:upgrade?false:pool,method:req.method,headers,
    path:edge && poker ? pokerPath+stripped : stripped};
}

function handle(req,res,legacy) {
  if(leases?.control && req.url==='/_hall/lease')return leases.control(req,res);
  if(leases && !leases.live())return res.writeHead(503).end();
  let options;
  try { options=route(req,legacy,false); }
  catch { res.writeHead(403).end(); return; }
  const nodes = !edge && !legacy && req.url==='/api/hall/nodes' && req.method==='GET';
  if(nodes) options.path='/api/auth/me';
  const upstream=https.request(options,reply=>{
    if(nodes && reply.statusCode===200){
      reply.resume();
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({version:1,nodes:config.nodes}));
      return;
    }
    res.writeHead(reply.statusCode,reply.headers);
    reply.on('error',()=>res.destroy());
    reply.pipe(res);
  });
  upstream.setTimeout(65000,()=>upstream.destroy(Error('Timeout')));
  upstream.on('error',()=>{
    if(!res.headersSent) res.writeHead(502);
    res.end();
  });
  res.on('close',()=>{if(!res.writableFinished) upstream.destroy()});
  req.pipe(upstream);
}

function upgrade(req,socket,head,legacy) {
  let options;
  try { options=route(req,legacy,true); }
  catch { socket.destroy(); return; }
  peers.add(socket);
  socket.once('close',()=>peers.delete(socket));
  const upstream=https.request(options);
  const timer=setTimeout(()=>upstream.destroy(Error('Timeout')),10000);
  socket.on('error',()=>socket.destroy());
  socket.once('close',()=>upstream.destroy());
  upstream.on('error',()=>socket.destroy());
  upstream.on('response',res=>{res.destroy();socket.destroy()});
  upstream.on('upgrade',(res,peer,rest)=>{
    clearTimeout(timer);
    peer.on('error',()=>peer.destroy());
    socket.once('close',()=>peer.destroy());
    peer.once('close',()=>socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\n');
    for(let i=0;i<res.rawHeaders.length;i+=2) socket.write(res.rawHeaders[i]+': '+res.rawHeaders[i+1]+'\r\n');
    socket.write('\r\n');
    if(rest.length) socket.write(rest);
    if(head.length) peer.write(head);
    peer.pipe(socket).pipe(peer);
  });
  upstream.end();
}

for(const port of [3001,3000]){
  const legacy=port===3000;
  const server=https.createServer(tls,(req,res)=>handle(req,res,legacy));
  server.on('upgrade',(req,socket,head)=>upgrade(req,socket,head,legacy));
  server.listen((config.offset||0)+port,'0.0.0.0');
}
