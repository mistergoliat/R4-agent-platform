#!/usr/bin/env bash
# R4 coordinated code deploy by SHA (owner-authorized). Keeps the current lane; checks the Core head after migrating.
#   TARGET=<full sha> PREV=<deployed short sha> LANE=sales-production@19 EXPECT_HEAD=0016_inbound_media bash deploy.sh
# Order with no kill-switch hold window: workers stop first (the gateway keeps ingesting and delivering), the outbound
# drains, the gateway stops (Meta retries webhooks), only then the kill switch. Any failure before the processes are
# stopped leaves production running; after that, recover() below puts PREV back while the database is still untouched.
# Nothing is stopped before TARGET is proven deployable: a full 40-hex SHA that resolves to itself, the expected Core
# head shipped in that tree, and a clean install + build of that exact tree in a staging directory outside production
# (step 0b). A short or unknown SHA, a missing migration or a broken build stops here with production untouched.
# CHECK_ONLY=1 runs steps 0 and 0b and exits: no backup, nothing stopped, no autonomy change (validates a candidate).
set -euo pipefail
umask 077
: "${TARGET:?set TARGET=<full sha>}" "${PREV:?set PREV=<deployed short sha>}" "${LANE:?set LANE=<current lane profile>}" "${EXPECT_HEAD:?set EXPECT_HEAD=<core migration id>}"
R=~/R4-agent-platform; C=~/.config/r4
WORKERS="r4-scheduler r4-sales-worker-lane"; GATEWAY=r4-channel-gateway
# 2026-11-26 (owner): the sales-production@3 worker (r4-sales-worker) is retired; optional, restarted only if running.
# Optional processes that share this database or this code tree, stopped and restarted only when they are running now:
# the web chat (2026-11-23), the Meta channels (ADR-060) and the graph curator (ADR-058). They are left as found.
running() { for p in "$@"; do [ "$(pm2 pid "$p" 2>/dev/null || echo 0)" -gt 0 ] 2>/dev/null && printf '%s ' "$p"; done; true; }
WORKERS="$WORKERS $(running r4-sales-worker r4-web-qa-worker r4-web-qa-worker-2 r4-web-qa-worker-3 r4-instagram-worker r4-facebook-worker r4-graph-curator-worker)"
GATEWAY="$GATEWAY $(running r4-web-qa-gateway r4-instagram-gateway r4-facebook-gateway)"
echo "processes: $WORKERS| $GATEWAY"
step() { echo "== $(date -u +%T) $*"; }
envrun() { (cd "$R" && set -a && . "$C/production.env" && set +a && "$@"); }
# ADR-071 D3: migrations and grants run as the owner (r4_production). With secrets/db-owner.env the owner URL comes from
# there, because the processes' R4_DATABASE_URL is then a rows-only runtime role; without it, from production.env as before.
envrun_owner() { (cd "$R" && set -a && . "$C/production.env" && if [ -f "$C/secrets/db-owner.env" ]; then . "$C/secrets/db-owner.env"; R4_DATABASE_URL=$R4_OWNER_DATABASE_URL; fi && set +a && "$@"); }
db() { docker exec r4-production-postgres psql -U r4_production -d r4_production -At -c "$1"; }
autonomy() { envrun npm run -s production:sales:control -- autonomy status | grep -oE '"autonomy": "[a-z]+"' | head -1 || true; }
STARTED=$(date -u +%FT%TZ)

