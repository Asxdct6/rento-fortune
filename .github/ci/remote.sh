#!/usr/bin/env bash
set -euo pipefail
service=$1 roles=$2 sha=$3 bundle=$4
trap 'rm -f -- "$bundle"' EXIT

if [[ "$service" == rento ]]; then
  root=/opt/rento-fortune
  name=rento-fortune
  name_service=rento-fortune
  port=3001
  path=/healthz
  tls_file=/opt/rento-certs/cert.pem
else
  root=/opt/texas-holdem
  name=texas-holdem
  name_service=holdem
  port=3000
  path=/api/health
  tls_file=$root/data/tls/server.crt
fi

# Gateways relay both games to the same authority. Never start a second game here.
if [[ -f "$HOME/hall/runtime/upstream.crt" ]]; then
  test "$(docker inspect -f '{{.State.Running}}' hall-gateway)" = true
  curl -kfSs --max-time 8 "https://127.0.0.1:$port$path" >/dev/null
  echo "Relay healthy, skipping local game deployment"
  exit 0
fi

check_idle_container() {
  local target_name=$1 target_port=$2 target_path=$3
  if [[ "$(docker inspect -f '{{.State.Running}}' "$target_name" 2>/dev/null || true)" == true ]]; then
    local old
    old=$(curl -kfsS --max-time 5 "https://127.0.0.1:$target_port$target_path" 2>/dev/null || curl -fsS --max-time 5 "http://127.0.0.1:$target_port$target_path")
    docker exec -i "$target_name" node -e '
      const h=JSON.parse(require("fs").readFileSync(0,"utf8"));
      if(!h.ok || (process.env.PORT==="3001"?h.rooms:h.players)!==0){
        console.error("Active game or unavailable health status — retry after drain"); process.exit(1);
      }' <<<"$old"
  fi
}

# Isolated Game Workspace mode (primary host with /etc/games/registry & gamectl)
if [[ -d /etc/games/registry ]] && [[ -x /usr/local/sbin/gamectl-privileged ]]; then
  if [[ "$service" == rento ]]; then
    game=rento-fortune
    root=/opt/games/rento-fortune
    name=game-rento-fortune
    port=3001
    path=/healthz
    tls_file=/etc/games/certs/rento-fortune/cert.pem
  else
    game=poker
    root=/opt/games/poker
    name=game-poker
    port=3000
    path=/api/health
    tls_file=/var/lib/games/poker/tls/server.crt
  fi

  mkdir -p "$root"
  exec 9>"/run/gamectl-ci-$game.lock"
  flock -w 90 9
  cd "$root"

  check_idle_container "$name" "$port" "$path"
  tar -xzf "$bundle" -C "$root"
  test "$(cat "$root/server/dist/deploy-revision")" = "$sha"

  if [[ ! -e /opt/game-hall.key ]]; then
    (umask 077; set -C; openssl rand -hex 32 > /opt/game-hall.key)
  fi
  if [[ ",$roles," == *,holdem,* ]]; then
    HALL_SSO_KEY=$(cat /opt/game-hall.key)
    [[ "$HALL_SSO_KEY" =~ ^[a-fA-F0-9]{64}$ ]] || { echo 'Invalid SSO key' >&2; exit 1; }
  else
    HALL_SSO_KEY=''
  fi

  # Sync TLS certs if deploy workflow placed updated ones in /opt/texas-holdem/data/tls
  if [[ "$service" == holdem ]] && [[ -f /opt/texas-holdem/data/tls/server.crt ]]; then
    mkdir -p /var/lib/games/poker/tls
    chown poker:poker /var/lib/games/poker/tls
    chmod 0700 /var/lib/games/poker/tls
    for f in server.key server.crt ca.crt; do
      if [[ -f "/opt/texas-holdem/data/tls/$f" ]]; then
        if [[ ! -f "/var/lib/games/poker/tls/$f" ]] || ! cmp -s "/opt/texas-holdem/data/tls/$f" "/var/lib/games/poker/tls/$f"; then
          cp -f "/opt/texas-holdem/data/tls/$f" "/var/lib/games/poker/tls/$f"
          chown poker:poker "/var/lib/games/poker/tls/$f"
          chmod 0600 "/var/lib/games/poker/tls/$f"
        fi
      fi
    done
  fi

  # Sync root-managed env file cleanly without leaving secrets in /opt/games
  python3 - "$service" "$roles" "$HALL_SSO_KEY" "/etc/games/env/$game.env" <<'PYEOF'
