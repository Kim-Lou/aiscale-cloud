#!/usr/bin/env bash
set -euo pipefail

platform=${1:-}
case "$platform" in
    linux/amd64|linux/arm64) ;;
    *) echo "Usage: $0 linux/amd64|linux/arm64 [model-directory]" >&2; exit 2 ;;
esac
root_dir=$(cd "$(dirname "$0")/.." && pwd)
model_dir=${2:-"$root_dir/../../model"}
if [[ ! -r "$model_dir/best_trash_classifier.pth" ]]; then
    echo "Cannot read $model_dir/best_trash_classifier.pth" >&2
    exit 2
fi

output_dir="$root_dir/dist"
bundle="$output_dir/aiscale-cloud-first-${platform#linux/}.tar.gz"
if [[ -e "$bundle" ]]; then
    echo "Archive already exists: $bundle" >&2
    exit 2
fi
umask 077
mkdir -p "$output_dir"
stage=$(mktemp -d "$output_dir/.first-install.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT

docker buildx build --platform "$platform" --load \
    --build-context "checkpoint=$model_dir" \
    --tag aiscale-cloud:local --file "$root_dir/docker/Dockerfile" "$root_dir"
docker pull --platform "$platform" postgres:16-bookworm

mkdir -p "$stage/bundle/docker" "$stage/bundle/docs"
cp "$root_dir/docker/compose.yaml" "$root_dir/docker/compose.sg-nginx.yaml" "$root_dir/docker/.env.example" \
    "$stage/bundle/docker/"
install -m 0755 "$root_dir/docker/init-runtime-role.sh" "$stage/bundle/docker/init-runtime-role.sh"
cp -R "$root_dir/docker/nginx" "$stage/bundle/docker/"
cp "$root_dir/docs/Docker部署.md" "$stage/bundle/docs/"
docker image save --platform "$platform" aiscale-cloud:local postgres:16-bookworm \
    | gzip > "$stage/bundle/images.tar.gz"
tar -czf "$stage/archive.tar.gz" -C "$stage/bundle" .
mv "$stage/archive.tar.gz" "$bundle"
echo "Created $bundle"
