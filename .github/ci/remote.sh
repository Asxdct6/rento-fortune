#!/bin/bash
# Invoked over pinned SSH, once per phase. Secrets stay on the host.
set -euo pipefail
umask 077
action=$1 game=$2 node=$3 revision=$4 run=$5
[[ $node =~ ^N[12]$ && $run =~ ^[0-9]+-[0-9]+$ && $revision =~ ^[a-f0-9]{40}$ ]]
case "$game" in
 rento) port=3001; entry=server/dist/server/src/index.js; mem=384m; health=/healthz ;;
 holdem) port=3000; entry=server/dist/index.js; mem=320m; health=/play/holdem/api/health ;;
 *) exit 2;;
esac
cd "$HOME/hall-ha"
exec 9>".deploy-$game.lock"
flock -w 30 9
name=hall-ha-$game
old=$name-before-$run
next=$name-next-$run
# A misconfigured SSH target or a manual failover must never update the wrong node.
docker exec hall-gateway node -e '
 const fs=require("fs");
 const c=JSON.parse(fs.readFileSync("/gateway/node.json"));
 const l=JSON.parse(fs.readFileSync("/lease/lease.json"));
 if(c.id!==process.argv[1] || c.fixedOwner?.leader!=="N1" || l.id!==c.id ||
    l.term!==c.fixedOwner.term || l.mode!=="pair" || l.leader!=="N1" || l.until<=Date.now())process.exit(1)
' "$node"
healthy(){
 curl --max-time 4 -kfsS "https://127.0.0.1:3001$health" |
 docker exec -i hall-gateway node -e '
  const h=JSON.parse(require("fs").readFileSync(0));
  if(!h.ok||h.cluster?.shard!=="N1"||!h.cluster.peer||!h.cluster.replicated)process.exit(1);
  if(process.argv[1]==="idle" && (process.argv[2]==="rento"?h.rooms!==0:h.players!==0||h.rooms!==1))process.exit(2)
 ' "$1" "$game"
}
# A gateway response alone may have been forwarded from the primary.
# Require a fresh local acknowledgement from this exact worker container.
local_ready(){
  [[ $node == N2 ]] || return 0
  docker exec "$name" node -e '
    const fs=require("fs");
    const read=f=>JSON.parse(fs.readFileSync(f,"utf8"));
    const cfg=read("/store/node.json"), lease=read("/lease/lease.json");
    const mark=read("/store/synced.json");
    if(cfg.id!=="N2" || cfg.peer!=="N1" || cfg.term!==lease.term ||
       mark.term!==lease.term || !Number.isFinite(mark.synced) ||
       mark.synced<Number(process.argv[1]) || Math.abs(Date.now()-mark.synced)>8500 ||
       !fs.statSync("/store/replica.gz").size) process.exit(1)
  ' "${fresh_after:-0}"
}
verify(){
 for i in {1..25};do
  if [[ $(docker inspect -f '{{.State.Running}} {{.Image}}' "$name") == "true $image" ]] &&
     healthy ready 2>/dev/null && local_ready 2>/dev/null;then return 0;fi
  sleep 2
 done
 return 1
}
restore(){
 if docker inspect "$old" >/dev/null 2>&1;then
  if docker inspect "$name" >/dev/null 2>&1;then
   [[ $(docker inspect -f '{{index .Config.Labels "hall.run"}}' "$name") == "$run" ]] || return 1
   docker stop -t 12 "$name" && docker rm "$name" || return 1
  fi
  docker rename "$old" "$name" || return 1
 fi
 if docker inspect "$next" >/dev/null 2>&1; then docker rm "$next" || return 1; fi
 docker update --restart=unless-stopped "$name" && docker start "$name"
}
if [[ $action == activate || $action == verify ]];then
  image=$(docker image inspect -f '{{.Id}}' "hall-$game:ci-$revision-${run%-*}")
  [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
fi
case "$action" in
 check)
  test -r /opt/game-hall.key && test -r "runtime/$game.cfg"
  test "$(docker inspect -f '{{.State.Running}}' "$name")" = true
  healthy idle || { echo "$node $game busy or out of sync"; exit 1; }
  ;;
 drain|resume)
  [[ "$node" == N1 ]]
  docker exec hall-gateway node -e '
   const fs=require("fs"), [cmd,game,run]=process.argv.slice(1), file="/lease/drain-"+game;
   if(cmd==="drain")fs.writeFileSync(file,run,{mode:0o600});
   else if(fs.existsSync(file)&&fs.readFileSync(file,"utf8")===run)fs.unlinkSync(file)
  ' "$action" "$game" "$run"
  ;;
 activate)
  [[ $(docker inspect --type image -f '{{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "hall.game"}}' "$image") == "$revision $game" ]]
  healthy idle
  HALL_SSO_KEY=$(cat /opt/game-hall.key)
  [[ $HALL_SSO_KEY =~ ^[[:xdigit:]]{64}$ ]]
  export HALL_SSO_KEY
  docker create --name "$next" --label "hall.run=$run" --restart=no --read-only --tmpfs /tmp \
    --security-opt no-new-privileges --log-opt max-size=5m --log-opt max-file=3 --memory "$mem" \
    -p "127.0.0.1:2$port:$port" -v "$PWD/tls:/internal:ro" -v "$PWD/runtime:/config:ro" \
    -v "$PWD/$game:/store" -v "$PWD/lease:/lease" -e NODE_ENV=production -e HALL_SSO_KEY \
    -e HOST=0.0.0.0 -e PORT="$port" -e OPEN_GAMES=rento,holdem,duel,jelly -e TLS_DIR=/internal \
    -v "$PWD/public/updates:/desktop:ro" -e HALL_CLIENT_MANIFEST=/desktop/latest.json \
    -e TLS_CERT_FILE=/internal/cert.pem -e TLS_KEY_FILE=/internal/key.pem \
    -e HALL_CONFIG="/config/$game.cfg" --entrypoint node "$image" /app/role.mjs "$game" "$entry"
  trap 'rc=$?; trap - EXIT; if ((rc));then restore || echo "Restore failed for $node";fi;exit "$rc"' EXIT
  healthy idle
  docker stop -t 12 "$name"
  docker update --restart=no "$name"
  docker rename "$name" "$old"
  docker rename "$next" "$name"
  docker update --restart=unless-stopped "$name"
  fresh_after=$(date +%s%3N)
  docker start "$name"
  verify
  ;;
 verify) verify ;;
 rollback)
  if docker inspect "$old" >/dev/null 2>&1;then restore;fi
  ;;
 finish)
  # Retain one stopped predecessor. Never prune unrelated applications.
  if docker inspect "$old" >/dev/null 2>&1;then
    if docker inspect "$name-previous" >/dev/null 2>&1;then
      prior=$(docker inspect -f '{{.Image}}' "$name-previous")
      docker rm "$name-previous"
      for tag in $(docker inspect --type image -f '{{range .RepoTags}}{{println .}}{{end}}' "$prior" 2>/dev/null);do
        if [[ $tag == hall-"$game":ci-* ]];then docker image rm "$tag" 2>/dev/null || true;fi
      done
    fi
    docker rename "$old" "$name-previous"
  fi
  ;;
 *) exit 2;;
esac