# A failure after the processes stop used to leave production down, and rollback.sh cannot start from there (this script
# wants a healthy gateway and autonomy on). recover() undoes what is provably safe: until the migrations start the
# database is untouched, so PREV code plus a restart is the state this deploy began from. Once a migration may have run
# nothing is undone automatically: PREV code against a newer schema is a person's call.
PHASE=pre; STOPPED=""
stop() { for p in "$@"; do pm2 stop "$p" >/dev/null; STOPPED="$STOPPED $p"; done; }
recover() {
  local code=$?; trap - EXIT; set +e
  if [ "$code" = 0 ] || [ "$PHASE" = pre ]; then exit "$code"; fi
  step "DEPLOY FAILED in phase '$PHASE' (exit $code)"
  if [ "$PHASE" = migrated ]; then
    echo "a migration may have run, so nothing is undone automatically. Code $(cd "$R" && git rev-parse --short HEAD), $(autonomy), stopped:$STOPPED"
    echo "PREV is $PREV_FULL; the backup taken before this deploy is $B. Production stays as it is until a person decides."
    exit "$code"
  fi
  if [ "$PHASE" = code ]; then
    echo "database untouched: restoring code $PREV_FULL"
    (cd "$R" && git checkout -q "$PREV_FULL" && npm ci --no-audit --no-fund > /tmp/r4-deploy-recover-npmci.log 2>&1 && npm run build > /tmp/r4-deploy-recover-build.log 2>&1) \
      || { echo "PREV did not rebuild (/tmp/r4-deploy-recover-*.log): production stays STOPPED, stopped:$STOPPED"; exit "$code"; }
  fi
  for p in $STOPPED; do pm2 start "$p" >/dev/null; sleep 3; done
  [ "$(autonomy)" = '"autonomy": "enabled"' ] || envrun npm run -s production:sales:control -- autonomy on --reason "R4 $TARGET deploy failed in phase $PHASE; back on $PREV" > /dev/null 2>&1
  sleep 15
  echo "recovered on $(cd "$R" && git rev-parse --short HEAD): restarted$STOPPED; $(autonomy); gateway /health $(curl -s -o /dev/null -m 5 -w '%{http_code}' 127.0.0.1:8090/health)"
  exit "$code"
}
trap recover EXIT
trap 'exit 129' HUP INT TERM  # a dropped session mid-deploy recovers too

step "0. preconditions"
[[ "$TARGET" =~ ^[0-9a-f]{40}$ ]] || { echo "TARGET must be the full 40-character SHA (got '$TARGET'): nothing was stopped"; exit 1; }
[ "$(cd "$R" && git rev-parse --short HEAD)" = "$PREV" ] || { echo "deployed SHA is not $PREV"; exit 1; }
PREV_FULL=$(cd "$R" && git rev-parse HEAD); echo "deployed: $PREV_FULL (rollback: PREV_FULL=$PREV_FULL bash rollback.sh 2)"
[ -z "$(cd "$R" && git status --short)" ] || { echo "working tree not clean"; exit 1; }
avail=$(df -B1M --output=avail / | tail -1 | tr -d ' '); [ "$avail" -ge 3000 ] || { echo "disk $avail MB"; exit 1; }
grep -q "^R4_PROD_LANE_PROFILE=$LANE$" "$C/production.env" && grep -q "^R4_PROD_POLICY_PROFILE=$LANE$" "$C/production-lane.env" || { echo "lane is not $LANE"; exit 1; }
curl -sf -m 5 127.0.0.1:8090/health >/dev/null
[ "$(autonomy)" = '"autonomy": "enabled"' ] || { echo "autonomy was not enabled ($(autonomy)): stop"; exit 1; }
[ "$(db "select count(*) from action_executions where status not in ('succeeded','failed','rejected')")" = 0 ] || { echo "an action is not settled"; exit 1; }
OWNER_USER=$(envrun_owner node -e 'process.stdout.write(decodeURIComponent(new URL(process.env.R4_DATABASE_URL).username))')
[ "$OWNER_USER" = r4_production ] || { echo "migrations would run as $OWNER_USER, not the owner: add ~/.config/r4/secrets/db-owner.env (ADR-071); nothing was stopped"; exit 1; }
(cd "$R" && git fetch -q origin && [ "$(git rev-parse --verify -q "$TARGET^{commit}")" = "$TARGET" ]) || { echo "TARGET $TARGET is not a commit of this repository: nothing was stopped"; exit 1; }
(cd "$R" && git cat-file -e "$TARGET:packages/persistence-postgres/migrations/$EXPECT_HEAD.sql") || { echo "TARGET does not ship migration $EXPECT_HEAD: nothing was stopped"; exit 1; }

