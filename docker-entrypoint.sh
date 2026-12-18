#!/bin/sh
set -eu

DATA_DIR="${RAID_DATA_DIR:-/data}"

if [ "$(id -u)" = "0" ]; then
  export HOME="/home/node"
  export XDG_CONFIG_HOME="/home/node/.config"
  export XDG_CACHE_HOME="/home/node/.cache"
  mkdir -p "$DATA_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
  chown -R node:node "$DATA_DIR" /home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
