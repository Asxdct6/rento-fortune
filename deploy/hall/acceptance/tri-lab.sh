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
echo "$d"
pids=''
trap 'kill $pids 2>/dev/null || true' EXIT
cluster='N1=https://127.0.0.1:43201,N2=https://127.0.0.1:43202,N3=https://127.0.0.1:43203'
startdb(){
 i=$1
 "${ETCD_BIN:-etcd}" --name "N$i" --data-dir "$d/db$i" --listen-peer-urls https://127.0.0.1:4320$i --listen-client-urls https://127.0.0.1:4310$i --advertise-client-urls https://127.0.0.1:4310$i --initial-advertise-peer-urls https://127.0.0.1:4320$i --initial-cluster "$cluster" --initial-cluster-token "$(basename "$d")" --client-cert-auth --trusted-ca-file "$TLS_CERT_FILE" --cert-file "$TLS_CERT_FILE" --key-file "$TLS_KEY_FILE" \
   --peer-client-cert-auth --peer-trusted-ca-file "$TLS_CERT_FILE" --peer-cert-file "$TLS_CERT_FILE" --peer-key-file "$TLS_KEY_FILE" --log-level warn >"$d/e$i.log" 2>&1 &
 db[$i]=$!;pids="$pids $!"
}
for i in 1 2 3;do startdb $i;done
sleep 3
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
const nodes=[1,2,3].map(i=>({host:'127.0.0.1',port:42300+i,origin:'https://127.0.0.1:'+(42300+i),id:'N'+i,cert}))
const save=(f,o)=>fs.writeFileSync(d+'/'+f,JSON.stringify(o));
for(const i of [1,2,3]){
 const root='n'+i;
 fs.mkdirSync(d+'/'+root,{recursive:true});
 const cfg={localLab:true,etcdTLS:{ca:d+'/cert.pem',cert:d+'/cert.pem',key:d+'/key.pem'},etcd:'https://127.0.0.1:4310'+i,id:'N'+i,nodes,leaseDir:d+'/'+root,backendCert:cert,offset:39299+i, pokerPort:42300+i*10,rentoPort:42301+i*10};
 save(root+'/node.json',cfg)
 for(const game of ['rento','holdem']){
   fs.mkdirSync(d+'/'+root+'/'+game,{recursive:true});
   save(root+'/'+game+'.cfg',{...cfg,prefix:'ABC'[i-1],secret:'f'.repeat(64),data:d+'/'+root+'/'+game});
 }
 const gateway=fs.readFileSync('rento/deploy/hall/gateway.mjs','utf8').replaceAll('/tls/','../').replace('[3001,3000]','[3001]').replace("'0.0.0.0'","'127.0.0.1'");
 fs.writeFileSync(d+'/'+root+'/gateway.mjs',gateway);
 fs.copyFileSync('rento/deploy/hall/quorum.mjs',d+'/'+root+'/quorum.mjs')
}
for(const game of ['rento','holdem']){
 const initial=d+'/n1/'+game+'/term-1';
 save('n1/'+game+'/term-1/farm-state.json',{game,version:1,rows:[]});
 fs.renameSync(initial,d+'/seed-'+game);
}
JS
root="$PWD/rento/deploy/hall"

node "$root/seed-quorum.mjs" "$d/n1/node.json" "$d/seed-rento" "$d/seed-holdem"
if node "$root/seed-quorum.mjs" "$d/n1/node.json" "$d/seed-rento" "$d/seed-holdem" >"$d/repeat.log" 2>&1;then exit 1;fi
grep -q 'Already initialized' "$d/repeat.log"
startnode(){
 i=$1
 (cd "$d/n$i" && exec node gateway.mjs) >"$d/n$i.log" 2>&1 &
 gw[$i]=$!;pids="$pids $!"
 (cd rento && HALL_CONFIG="$d/n$i/rento.cfg" PORT=423${i}1 RENTO_PUBLIC_PORT=3001 exec node "$root/role.mjs" rento server/dist/server/src/index.js) >"$d/r$i.log" 2>&1 &
 rp[$i]=$!;pids="$pids $!"
 (cd holdem && HALL_CONFIG="$d/n$i/holdem.cfg" PORT=423${i}0 exec node "$root/role.mjs" holdem server/dist/index.js) >"$d/h$i.log" 2>&1 &
 hp[$i]=$!;pids="$pids $!"
}
stopnode(){
 kill "${gw[$1]}" "${db[$1]}" "${rp[$1]}" "${hp[$1]}"
}
health(){
 curl --max-time 3 --noproxy '*' --cacert "$TLS_CERT_FILE" -fsS "https://127.0.0.1:4230$1$2"
}
startnode 1
sleep 3
startnode 2
startnode 3
sleep 8
health 1 /healthz
health 2 /play/holdem/api/health
node tri-check.mjs "$d" &
check=$!
for i in {1..200};do test ! -f "$d/stop" || break; sleep .2;done
test -f "$d/stop" || { wait "$check"; exit 1; }
stopnode 1
wait "$check"
startdb 1
startnode 1
sleep 9
primary=$(health 1 /healthz|node -pe 'JSON.parse(require("fs").readFileSync(0)).cluster.shard.slice(1)')
other=$((5-primary))
echo "new leader $primary"
health 1 /healthz
stopnode "$other"
sleep 5
health 1 /healthz
health "$primary" /play/holdem/api/health
stopnode "$primary"
sleep 6
code=$(curl --max-time 4 --cacert "$TLS_CERT_FILE" -sS -o /dev/null -w '%{http_code}' https://127.0.0.1:42301/healthz)
test "$code" = 503
echo "minority fenced $code"
startdb "$other"
startnode "$other"
sleep 15
for endpoint in /healthz /play/holdem/api/health;do
 health 1 "$endpoint"|node -e 'const h=JSON.parse(require("fs").readFileSync(0));console.log(h.cluster);if(!h.cluster.replicated||h.cluster.term<3||!h.rooms)process.exit(1)'
done
echo "quorum restored"
