#!/bin/bash
set -euo pipefail
umask 077
: "${NODE1_DEPLOY:?Set SUCHAN_SERVER or NODE1_DEPLOY in repository Actions secrets}"
: "${NODE2_DEPLOY:?Set SUCHAN or NODE2_DEPLOY in repository Actions secrets}"
mkdir -p "$HOME/.ssh"
for i in 1 2; do
 name=NODE${i}_DEPLOY
 cfg=$(printf %s "${!name}" | tr -d '[:space:]' | base64 -d)
 host=$(jq -er .host <<<"$cfg")
 user=$(jq -er .user <<<"$cfg")
 pin=$(jq -er .hostKey <<<"$cfg")
 [[ "$host" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ && "$user" =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ ]]
 [[ "$pin" =~ ^ssh-ed25519[[:space:]][A-Za-z0-9+/]{68}$ ]]
 printf '::add-mask::%s\n' "$host" "$user"
 jq -er .key <<<"$cfg" | tr -d '\r' > "$HOME/.ssh/game$i"
 ssh-keygen -y -f "$HOME/.ssh/game$i" </dev/null >/dev/null
 printf '%s %s\n' "$host" "$pin" > "$HOME/.ssh/game$i.hosts"
 cat >> "$HOME/.ssh/config" <<CONFIG
Host hall$i
    HostName $host
    User $user
    IdentityFile ~/.ssh/game$i
    UserKnownHostsFile ~/.ssh/game$i.hosts
    StrictHostKeyChecking yes
    IdentitiesOnly yes
    BatchMode yes
    ForwardAgent no
    ConnectTimeout 15
    ServerAliveInterval 15
    ServerAliveCountMax 3
CONFIG
done
