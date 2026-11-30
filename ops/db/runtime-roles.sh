#!/usr/bin/env bash
# ADR-071 (S-1/S-2): production processes stop using the database superuser. Owner-authorized, run on the R4 host.
#   ACTION=create  bash runtime-roles.sh   grants (runtime-grants.sql), logins r4_api + r4_service (new random passwords),
#                                          secrets/db-owner.env (today's owner URL) and secrets/db-runtime.env. No process
#                                          is touched. Refuses if production.env no longer holds the owner URL.
#   ACTION=switch-api      r4-api.env      -> R4_DATABASE_URL = r4_api       (then: pm2 restart r4-api)
#   ACTION=switch-service  production.env  -> R4_DATABASE_URL = r4_service   (each process switches on its own restart;
#                                          the web chat reads it too, through ~/.config/r4-web-qa/prod-db.sh)
#   ACTION=restore FILE=<path>             puts back the backup this script took of that file (then restart its processes)
# Passwords are generated here and never printed; psql reads them from stdin. Every file it writes is 0600.
set -euo pipefail
umask 077
: "${ACTION:?set ACTION=create|switch-api|switch-service|restore}"
C=~/.config/r4; S="$C/secrets"; R=${R:-~/R4-agent-platform}
psql_owner() { docker exec -i r4-production-postgres psql -U r4_production -d r4_production -v ON_ERROR_STOP=1 -qAt "$@"; }
url_of() { grep -m1 -E '^(export )?R4_DATABASE_URL=' "$1" | sed -E 's/^(export )?R4_DATABASE_URL=//; s/^["'\'']|["'\'']$//g'; }
user_of() { node -e 'process.stdout.write(decodeURIComponent(new URL(process.argv[1]).username))' "$1"; }
with_login() { node -e 'const u=new URL(process.argv[1]);u.username=process.argv[2];u.password=process.argv[3];process.stdout.write(u.toString())' "$1" "$2" "$3"; }
backup() { cp -p "$1" "$1.bak-roles-$(date -u +%Y%m%dT%H%M%SZ)"; }
set_url() { # file, new url: replaces the R4_DATABASE_URL line in place, keeping any "export " prefix
  local f=$1 v=$2 tmp; tmp=$(mktemp "$f.XXXX")
  NEWURL="$v" node -e 'const fs=require("fs");const p=process.argv[1];const t=fs.readFileSync(p,"utf8");let n=0;const out=t.replace(/^(export )?R4_DATABASE_URL=.*$/m,(m,e)=>{n++;return (e||"")+"R4_DATABASE_URL="+process.env.NEWURL});if(n!==1)process.exit(3);process.stdout.write(out)' "$f" > "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$f"
}

case "$ACTION" in
  create)
    OWNER_URL=$(url_of "$C/production.env")
    [ "$(user_of "$OWNER_URL")" = r4_production ] || { echo "production.env no longer holds the owner URL: create runs once, before any switch"; exit 1; }
    psql_owner < "$R/ops/db/runtime-grants.sql" | tail -1 | grep -qx 0 || { echo "grants check failed (missing_grants != 0)"; exit 1; }
    for role in r4_api r4_service; do
      if [ "$(psql_owner -c "select count(*) from pg_roles where rolname = '$role'")" = 1 ]; then echo "$role exists: refusing to change its password here"; exit 1; fi
    done
    API_PW=$(openssl rand -hex 24); SVC_PW=$(openssl rand -hex 24)
    printf "CREATE ROLE r4_api LOGIN PASSWORD '%s' IN ROLE r4_runtime;\nCREATE ROLE r4_service LOGIN PASSWORD '%s' IN ROLE r4_runtime;\n" "$API_PW" "$SVC_PW" | psql_owner
    mkdir -p "$S"
    printf 'R4_OWNER_DATABASE_URL=%s\n' "$OWNER_URL" > "$S/db-owner.env"
    printf 'R4_API_DATABASE_URL=%s\nR4_SERVICE_DATABASE_URL=%s\n' "$(with_login "$OWNER_URL" r4_api "$API_PW")" "$(with_login "$OWNER_URL" r4_service "$SVC_PW")" > "$S/db-runtime.env"
    chmod 600 "$S/db-owner.env" "$S/db-runtime.env"
    # The new logins really connect over TCP (scram), with the rows-only rights:
    for v in R4_API_DATABASE_URL R4_SERVICE_DATABASE_URL; do
      u=$(grep -m1 "^$v=" "$S/db-runtime.env" | cut -d= -f2-)
      (cd "$R" && U="$u" node -e 'const pg=require("pg");const c=new pg.Client({connectionString:process.env.U});c.connect().then(()=>c.query("select current_user as u, (select count(*) from agent_tasks) >= 0 as can_read, has_table_privilege(current_user, $$agent_tasks$$, $$TRUNCATE$$) as can_truncate")).then(r=>{const x=r.rows[0];console.log(x.u,"read",x.can_read,"truncate",x.can_truncate);if(!x.can_read||x.can_truncate)process.exit(1);return c.end()}).catch(e=>{console.error("login failed:",e.code||e.message);process.exit(1)})')
    done
    echo "CREATED: r4_api, r4_service (members of r4_runtime); owner URL kept in secrets/db-owner.env. No process changed."
    ;;
  switch-api|switch-service)
    [ -f "$S/db-runtime.env" ] && [ -f "$S/db-owner.env" ] || { echo "run ACTION=create first"; exit 1; }
    if [ "$ACTION" = switch-api ]; then F="$C/r4-api.env"; V=R4_API_DATABASE_URL; else F="$C/production.env"; V=R4_SERVICE_DATABASE_URL; fi
    NEW=$(grep -m1 "^$V=" "$S/db-runtime.env" | cut -d= -f2-)
    [ "$(user_of "$(url_of "$F")")" = "$(user_of "$NEW")" ] && { echo "$F already uses $(user_of "$NEW")"; exit 0; }
    backup "$F"; set_url "$F" "$NEW"
    echo "SWITCHED $F -> $(user_of "$(url_of "$F")") (processes change on their next restart; backup next to the file)"
    ;;
  restore)
    : "${FILE:?set FILE=<path of the env file>}"
    B=$(ls -1t "$FILE".bak-roles-* 2>/dev/null | head -1); [ -n "$B" ] || { echo "no backup of $FILE"; exit 1; }
    cp -p "$B" "$FILE"; echo "RESTORED $FILE from $(basename "$B"): restart its processes"
    ;;
  *) echo "unknown ACTION $ACTION"; exit 2 ;;
esac
