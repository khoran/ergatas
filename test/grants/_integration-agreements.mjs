// Live integration check for Phase 3 (agreement versions + clickwrap acceptance).
import { SignJWT } from 'jose';
import assert from 'assert';

const agreements = await import('../../lib/server/grants/agreements.js');

const secret = new TextEncoder().encode(process.env.JWT_SECRET);
const mkToken = (sub, roles, extra = {}) => new SignJWT({ sub, email: sub + '@example.org', name: sub,
        roles, role: 'ergatas_server', ...extra })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(secret);

const staff = await mkToken('ext-staff-2', ['grant_staff']);
const grantee = await mkToken('ext-grantee-1', ['grantee']);
// a user manages a single organization, so the no-approval org gets its own grantee
const grantee3 = await mkToken('ext-grantee-3', ['grantee']);
const req = { ip: '198.51.100.30', headers: { 'user-agent': 'agreements-itest/1.0' } };

// An acceptance must echo the hash of the document the preview displayed (the
// server rejects a mismatch), so every acceptance below renders first.
const displayed = async (token, payload) => ({ ...payload,
    displayed_document_hash: (await agreements.renderForGrantee(token, payload)).document_hash });

let pass = 0;
const ok = (l, c) => { assert(c, 'FAILED: ' + l); console.log('  ✔', l); pass++; };

console.log('1. publish a versioned agreement (append-only, hashed)');
const body = 'GRANT AGREEMENT v1\nThe Grantor retains full discretion and control...';
const version = await agreements.publishVersion(staff, req, {
    version_label: 'v1.0 ' + Math.random().toString(36).slice(2, 8),
    body, terms: { purpose: 'salaries', amount: 24000 },
});
ok('version published with document_hash', /^[0-9a-f]{64}$/.test(version.document_hash));

console.log('2. clickwrap acceptance binds to the exact version (snapshot + hash + identity)');
// Depends on the board integration check having recorded an approval for
// 'Bright Future Mission' (run order in run-integration.sh).
const accept = await agreements.recordAcceptance(grantee, req, await displayed(grantee, {
    agreement_version_id: version.agreement_version_id,
    grantee_org_legal_name: 'Bright Future Mission',
    grantee_country: 'KEN',
    signer_full_name: 'Jane Director', signer_title: 'Director', signer_email: 'jane@bfm.example',
    authorized_representation_confirmed: true,
    consent_to_electronic_records: true,
    assent_checkbox_text: ['I have read and agree to the Grant Agreement (v1.0).'],
    typed_signature: 'Jane Director',
}));
ok('acceptance stores the (token-substituted) document snapshot', accept.agreement_document_snapshot === body);
ok('acceptance hash matches the version hash', accept.agreement_document_hash === version.document_hash);
ok('signer identity captured from session', accept.submitter_external_user_id === 'ext-grantee-1');
ok('acceptance chains to the current board approval', accept.board_approval_id != null);
ok('status accepted', accept.status === 'accepted');

console.log('3. acceptance without a board approval now succeeds (base compliance agreement)');
// The base agreement carries no fixed amount and can be signed before any board
// decision or funding exists; when no approval is on file the acceptance records
// with a null board_approval_id.
const noApprovalAccept = await agreements.recordAcceptance(grantee3, req, await displayed(grantee3, {
    agreement_version_id: version.agreement_version_id,
    grantee_org_legal_name: 'Org With No Approval', signer_full_name: 'Jane Director',
    authorized_representation_confirmed: true, consent_to_electronic_records: true,
    assent_checkbox_text: ['I agree'],
}));
ok('acceptance without approval recorded', noApprovalAccept.status === 'accepted');
ok('acceptance without approval has null board_approval_id', noApprovalAccept.board_approval_id == null);

console.log('4. missing authorization confirmation is rejected');
let unauth = false;
try {
    await agreements.recordAcceptance(grantee, req, {
        // an org the caller manages, so the org check passes and the authorization check is what rejects
        agreement_version_id: version.agreement_version_id, grantee_org_legal_name: 'Bright Future Mission',
        signer_full_name: 'Y', authorized_representation_confirmed: false,
        consent_to_electronic_records: true, assent_checkbox_text: ['I agree'],
    });
} catch (e) { unauth = /authorized/.test(e.message); }
ok('unauthorized signer rejected', unauth);

