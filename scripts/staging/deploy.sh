#!/usr/bin/env bash
# Staging deploy for the Milagros backend (OPS-03). TEMPLATE: nothing here has been run against a real server.
# Installed on the staging VM by hand (docs/staging-deploy.md) and called by the webhook listener with one argument:
# the full or short git SHA of a commit on origin/main. It builds Dockerfile.staging at that commit with BUILD_COMMIT
# and BUILT_AT (BE-07), swaps the running container (same env file, same data volume, same port), checks
# GET /api/v1/health/live reports that commit, and puts the previous container back if it does not.
#
#   deploy.sh <sha>
#
# Every run appends to $LOG. One deploy at a time ($LOCK). Exit 0 = deployed; anything else = not deployed (and, if the
# swap had started, the previous container is running again).
set -euo pipefail

# ---- Placeholders: set these on the VM (see docs/staging-deploy.md). -------------------------------------------------
REPO_DIR="${REPO_DIR:-/opt/milagros/Milagros-Backend}"     # a clone of the repo, fetched with the read-only deploy key
ENV_FILE="${ENV_FILE:-/opt/milagros/staging.env}"          # the API's settings today (never committed)
DATA_VOLUME="${DATA_VOLUME:-milagros-data}"                # docker volume (or host dir) mounted at /var/lib/milagros
CONTAINER="${CONTAINER:-milagros-api}"                     # name of the running API container
PORT_BIND="${PORT_BIND:-127.0.0.1:3401:3401}"              # Caddy proxies to this; keep it on 127.0.0.1
IMAGE="${IMAGE:-milagros-api-staging}"                     # local image name; tags are the commit SHA
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3401/api/v1/health/live}"
HEALTH_TRIES="${HEALTH_TRIES:-30}"                         # x 2 s
LOG="${LOG:-/var/log/milagros-deploy.log}"
LOCK="${LOCK:-/tmp/milagros-deploy.lock}"
# -----------------------------------------------------------------------------------------------------------------------

log() { printf '%s [deploy] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG"; }
fail() { log "FAILED: $*"; exit 1; }

exec 9>"$LOCK"
flock -n 9 || { echo "Another deploy is running; try again shortly." >&2; exit 75; }

SHA_IN="${1:-}"
[[ "$SHA_IN" =~ ^[0-9a-f]{7,40}$ ]] || fail "refused: '$SHA_IN' is not a git SHA (7-40 lowercase hex characters)"
log "requested $SHA_IN"

cd "$REPO_DIR"
git fetch --quiet origin main
SHA="$(git rev-parse --verify --quiet "${SHA_IN}^{commit}")" || fail "refused: $SHA_IN is not a known commit"
git merge-base --is-ancestor "$SHA" origin/main || fail "refused: $SHA is not on origin/main"
SHORT="${SHA:0:7}"

git checkout --quiet --detach "$SHA"
log "building $SHORT"
docker build --quiet -f Dockerfile.staging \
  --build-arg BUILD_COMMIT="$SHORT" --build-arg BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t "$IMAGE:$SHORT" . >>"$LOG" 2>&1 || fail "docker build of $SHORT failed (see $LOG)"

run_new() {
  docker run -d --name "$CONTAINER" --restart unless-stopped --env-file "$ENV_FILE" \
    -v "$DATA_VOLUME:/var/lib/milagros" -p "$PORT_BIND" "$IMAGE:$SHORT" >/dev/null
}
healthy() {
  local body
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    if body="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null)" && grep -q "\"commit\":\"$SHORT\"" <<<"$body"; then return 0; fi
    sleep 2
  done
  return 1
}

HAD_OLD=false
if docker inspect "$CONTAINER" >/dev/null 2>&1; then
  HAD_OLD=true
  docker rm -f "$CONTAINER-previous" >/dev/null 2>&1 || true
  docker stop "$CONTAINER" >/dev/null
  docker rename "$CONTAINER" "$CONTAINER-previous"
  log "stopped the running container (kept as $CONTAINER-previous)"
fi

if run_new && healthy; then
  log "OK: $SHORT is live and /health/live reports it"
  [[ "$HAD_OLD" == true ]] && docker rm "$CONTAINER-previous" >/dev/null && log "removed the previous container"
  exit 0
fi

log "health check did not report $SHORT; rolling back"
docker logs --tail 50 "$CONTAINER" >>"$LOG" 2>&1 || true
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
if [[ "$HAD_OLD" == true ]]; then
  docker rename "$CONTAINER-previous" "$CONTAINER"
  docker start "$CONTAINER" >/dev/null
  log "previous container is running again"
fi
fail "$SHORT not deployed"
