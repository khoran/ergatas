// ============================================================================
// Grant agreements + clickwrap acceptance (Phase 3, lifecycle [3]/[4]).
//
// Agreement templates are versioned and append-only; each version's body is
// hashed. An acceptance binds to the exact version shown (snapshot + hash +
// identity + timestamp), never just a boolean. A new version forces re-acceptance.
// ============================================================================
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { marked } from 'marked';
import * as records from './records.js';
import { getServerDB, getDB, sendTemplatedEmail, jwtPayload } from '../utils.js';
import { getGovernanceConfig, listApprovals } from './board.js';
import { granteeOrgOptions, requireGranteeOrg } from './grantees.js';
import { deadlineSetting } from './report-schedule.js';
import { ensureFields } from '../../shared/shared-utils.js';
import { AppError } from '../app-error.js';
import { archiveAgreementVersion } from './evidence-store.js';
import { agreementPdf, agreementPdfName } from './agreement-pdf.js';

const sha256 = t => crypto.createHash('sha256').update(t).digest('hex');

// Agreement markdown -> HTML. `breaks: true` keeps single newlines as line breaks:
// authors write the signature block as consecutive lines (Grantee / Authorized
// signer / Title / ...), which standard markdown would merge into one paragraph.
// Display only — the stored snapshot and its hash are the markdown text.
const agreementHtml = md => marked.parse(md, { breaks: true });

// ---- Default template ----------------------------------------------------------
// The canonical agreement text (agreement-template.md, counsel-reviewed) ships with
// the server so staff publish from it instead of hand-pasting legal text. Tokens
// not covered by the system set (e.g. {{reporting_schedule}}) get their defaults
// from the suggested terms below; staff can override either before publishing.
export function defaultTemplate() {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return {
        body: fs.readFileSync(path.join(dir, 'agreement-template.md'), 'utf8'),
        // arbitration_seat is left blank on purpose: it is part of each version's
        // terms and must be chosen when publishing; a blank blocks signing.
        terms: { reporting_schedule: 'annually', arbitration_seat: '' },
    };
}

// ---- Template variable substitution ------------------------------------------
// Agreement bodies are markdown templates with {{token}} placeholders. Tokens are
// resolved (server-side) from: the grantee's submitted values, the grantor info in
// governance config (config.grantor.*), and the version's `terms` JSON. Any token
// the author uses that isn't in `terms` or the system set is supported by adding it
// to the version's terms JSON at publish time. Unknown tokens are left intact so a
// reviewer notices them.
const APPROVAL_OUTCOMES = new Set(['approved', 'approved_conditions', 'renewed', 'modified']);

// Grant-specific details (amount, schedule, purpose, term, reference) are NOT part
// of the agreement template — they come from the most recent approved board decision
// for the grantee. Read under the server role (grantees can't read board approvals).
async function latestApprovalFor(granteeOrg) {
    if (!granteeOrg) return null;
    const approvals = await listApprovals(undefined, granteeOrg);   // server role; newest first
    if (!Array.isArray(approvals)) return null;
    return approvals.find(a => APPROVAL_OUTCOMES.has(a.outcome)) || null;
}

function approvalVariables(approval) {
    const pt = (approval && approval.data && approval.data.proposed_terms) || {};
    const val = v => (v == null ? '' : v);
    return {
        grant_amount:    val(pt.amount),
        grant_schedule:  val(pt.schedule),
        grant_purpose:   val(pt.purpose),
        grant_term:      val(pt.term),
        grant_reference: val(approval && approval.grant_reference),
    };
}

