#!/bin/sh
# Render entrypoint for Dockerfile.render.
# 1) Derive the required --base-url from Render's RENDER_EXTERNAL_URL (or RELAYCAST_BASE_URL for custom domains).
# 2) Render mounts persistent disks root-owned but the engine runs as `node`. chown /data only when
#    the mount root is not already owned by node (a recursive walk on every boot grows with uploads),
#    then drop privileges.
set -eu

base_url="${RELAYCAST_BASE_URL:-${RENDER_EXTERNAL_URL:-}}"
if [ -z "$base_url" ]; then
  echo "render-entrypoint: neither RELAYCAST_BASE_URL nor RENDER_EXTERNAL_URL is set" >&2
  exit 64
fi

if [ "$(id -u)" = "0" ]; then
  if [ "$(stat -c %U /data)" != "node" ]; then
    chown -R node:node /data
  fi
  exec setpriv --reuid=node --regid=node --init-groups \
    /opt/relaycast/start.sh --base-url "$base_url" "$@"
fi
exec /opt/relaycast/start.sh --base-url "$base_url" "$@"