import os, sys

service, roles, sso_key, env_path = sys.argv[1:5]
vals = {}
if os.path.exists(env_path):
    with open(env_path, "r", encoding="utf-8") as f:
        for raw in f:
            line = raw.rstrip("\r\n")
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                vals[k] = v

if service == "rento":
    vals["OPEN_GAMES"] = roles
    legacy_env = "/opt/rento-fortune/deploy/.env"
    if os.path.exists(legacy_env):
        with open(legacy_env, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if "=" in line and not line.startswith("#"):
                    k, v = line.split("=", 1)
                    if k in ("RENTO_ADMIN_USERNAME", "RENTO_ADMIN_PASSWORD"):
                        if (v.startswith("'") and v.endswith("'")) or (v.startswith('"') and v.endswith('"')):
                            v = v[1:-1]
                        vals[k] = v

vals["HALL_SSO_KEY"] = sso_key

fd = os.open(env_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as out:
    for k, v in vals.items():
        out.write(f"{k}={v}\n")
os.chown(env_path, 0, 0)
PYEOF

  chown -R Tso:Tso "$root"
  find "$root" -type d -exec chmod 0755 {} +
  find "$root" -type f -exec chmod 0644 {} +

  check_idle_container "$name" "$port" "$path"
  /usr/local/sbin/gamectl-privileged "$game" deploy

  scheme=http
  if [[ -s "$tls_file" ]]; then scheme=https; fi
  for i in {1..20}; do
    if curl -kfsS --max-time 5 "$scheme://127.0.0.1:$port$path" >/dev/null 2>&1 &&
       docker exec -i "$name" node --input-type=commonjs - "$service" "$roles" "$scheme" "$sha" < "$root/deploy/verify.cjs"; then
      echo "Verified $name $sha via $scheme"
      exit 0
    fi
    sleep 2
  done
  echo "Failed to verify $name at $sha" >&2
  exit 1
fi

# Legacy / secondary node path
mkdir -p "$root"
exec 9>"$root/.deploy.lock"
flock -w 90 9
cd "$root"
if [[ -f deploy/hall.yml ]]; then port=1$port; fi
check_idle() {
  check_idle_container "$name" "$port" "$path"
}
check_idle
tar -xzf "$bundle" -C "$root"
test "$(cat server/dist/deploy-revision)" = "$sha"
compose=(docker compose)
if [[ "$service" == rento ]]; then
  export OPEN_GAMES="$roles"
  if [[ -f deploy/.env ]]; then compose+=(--env-file deploy/.env); fi
else
  mkdir -p data
  if [[ ! -e /opt/game-hall.key ]]; then
    (umask 077; set -C; openssl rand -hex 32 > /opt/game-hall.key)
  fi
fi
if [[ ",$roles," == *,holdem,* ]]; then
  HALL_SSO_KEY=$(cat /opt/game-hall.key)
  [[ "$HALL_SSO_KEY" =~ ^[a-fA-F0-9]{64}$ ]] || { echo 'Invalid SSO key' >&2; exit 1; }
  export HALL_SSO_KEY
else
  export HALL_SSO_KEY=''
fi
compose+=(-f deploy/docker-compose.prod.yml)
if [[ -f deploy/hall.yml ]]; then compose+=(-f deploy/hall.yml); fi
"${compose[@]}" build "$name_service"
check_idle
"${compose[@]}" up -d --no-build --force-recreate "$name_service"
scheme=http
if [[ -s "$tls_file" ]]; then scheme=https; fi
for i in {1..20}; do
  if curl -kfsS --max-time 5 "$scheme://127.0.0.1:$port$path" >/dev/null 2>&1 &&
     docker exec -i "$name" node --input-type=commonjs - "$service" "$roles" "$scheme" "$sha" < deploy/verify.cjs; then
    echo "Verified $name $sha via $scheme"
    exit 0
  fi
  sleep 2
done
echo "Failed to verify $name at $sha" >&2
exit 1