function agreementVariables({ version, approval, grantee, signer, grantorConfig, dateAccepted }) {
    const terms = (version && version.terms) || {};
    const grantor = (grantorConfig && grantorConfig.grantor) || {};
    grantee = grantee || {};
    signer = signer || {};
    const vars = {
        // template-defined tokens first (lowest priority), then board-approval grant
        // details, then the system tokens below (which win on any name clash).
        ...terms,
        ...approvalVariables(approval),
        grantee_legal_name: grantee.legal_name || '',
        grantee_country:    grantee.country || '',
        grantee_address:    grantee.address || '',
        grantee_notice_email: grantee.notice_email || '',
        signer_name:        signer.name || '',
        signer_title:       signer.title || '',
        signer_email:       signer.email || '',
        version_label:      (version && version.version_label) || '',
        date_accepted:      dateAccepted || '',
        // Reporting is always annual, whatever an older version's terms said.
        reporting_schedule: 'annually',
        // The configured due date of each year's report, e.g. "March 31".
        report_deadline: reportDeadlineText(grantorConfig),
    };
    // Grantor identity comes from governance config; a value that hasn't been
    // configured is OMITTED so its {{token}} stays visible in the document and a
    // reviewer notices, instead of a legal document rendering with a blank party.
    for (const [token, value] of Object.entries({
        grantor_legal_name: grantor.legal_name,
        grantor_address: grantor.address,
        grantor_exempt_purpose: grantor.exempt_purpose,
        grantor_notice_email: grantor.notice_email,
    })) if (value) vars[token] = value;
    return vars;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
function reportDeadlineText(config) {
    const { month, day } = deadlineSetting(config);
    return MONTHS[month - 1] + ' ' + day;
}

const escapeHtml = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Replace {{token}} with its value; leave unknown tokens untouched. When
// `highlight` is set, each successfully-substituted, non-empty value is wrapped in
// a <mark> so a reader can SEE which parts were filled in from data. Highlighting
// is DISPLAY-ONLY (renderForGrantee) — it is never used when building the stored
// acceptance snapshot, which must remain plain, unmarked legal text.
export function renderAgreement(body, vars, { highlight = false } = {}) {
    return String(body == null ? '' : body).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, key) => {
        if (!Object.prototype.hasOwnProperty.call(vars, key)) return match;   // unknown token: leave visible
        const value = vars[key] == null ? '' : String(vars[key]);
        if (!highlight || value === '') return value;
        return '<mark title="' + key + '" style="background-color: #fff3cd; padding: 0 .1em; border-radius: 2px;">' +
            escapeHtml(value) + '</mark>';
    });
}

// Tokens the document can't be signed with: any {{token}} in the body that has no
// value, or whose value is blank (e.g. an unconfigured {{grantor_legal_name}}, or
// an empty address rendering "with offices at ,"). A binding document must not
// contain either. `except` lists tokens filled later (date_accepted at submit).
export function unresolvedTokens(body, vars, { except = [] } = {}) {
    const missing = new Set();
    String(body == null ? '' : body).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, key) => {
        if (except.includes(key)) return m;
        const has = Object.prototype.hasOwnProperty.call(vars, key);
        if (!has || vars[key] == null || String(vars[key]).trim() === '') missing.add(key);
        return m;
    });
    return [...missing];
}

// The hash a grantee's browser is shown for the document it displays, so the
// acceptance can prove the stored text is the text that was on screen. Computed
// over the PLAIN markdown with date_accepted blank (the date is only filled at
// submit), so preview and submit hash the same thing.
function displayedDocumentHash(body, vars) {
    return sha256(renderAgreement(body, { ...vars, date_accepted: '' }));
}

// Build the substituted markdown for a version + grantee context, plus rendered HTML.
async function renderAgreementForGrantee(token, payload, { highlight = false } = {}) {
    const { version, approval, vars } = await agreementContext(token, payload);
    const markdown = renderAgreement(version.body, vars, { highlight });
    return { version, markdown, approval, vars };
}

async function agreementContext(token, payload) {
    const version = await getVersion(token, payload.agreement_version_id);
    if (!version) throw new Error('unknown agreement version');
    const grantorConfig = await getGovernanceConfig('default');
    const approval = await latestApprovalFor(payload.grantee_org_legal_name);
    const vars = agreementVariables({
        version,
        approval,
        grantee: { legal_name: payload.grantee_org_legal_name, country: payload.grantee_country,
                   address: payload.grantee_address, notice_email: payload.grantee_notice_email },
        signer: { name: payload.signer_full_name, title: payload.signer_title, email: payload.signer_email },
        grantorConfig,
        dateAccepted: payload.date_accepted || '',
    });
    return { version, approval, vars };
}

// Public: render a version for display to a grantee (markdown + HTML). Pass
// `highlight: true` in the payload to mark substituted values in the returned HTML
// (display aid only — see renderAgreement). `has_approval` is returned as context
// (e.g. staff review); it no longer gates acceptance — the base compliance
// agreement may be accepted before any board decision or funding exists.
export async function renderForGrantee(token, payload) {
    ensureFields(payload, ['agreement_version_id']);
    const { version, markdown, approval, vars } = await renderAgreementForGrantee(token, payload,
        { highlight: payload.highlight === true });
    return { agreement_version_id: version.agreement_version_id, version_label: version.version_label,
             has_approval: approval != null,
             // tokens still blank/unfilled: the form shows them and blocks signing
             unresolved_tokens: unresolvedTokens(version.body, vars, { except: ['date_accepted'] }),
             // echoed back at submit; the server rejects the acceptance on mismatch
             document_hash: displayedDocumentHash(version.body, vars),
             markdown, html: agreementHtml(markdown) };
}

