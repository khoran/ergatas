#!/bin/bash
# Live integration check for the grants record layer against the LOCAL dev stack
# (docker-db-1 + docker-postgrest-1). Wires env from docker/.env, runs the
# checks, then re-seeds the sample data (seed-sample-data.sh).
#
# Usage:  ./test/grants/run-integration.sh
set -euo pipefail
cd "$(dirname "$0")/../.."          # repo root

JWT=$(grep -E '^JWT_SECRET=' docker/.env | cut -d= -f2-)
PUSER=$(grep -E '^POSTGRES_USER=' docker/.env | cut -d= -f2-)
PPASS=$(grep -E '^POSTGRES_PASSWORD=' docker/.env | cut -d= -f2-)

export POSTGREST_SERVER_URL_BASE=http://localhost:3001 JWT_SECRET="$JWT" MAINTENANCE_MODE=false
psql_q(){ PGPASSWORD="$PPASS" psql -h localhost -p 5435 -U "$PUSER" -d ergatas -X -q -v ON_ERROR_STOP=1 "$@"; }

# The grants tables hold only disposable test data: start empty, and always end
# by re-seeding the sample data for manual testing (seed-sample-data.sh) — even
# when a check fails.
remove_fixtures(){
    psql_q <<'SQL'
BEGIN;
DELETE FROM web.user_profile_permissions WHERE user_key IN (SELECT user_key FROM web.users WHERE external_user_id LIKE 'ext-grantee-%');
DELETE FROM web.users WHERE external_user_id LIKE 'ext-grantee-%';
DELETE FROM web.organizations WHERE non_profit_key IN (SELECT non_profit_key FROM web.non_profits WHERE country_org_id LIKE 'ITEST-%');
DELETE FROM web.non_profits WHERE country_org_id LIKE 'ITEST-%';
COMMIT;
SQL
}
finish(){
    status=$?
    echo "--- remove test fixtures, re-seed sample data ---"
    remove_fixtures
    ./test/grants/seed-sample-data.sh
    exit $status
}
trap finish EXIT

echo "--- empty grants tables, create test fixtures ---"
psql_q -c "TRUNCATE grants.disbursement, grants.salary_report, grants.ofac_screening, grants.acceptance_record,
                    grants.grant_agreement_version, grants.board_approval, grants.due_diligence,
                    grants.report_reminders, grants.ofac_list_entries CASCADE;"
remove_fixtures
# Test grantee orgs and the ext-grantee-* logins that manage them (a user
# manages exactly one organization, so each org gets its own grantee).
psql_q <<'SQL'
BEGIN;
WITH np AS (
    INSERT INTO web.non_profits (country_org_id, registered_name, city, state) VALUES
        ('ITEST-1', 'Bright Future Mission', 'Nairobi', '-'),
        ('ITEST-2', 'Org With No Approval', 'Nairobi', '-'),
        ('ITEST-3', 'Org With No Acceptance', 'Nairobi', '-')
    RETURNING non_profit_key, registered_name),
org AS (
    INSERT INTO web.organizations (non_profit_key, name, website)
    SELECT non_profit_key, 'ITEST ' || registered_name, 'https://itest.example' FROM np
    RETURNING organization_key, non_profit_key),
u AS (
    INSERT INTO web.users (external_user_id) VALUES ('ext-grantee-1'), ('ext-grantee-2'), ('ext-grantee-3'), ('ext-grantee-4')
    RETURNING user_key, external_user_id)
INSERT INTO web.user_profile_permissions (user_key, organization_key, read_only)
SELECT u.user_key, org.organization_key, false
FROM u, org JOIN np USING (non_profit_key)
WHERE (u.external_user_id IN ('ext-grantee-1', 'ext-grantee-2') AND np.registered_name = 'Bright Future Mission')
   OR (u.external_user_id = 'ext-grantee-3' AND np.registered_name = 'Org With No Approval')
   OR (u.external_user_id = 'ext-grantee-4' AND np.registered_name = 'Org With No Acceptance');
COMMIT;
SQL
echo

echo "### Phase 0 — record layer"
node test/grants/_integration.mjs
echo
echo "### Phase 1 — OFAC ingest + screening"
node test/grants/_integration-ofac.mjs
echo
echo "### Phase 2 — board review & approval"
node test/grants/_integration-board.mjs
echo
echo "### Phase 3 — agreements + acceptance"
node test/grants/_integration-agreements.mjs
echo
echo "### Phase 4 — salary-use report"
node test/grants/_integration-reports.mjs
echo
echo "### Phase 5 — disbursement + scope enforcement"
node test/grants/_integration-disbursements.mjs
echo
echo "### Phase 6 — write-once evidence archive"
# simulates database tampering as superuser, so it needs the DB credentials
PGUSER="$PUSER" PGPASSWORD="$PPASS" node test/grants/_integration-evidence.mjs

echo "ALL PHASES PASSED."
