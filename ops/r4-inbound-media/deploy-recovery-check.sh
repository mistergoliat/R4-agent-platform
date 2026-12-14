#!/usr/bin/env bash
# Check of deploy.sh's failure recovery on stand-ins: a throwaway HOME, a two-commit repository and fake pm2, docker,
# npm, curl, df and sleep on PATH. Nothing real is touched; it runs on any machine with bash, git and node.
#   bash ops/r4-inbound-media/deploy-recovery-check.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export HOME="$T/home" S="$T/state"; R="$HOME/R4-agent-platform"; C="$HOME/.config/r4"
mkdir -p "$R" "$C" "$HOME/.pm2/logs" "$S/pm2" "$T/bin"
PROCS="r4-scheduler r4-sales-worker-lane r4-channel-gateway"

stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
stub sleep 'exit 0'
stub df 'printf "Avail\n 9000\n"'
stub curl 'case "$*" in *http_code*) printf 200 ;; esac'
stub pm2 'case "$1" in
  pid) [ "$(cat "$S/pm2/$2" 2>/dev/null)" = online ] && echo 4242 || echo 0 ;;
  stop) echo stopped > "$S/pm2/$2" ;;
  start) echo online > "$S/pm2/$2" ;;
  describe) exit 1 ;;
  jlist) printf "["; sep=""; for f in "$S"/pm2/*; do printf "%s{\"name\":\"%s\",\"pm2_env\":{\"status\":\"%s\"}}" "$sep" "$(basename "$f")" "$(cat "$f")"; sep=","; done; printf "]" ;;
esac'
stub docker 'case "$*" in
  *pg_restore*) cat > /dev/null; echo "1; 0 0 TABLE DATA public t" ;;
  *pg_dump*) echo dump ;;
  *r4_schema_migrations*) echo "$EXPECT_HEAD" ;;
  *) echo 0 ;;
esac'
# FAIL names the step that breaks: killswitch, build (TARGET only), rebuild (TARGET and PREV), migrate.
stub npm 'in_prod() { [ "$PWD" = "$HOME/R4-agent-platform" ]; }
case "$*" in
  *"autonomy status"*) echo "\"autonomy\": \"$(cat "$S/autonomy")\"" ;;
  *"autonomy off"*) [ "$FAIL" = killswitch ] || echo disabled > "$S/autonomy" ;;
  *"autonomy on"*) echo enabled > "$S/autonomy" ;;
  *db:migrate*) [ "$FAIL" != migrate ] && echo "{\"applied\":[]}" ;;
  "run build") if in_prod; then echo "build $(git rev-parse HEAD)" >> "$S/builds"; [ "$FAIL" != rebuild ] && { [ "$FAIL" != build ] || [ "$(git rev-parse HEAD)" != "$TARGET" ]; }; fi ;;
esac'

cd "$R"; git init -q .; g() { git -c user.name=check -c user.email=check@example.invalid "$@"; }
mkdir -p packages/persistence-postgres/migrations agents/sales/dist/cli apps/api/dist apps/scheduler/dist
touch agents/sales/dist/cli/production.js agents/sales/dist/cli/production-control.js apps/api/dist/migrate.js apps/scheduler/dist/main.js
touch packages/persistence-postgres/migrations/0001_a.sql; g add -A; g commit -qm prev
touch packages/persistence-postgres/migrations/0002_b.sql; g add -A; g commit -qm target
TARGET=$(git rev-parse HEAD); PREV_FULL=$(git rev-parse HEAD~1); git remote add origin "$R"
printf 'R4_PROD_LANE_PROFILE=lane@1\nR4_DATABASE_URL=postgres://r4_production:x@127.0.0.1:1/x\n' > "$C/production.env"
echo 'R4_PROD_POLICY_PROFILE=lane@1' > "$C/production-lane.env"; touch "$C/run-gateway.sh"
for f in r4-sales-worker r4-sales-worker-lane; do echo '"compatibility":"ok"' > "$HOME/.pm2/logs/$f-out.log"; done

FAILED=0
# scenario <FAIL> <exit: 0|fail> <code: prev|target> <processes: online|stopped> <autonomy> <text in the output>
scenario() {
  (cd "$R" && git checkout -q "$PREV_FULL"); for p in $PROCS; do echo online > "$S/pm2/$p"; done; echo enabled > "$S/autonomy"; : > "$S/builds"
  local code=0 want_sha=$PREV_FULL
  FAIL=$1 TARGET=$TARGET PREV=$(cd "$R" && git rev-parse --short HEAD) LANE=lane@1 EXPECT_HEAD=0002_b PATH="$T/bin:$PATH" bash "$HERE/deploy.sh" > "$T/out.log" 2>&1 || code=$?
  [ "$3" = target ] && want_sha=$TARGET
  local got="exit=$([ "$code" = 0 ] && echo 0 || echo fail) code=$([ "$(cd "$R" && git rev-parse HEAD)" = "$TARGET" ] && echo target || echo prev) procs=$(cat "$S"/pm2/* | sort -u | tr '\n' ' ') autonomy=$(cat "$S/autonomy")"
  local want="exit=$2 code=$3 procs=$4  autonomy=$5"
  if [ "$got" = "$want" ] && grep -qF "$6" "$T/out.log"; then echo "ok   $1: $got"; else echo "FAIL $1: got '$got', expected '$want' and the text '$6'"; sed 's/^/     | /' "$T/out.log"; FAILED=1; fi
}
scenario none       0    target online  enabled  "DEPLOY DONE"
scenario killswitch fail prev   online  enabled  "DEPLOY FAILED in phase 'stopped'"
scenario build      fail prev   online  enabled  "recovered on"
grep -q "build $PREV_FULL" "$S/builds" && echo "ok   build: PREV was rebuilt" || { echo "FAIL build: PREV was not rebuilt"; FAILED=1; }
scenario rebuild    fail prev   stopped disabled "production stays STOPPED"
scenario migrate    fail target stopped disabled "nothing is undone automatically"
# Step 6 is informational: a worker log without its compatibility line must not stop the deploy with autonomy off.
for f in r4-sales-worker r4-sales-worker-lane; do echo 'no compatibility line' > "$HOME/.pm2/logs/$f-out.log"; done
scenario nocompat   0    target online  enabled  "DEPLOY DONE"
[ "$FAILED" = 0 ] && echo "DEPLOY RECOVERY CHECK PASSED" || { echo "DEPLOY RECOVERY CHECK FAILED"; exit 1; }