step "0b. install and build TARGET in a staging directory (production untouched)"
STAGE=~/r4-deploy-stage/$TARGET; rm -rf "$STAGE"; mkdir -p "$STAGE"
(cd "$R" && git archive "$TARGET") | tar -x -C "$STAGE"
(cd "$STAGE" && npm ci --no-audit --no-fund > /tmp/r4-deploy-stage-npmci.log 2>&1) || { tail -5 /tmp/r4-deploy-stage-npmci.log; echo "staging install failed: nothing was stopped"; exit 1; }
(cd "$STAGE" && npm run build > /tmp/r4-deploy-stage-build.log 2>&1) || { tail -5 /tmp/r4-deploy-stage-build.log; echo "staging build failed: nothing was stopped"; exit 1; }
for f in agents/sales/dist/cli/production.js agents/sales/dist/cli/production-control.js apps/api/dist/migrate.js apps/scheduler/dist/main.js; do [ -e "$STAGE/$f" ] || { echo "staging build lacks $f: nothing was stopped"; exit 1; }; done
echo "staging build of $TARGET OK"; rm -rf "$STAGE"
if [ "${CHECK_ONLY:-0}" = 1 ]; then step "CHECK ONLY: $TARGET is deployable over $PREV_FULL; nothing was backed up or stopped"; exit 0; fi

