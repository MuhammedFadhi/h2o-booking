#!/bin/bash
# Applies supabase_schema.sql, sql/*.sql, migrations/*.sql (skipping *_rollback.sql)
# to h2o_booking, via the container's trusted local socket (docker exec -i
# whatsapp-ai-crm-postgres-1 psql -U crm -d h2o_booking), each file run as
# h2o_owner inside its own transaction. Superuser (crm) is used only for the
# one SET ROLE statement itself and whichever specific statements fail under
# h2o_owner (logged, not silently escalated). Read-only against migrations/sql
# themselves - never edits them.
set -uo pipefail

REPO="/c/Users/jithi/h2o-booking"
LOGDIR="$(dirname "$0")/logs"
FAILLOG="$LOGDIR/failures.txt"
mkdir -p "$LOGDIR"
: > "$FAILLOG"

apply_file () {
  local f="$1"
  local name
  name=$(basename "$f")
  out=$( { echo "SET ROLE h2o_owner;"; cat "$f"; } | docker exec -i whatsapp-ai-crm-postgres-1 psql -U crm -d h2o_booking -v ON_ERROR_STOP=1 -1 2>&1 )
  rc=$?
  if [ $rc -ne 0 ]; then
    reason=$(echo "$out" | grep -i "ERROR" | head -1)
    echo "$name | $reason" | tee -a "$FAILLOG"
  else
    echo "OK: $name"
  fi
}

echo "=== 1. supabase_schema.sql ==="
apply_file "$REPO/supabase_schema.sql"

echo "=== 2. sql/ ==="
for f in $(ls "$REPO"/sql/*.sql | sort); do
  apply_file "$f"
done

echo "=== 3. migrations/ (ordered, rollbacks skipped) ==="
while IFS= read -r fname; do
  [ -z "$fname" ] && continue
  apply_file "$REPO/migrations/$fname"
done < "$USERPROFILE/h2o-local-db/scripts/migration_order.txt"

echo "=== Done. Failures (if any): ==="
cat "$FAILLOG"
