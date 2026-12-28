#!/usr/bin/env bash
# Staging deploy for the Milagros backend (OPS-03). Installed on the staging VM by hand (docs/staging-deploy.md) and
# called by the webhook listener with one argument: the full or short git SHA of a commit on origin/main.
#
#   deploy.sh <sha>
#
# It follows the layout the staging server already uses (recorded 12 Nov 2026, docs/staging-deploy.md §1):
#   - the API is ONE plain `docker run` container named milagros-staging-<commit>, on a stock Node image, running the
#     source with tsx from a release folder $BASE/main-<commit>-<time> mounted at /app;
#   - the data, uploads and secrets are host folders mounted into it; the settings are its environment;
#   - eBPCO's Caddy container reaches it on the $NETWORK network by the alias $ALIAS, and 127.0.0.1:3401 is published.
#
# What it does:
#   1. checks the SHA is on origin/main, and unpacks that commit into a new release folder (git archive);
#   2. copies start.mjs from the live release if the commit has none, and runs `npm ci` in a throwaway container of the
#      SAME image the live container uses;
#   3. stops the live container (kept, not removed: it is the rollback), and backs up the data and uploads to
#      $BACKUP_DIR (the last $BACKUP_KEEP kept: Linode backups are off, so these are the only backups);
#   4. starts milagros-staging-<commit> with the live container's image, environment and mounts (only /app changes),
#      where the optional $SETTINGS_FILE adds or replaces settings (22 Dec 2026: how a new secret such as BREVO_API_KEY
#      reaches the container without being typed on a command line; values are never logged),
#      the same network alias and port, and BUILD_COMMIT/BUILT_AT (BE-07);
#   5. waits for GET /api/v1/health/live to report that commit; if it does not, removes the new container and starts
#      the previous one again. The CODE goes back, the data does not: if the failed build had already written to it, the
#      copy from before is the backup of step 3, whose path is in the log.
#
# It refuses a commit older than the live one (roll back by hand, docs/staging-deploy.md) and refuses to start when the
# shared disk has less than $MIN_FREE_KB free.
#
# The VM is SHARED (LGUIDS-SHARED-LINODE): this script touches only Milagros containers (name prefix $NAME_PREFIX),
# Milagros folders under $BASE, and its log. It never restarts Caddy, Docker or any other service, never pulls or
# prunes images, and never removes a finished release folder or another container (only its own half-made .partial one).
#
# Every run appends to $LOG. One deploy at a time ($LOCK). Exit 0 = deployed (or already live); anything else = not
# deployed, and if the swap had started, the previous container is running again.
set -euo pipefail

# ---- Settings (defaults match the server as recorded on 12 Nov 2026) --------------------------------------------------
BASE="${BASE:-/srv/milagros-support-staging}"              # release folders live here
REPO_DIR="${REPO_DIR:-/opt/milagros/Milagros-Backend}"     # a clone of the repo, fetched with the read-only deploy key
NAME_PREFIX="${NAME_PREFIX:-milagros-staging-}"            # the live container is <prefix><commit>
NETWORK="${NETWORK:-milagros-support-staging}"             # the network eBPCO's Caddy shares with the API
ALIAS="${ALIAS:-milagros-food-20261102-r1}"                # Caddy's reverse_proxy target name; never change it here
PORT_BIND="${PORT_BIND:-127.0.0.1:3401:3401}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3401/api/v1/health/live}"
HEALTH_TRIES="${HEALTH_TRIES:-60}"                         # x 2 s (tsx compiles on start)
BACKUP_DIR="${BACKUP_DIR:-$BASE/backups}"
BACKUP_KEEP="${BACKUP_KEEP:-5}"
MIN_FREE_KB="${MIN_FREE_KB:-3145728}"                      # 3 GB; a release is about 250 MB, and the disk is shared
LOG="${LOG:-/var/log/milagros-deploy.log}"
LOCK="${LOCK:-/run/lock/milagros-deploy.lock}"
SETTINGS_FILE="${SETTINGS_FILE:-/opt/milagros/staging-settings.env}" # optional, mode 600: NAME=value lines (set-setting.sh)
RUNTIME_IMAGE="${RUNTIME_IMAGE:-}"                          # optional: a local image to run on instead of the live container's
DOCKER="${DOCKER:-docker}"                                  # overridable for the script's own test (deploy.test.sh)
# -----------------------------------------------------------------------------------------------------------------------

