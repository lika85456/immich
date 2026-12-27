#!/bin/bash
set -Eeuo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
tags=(--tag app=immich --tag stage=production)
source_url=https://github.com/lika85456/immich
case "${1:-}" in
  bucket)
    ds deploy bucket ImmichMedia --copies 2 --log-copies 3 --log-sync 2 "${tags[@]}"
    ;;
  ml)
    [[ -s "$2/index.json" ]]
    ds deploy template ImmichML --image "oci:$(realpath "$2")" \
      --env IMMICH_PORT=8080 --env IMMICH_HOST=0.0.0.0 --env MACHINE_LEARNING_REQUEST_THREADS=3 \
      --env MACHINE_LEARNING_MODEL_INTRA_OP_THREADS=3 --disk MODELS=8GiB,cache,path=/cache \
      --memory 4GiB --cpu 4 --placement "${3:?first placement required}" --placement "${4:?second placement required}" \
      --max-machines 1 --sleep-after '20 minutes' --update immediate "${tags[@]}"
    ;;
  core)
    [[ -s "$2/index.json" ]]
    commit=$(git -C "$root" rev-parse HEAD)
    ds deploy template ImmichCore --image "oci:$(realpath "$2")" \
      --bind IMMICH_MEDIA_BUCKET=bucket:ImmichMedia --bind IMMICH_MACHINE_LEARNING_URL=template:ImmichML \
      --env IMMICH_SERVER_REQUEST_TIMEOUT=600000 --env IMMICH_LOG_LEVEL=log \
      --env IMMICH_REPOSITORY=lika85456/immich --env IMMICH_REPOSITORY_URL="$source_url" \
      --env IMMICH_SOURCE_URL="$source_url/tree/$commit" --env IMMICH_SOURCE_REF=durable-stack \
      --env IMMICH_SOURCE_COMMIT="$commit" --env IMMICH_THIRD_PARTY_SOURCE_URL="$source_url/tree/$commit" \
      --disk STATE=24GiB,path=/state,sync=2,copies=3 --disk MEDIA=64GiB,cache,path=/data \
      --memory 6GiB --cpu 5 --placement "${3:?core placement required}" --max-machines 1 \
      --sleep-after '365 days' --stop-grace '30 seconds' --update immediate "${tags[@]}"
    ;;
  web)
    [[ -d "$2/_app/immutable" && -n "$3" ]]
    printf 'Authorization: Bearer %s\n' "$DS_TOKEN" | curl -fsS --header @- \
      "${DS_URL%/}/v1/machines/ImmichCore%2Fmain/http/api/server/config" | jq -e '.isInitialized == true' >/dev/null
    ds deploy worker ImmichWeb --runtime node@24 --source "$root/fork/ds/worker/index.mjs" \
      --bind IMMICH_CORE=template:ImmichCore --bind IMMICH_MEDIA_BUCKET=bucket:ImmichMedia \
      --static "/_app=$(realpath "$2")/_app" --route "$3" --memory 512MiB --cpu 2 \
      --placement "${4:?web placement required}" "${tags[@]}"
    ;;
  *)
    echo "Usage: $0 bucket | ml ML_OCI FIRST SECOND | core SERVER_OCI PLACEMENT | web WEB_BUILD HOSTNAME PLACEMENT" >&2
    exit 2
    ;;
esac
