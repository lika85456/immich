#!/bin/bash
set -Eeuo pipefail

if [[ $# != 4 && $# != 5 ]]; then
  echo "Usage: $0 base-oci-dir output-oci-dir server/dist web/build [packages/cli/dist]" >&2
  exit 2
fi

base=$(realpath -m "$1")
out=$(realpath -m "$2")
server=$(realpath "$3")
web=$(realpath "$4")
[[ "$base" != "$out" && -f "$server/main.js" && -f "$web/index.html" && -f "$web/.csp.json" ]]
digest=beddd332b338ed8258c10b2131f757ce6207f4f29ff5989510e3be1e5cea45ee
if [[ ! -f "$base/blobs/sha256/$digest" ]]; then
  skopeo copy "docker://ghcr.io/immich-app/immich-server@sha256:$digest" "oci:$base:original"
fi

blobs="$out/blobs/sha256"
mkdir -p "$blobs"
tmp=$(mktemp -d "$out/.build.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cp "$base/oci-layout" "$out/"
cp "$base/blobs/sha256/$digest" "$tmp/manifest"
echo "$digest  $tmp/manifest" | sha256sum --check
jq -r '.layers[].digest | split(":")[1]' "$tmp/manifest" | while read -r hash; do
  if [[ ! -e "$blobs/$hash" ]]; then
    ln "$base/blobs/sha256/$hash" "$blobs/$hash" || cp "$base/blobs/sha256/$hash" "$blobs/$hash"
  fi
done
config=$(jq -r '.config.digest | split(":")[1]' "$tmp/manifest")
jq '.config.Entrypoint=["/bin/tini","-s","-g","--","/bin/bash","/usr/local/bin/immich-ds"] | .config.Cmd=[]' \
  "$base/blobs/sha256/$config" > "$tmp/config"

add_layer() {
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode='u+rwX,go+rX,go-w' \
    -C "$tmp/root" -cf "$tmp/layer.tar" .
  local diff hash size
  diff=$(sha256sum "$tmp/layer.tar" | cut -d' ' -f1)
  gzip -n -1 -c "$tmp/layer.tar" > "$tmp/layer.gz"
  hash=$(sha256sum "$tmp/layer.gz" | cut -d' ' -f1)
  size=$(stat -c%s "$tmp/layer.gz")
  mv "$tmp/layer.gz" "$blobs/$hash"
  jq --arg diff "sha256:$diff" '.rootfs.diff_ids += [$diff] | .history += [{"created_by":"immich-ds"}]' \
    "$tmp/config" > "$tmp/config.new"
  mv "$tmp/config.new" "$tmp/config"
  jq --arg hash "sha256:$hash" --argjson size "$size" \
    '.layers += [{mediaType:"application/vnd.oci.image.layer.v1.tar+gzip",digest:$hash,size:$size}]' \
    "$tmp/manifest" > "$tmp/manifest.new"
  mv "$tmp/manifest.new" "$tmp/manifest"
  rm -rf "$tmp/root"
}

mkdir -p "$tmp/root/usr/local/bin" "$tmp/root/usr/src/app/server/dist"
cp "$(dirname "$0")/start.sh" "$tmp/root/usr/local/bin/immich-ds"
cp -a "$server/." "$tmp/root/usr/src/app/server/dist/"
touch "$tmp/root/usr/src/app/server/dist/.wh..wh..opq"
if [[ $# == 5 ]]; then
  [[ -f "$5/index.js" ]]
  mkdir -p "$tmp/root/usr/src/app/cli/dist"
  cp -a "$5/." "$tmp/root/usr/src/app/cli/dist/"
  touch "$tmp/root/usr/src/app/cli/dist/.wh..wh..opq"
fi
add_layer
mkdir -p "$tmp/root/build/www"
cp -a "$web/." "$tmp/root/build/www/"
touch "$tmp/root/build/www/.wh..wh..opq"
add_layer

config=$(sha256sum "$tmp/config" | cut -d' ' -f1)
mv "$tmp/config" "$blobs/$config"
jq --arg hash "sha256:$config" --argjson size "$(stat -c%s "$blobs/$config")" \
  '.config.digest=$hash | .config.size=$size' "$tmp/manifest" > "$tmp/final"
manifest=$(sha256sum "$tmp/final" | cut -d' ' -f1)
mv "$tmp/final" "$blobs/$manifest"
jq -n --arg hash "sha256:$manifest" --argjson size "$(stat -c%s "$blobs/$manifest")" \
  '{schemaVersion:2,mediaType:"application/vnd.oci.image.index.v1+json",
    manifests:[{mediaType:"application/vnd.oci.image.manifest.v1+json",digest:$hash,size:$size,
    annotations:{"org.opencontainers.image.ref.name":"immich-ds"}}]}' > "$tmp/index.json"
mv "$tmp/index.json" "$out/index.json"
