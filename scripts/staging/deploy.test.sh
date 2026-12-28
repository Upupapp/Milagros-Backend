#!/usr/bin/env bash
# Exercises scripts/staging/deploy.sh against a FAKE docker and curl (no Docker, no network, nothing outside a temp
# folder). It checks the refusals, the happy path (same image, mounts, env, network alias and port; only /app changes;
# a backup is written; the env file is removed) and the rollback when the new container never reports its commit.
#
#   bash scripts/staging/deploy.test.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DEPLOY="$HERE/deploy.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0; failn=0
ok() { pass=$((pass+1)); echo "  ok   $*"; }
no() { failn=$((failn+1)); echo "  FAIL $*"; }
check() { if eval "$2"; then ok "$1"; else no "$1"; fi; }

# --- a repo with main and a side branch ---------------------------------------------------------------------------
git init -q --bare "$T/origin.git"
git clone -q "$T/origin.git" "$T/work" 2>/dev/null
( cd "$T/work" && git checkout -q -b main && echo '{"name":"x"}' >package.json && echo '{}' >package-lock.json \
  && git add . && git -c user.email=t@t -c user.name=t commit -qm one && git push -q origin main \
  && git checkout -q -b side && echo x >side.txt && git add . && git -c user.email=t@t -c user.name=t commit -qm side \
  && git push -q origin side )
git clone -q "$T/origin.git" "$T/repo" -b main
MAIN="$(git -C "$T/repo" rev-parse origin/main)"; SIDE="$(git -C "$T/work" rev-parse side)"

# --- fake server state ---------------------------------------------------------------------------------------------
setup() {
  rm -rf "$T/srv" "$T/state" "$T/log"; mkdir -p "$T/srv/main-bbebb24-old" "$T/srv/support/data" "$T/srv/support/uploads" "$T/srv/support/secrets" "$T/state"
  echo 'import "./src/server.ts"' >"$T/srv/main-bbebb24-old/start.mjs"
  echo '{"a":1}' >"$T/srv/support/data/x.json"; echo key >"$T/srv/support/secrets/f.json"
  echo running >"$T/state/milagros-staging-bbebb24"
  echo milagros-staging-bbebb24 >"$T/state/.live"
  : >"$T/log"
}
mkdir -p "$T/bin"
cat >"$T/bin/docker" <<EOF
#!/usr/bin/env bash
S="$T/state"; SRV="$T/srv"
echo "docker \$*" >>"$T/docker.calls"
case "\$1" in
  ps) for f in "\$S"/milagros-*; do [[ -e "\$f" ]] || continue; [[ "\$(cat "\$f")" == running ]] && basename "\$f"; done; echo ebpco-caddy-1; exit 0 ;;
  inspect)
    if [[ "\$2" == -f ]]; then fmt="\$3"; name="\$4"; else fmt=""; name="\$2"; fi
    [[ -e "\$S/\$name" ]] || exit 1
    case "\$fmt" in
      '') echo '[{}]' ;;
      *State.Running*) [[ "\$(cat "\$S/\$name")" == running ]] && echo true || echo false ;;
      '{{.Image}}') echo sha256:9f0dde62d10e ;;
      *Config.Cmd*) printf 'node\n--import\ntsx\n/app/start.mjs\n' ;;
      *Mounts*) printf 'bind|%s|/app|true\nbind|%s|/run/secrets/firebase.json|false\nbind|%s|/var/lib/milagros/data|true\nbind|%s|/var/lib/milagros/uploads|true\n' \
                  "\$SRV/main-bbebb24-old" "\$SRV/support/secrets/f.json" "\$SRV/support/data" "\$SRV/support/uploads" ;;
      *Config.Env*) printf 'NODE_ENV=development\nPORT=3401\nFIREBASE_WEB_API_KEY=secret-value\nPATH=/usr/bin\nNODE_VERSION=24\nYARN_VERSION=1\n' ;;
    esac ;;
  stop) # like the real daemon: with $T/slow-stop the stop goes on for a second even if the client is killed
    if [[ -e "$T/slow-stop" && "\$(cat "\$S/\$2")" == running ]]; then
      ( trap '' HUP INT TERM; /usr/bin/sleep 1; echo stopped >"\$S/\$2" ) >/dev/null 2>&1 & wait
    else echo stopped >"\$S/\$2"; fi ;;
  start) [[ -e "$T/start-fails" ]] && exit 1; echo running >"\$S/\$2" ;;
  rm) [[ "\$2" == -f ]] && shift; rm -f "\$S/\$2" ;;
  logs) echo "fake logs" ;;
  image) [[ "\$3" == milagros-runtime:has-ffmpeg ]] || exit 1 ;;
  network) exit 0 ;;
  run)
    if [[ "\$2" == --rm && -e "$T/npm-fails" ]]; then exit 1; fi
    if [[ "\$2" == --rm ]]; then app="\$(sed -n 's/^\(.*\):\/app\$/\1/p' <<<"\$4")"; mkdir -p "\$app/node_modules"; exit 0; fi
    name=""; args=("\$@"); for i in "\${!args[@]}"; do [[ "\${args[\$i]}" == --name ]] && name="\${args[\$((i+1))]}"; [[ "\${args[\$i]}" == --env-file ]] && cp "\${args[\$((i+1))]}" "$T/envfile.seen"; done
    printf '%s\n' "\$@" >"$T/run.args"; echo running >"\$S/\$name"; echo "\$name" >"\$S/.live" ;;
