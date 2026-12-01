// Live integration check for Phase 5 (disbursement + delegated-scope enforcement
// + suspension halt).
import { SignJWT } from 'jose';
import assert from 'assert';

const board = await import('../../lib/server/grants/board.js');
const screening = await import('../../lib/server/grants/screening.js');
const disb = await import('../../lib/server/grants/disbursements.js');

const secret = new TextEncoder().encode(process.env.JWT_SECRET);
const token = await new SignJWT({ sub: 'ext-staff-5', email: 's5@example.org', name: 'Staff5',
        roles: ['grant_staff', 'board_member'], role: 'ergatas_server' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(secret);
const req = { ip: '198.51.100.50', headers: { 'user-agent': 'disb-itest/1.0' } };

let pass = 0;
const ok = (l, c) => { assert(c, 'FAILED: ' + l); console.log('  ✔', l); pass++; };

const config = await board.getGovernanceConfig();
const finding = { affirmed: true, text: config.attestations.exempt_purpose };
const votes = [
    { member_name: 'C', vote: 'approve' }, { member_name: 'S', vote: 'approve' }, { member_name: 'M', vote: 'approve' },
];
const screen = await screening.recordScreening(token, req, {
    grantee_org: 'Bright Future Mission', results: [{ name: 'Bright Future Mission', result: 'clear' }] });

console.log('1. approval delegating disbursement up to a yearly limit');
const approval = await board.recordApproval(token, req, {
    review_type: 'new_grant', grantee_org: 'Bright Future Mission', outcome: 'approved',
    motion_text: 'Approve', votes, exempt_purpose_finding: finding, ofac_screening_id: screen.record_id,
    data: { due_diligence: { summary: 'ok' },
            delegation: { authorized: true, yearly_cap: 5000, other_limits: 'salaries only' } },
});
ok('approval recorded with a yearly limit', approval.data.delegation.yearly_cap === 5000);
ok('scope wording generated from the limit',
    approval.data.delegation.scope === 'Up to $5,000 in total disbursements per calendar year; salaries only.');
let noCap = false;
try {
    await board.recordApproval(token, req, {
        review_type: 'new_grant', grantee_org: 'Bright Future Mission', outcome: 'approved',
        motion_text: 'Approve', votes, exempt_purpose_finding: finding, ofac_screening_id: screen.record_id,
        data: { due_diligence: { summary: 'ok' }, delegation: { authorized: true, other_limits: 'salaries only' } } });
} catch (e) { noCap = /requires a yearly limit/.test(e.message); }
ok('delegation without a yearly limit rejected', noCap);

console.log('2. within-scope disbursement is recorded');
const d1 = await disb.recordDisbursement(token, req, {
    grantee_org: 'Bright Future Mission', board_approval_id: approval.record_id,
    reporting_period: 'Q1 2026', amount: 2000, currency: 'USD',
    allocation: [{ employee: 'Alice', amount: 1200 }, { employee: 'Bob', amount: 800 }],
});
ok('disbursement recorded', d1.status === 'recorded' && Number(d1.amount) === 2000);

console.log('3. the yearly limit applies to the calendar-year total, not each payment');
const d2 = await disb.recordDisbursement(token, req, {
    grantee_org: 'Bright Future Mission', board_approval_id: approval.record_id, amount: 2500 });
ok('second payment within the year total recorded (4500 of 5000)', Number(d2.amount) === 2500);
let over = false;
try {
    await disb.recordDisbursement(token, req, {
        grantee_org: 'Bright Future Mission', board_approval_id: approval.record_id, amount: 1000 });
} catch (e) { over = /over the delegated yearly limit of 5000 \(4500 already disbursed/.test(e.message); }
ok('payment taking the year over the limit rejected', over);
const lastYear = String(new Date().getUTCFullYear() - 1);
const prev = await disb.recordDisbursement(token, req, {
    grantee_org: 'Bright Future Mission', board_approval_id: approval.record_id, amount: 1000,
    sent_date: lastYear + '-12-15' });
ok('a payment sent in a different year counts toward that year', Number(prev.amount) === 1000);

console.log('4. sentForPeriod sums disbursements with per-employee breakdown');
const sum = await disb.sentForPeriod(token, 'Bright Future Mission', 'Q1 2026');
ok('total summed', sum.total === 2000);
ok('per-employee breakdown', sum.byEmployee.Alice === 1200 && sum.byEmployee.Bob === 800);

console.log('5. suspension halts further disbursement');
const suspend = await board.reviseApproval(token, req, approval.record_id, {
    review_type: 'annual_review', grantee_org: 'Bright Future Mission', outcome: 'suspended',
    motion_text: 'Suspend pending review', votes,
    data: { reports_received: 0, reports_expected: 1, reconciliation_status: 'issues',
            compliance_flags: [{ flag: 'missing report', disposition: 'suspend' }], re_screening: { result: 'clear' } },
});
let halted = false;
try {
    // the original approval is now superseded; disbursing against it must fail
    await disb.recordDisbursement(token, req, {
        grantee_org: 'Bright Future Mission', board_approval_id: approval.record_id, amount: 100 });
} catch (e) { halted = /superseded/.test(e.message); }
ok('disbursement against superseded approval halted', halted);
let halted2 = false;
try {
    await disb.recordDisbursement(token, req, {
        grantee_org: 'Bright Future Mission', board_approval_id: suspend.record_id, amount: 100 });
} catch (e) { halted2 = /does not authorize/.test(e.message); }
ok('disbursement against suspended decision halted', halted2);

console.log(`\nALL ${pass} disbursement integration assertions passed.`);