console.log('5. re-accept (new version) supersedes the prior acceptance');
const v2body = body + '\nv2 amendment';
const v2 = await agreements.publishVersion(staff, req, {
    version_label: 'v2.0 ' + Math.random().toString(36).slice(2, 8), body: v2body, terms: {} });
const reaccept = await agreements.reAccept(grantee, req, accept.record_id, await displayed(grantee, {
    agreement_version_id: v2.agreement_version_id, grantee_org_legal_name: 'Bright Future Mission',
    signer_full_name: 'Jane Director', authorized_representation_confirmed: true,
    consent_to_electronic_records: true, assent_checkbox_text: ['I agree to v2'],
    agreement_document_snapshot: v2body,
}));
ok('re-acceptance links to prior', reaccept.prior_record_id === accept.record_id);
const priorAfter = await agreements.getAcceptance(staff, accept.record_id);
ok('prior acceptance superseded', priorAfter.status === 'superseded');

console.log('6. grantee-scoped acceptance read for the summary row (server role, enriched)');
// The page reads prior acceptances under the SERVER role (grantee RLS blocks a
// direct read). Verify the underlying server-role read surfaces the current
// accepted record, and that the grantee-scoped/enriched wrapper is null-safe.
const serverList = await agreements.listAcceptances(undefined, 'Bright Future Mission');
ok('server-role read returns the current accepted record',
    Array.isArray(serverList) && serverList.some(a => a.record_id === reaccept.record_id));
const mine = await agreements.listAcceptancesForGrantee(grantee);
ok('grantee-scoped read returns an array (RLS-safe)', Array.isArray(mine));
mine.forEach(a => ok('enriched acceptance carries a rendered read-only snapshot',
    typeof a.snapshot_html === 'string'));

console.log('7. evidence safeguards: unfilled tokens, displayed-hash binding, verified email, checkbox wording');
const tokBody = 'Grantee {{grantee_legal_name}} at {{grantee_address}}.\n' +
    'Signer {{signer_name}} ({{signer_title}}) <{{signer_email}}>, accepted {{date_accepted}}.';
const v3 = await agreements.publishVersion(staff, req, {
    version_label: 'v3.0 ' + Math.random().toString(36).slice(2, 8), body: tokBody, terms: {} });
const base = {
    agreement_version_id: v3.agreement_version_id, grantee_org_legal_name: 'Bright Future Mission',
    grantee_country: 'KEN', grantee_address: '1 Main St, Nairobi',
    signer_full_name: 'Jane Director', signer_title: 'Director', signer_email: 'jane@bfm.example',
    authorized_representation_confirmed: true, consent_to_electronic_records: true,
    assent_checkbox_text: ['I am authorized...', 'I consent to sign electronically...', 'I have read and agree (v3).'],
};
const rejects = async (payload, re, token = grantee) => {
    try { await agreements.recordAcceptance(token, req, payload); return false; }
    catch (e) { return re.test(e.message); }
};

const noAddr = await agreements.renderForGrantee(grantee, { ...base, grantee_address: '' });
ok('render reports a blank address as unresolved', noAddr.unresolved_tokens.includes('grantee_address'));
ok('render does not report date_accepted (filled at submit)', !noAddr.unresolved_tokens.includes('date_accepted'));
ok('acceptance with a blank address is rejected',
    await rejects({ ...base, grantee_address: '', displayed_document_hash: noAddr.document_hash }, /filled in: grantee_address/));

const full = await agreements.renderForGrantee(grantee, base);
ok('fully filled render has no unresolved tokens', full.unresolved_tokens.length === 0);
ok('acceptance without the displayed hash is rejected', await rejects(base, /changed since it was displayed/));
ok('acceptance whose fields changed after display is rejected',
    await rejects({ ...base, signer_title: 'CEO', displayed_document_hash: full.document_hash }, /changed since it was displayed/));

