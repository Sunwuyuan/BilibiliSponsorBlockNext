#!/bin/sh
# CI only. Exercise the standalone Compose file before publishing an auto-update.
set -eu
cd "$(dirname "$0")/../../../../deploy/node"
export NODE_TEST_IMAGE="${1:?pass a locally built server image}"
export BSB_FEDERATION_ORIGIN=https://node.example.org
project="node-check-$(openssl rand -hex 12)"

# Keep the test node offline. Never start Watchtower or share the host socket.
compose() {
  docker compose -p "$project" -f compose.yaml -f - "$@" <<'YAML'
services:
  server:
    image: ${NODE_TEST_IMAGE}
    network_mode: none
    ports: !reset []
    restart: "no"
    healthcheck:
      interval: 2s
YAML
}

trap 'compose down -v' EXIT
start() {
  compose up -d --no-build --no-deps --pull never --wait --wait-timeout 60 --force-recreate server
  compose exec -T server sh -ec '
    test ! -e /usr/src/app/config.json
    test -s /data/databases/sponsorTimes.db
    test -s /data/databases/private.db
    test -s /data/federation-state/journal.sqlite
  '
  compose exec -T server bsb-api -node -healthcheck
}
identity() {
  compose exec -T server sha256sum /data/config.json /data/federation-state/node.pem
}
start
before=$(identity)
start
test "$before" = "$(identity)"