esac
EOF
cat >"$T/bin/curl" <<EOF
#!/usr/bin/env bash
live=""; for f in "$T"/state/milagros-*; do [[ -e "\$f" && "\$(cat "\$f")" == running ]] && live="\$(basename "\$f")"; done; [[ -n "\$live" ]] || exit 7
c="\${live#milagros-staging-}"; [[ "\$c" == bbebb24 ]] && c=null || c="\"\$c\""
[[ -e "$T/never-healthy" && "\$c" != null ]] && exit 7
echo "{\"status\":\"ok\",\"uptime_s\":1,\"build\":{\"commit\":\$c,\"built_at\":null}}"
EOF
printf '#!/bin/sh\nexit 0\n' >"$T/bin/sleep"
command -v flock >/dev/null || printf '#!/bin/sh\nexit 0\n' >"$T/bin/flock" # Git Bash on Windows has none
command -v setsid >/dev/null || printf '#!/bin/sh\nshift\nexec "$@"\n' >"$T/bin/setsid"
chmod +x "$T/bin/"*

run() { PATH="$T/bin:$PATH" BASE="$T/srv" REPO_DIR="$T/repo" BACKUP_DIR="$T/srv/backups" LOG="$T/log" LOCK="$T/lock" \
  SETTINGS_FILE="$T/settings.env" TMPDIR="$T" HEALTH_TRIES=2 MIN_FREE_KB="${MIN_FREE_KB:-0}" bash "$DEPLOY" "$@" >"$T/out" 2>&1; }
SHORT="${MAIN:0:7}"

echo "deploy.sh"
setup; if run main; then no "refuses a branch name"; else ok "refuses a branch name"; fi
setup; if run "${SIDE:0:7}"; then no "refuses a commit that is not on origin/main"; else check "refuses a commit that is not on origin/main" 'grep -q "not on origin/main" "$T/out"'; fi

setup; rm -f "$T/docker.calls" "$T/never-healthy"
if run "$SHORT"; then ok "deploys a commit on main"; else no "deploys a commit on main: $(tail -3 "$T/out")"; fi
check "new container is milagros-staging-<commit> and running" '[[ "$(cat "$T/state/milagros-staging-$SHORT")" == running ]]'
check "old container is stopped, not removed" '[[ "$(cat "$T/state/milagros-staging-bbebb24")" == stopped ]]'
check "same image" 'grep -qx "sha256:9f0dde62d10e" "$T/run.args"'
check "keeps the network alias Caddy uses" 'grep -qx -- "--network-alias" "$T/run.args" && grep -qx "milagros-food-20261102-r1" "$T/run.args" && grep -qx "milagros-support-staging" "$T/run.args"'
check "publishes 127.0.0.1:3401" 'grep -qx "127.0.0.1:3401:3401" "$T/run.args"'
check "reuses data, uploads and the read-only secret" 'grep -qx "$T/srv/support/data:/var/lib/milagros/data" "$T/run.args" && grep -qx "$T/srv/support/uploads:/var/lib/milagros/uploads" "$T/run.args" && grep -qx "$T/srv/support/secrets/f.json:/run/secrets/firebase.json:ro" "$T/run.args"'
check "mounts the new release at /app" 'grep -qE "^$T/srv/main-$SHORT-[0-9]{8}-[0-9]{6}:/app\$" "$T/run.args"'
check "runs the same command" '[[ "$(tail -4 "$T/run.args" | tr "\n" " ")" == "node --import tsx /app/start.mjs " ]]'
check "sets BUILD_COMMIT" 'grep -qx "BUILD_COMMIT=$SHORT" "$T/run.args"'
check "copies settings, drops image ones" 'grep -qx "FIREBASE_WEB_API_KEY=secret-value" "$T/envfile.seen" && ! grep -q "^PATH=\|^NODE_VERSION=" "$T/envfile.seen"'
check "no setting value on the command line" '! grep -q secret-value "$T/run.args"'
check "removes the env file" '! ls "$T"/milagros-deploy-env.* >/dev/null 2>&1'
check "copies start.mjs into the release" 'ls "$T"/srv/main-"$SHORT"-*/start.mjs >/dev/null'
check "installed dependencies" 'ls -d "$T"/srv/main-"$SHORT"-*/node_modules >/dev/null'
check "writes a backup with data and uploads, not the secret" 'f=$(ls "$T"/srv/backups/milagros-data-*-before-"$SHORT".tgz) && tar -tzf "$f" | grep -q "support/data/x.json" && ! tar -tzf "$f" | grep -q secrets'
check "never touches another container" '! grep -q "ebpco" "$T/docker.calls"'

