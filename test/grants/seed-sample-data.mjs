// Seed the LOCAL grants tables with sample data for manual testing: one grantee
// at each stage of the lifecycle, so a test can start mid-process instead of
// from scratch. Run via test/grants/seed-sample-data.sh (which empties the tables
// and creates the sample organizations/accounts first) — also run automatically
// at the end of test/grants/run-integration.sh.
//
// Everything is recorded through the real server functions (records, hashes and
// chain links are genuine). The one "past" grantee is recorded under a simulated
// clock (withClock) so its records carry 2025 timestamps — that is what makes its
// 2025 report and annual review come due. The simulated clock exists only inside
// this seed process.
//
// Env: POSTGREST_SERVER_URL_BASE, JWT_SECRET (set by the .sh wrapper).
//      SEED_OFAC=sample  skip downloading the real OFAC lists (offline / faster).
import { SignJWT } from 'jose';

const ofac = await import('../../lib/server/grants/ofac.js');
const screening = await import('../../lib/server/grants/screening.js');
const board = await import('../../lib/server/grants/board.js');
const agreements = await import('../../lib/server/grants/agreements.js');
const disb = await import('../../lib/server/grants/disbursements.js');

// Sample organizations + accounts. Must match the fixtures in seed-sample-data.sh.
const YOUR_ORG = 'Global Recordings Network USA';      // the org your own login manages
const ORG = {
    dd:      { name: 'Hope Clinic Kenya (sample)',           country: 'KEN' },
    board:   { name: 'Living Water Uganda (sample)',         country: 'UGA' },
    blocked: { name: 'Grace Fellowship Philippines (sample)', country: 'PHL' },
    funded:  { name: 'New Hope Ministries Peru (sample)',    country: 'PER', grantee: 'ext-sample-grantee-peru' },
    overdue: { name: 'Bright Future Mission Kenya (sample)', country: 'KEN', grantee: 'ext-sample-grantee-kenya' },
};

