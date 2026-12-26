#!/bin/bash
set -Eeuo pipefail
: "${IMMICH_MEDIA_BUCKET:?ImmichMedia binding is required}"

[[ -d /state && -d /data ]]
export IMMICH_MEDIA_LOCATION=/data IMMICH_PORT="${PORT:-8080}"
if [[ ${DS_BINDINGS:-} == *'"IMMICH_MACHINE_LEARNING_URL":"Machines"'* ]]; then
  export IMMICH_MACHINE_LEARNING_URL="${IMMICH_MACHINE_LEARNING_URL%/}/main/"
fi

umask 077
chown node:node /state /data
chmod 700 /state /data
export HOME=/home/node
cd /usr/src/app
setpriv --reuid=node --regid=node --clear-groups --no-new-privs rm -rf /data/.immich-s3-cache
exec setpriv --reuid=node --regid=node --clear-groups --no-new-privs /usr/src/app/server/bin/start.sh
