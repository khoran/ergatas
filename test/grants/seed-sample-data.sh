#!/bin/bash
# Reset the LOCAL grants tables to a known set of sample data for manual testing
# (one grantee at each lifecycle stage — see seed-sample-data.mjs). Anything
# already in the grants tables is discarded. Also run at the end of
# run-integration.sh, so the tables always end up seeded.
#
# Usage:  ./test/grants/seed-sample-data.sh            (downloads the real OFAC lists)
#         SEED_OFAC=sample ./test/grants/seed-sample-data.sh   (offline: tiny sample list)
set -euo pipefail
cd "$(dirname "$0")/../.."          # repo root

JWT=$(grep -E '^JWT_SECRET=' docker/.env | cut -d= -f2-)
PUSER=$(grep -E '^POSTGRES_USER=' docker/.env | cut -d= -f2-)
export PGPASSWORD=$(grep -E '^POSTGRES_PASSWORD=' docker/.env | cut -d= -f2-)
export POSTGREST_SERVER_URL_BASE=http://localhost:3001 JWT_SECRET="$JWT" MAINTENANCE_MODE=false
psql_q(){ psql -h localhost -p 5435 -U "$PUSER" -d ergatas -X -q -v ON_ERROR_STOP=1 "$@"; }

echo "--- empty grants tables ---"
psql_q -c "TRUNCATE grants.disbursement, grants.salary_report, grants.ofac_screening, grants.acceptance_record,
                    grants.grant_agreement_version, grants.board_approval, grants.due_diligence,
                    grants.report_reminders, grants.ofac_list_entries CASCADE;"

echo "--- sample organizations + accounts (SAMPLE-* / ext-sample-*) ---"
# Fictional non-profits (organizations stay 'pending', so they never show on the
# public site) and the sample grantee logins that manage two of them.
psql_q <<'SQL'
BEGIN;
DELETE FROM web.user_profile_permissions WHERE user_key IN (SELECT user_key FROM web.users WHERE external_user_id LIKE 'ext-sample-%');
DELETE FROM web.users WHERE external_user_id LIKE 'ext-sample-%';
DELETE FROM web.organizations WHERE non_profit_key IN (SELECT non_profit_key FROM web.non_profits WHERE country_org_id LIKE 'SAMPLE-%');
DELETE FROM web.non_profits WHERE country_org_id LIKE 'SAMPLE-%';

WITH np AS (
    INSERT INTO web.non_profits (country_code, country_org_id, registered_name, city, state) VALUES
        ('KEN', 'SAMPLE-1', 'Hope Clinic Kenya (sample)',            'Nairobi', '-'),
        ('UGA', 'SAMPLE-2', 'Living Water Uganda (sample)',          'Kampala', '-'),
        ('PHL', 'SAMPLE-3', 'Grace Fellowship Philippines (sample)', 'Manila',  '-'),
        ('PER', 'SAMPLE-4', 'New Hope Ministries Peru (sample)',     'Lima',    '-'),
        ('KEN', 'SAMPLE-5', 'Bright Future Mission Kenya (sample)',  'Kisumu',  '-')
    RETURNING non_profit_key, registered_name),
org AS (
    INSERT INTO web.organizations (non_profit_key, name, website)
    SELECT non_profit_key, registered_name, 'https://sample.example' FROM np
    RETURNING organization_key, non_profit_key),
u AS (
    INSERT INTO web.users (external_user_id) VALUES ('ext-sample-grantee-peru'), ('ext-sample-grantee-kenya')
    RETURNING user_key, external_user_id)
INSERT INTO web.user_profile_permissions (user_key, organization_key, read_only)
SELECT u.user_key, org.organization_key, false
FROM u, org JOIN np USING (non_profit_key)
WHERE (u.external_user_id = 'ext-sample-grantee-peru'  AND np.registered_name = 'New Hope Ministries Peru (sample)')
   OR (u.external_user_id = 'ext-sample-grantee-kenya' AND np.registered_name = 'Bright Future Mission Kenya (sample)');
COMMIT;
SQL

echo "--- seed ---"
node test/grants/seed-sample-data.mjs