// ---- Versions (append-only) --------------------------------------------------
export async function publishVersion(token, req, payload) {
    ensureFields(payload, ['version_label', 'body']);
    const submitter = await jwtPayload(token);
    const db = await getServerDB();
    const row = {
        version_label: payload.version_label,
        body: payload.body,
        document_hash: sha256(payload.body),
        terms: payload.terms || {},
        language: payload.language || 'en',
        governing_version: payload.governing_version !== false,
        published_by: submitter.sub,
    };
    const saved = await db.grants.insertGrantAgreementVersion(row);
    await archiveAgreementVersion(saved);   // write-once evidence copy (never fails the publish)
    return saved;
}

// Reads run under the caller's role (grant_staff/board_member/grantee all have
// read_all on grant_agreement_version), so a grantee can view the agreement they
// are accepting. Falls back to the server role for internal token-less callers.
export async function listVersions(token) {
    const db = token ? getDB(token) : await getServerDB();
    return db.grants.listGrantAgreementVersions();
}

export async function getVersion(token, versionId) {
    const db = token ? getDB(token) : await getServerDB();
    return db.grants.getGrantAgreementVersion(versionId);
}

// ---- Acceptance (write-once clickwrap) ---------------------------------------
function validateAcceptance(payload) {
    if (payload.authorized_representation_confirmed !== true)
        throw new Error('the signer must confirm they are authorized to bind the organization');
    if (payload.consent_to_electronic_records !== true)
        throw new Error('electronic-records consent (E-SIGN) is required');
    // The literal wording of every checkbox affirmed (authority, E-SIGN consent,
    // assent) is stored, so a later change to a label can't put in doubt what this
    // signer actually affirmed.
    if (!Array.isArray(payload.assent_checkbox_text) || payload.assent_checkbox_text.length === 0
        || payload.assent_checkbox_text.some(t => typeof t !== 'string' || !t.trim()))
        throw new Error('the assent checkbox wording must be captured');
    if (!payload.signer_full_name || !payload.signer_full_name.trim())
        throw new Error('signer full name is required');
}

async function buildAcceptanceRecord(token, payload) {
    validateAcceptance(payload);

    // The signer accepts the SUBSTITUTED document. Render it server-side (never trust
    // a client-supplied snapshot) so the stored snapshot is authoritative, and hash
    // that exact text. The template version it derives from is linked via
    // agreement_version_id (whose own document_hash fixes the template integrity).
    const dateAccepted = new Date().toISOString().slice(0, 10);
    // Snapshot the PLAIN substituted document (no highlight markup) — this is the
    // authoritative legal text that is hashed and stored.
    const { version, markdown, approval, vars } = await renderAgreementForGrantee(token, { ...payload, date_accepted: dateAccepted });
    const snapshot = markdown;

    // Never record a binding document with a blank party, address, signer or an
    // unconfigured {{token}} left in it.
    const unresolved = unresolvedTokens(version.body, vars);
    if (unresolved.length > 0)
        throw new AppError('the agreement cannot be accepted until these are filled in: ' + unresolved.join(', '));

    // The text stored must be the text the signer saw: the browser echoes the hash
    // the preview returned, and anything that changed in between (form values,
    // grantor config, a board decision) makes it differ.
    if (payload.displayed_document_hash !== displayedDocumentHash(version.body, vars))
        throw new AppError('the agreement changed since it was displayed; please review it again and resubmit');

    // Email is "verified" only when the identity provider has verified the logged-in
    // account's email AND it is the signer email given — never a client claim.
    const jwt = await jwtPayload(token);
    const emailVerified = jwt.email_verified === true && !!jwt.email && !!payload.signer_email
        && String(jwt.email).trim().toLowerCase() === String(payload.signer_email).trim().toLowerCase();

    // The base compliance agreement may be accepted BEFORE any board decision or
    // funding exists — an organization commits to the reporting/legal obligations
    // up front (e.g. before it is listed and before any donations arrive). If a
    // board approval is already on file, chain the acceptance to it for the
    // evidence trail; otherwise the acceptance stands on its own.
    return {
        grantee_org_legal_name: payload.grantee_org_legal_name,
        grantee_country: payload.grantee_country || null,
        signer_full_name: payload.signer_full_name,
        signer_title: payload.signer_title || null,
        signer_email: payload.signer_email || null,
        email_verified: emailVerified,
        authorized_representation_confirmed: true,
        agreement_version_id: payload.agreement_version_id,
        board_approval_id: approval ? approval.record_id : null,
        agreement_document_hash: sha256(snapshot),
        agreement_document_snapshot: snapshot,
        grant_terms_snapshot: version.terms || {},
        consent_to_electronic_records: true,
        assent_checkbox_text: payload.assent_checkbox_text,
        // The signer types their full legal name once, at the signature line; that
        // typed name is both {{signer_name}} in the document and the signature.
        typed_signature: payload.signer_full_name.trim(),
    };
}

