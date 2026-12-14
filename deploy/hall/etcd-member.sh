#!/bin/bash
# Start one member under a service supervisor. TLS credentials must be private.
set -eu
umask 077
: "${MEMBER:?}" "${PEER_URL:?}" "${CLUSTER:?}" "${TOKEN:?}" "${DATA:?}" "${TLS:?}"
case "$PEER_URL" in https://*:2380) ;; *) exit 2;; esac
exec "${ETCD_BIN:-etcd}" --name "$MEMBER" --data-dir "$DATA" \
 --initial-cluster "$CLUSTER" --initial-cluster-token "$TOKEN" \
 --initial-advertise-peer-urls "$PEER_URL" --listen-peer-urls https://0.0.0.0:2380 \
 --peer-client-cert-auth --peer-trusted-ca-file "$TLS/peer-ca.crt" \
 --peer-cert-file "$TLS/peer.crt" --peer-key-file "$TLS/peer.key" \
 --advertise-client-urls https://127.0.0.1:2379 --listen-client-urls https://127.0.0.1:2379 \
 --client-cert-auth --trusted-ca-file "$TLS/client-ca.crt" \
 --cert-file "$TLS/server.crt" --key-file "$TLS/server.key" \
 --max-request-bytes 8388608 --auto-compaction-mode periodic --auto-compaction-retention 5m \
 --heartbeat-interval 300 --election-timeout 3600
