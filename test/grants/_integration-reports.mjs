// Live integration check for Phase 4 (salary-use report).
import { SignJWT } from 'jose';
import assert from 'assert';

const reports = await import('../../lib/server/grants/reports.js');

const secret = new TextEncoder().encode(process.env.JWT_SECRET);
const grantee = await new SignJWT({ sub: 'ext-grantee-2', email: 'g2@example.org', name: 'Grantee Two',
        roles: ['grantee'], role: 'ergatas_server' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(secret);
// a user manages a single organization, so the org with no acceptance gets its own grantee
const grantee4 = await new SignJWT({ sub: 'ext-grantee-4', email: 'g4@example.org', name: 'Grantee Four',
        roles: ['grantee'], role: 'ergatas_server' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(secret);
// Reporting is annual (the period is a calendar year) and can't be a future year.
const YEAR = String(new Date().getUTCFullYear() - 1);
const req = { ip: '198.51.100.40', headers: { 'user-agent': 'reports-itest/1.0' } };

let pass = 0;
const ok = (l, c) => { assert(c, 'FAILED: ' + l); console.log('  ✔', l); pass++; };

console.log('1. a reconciled, certified report is recorded');
// Depends on the agreements integration check having recorded an acceptance for
// 'Bright Future Mission' (run order in run-integration.sh) — the report binds
// to it server-side.
const rec = await reports.recordSalaryReport(grantee, req, {
    grantee_org: 'Bright Future Mission', country: 'KEN', reporting_period: YEAR,
    lines: [
        { employee: 'Alice', role: 'Teacher', sent: 1000, applied: 1000 },
        { employee: 'Bob', role: 'Nurse', sent: 800, applied: 600, explanation: 'started mid-year' },
    ],
    charitable_use_confirmed: true, attestation_confirmed: true, typed_signature: 'Jane Director',
});
ok('totals computed server-side', rec.data.totals.sent === 1800 && rec.data.totals.applied === 1600 && rec.data.totals.variance === 200);
ok('balanced line has null explanation', rec.data.lines[0].explanation === null);
ok('verbatim certifications captured', Array.isArray(rec.attestation_text) && rec.attestation_text.length === 2);
ok('report chains to the current acceptance', rec.acceptance_record_id != null && rec.agreement_version != null);
ok('submitter identity from session', rec.submitter_external_user_id === 'ext-grantee-2');
ok('status submitted', rec.status === 'submitted');

console.log('2. a report without an accepted agreement is rejected');
let na = false;
try {
    await reports.recordSalaryReport(grantee4, req, {
        grantee_org: 'Org With No Acceptance', reporting_period: YEAR,
        lines: [{ employee: 'A', sent: 100, applied: 100 }],
        charitable_use_confirmed: true, attestation_confirmed: true, typed_signature: 'X' });
} catch (e) { na = /accepted grant agreement/.test(e.message); }
ok('report without acceptance rejected', na);

console.log('3. a variance without explanation is rejected');
let r = false;
try {
    await reports.recordSalaryReport(grantee, req, {
        grantee_org: 'Bright Future Mission', reporting_period: YEAR,
        lines: [{ employee: 'A', sent: 100, applied: 90 }],
        charitable_use_confirmed: true, attestation_confirmed: true, typed_signature: 'X' });
} catch (e) { r = /explanation/.test(e.message); }
ok('unexplained variance rejected', r);

console.log('4. missing certification is rejected');
let c = false;
try {
    await reports.recordSalaryReport(grantee, req, {
        grantee_org: 'Bright Future Mission', reporting_period: YEAR,
        lines: [{ employee: 'A', sent: 100, applied: 100 }],
        charitable_use_confirmed: false, attestation_confirmed: true, typed_signature: 'X' });
} catch (e) { c = /certification/.test(e.message); }
ok('missing certification rejected', c);

console.log('5. correction supersedes the prior report');
const fixed = await reports.reviseReport(grantee, req, rec.record_id, {
    grantee_org: 'Bright Future Mission', reporting_period: YEAR,
    lines: [{ employee: 'Alice', role: 'Teacher', sent: 1000, applied: 1000 },
            { employee: 'Bob', role: 'Nurse', sent: 800, applied: 800 }],
    charitable_use_confirmed: true, attestation_confirmed: true, typed_signature: 'Jane Director' });
ok('correction links to prior', fixed.prior_record_id === rec.record_id);
const prior = await reports.getReport(grantee, rec.record_id);
ok('prior report superseded', prior.status === 'superseded');

console.log('6. a non-annual or future period is rejected');
const periodRejected = async period => {
    try {
        await reports.recordSalaryReport(grantee, req, {
            grantee_org: 'Bright Future Mission', reporting_period: period,
            lines: [{ employee: 'A', sent: 100, applied: 100 }],
            charitable_use_confirmed: true, attestation_confirmed: true, typed_signature: 'X' });
        return false;
    } catch (e) { return /must be a year|future year/.test(e.message); }
};
ok('quarterly period rejected', await periodRejected('Q1 ' + YEAR));
ok('future year rejected', await periodRejected(String(new Date().getUTCFullYear() + 1)));

console.log(`\nALL ${pass} salary-report integration assertions passed.`);
