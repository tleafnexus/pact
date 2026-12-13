#!/bin/sh
# Make sure the data folder (a host folder on Unraid, usually owned by root) is writable,
# then run PACT as the unprivileged "node" user.
set -e
mkdir -p /data/uploads
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /data
  exec su-exec node "$@"
fi
exec "$@"
