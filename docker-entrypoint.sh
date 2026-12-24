#!/bin/sh
# Make sure the data folder (a host folder on Unraid, usually owned by root) is writable,
# then run PACT as the unprivileged "node" user.
set -e
mkdir -p /data/uploads
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /data
  # backup folders (RM-13): usually host folders too
  for d in "$BACKUP_DIR" "$BACKUP_COPY_DIR" "$RECORDS_DROP_DIR"; do
    if [ -n "$d" ]; then mkdir -p "$d" && chown node:node "$d" || echo "PACT: can't prepare backup folder $d"; fi
  done
  exec su-exec node "$@"
fi
exec "$@"