const secret = new TextEncoder().encode(process.env.JWT_SECRET);
const token = (sub, name, email, roles) => new SignJWT({ sub, name, email, roles, role: 'ergatas_server' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('30m').sign(secret);
const staff = await token('ext-sample-staff', 'Sample Staff (seed)', 'staff@sample.example',
    ['grant_staff', 'board_member']);
const req = { ip: '192.0.2.10', headers: { 'user-agent': 'grants-sample-seed/1.0' } };

// Run fn with record timestamps moved to `iso` (time keeps ticking from there).
// Narrow on purpose: only the ISO string of a no-argument `new Date()` is shifted
// — that is how the record layer stamps timestamp_utc (records.js) and the
// acceptance date (agreements.js). Everything else, notably JWT signing (jose
// uses getTime), stays on the real clock, so database tokens remain valid.
const RealDate = Date;
async function withClock(iso, fn) {
    const offset = new RealDate(iso).getTime() - RealDate.now();
    class SimDate extends RealDate {
        constructor(...a) { super(...a); this.simulated = a.length === 0; }
        toISOString() {
            return this.simulated ? new RealDate(RealDate.now() + offset).toISOString() : super.toISOString();
        }
    }
    globalThis.Date = SimDate;
    try { return await fn(); } finally { globalThis.Date = RealDate; }
}

const isoDay = d => d.toISOString().slice(0, 10);
const daysAgo = n => isoDay(new Date(Date.now() - n * 86400000));
const config = await board.getGovernanceConfig();
const finding = { affirmed: true, text: config.attestations.exempt_purpose };
const members = (config.board_members || []).map(m => m.name).filter(Boolean);
const votes = (members.length >= 3 ? members : ['Board Chair', 'Board Secretary', 'Director'])
    .map((member_name, i) => ({ member_name, board_role: i === 0 ? 'board_chair' : undefined, vote: 'approve' }));

const log = (stage, org) => console.log('  ✔ ' + org.padEnd(40) + ' → ' + stage);

// ---- shared steps --------------------------------------------------------------
const screen = (org, extra = {}) => screening.recordScreening(staff, req, {
    grantee_org: org.name, country: org.country,
    targets: [{ name: org.name, type: 'org' }],
    results: [{ name: org.name, result: 'clear' }], ...extra });
const dueDiligence = org => screening.recordDueDiligence(staff, req, {
    grantee_org: org.name, risk_rating: 'low',
    summary: 'Sample due diligence: registration, governing documents and references reviewed.',
    evidence_refs: ['sample: registration certificate', 'sample: board list'] });
const approve = (org, s, d, { meetingDate, cap }) => board.recordApproval(staff, req, {
    review_type: 'new_grant', grantee_org: org.name, country: org.country, outcome: 'approved',
    meeting_date: meetingDate, meeting_reference: 'Sample board meeting',
    motion_text: 'Resolved, that the board approves a grant to ' + org.name +
        ' to further the organization\'s exempt purposes.',
    votes, exempt_purpose_finding: finding,
    ofac_screening_id: s.record_id, due_diligence_id: d.record_id,
    data: { proposed_terms: { purpose: 'Salary support for field staff', schedule: 'monthly' },
            delegation: { authorized: true, yearly_cap: cap, other_limits: 'salary support for field staff' } } });
async function accept(org) {
    const grantee = await token(org.grantee, 'Sample Signer (' + org.country + ')', org.grantee + '@sample.example', ['grantee']);
    const payload = {
        agreement_version_id: version.agreement_version_id,
        grantee_org_legal_name: org.name, grantee_country: org.country,
        grantee_address: '1 Sample Road, Sample City, ' + org.country,
        grantee_notice_email: 'office@' + org.grantee + '.sample.example',
        signer_full_name: 'Sample Signer (' + org.country + ')', signer_title: 'Director',
        signer_email: org.grantee + '@sample.example',
        authorized_representation_confirmed: true, consent_to_electronic_records: true,
        assent_checkbox_text: ['I am authorized to enter into this agreement on behalf of the organization.',
            'I consent to receive and sign this agreement electronically and confirm I can access and retain a copy.',
            'I have read and agree to the Grant Agreement (' + version.version_label + ').'],
    };
    const shown = await agreements.renderForGrantee(grantee, payload);
    if (shown.unresolved_tokens.length)
        throw new Error('agreement has unfilled tokens (check governance config grantor.*): ' + shown.unresolved_tokens);
    return agreements.recordAcceptance(grantee, req, { ...payload, displayed_document_hash: shown.document_hash });
}
const disburse = (org, approval, period, amount, sentDate) => disb.recordDisbursement(staff, req, {
    grantee_org: org.name, board_approval_id: approval.record_id, reporting_period: period,
    amount, currency: 'USD', method: 'wire', sent_date: sentDate, note: 'Sample disbursement',
    allocation: [{ employee: 'Sample Worker A', amount: amount * 0.6 }, { employee: 'Sample Worker B', amount: amount * 0.4 }] });

// ---- OFAC lists ----------------------------------------------------------------
console.log('OFAC lists');
if (process.env.SEED_OFAC === 'sample') {
    await ofac.ingestList({ listName: 'SDN', listVersion: 'sample-seed',
        primaryCsv: '111,"AL-QAIDA","entity","SDGT","-0-"\n222,"HELPER FOUNDATION","entity","IRAN","-0-"',
        altCsv: '111,1,"aka","AL QAEDA","-0-"' });
    console.log('  ✔ small sample list (SEED_OFAC=sample) — not real screening data');
} else {
    try {
        const r = await ofac.refreshOfacLists();
        console.log('  ✔ real Treasury lists: ' + r.map(x => x.listName + ' ' + x.count).join(', '));
    } catch (e) {
        await ofac.ingestList({ listName: 'SDN', listVersion: 'sample-seed',
            primaryCsv: '111,"AL-QAIDA","entity","SDGT","-0-"', altCsv: '' });
        console.log('  ! download failed (' + e.message + '); loaded a 1-name sample list instead');
    }
}

// ---- agreement -----------------------------------------------------------------
console.log('Agreement');
const tpl = agreements.defaultTemplate();
// Version terms fill tokens the template leaves to the publisher (the arbitration
// seat) and, only as a fallback when the local governance config lacks it, the
// Grantor's notices email (config values take priority). Clearly sample values.
const version = await agreements.publishVersion(staff, req, {
    version_label: 'v1.0 (sample) ' + isoDay(new Date()), body: tpl.body,
    terms: { ...tpl.terms, arbitration_seat: 'Sample City, California (sample)',
             grantor_notice_email: 'notices@sample.example' } });
console.log('  ✔ published ' + version.version_label + ' from the default template');

// ---- grantees, one per stage ----------------------------------------------------
console.log('Grantees');

// 1. Screened only.
await screen(ORG.dd);
log('Due diligence needed', ORG.dd.name);

// 2. Screened + due diligence.
{ const s = await screen(ORG.board); await dueDiligence(ORG.board); void s; }
log('Awaiting board approval', ORG.board.name);

// 3. Screening blocked (confirmed match).
await screen(ORG.blocked, { results: [{ name: ORG.blocked.name, result: 'confirmed_match',   // → overall 'blocked'
    disposition_note: 'Sample: name confirmed against an SDN entry after review; do not fund.' }] });
log('Screening blocked', ORG.blocked.name);

// 4. Your org: approved, waiting for YOU (as its manager) to accept the agreement.
{
    const org = { name: YOUR_ORG, country: 'USA' };
    const s = await screen(org); const d = await dueDiligence(org);
    await approve(org, s, d, { meetingDate: daysAgo(7), cap: 24000 });
}
log('Approved — awaiting your acceptance', YOUR_ORG);

// 5. Approved, accepted and funded this year (first report due next year).
{
    const org = ORG.funded;
    const s = await screen(org); const d = await dueDiligence(org);
    const a = await approve(org, s, d, { meetingDate: daysAgo(45), cap: 30000 });
    await accept(org);
    await disburse(org, a, String(new Date().getUTCFullYear()), 2000, daysAgo(20));
}
log('Approved, accepted, funded (current)', ORG.funded.name);

// 6. Funded since last year with nothing reported: last year's report and the
//    annual review are overdue. Recorded under a simulated clock in late 2025.
{
    const org = ORG.overdue;
    const lastYear = new Date().getUTCFullYear() - 1;
    let a;
    await withClock(lastYear + '-11-10T15:00:00Z', async () => {
        const s = await screen(org); const d = await dueDiligence(org);
        a = await approve(org, s, d, { meetingDate: lastYear + '-11-10', cap: 36000 });
    });
    await withClock(lastYear + '-11-20T15:00:00Z', () => accept(org));
    await withClock(lastYear + '-12-01T15:00:00Z', () => disburse(org, a, String(lastYear), 3000, lastYear + '-12-01'));
}
log('Report + annual review overdue', ORG.overdue.name);

console.log('\nSample data seeded.');