// Variables for the Mailgun 'grant-agreement-accepted' template. Exported for tests.
export async function confirmationVariables(record) {
    const version = await getVersion(undefined, record.agreement_version_id).catch(() => null);
    const at = new Date(record.timestamp_utc);
    return {
        grantee: record.grantee_org_legal_name,
        signer: record.signer_full_name,
        signer_title: record.signer_title || '',
        reference: record.record_id,
        version: (version && version.version_label) || record.agreement_version_id,
        version_id: record.agreement_version_id,
        // ISO for the record, plus a readable form for the email body
        accepted_at: record.timestamp_utc,
        accepted_at_text: isNaN(at) ? String(record.timestamp_utc || '')
            : at.toUTCString().replace('GMT', 'UTC'),
        // Hashes go to the signer (and the admin BCC) so a copy of them exists
        // outside our database: the stored record can later be checked against it.
        document_hash: record.agreement_document_hash,
        content_hash: record.content_hash,
        agreement_url: 'https://' + process.env.DOMAIN + '/dashboard/grants-acceptance',
    };
}

async function sendConfirmation(record) {
    const to = [record.signer_email].filter(Boolean).join(',');
    if (!to) return;
    try {
        const vars = await confirmationVariables(record);
        // The signed agreement as a PDF (with its record of acceptance). Never
        // blocks the email: without it, the email still links to the dashboard.
        let attachments = [];
        try {
            attachments = [{ filename: agreementPdfName(record, vars.version), data: await agreementPdf(record, { versionLabel: vars.version }) }];
        } catch (e) {
            console.warn('grant acceptance: could not build the agreement PDF (email sent without it): ' + e.message);
        }
        await sendTemplatedEmail('grant-agreement-accepted', to, { ...vars, pdf_attached: attachments.length > 0 }, attachments);
    } catch (e) {
        console.warn('grant acceptance confirmation email failed (non-fatal): ' + e.message);
    }
}

export async function recordAcceptance(token, req, payload) {
    ensureFields(payload, ['agreement_version_id', 'grantee_org_legal_name', 'signer_full_name']);
    await requireGranteeOrg(token, payload.grantee_org_legal_name);
    const record = await buildAcceptanceRecord(token, payload);
    const saved = await records.createRecord({ table: 'acceptance_record', token, req, record, status: 'accepted' });
    await sendConfirmation(saved);
    return saved;
}

// Re-accept a new version: write a new acceptance linked to the prior, retire prior.
export async function reAccept(token, req, priorId, payload) {
    ensureFields(payload, ['agreement_version_id', 'grantee_org_legal_name', 'signer_full_name']);
    await requireGranteeOrg(token, payload.grantee_org_legal_name);
    const record = await buildAcceptanceRecord(token, payload);
    const saved = await records.supersede({ table: 'acceptance_record', priorId, token, req, record, status: 'accepted' });
    await sendConfirmation(saved);
    return saved;
}

export async function listAcceptances(token, granteeOrg) {
    return records.listRecords({ table: 'acceptance_record', token,
        filters: { status: 'accepted', grantee_org_legal_name: granteeOrg } });
}

export async function getAcceptance(token, recordId) {
    return records.getRecord({ table: 'acceptance_record', recordId, token });
}

// The acceptances a signed-in grantee may see: accepted records for the org(s)
// they're authorized to act for (granteeOrgOptions). Grantees have no DB read on
// grants.acceptance_record (RLS: server/staff/board only), so this runs under the
// SERVER role, scoped to the caller's own orgs. Enriched with the version label
// and a rendered read-only snapshot for display. Newest first.
export async function listAcceptancesForGrantee(token) {
    const orgs = await granteeOrgOptions(token);
    if (!Array.isArray(orgs) || orgs.length === 0) return [];
    const all = [];
    for (const org of orgs) {
        const rows = await records.listRecords({ table: 'acceptance_record',   // server role (no token)
            filters: { status: 'accepted', grantee_org_legal_name: org.registered_name } });
        if (Array.isArray(rows)) all.push(...rows);
    }
    all.sort((a, b) => String(b.timestamp_utc || '').localeCompare(String(a.timestamp_utc || '')));
    return Promise.all(all.map(async a => ({
        record_id: a.record_id,
        grantee_org_legal_name: a.grantee_org_legal_name,
        signer_full_name: a.signer_full_name,
        signer_title: a.signer_title,
        signer_email: a.signer_email,
        timestamp_utc: a.timestamp_utc,
        agreement_version_id: a.agreement_version_id,
        version_label: ((await getVersion(undefined, a.agreement_version_id)) || {}).version_label || null,
        agreement_document_hash: a.agreement_document_hash,
        snapshot_html: agreementHtml(a.agreement_document_snapshot || ''),
    })));
}