step "1. fresh backup (production running)"
TS=$(date -u +%Y%m%dT%H%M%SZ); B=~/backups/r4-production/$TS; mkdir -p "$B"
docker exec r4-production-postgres pg_dump -U r4_production -Fc -d r4_production > "$B/r4_production.dump"
docker exec r4-production-postgres pg_dumpall -U r4_production --roles-only > "$B/roles.sql"
cp "$C"/*.env "$C"/run-*.sh "$B/"; [ -d "$C/secrets" ] && mkdir -p "$B/secrets" && cp "$C"/secrets/*.env "$B/secrets/"; (cd "$R" && git rev-parse HEAD) > "$B/r4-sha.txt"
chmod -R go-rwx "$B"; (cd "$B" && find . -type f ! -name SHA256SUMS -exec sha256sum {} + > SHA256SUMS)
entries=$(docker exec -i r4-production-postgres pg_restore --list < "$B/r4_production.dump" | grep -c "TABLE DATA")
echo "backup $B ($entries table data entries)"; echo "$B" > ~/backups/r4-production/LATEST

step "2. stop the workers, drain the outbound, stop the gateway, then the kill switch"
PHASE=stopped
stop $WORKERS
for _ in $(seq 1 30); do [ "$(db "select count(*) from outbound_messages where status in ('pending','dispatching')")" = 0 ] && break; sleep 2; done
[ "$(db "select count(*) from outbound_messages where status in ('pending','dispatching')")" = 0 ] || { echo "outbound not drained"; exit 1; }
stop $GATEWAY
envrun npm run -s production:sales:control -- autonomy off --reason "R4 $TARGET code deploy (owner-authorized); lane $LANE unchanged" > /dev/null 2>&1
[ "$(autonomy)" = '"autonomy": "disabled"' ] || { echo "kill switch not engaged"; exit 1; }

step "3. code $TARGET"
PHASE=code
cd "$R"; git checkout -q "$TARGET"; [ "$(git rev-parse HEAD)" = "$TARGET" ]
npm ci --no-audit --no-fund > /tmp/r4-deploy-npmci.log 2>&1 || { tail -5 /tmp/r4-deploy-npmci.log; exit 1; }
npm run build > /tmp/r4-deploy-build.log 2>&1 || { tail -5 /tmp/r4-deploy-build.log; exit 1; }
echo "built $(git log --oneline -1)"

step "4. migrations (expected head $EXPECT_HEAD)"
PHASE=migrated
envrun_owner npm run -s db:migrate > /tmp/r4-deploy-coremigrate.log 2>&1 || { tail -5 /tmp/r4-deploy-coremigrate.log; exit 1; }
envrun_owner npm run -s sales:migrate > /tmp/r4-deploy-salesmigrate.log 2>&1 || { tail -5 /tmp/r4-deploy-salesmigrate.log; exit 1; }
grep -oE '"applied":\[[^]]*\]' /tmp/r4-deploy-coremigrate.log | head -1
[ "$(db "select id from r4_schema_migrations order by id desc limit 1")" = "$EXPECT_HEAD" ] || { echo "head is not $EXPECT_HEAD"; exit 1; }
# ADR-071 D2: whatever the migrations added gets the runtime grants before any process starts (an older TARGET has no file).
if [ -f "$R/ops/db/runtime-grants.sql" ]; then
  missing=$(docker exec -i r4-production-postgres psql -U r4_production -d r4_production -v ON_ERROR_STOP=1 -qAt < "$R/ops/db/runtime-grants.sql" | tail -1)
  [ "$missing" = 0 ] || { echo "runtime grants incomplete ($missing relations)"; exit 1; }
  echo "runtime grants OK"
fi

step "5. start in order (lane still $LANE)"
for p in $WORKERS $GATEWAY; do pm2 start "$p" >/dev/null; sleep 3; done
STOPPED=""  # all restarted: a later failure must not report them as stopped
# ADR-049: the console's read-only r4-api, if installed. Never blocks the deploy: the console is not on the customer path.
if pm2 describe r4-api >/dev/null 2>&1; then
  pm2 restart r4-api >/dev/null; sleep 3
  API_PORT=$(grep -oE '^R4_HTTP_PORT=[0-9]+' "$C/r4-api.env" | cut -d= -f2)
  curl -sf -m 5 "127.0.0.1:${API_PORT:-8088}/ready" >/dev/null && echo "r4-api /ready 200" || echo "WARNING: r4-api not ready (console only; production unaffected)"
fi
sleep 15

step "6. verify"
pm2 jlist | WANT="$WORKERS $GATEWAY" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const want=process.env.WANT.split(/\s+/).filter(Boolean);const r=JSON.parse(s).filter(p=>want.includes(p.name));for(const p of r)console.log(p.name,p.pm2_env.status);if(r.length!==want.length||r.some(p=>p.pm2_env.status!=="online"))process.exit(1)})'
curl -sf -m 5 127.0.0.1:8090/health >/dev/null && echo "gateway /health 200"
for f in r4-sales-worker r4-sales-worker-lane; do tail -60 ~/.pm2/logs/$f-out.log | grep -oE '"compatibility":"[^"]*"' | tail -1 | sed "s/^/$f /" || true; done  # informational: a log without the line must not stop the deploy
grep -E '^R4_PROD_LANE_PROFILE=' "$C/production.env" || echo "WARNING: no R4_PROD_LANE_PROFILE"; grep -E '^R4_PROD_POLICY_PROFILE=' "$C/production-lane.env" || echo "WARNING: no R4_PROD_POLICY_PROFILE"

step "7. autonomy on; holds in the window (expected 0)"
envrun npm run -s production:sales:control -- autonomy on --reason "R4 $TARGET deployed; lane $LANE unchanged" > /dev/null 2>&1
[ "$(autonomy)" = '"autonomy": "enabled"' ] || { echo "autonomy not restored"; exit 1; }; autonomy
pm2 save >/dev/null
echo "kill-switch holds since $STARTED: $(db "select count(*) from inbound_events where disposition = 'held:autonomy_disabled' and received_at >= '$STARTED'")"
step "DEPLOY DONE ($(cd "$R" && git rev-parse --short HEAD), head $EXPECT_HEAD)"
