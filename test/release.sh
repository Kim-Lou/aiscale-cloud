#!/usr/bin/env bash
# Integration test with disposable Compose project, local Git remote and no proxy.
set -euo pipefail
cd "$(dirname "$0")/.."
base=$(mktemp -d /tmp/aiscale-test.XXXXXXXX)
export COMPOSE_PROJECT_NAME="aiscale-release-test-$$"
mkdir "$base/docker"
cp docker/compose*.yaml docker/init-runtime-role.sh docker/release.py "$base/docker/"
cd "$base"
printf 'services: {}\n' > docker/compose.sg-nginx.yaml
printf 'POSTGRES_PASSWORD=testowner\nAISCALE_DB_PASSWORD=testapp\nAISCALE_HTTP_PORT=0\n' > docker/.env
sed -i.bak "s|^REPO = .*|REPO = '$OLDPWD'|" docker/release.py
for cmd in update rollback version; do install -m755 docker/release.py "$cmd.sh"; done
dc() { docker compose --env-file docker/.env -f docker/compose.yaml "$@"; }
trap 'dc down -v --remove-orphans' EXIT
dc up -d --no-build --pull never --wait --wait-timeout 120 app
./update.sh
./version.sh
test -s .aiscale-releases/*/before.dump
./rollback.sh
# Force the new source only to fail its health check.
sed -i.bak '/^  app:$/a\
    healthcheck:\
      test: ["CMD", "false"]\
      start_period: 1s\
      interval: 1s\
      retries: 2
' docker/compose.source.yaml
if ./update.sh 2>"$base/failure.log"; then exit 1; fi
grep -q 已恢复原应用 "$base/failure.log"
test ! -e .aiscale-releases/pending.json
test "$(docker inspect --format '{{.State.Health.Status}}' "$(dc ps -q app)")" = healthy
./version.sh
