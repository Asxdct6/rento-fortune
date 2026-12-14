#!/bin/bash
set -eu
umask 077
d=$(mktemp -d "$PWD/private/failover-XXXXXX")
export LAB="$d" HOST=127.0.0.1 HALL_SSO_KEY="$(openssl rand -hex 32)"
export TLS_CERT_FILE="$d/cert.pem" TLS_KEY_FILE="$d/key.pem" TLS_DIR="$d/poker/tls"
mkdir -p "$TLS_DIR" "$d/n1" "$d/n2"
openssl req -x509 -newkey rsa:3072 -nodes -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1 -days 1 -keyout "$TLS_KEY_FILE" -out "$TLS_CERT_FILE" 2>/dev/null
cp "$TLS_CERT_FILE" "$TLS_DIR/server.crt"
cp "$TLS_KEY_FILE" "$TLS_DIR/server.key"
openssl genpkey -algorithm ED25519 -out "$d/sign.key"
openssl pkey -in "$d/sign.key" -pubout -out "$d/public.pem"
node --input-type=module <<'JS'
import fs from 'node:fs';
import {AuthService,AuthStore} from './holdem/server/dist/auth/AuthService.js';
import {AccountStore} from './rento/server/dist/server/src/accounts.js';
const d=process.env.LAB;
const admin=new AccountStore(d+'/n1/rento/term-1')
admin.ensureAdmin('halladmin','LabOnlyPwd999')
const store=new AuthStore(d+'/n1/holdem/term-1'),auth=new AuthService(store);
await auth.register(auth.bootstrap().code,'PokerAdmin','LabOnlyPwd777')
await store.idle()
const cert=fs.readFileSync(d+'/cert.pem','utf8');
const nodes=[1,2].map(i=>({host:'127.0.0.1',port:42300+i,origin:'https://127.0.0.1:'+(42300+i),id:'N'+i,cert}))
const save=(f,o)=>fs.writeFileSync(d+'/'+f,JSON.stringify(o));
save('arbiter.json',{nodes,ttl:6000,period:700})
save('state.json',{leader:'N1',term:1,seen:0})
for(const i of [1,2]){
 const root='n'+i;
 const cfg={id:'N'+i,nodes,leaseDir:d+'/'+root,publicKey:fs.readFileSync(d+'/public.pem','utf8'),backendCert:cert,upstreamPort:42303-i,offset:39299+i, pokerPort:42300+i*10,rentoPort:42301+i*10};
 if(process.env.HALL_PAIR==='1')cfg.fixedOwner={leader:'N1',term:1};
 save(root+'/node.json',cfg)
 for(const game of ['rento','holdem']){
   fs.mkdirSync(d+'/'+root+'/'+game,{recursive:true});
   save(root+'/'+game+'.cfg',{...cfg,prefix:i===1?'A':'B',secret:'f'.repeat(64),data:d+'/'+root+'/'+game});
 }
 const gateway=fs.readFileSync('rento/deploy/hall/gateway.mjs','utf8').replaceAll('/tls/','../').replace('[3001,3000]','[3001]').replace("'0.0.0.0'","'127.0.0.1'");
 fs.writeFileSync(d+'/'+root+'/gateway.mjs',gateway);
 fs.copyFileSync('rento/deploy/hall/lease.mjs',d+'/'+root+'/lease.mjs')
}
JS
root="$PWD/rento/deploy/hall"
pids=''
trap 'kill $pids 2>/dev/null || true' EXIT
for i in 1 2;do
 (cd "$d/n$i" && exec node gateway.mjs) >"$d/n$i.log" 2>&1 &
 pid=$!;pids="$pids $pid"
 if [ "$i" = 1 ]; then export FRONT=$pid;else export SECOND=$pid; fi
 (cd rento && HALL_CONFIG="$d/n$i/rento.cfg" PORT=423${i}1 RENTO_PUBLIC_PORT=3001 exec node "$root/role.mjs" rento server/dist/server/src/index.js) >"$d/r$i.log" 2>&1 &
 pids="$pids $!"
 if [ "$i" = 1 ];then export RP=$!;else export SECOND_R=$!;fi
 (cd holdem && HALL_CONFIG="$d/n$i/holdem.cfg" PORT=423${i}0 exec node "$root/role.mjs" holdem server/dist/index.js) >"$d/h$i.log" 2>&1 &
 pids="$pids $!"
 if [ "$i" = 1 ];then export HP=$!;else export SECOND_H=$!;fi
done
if [ "${HALL_PAIR:-}" = 1 ];then
 sleep 8
 for i in 1 2; do
  test "$(curl --noproxy '*' --cacert "$TLS_CERT_FILE" -s -o /dev/null -w '%{http_code}' -X POST "https://127.0.0.1:4230$i/_hall/lease")" = 404
 done
 node reboot-check.mjs "$d"
 (cd rento && HALL_CONFIG="$d/n2/rento.cfg" PORT=42321 RENTO_PUBLIC_PORT=3001 exec node "$root/role.mjs" rento server/dist/server/src/index.js) >"$d/r2-rejoin.log" 2>&1 &
 pids="$pids $!"
 (cd holdem && HALL_CONFIG="$d/n2/holdem.cfg" PORT=42320 exec node "$root/role.mjs" holdem server/dist/index.js) >"$d/h2-rejoin.log" 2>&1 &
 pids="$pids $!"
 (cd "$d/n2" && exec node gateway.mjs) >"$d/second.log" 2>&1 &
 pids="$pids $!"
 sleep 6
 for i in 1 2;do
  for endpoint in /healthz /play/holdem/api/health;do
   curl --noproxy '*' --cacert "$TLS_CERT_FILE" -fsS "https://127.0.0.1:4230$i$endpoint"|node -e 'const h=JSON.parse(require("fs").readFileSync(0));console.log(h.cluster);if(!h.cluster.replicated||h.cluster.shard!=="N1")process.exit(1)'
  done
 done
 exit 0
fi
sleep 1
(cd "$d" && exec node "$root/arbiter.mjs") >"$d/arb.log" 2>&1 &
pids="$pids $!"
sleep 5
node reboot-check.mjs "$d" &
check=$!
for i in {1..100};do test ! -f "$d/restart" || break; sleep .2;done
test -f "$d/restart"
kill -TERM "$RP" "$HP"
wait "$RP" "$HP"
sleep 1
(cd rento && HALL_CONFIG="$d/n1/rento.cfg" PORT=42311 RENTO_PUBLIC_PORT=3001 exec node "$root/role.mjs" rento server/dist/server/src/index.js) >"$d/r-reboot.log" 2>&1 &
pids="$pids $!"
(cd holdem && HALL_CONFIG="$d/n1/holdem.cfg" PORT=42310 exec node "$root/role.mjs" holdem server/dist/index.js) >"$d/h-reboot.log" 2>&1 &
pids="$pids $!"
wait "$check"
(cd "$d/n1" && exec node gateway.mjs) >"$d/rejoined.log" 2>&1 &
pids="$pids $!"
sleep 7
for i in 1 2;do
 for p in /healthz /play/holdem/api/health;do
  curl --noproxy '*' --cacert "$TLS_CERT_FILE" -fsS "https://127.0.0.1:4230$i$p" |node -e 'const h=JSON.parse(require("fs").readFileSync(0));console.log(h.cluster); if(!h.cluster.replicated||h.cluster.shard!=="N2")process.exit(1)'
 done
done