if run "$SHORT"; then check "already live: does nothing" 'grep -q "already live" "$T/out"'; else no "already live: does nothing"; fi

setup; touch "$T/never-healthy"; rm -rf "$T/srv/backups"
if run "$SHORT"; then no "rolls back when the new container never reports its commit"; else
  check "rolls back when the new container never reports its commit" '[[ ! -e "$T/state/milagros-staging-$SHORT" && "$(cat "$T/state/milagros-staging-bbebb24")" == running ]]'
  check "logs the rollback" 'grep -q "rolling back" "$T/log" && grep -q "answers /health/live again" "$T/log"'
fi
rm -f "$T/never-healthy"

setup; printf 'MAIL_PROVIDER=brevo\n# a comment\n\nFIREBASE_WEB_API_KEY=new-value\n' >"$T/settings.env"
if run "$SHORT"; then ok "deploys with a settings file"; else no "deploys with a settings file: $(tail -3 "$T/out")"; fi
check "the settings file adds and replaces settings" 'grep -qx "MAIL_PROVIDER=brevo" "$T/envfile.seen" && grep -qx "FIREBASE_WEB_API_KEY=new-value" "$T/envfile.seen" && ! grep -q "secret-value" "$T/envfile.seen" && grep -qx "PORT=3401" "$T/envfile.seen"'
check "logs setting names, never values" 'grep -q "MAIL_PROVIDER FIREBASE_WEB_API_KEY (names only)" "$T/log" && ! grep -q "new-value" "$T/log" "$T/out"'
setup; printf 'not a setting\n' >"$T/settings.env"
if run "$SHORT"; then no "refuses a settings file with a stray line"; else check "refuses a settings file with a stray line" 'grep -q "not NAME=value" "$T/out" && [[ "$(cat "$T/state/milagros-staging-bbebb24")" == running ]]'; fi
rm -f "$T/settings.env"

setup; if MIN_FREE_KB=999999999999 run "$SHORT"; then no "refuses when the disk is nearly full"; else
  check "refuses when the disk is nearly full, touching nothing" 'grep -q "free on the shared disk" "$T/out" && [[ "$(cat "$T/state/milagros-staging-bbebb24")" == running ]] && ! ls -d "$T"/srv/main-"$SHORT"-* >/dev/null 2>&1'; fi

setup; touch "$T/npm-fails"
if run "$SHORT"; then no "a failed install leaves nothing behind"; else check "a failed install leaves nothing behind" '! ls -d "$T"/srv/*.partial >/dev/null 2>&1 && [[ "$(cat "$T/state/milagros-staging-bbebb24")" == running ]]'; fi
rm -f "$T/npm-fails"

# The caller hangs up after the first line, and the new build never answers: the old container must still come back.
setup; touch "$T/never-healthy"
( PATH="$T/bin:$PATH" BASE="$T/srv" REPO_DIR="$T/repo" BACKUP_DIR="$T/srv/backups" LOG="$T/log" LOCK="$T/lock" MIN_FREE_KB=0 \
  SETTINGS_FILE="$T/settings.env" TMPDIR="$T" HEALTH_TRIES=2 bash "$DEPLOY" "$SHORT" 2>/dev/null; echo done >"$T/finished" ) | head -n 1 >/dev/null || true
for _ in $(seq 1 100); do [[ -e "$T/finished" ]] && break; /usr/bin/sleep 0.1; done
check "rolls back even when the caller hangs up" '[[ "$(cat "$T/state/milagros-staging-bbebb24")" == running && ! -e "$T/state/milagros-staging-$SHORT" ]] && grep -q "answers /health/live again" "$T/log"'
rm -f "$T/never-healthy"