# A log line that cannot be written (the caller hung up, the disk is full) must never stop the script: it could be mid-swap.
log() { printf '%s [deploy] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -p -a "$LOG" || true; }
fail() { log "FAILED: $*"; exit 1; }
DETACH=() # set during the swap (setsid, timeout), so a Ctrl-C or a dropped terminal does not reach the docker command
d() { "${DETACH[@]}" "$DOCKER" "$@"; }

exec 9>"$LOCK"
flock -n 9 || { echo "Another deploy is running; try again shortly." >&2; exit 75; }

SHA_IN="${1:-}"
[[ "$SHA_IN" =~ ^[0-9a-f]{7,40}$ ]] || fail "refused: '$SHA_IN' is not a git SHA (7-40 lowercase hex characters)"
log "requested $SHA_IN"

git -C "$REPO_DIR" fetch --quiet origin main
SHA="$(git -C "$REPO_DIR" rev-parse --verify --quiet "${SHA_IN}^{commit}")" || fail "refused: $SHA_IN is not a known commit"
git -C "$REPO_DIR" merge-base --is-ancestor "$SHA" origin/main || fail "refused: $SHA is not on origin/main"
SHORT="${SHA:0:7}"
NEW="$NAME_PREFIX$SHORT"

# ---- The live container: exactly one running Milagros container, or we cannot tell what to replace. ----------------
mapfile -t LIVE < <(d ps --format '{{.Names}}' | grep -E "^${NAME_PREFIX}[0-9a-f]{7,40}\$" || true)
[[ ${#LIVE[@]} -eq 1 ]] || fail "refused: expected one running ${NAME_PREFIX}* container, found ${#LIVE[@]} (${LIVE[*]:-none})"
OLD="${LIVE[0]}"
if [[ "$OLD" == "$NEW" ]]; then log "$SHORT is already live ($OLD); nothing to do"; exit 0; fi
OLD_SHA="$(git -C "$REPO_DIR" rev-parse --verify --quiet "${OLD#"$NAME_PREFIX"}^{commit}" || true)"
if [[ -n "$OLD_SHA" ]] && git -C "$REPO_DIR" merge-base --is-ancestor "$SHA" "$OLD_SHA"; then
  fail "refused: $SHORT is older than the live commit; roll back by hand (docs/staging-deploy.md)"
fi
if d inspect "$NEW" >/dev/null 2>&1; then
  # A stopped container from an earlier deploy of the same commit (it was rolled back, or later replaced).
  [[ "$(d inspect -f '{{.State.Running}}' "$NEW")" == false ]] || fail "refused: $NEW exists and is running"
  d rm "$NEW" >/dev/null && log "removed the stopped container $NEW from an earlier deploy of $SHORT"
fi

IMAGE="$(d inspect -f '{{.Image}}' "$OLD")"
if [[ -n "$RUNTIME_IMAGE" ]]; then # later deploys take it over from the live container
  d image inspect "$RUNTIME_IMAGE" >/dev/null 2>&1 || fail "refused: no image $RUNTIME_IMAGE on this server"
  log "image $RUNTIME_IMAGE instead of $IMAGE"
  IMAGE="$RUNTIME_IMAGE"
fi
mapfile -t CMD < <(d inspect -f '{{range .Config.Cmd}}{{println .}}{{end}}' "$OLD" | sed '/^$/d')
[[ ${#CMD[@]} -gt 0 ]] || fail "could not read the command of $OLD"

# Mounts: every one of the live container's, except /app (the release). Bind sources only; refuse anything odd.
OLD_APP=""; MOUNTS=(); DATA_SRCS=()
while IFS='|' read -r type src dst rw; do
  [[ -n "$dst" ]] || continue
  [[ "$type" == bind ]] || fail "refused: $OLD has a $type mount at $dst; this script only reproduces bind mounts"
  [[ "$src" != *:* && "$dst" != *:* ]] || fail "refused: mount path with ':' ($src -> $dst)"
  if [[ "$dst" == /app ]]; then OLD_APP="$src"; continue; fi
  if [[ "$rw" == true ]]; then MOUNTS+=(-v "$src:$dst"); else MOUNTS+=(-v "$src:$dst:ro"); fi
  [[ "$dst" == /var/lib/milagros/* ]] && DATA_SRCS+=("$src")
done < <(d inspect -f '{{range .Mounts}}{{.Type}}|{{.Source}}|{{.Destination}}|{{.RW}}{{println}}{{end}}' "$OLD")
[[ -n "$OLD_APP" ]] || fail "refused: $OLD has no /app mount, so it is not the layout this script knows"
[[ ${#DATA_SRCS[@]} -gt 0 ]] || fail "refused: $OLD mounts nothing under /var/lib/milagros, so there is nothing to back up"

# Environment: the live container's, minus what the image or this deploy sets. Written mode 600, removed on exit.
umask 077
ENV_TMP="$(mktemp "${TMPDIR:-/run}/milagros-deploy-env.XXXXXX")"
SWAPPING=0; REL=""
on_exit() { # putting the old container back comes first; tidying up after it
  if [[ "$SWAPPING" == 1 ]]; then # an unexpected error between stopping the old container and the verdict
    log "unexpected error during the swap; putting $OLD back"
    restore_old || true
  fi
  rm -f "$ENV_TMP" "$ENV_TMP.next" || true
  [[ -z "$REL" ]] || rm -rf -- "$REL.partial" || true
}
trap on_exit EXIT
d inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$OLD" | sed '/^$/d' \
  | grep -v -E '^(PATH|NODE_VERSION|YARN_VERSION|BUILD_COMMIT|BUILT_AT)=' >"$ENV_TMP" || true
if grep -q -v -E '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_TMP"; then fail "refused: a setting of $OLD spans lines; copy it by hand"; fi
[[ -s "$ENV_TMP" ]] || fail "refused: $OLD has no settings to copy"
if [[ -f "$SETTINGS_FILE" ]]; then
  if grep -q -v -E '^([A-Za-z_][A-Za-z0-9_]*=.*|#.*|)$' "$SETTINGS_FILE"; then fail "refused: $SETTINGS_FILE has a line that is not NAME=value"; fi
  applied=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    name="${line%%=*}"
    { grep -v -E "^${name}=" "$ENV_TMP" || true; printf '%s\n' "$line"; } >"$ENV_TMP.next"
    mv "$ENV_TMP.next" "$ENV_TMP"
    applied+=("$name")
  done <"$SETTINGS_FILE"
  log "settings from $SETTINGS_FILE: ${applied[*]:-none} (names only)"
fi
umask 022

# ---- The release folder ------------------------------------------------------------------------------------------
FREE_KB="$(df -Pk "$BASE" | awk 'NR==2{print $4}')"
(( FREE_KB >= MIN_FREE_KB )) || fail "refused: only $((FREE_KB / 1024)) MB free on the shared disk; remove old Milagros releases by name first"
REL="$BASE/main-$SHORT-$(date -u +%Y%m%d-%H%M%S)"
mkdir "$REL.partial"
git -C "$REPO_DIR" archive "$SHA" | tar -x -C "$REL.partial"
if [[ ! -f "$REL.partial/start.mjs" ]]; then
  [[ -f "$OLD_APP/start.mjs" ]] || fail "$SHORT has no start.mjs and neither does the live release ($OLD_APP)"
  cp "$OLD_APP/start.mjs" "$REL.partial/start.mjs"
  log "copied start.mjs from the live release $OLD_APP"
fi
log "installing $SHORT into $REL"
# Limits for a 2 GB, one-CPU machine shared with other projects (25 Dec 2026): the install gives way to them, and one that
# needs too much fails alone, before the live container is touched.
d run --rm -v "$REL.partial:/app" -w /app --cpu-shares 256 --memory 768m --memory-swap 1536m \
  "$IMAGE" npm ci --omit=dev --ignore-scripts --no-audit --no-fund >>"$LOG" 2>&1 \
  || fail "npm ci for $SHORT failed (see $LOG); the live container was not touched"
mv "$REL.partial" "$REL"

# ---- Swap ----------------------------------------------------------------------------------------------------------
healthy() { # $1 = commit to expect, or "" for any healthy answer
  local body
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    if body="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null)" && grep -q '"status":"ok"' <<<"$body" \
      && { [[ -z "$1" ]] || grep -q "\"commit\":\"$1\"" <<<"$body"; }; then return 0; fi
    sleep 2
  done
  return 1
}
restore_old() { # 0 = the old container runs and answers again; SWAPPING stays 1 until there is nothing more to try
  local _
  for _ in 1 2 3 4 5; do
    d rm -f "$NEW" >/dev/null 2>&1 || true
    d stop "$OLD" >/dev/null 2>&1 || true # waits for a stop still under way: starting before it ends does nothing
    if d start "$OLD" >/dev/null 2>&1 && [[ "$(d inspect -f '{{.State.Running}}' "$OLD" 2>/dev/null)" == true ]]; then
      log "started $OLD again"
      SWAPPING=0
      if healthy ""; then log "$OLD answers /health/live again"; return 0; fi
      log "WARNING: $OLD runs but did not answer /health/live; check it by hand"
      return 1
    fi
    sleep 3
  done
  SWAPPING=0
  log "STAGING IS DOWN: could not start $OLD; run by hand: docker start $OLD"
  return 1
}

# From here to the verdict the script finishes what it started: a hang-up, Ctrl-C or a polite kill in mid-swap would
# leave no container running. No wait is endless: a docker command gets 2 minutes, the health check HEALTH_TRIES.
trap '' HUP INT TERM
DETACH=(setsid -w timeout -k 10 120)
SWAPPING=1
d stop "$OLD" >/dev/null
log "stopped $OLD (kept for rollback)"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
umask 077 # the backup holds every account and request on staging
mkdir -p "$BACKUP_DIR"
BACKUP="$BACKUP_DIR/milagros-data-$STAMP-before-$SHORT.tgz"
if tar -czf "$BACKUP.partial" -C / "${DATA_SRCS[@]#/}" 2>>"$LOG" && mv "$BACKUP.partial" "$BACKUP"; then
  log "backed up ${DATA_SRCS[*]} to $BACKUP"
else
  rm -f -- "$BACKUP.partial"
  log "backup failed; not deploying"
  if restore_old; then fail "$SHORT not deployed (backup failed); $OLD is back"; fi
  fail "$SHORT not deployed (backup failed), and $OLD needs a check by hand"
fi

BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
if d run -d --name "$NEW" --restart unless-stopped --env-file "$ENV_TMP" \
     -e "BUILD_COMMIT=$SHORT" -e "BUILT_AT=$BUILT_AT" "${MOUNTS[@]}" -v "$REL:/app" -w /app \
     -p "$PORT_BIND" --network "$NETWORK" --network-alias "$ALIAS" "$IMAGE" "${CMD[@]}" >/dev/null; then
  d network connect bridge "$NEW" 2>>"$LOG" || log "note: could not also attach $NEW to the default bridge (the old one was)"
  if healthy "$SHORT"; then
    SWAPPING=0
    log "OK: $NEW is live and /health/live reports $SHORT (previous: $OLD, stopped; release $REL)"
    # Only after a good deploy, so failed attempts cannot push out the last good copies.
    find "$BACKUP_DIR" -maxdepth 1 -type f -name 'milagros-data-*.tgz' | sort | head -n -"$BACKUP_KEEP" \
      | while read -r old; do rm -f -- "$old"; log "removed old backup $old"; done || true
    exit 0
  fi
fi

log "health check did not report $SHORT; rolling back"
d logs --tail 50 "$NEW" >>"$LOG" 2>&1 || true
if restore_old; then BACK="$OLD is back"; else BACK="$OLD needs a check by hand"; fi
fail "$SHORT not deployed; $BACK. If the new build changed data before failing, the copy from before is $BACKUP"