const forged = await agreements.recordAcceptance(grantee, req,
    { ...base, email_verified: true, typed_signature: 'Someone Else', displayed_document_hash: full.document_hash });
ok('client-sent email_verified is ignored', forged.email_verified === false);
ok('typed signature is the signer name typed at the signature line (client value ignored)',
    forged.typed_signature === 'Jane Director');
ok('all three checkbox wordings stored verbatim', forged.assent_checkbox_text.length === 3);
ok('stored snapshot has the acceptance date filled in',
    /accepted \d{4}-\d{2}-\d{2}\./.test(forged.agreement_document_snapshot));

const verifiedTok = await mkToken('ext-grantee-1', ['grantee'], { email: 'Jane@BFM.example', email_verified: true });
const verified = await agreements.recordAcceptance(verifiedTok, req, { ...base, displayed_document_hash: full.document_hash });
ok('email_verified true when the IdP verified the signer email (case-insensitive)', verified.email_verified === true);
const otherEmail = await agreements.recordAcceptance(verifiedTok, req, await displayed(verifiedTok,
    { ...base, signer_email: 'someone.else@bfm.example' }));
ok('email_verified false when the signer email is not the verified account email', otherEmail.email_verified === false);

console.log('7b. the signed agreement renders as a PDF (attached to the confirmation email)');
const { agreementPdf, agreementPdfName } = await import('../../lib/server/grants/agreement-pdf.js');
const pdfBuf = await agreementPdf(verified, { versionLabel: v3.version_label });
const pages = (pdfBuf.toString('latin1').match(/\/Type \/Page\b/g) || []).length;
ok('PDF built (agreement + record-of-acceptance page)', pdfBuf.slice(0, 5).toString() === '%PDF-' && pages >= 2);
ok('PDF file name from organization and version', /^Grant-Agreement-Bright-Future-Mission-v3\.0-/.test(agreementPdfName(verified, v3.version_label)));

console.log('8. default template: every token is filled by config, version terms and the form');
const tplBody = agreements.defaultTemplate().body;
const tplTokens = [...new Set([...tplBody.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map(m => m[1]))].sort();
ok('template tokens are the expected set', JSON.stringify(tplTokens) === JSON.stringify(['arbitration_seat', 'date_accepted',
    'grantee_address', 'grantee_country', 'grantee_legal_name', 'grantee_notice_email', 'grantor_address',
    'grantor_exempt_purpose', 'grantor_legal_name', 'grantor_notice_email', 'report_deadline', 'signer_name',
    'signer_title', 'version_label']));
const filled = { grantee_legal_name: 'X', grantee_country: 'KEN', grantee_address: 'A', grantee_notice_email: 'o@x.org',
    grantor_legal_name: 'Ergatas', grantor_address: 'B', grantor_exempt_purpose: 'C', grantor_notice_email: 'g@e.org',
    report_deadline: 'March 31', arbitration_seat: 'Orange County, California', signer_name: 'S', signer_title: 'T',
    version_label: 'v2.0', date_accepted: '2026-12-01' };
ok('fully filled default template has no unresolved tokens', agreements.unresolvedTokens(tplBody, filled).length === 0);
const { arbitration_seat, grantor_notice_email, ...missing } = filled;
ok('signing is blocked until the arbitration seat and Grantor notices email are set',
    JSON.stringify(agreements.unresolvedTokens(tplBody, missing).sort()) === JSON.stringify(['arbitration_seat', 'grantor_notice_email']));
ok('"Load template" pre-fills a blank arbitration_seat, which still blocks signing',
    agreements.defaultTemplate().terms.arbitration_seat === '' &&
    agreements.unresolvedTokens(tplBody, { ...filled, ...agreements.defaultTemplate().terms }).join() === 'arbitration_seat');
ok('report due date comes from the governance config', /by \*\*March 31\*\* of the following year/.test(
    agreements.renderAgreement(tplBody, filled)));

console.log(`\nALL ${pass} agreement integration assertions passed.`);