# Ctrl-C, a dropped terminal or a kill while the old container is stopping: the deploy still reaches its verdict.
for sig in HUP INT TERM; do
  setup; : >"$T/docker.calls"; touch "$T/slow-stop" "$T/never-healthy"
  set -m
  PATH="$T/bin:$PATH" BASE="$T/srv" REPO_DIR="$T/repo" BACKUP_DIR="$T/srv/backups" LOG="$T/log" LOCK="$T/lock" MIN_FREE_KB=0 \
    SETTINGS_FILE="$T/settings.env" TMPDIR="$T" HEALTH_TRIES=2 bash "$DEPLOY" "$SHORT" >"$T/out" 2>&1 & pid=$!
  set +m
  for _ in $(seq 1 200); do grep -q "docker stop" "$T/docker.calls" && break; /usr/bin/sleep 0.1; done
  /usr/bin/sleep 0.3; kill -"$sig" -- "-$pid" 2>/dev/null || true
  wait "$pid" || true; /usr/bin/sleep 1.2
  check "$sig during the swap: the old container is running at the end" '[[ "$(cat "$T/state/milagros-staging-bbebb24")" == running && ! -e "$T/state/milagros-staging-$SHORT" ]]'
done
rm -f "$T/slow-stop"

setup
if RUNTIME_IMAGE=milagros-runtime:missing run "$SHORT"; then no "refuses an image the server does not have"; else check "refuses an image the server does not have" 'grep -q "no image" "$T/out" && [[ "$(cat "$T/state/milagros-staging-bbebb24")" == running ]]'; fi
setup; RUNTIME_IMAGE=milagros-runtime:has-ffmpeg run "$SHORT" || true
check "runs on the image it was told to" 'grep -qx "milagros-runtime:has-ffmpeg" "$T/run.args" && ! grep -q "sha256:9f0dde62d10e" "$T/run.args"'

setup; touch "$T/start-fails"
run "$SHORT" || true
check "says staging is down when the old container will not start" 'grep -q "STAGING IS DOWN" "$T/out" && ! grep -q "is back" "$T/out"'
rm -f "$T/start-fails" "$T/never-healthy"

# Failed attempts keep every backup; a good deploy trims to the last five.
setup; mkdir -p "$T/srv/backups"; for i in 1 2 3 4 5 6; do echo x >"$T/srv/backups/milagros-data-2026010${i}T000000Z-before-x.tgz"; done
touch "$T/never-healthy"; run "$SHORT" || true; rm -f "$T/never-healthy"
check "a failed deploy removes no backup" '[[ $(ls "$T"/srv/backups/*.tgz | wc -l) == 7 ]]'
run "$SHORT" || true
check "a good deploy keeps the last five backups" '[[ $(ls "$T"/srv/backups/*.tgz | wc -l) == 5 ]]'

( cd "$T/work" && git checkout -q main && echo two >two.txt && git add . && git -c user.email=t@t -c user.name=t commit -qm two && git push -q origin main )
NEWER="$(git -C "$T/work" rev-parse --short=7 main)"
setup; run "$NEWER" || true
if run "$SHORT"; then no "refuses a commit older than the live one"; else check "refuses a commit older than the live one" 'grep -q "older than the live commit" "$T/out" && [[ "$(cat "$T/state/milagros-staging-$NEWER")" == running ]]'; fi

echo "set-setting.sh"
printf 'OTHER=1\nBREVO_API_KEY=old\n' >"$T/s2.env"
printf 'xkeysib-abc\r\n' | SETTINGS_FILE="$T/s2.env" bash "$HERE/set-setting.sh" BREVO_API_KEY >"$T/out" 2>&1
check "saves the value, replacing the old one, and keeps others" 'grep -qx "BREVO_API_KEY=xkeysib-abc" "$T/s2.env" && grep -qx "OTHER=1" "$T/s2.env" && [[ $(grep -c "^BREVO_API_KEY=" "$T/s2.env") == 1 ]]'
check "never prints the value" '! grep -q "xkeysib" "$T/out" && grep -q "BREVO_API_KEY saved" "$T/out"'
if printf '' | SETTINGS_FILE="$T/s2.env" bash "$HERE/set-setting.sh" BREVO_API_KEY >"$T/out" 2>&1; then no "refuses an empty value"; else check "refuses an empty value" 'grep -qx "BREVO_API_KEY=xkeysib-abc" "$T/s2.env"'; fi
if SETTINGS_FILE="$T/s2.env" bash "$HERE/set-setting.sh" "bad name" </dev/null >"$T/out" 2>&1; then no "refuses a bad name"; else ok "refuses a bad name"; fi

setup; echo running >"$T/state/milagros-staging-aaaaaaa"
if run "$SHORT"; then no "refuses when two Milagros containers run"; else check "refuses when two Milagros containers run" 'grep -q "expected one running" "$T/out"'; fi

echo "$pass passed, $failn failed"
[[ $failn -eq 0 ]]
