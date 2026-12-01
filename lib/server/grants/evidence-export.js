// ============================================================================
// Evidence export: one .zip with everything needed to present a grantee's
// compliance records (in court, arbitration, an audit or an IRS inquiry).
//
// For the grantee it gathers every record in the evidence tables (superseded
// ones too — corrections are part of the story), the agreement versions its
// acceptances refer to, and verifies each record two ways:
//   - against its own hash (sha256 of the stored canonical_content);
//   - against its copy in the write-once archive (evidence-store.js).
//
// Bundle layout:
//   README.txt                 what this is and how to verify it
//   Evidence-Summary.pdf       chronology + verification + custodian certificate template
//   manifest.json              every record: ids, links, hashes, verification, file paths
//   records/<table>/<id>.json            the record exactly as stored (full row)
//   records/<table>/<id>.canonical.txt   the exact hashed text: sha256 = content_hash
//   archive/<table>/<id>.json            the archived copy, as downloaded
//   agreements/<label>.md (+ .json)      agreement versions referred to
//   signed/<id>.pdf                      each acceptance as a signed-agreement PDF
//   SHA256SUMS                 sha256 of every file above (sha256sum -c SHA256SUMS)
// ============================================================================
import crypto from 'crypto';
import * as records from './records.js';
import * as store from './evidence-store.js';
import { getVersion } from './agreements.js';
import { getGovernanceConfig } from './board.js';
import { agreementPdf } from './agreement-pdf.js';
import { buildZip } from '../zip.js';
import { jwtPayload } from '../utils.js';
import { AppError } from '../app-error.js';

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const ORG_COLUMN = { acceptance_record: 'grantee_org_legal_name' };
const LABEL = {
    ofac_screening: 'OFAC screening', due_diligence: 'Due diligence', board_approval: 'Board decision',
    acceptance_record: 'Agreement acceptance', salary_report: 'Salary-use report', disbursement: 'Disbursement',
};
// Columns that link one record to another (the evidence chain).
const LINKS = ['prior_record_id', 'ofac_screening_id', 'due_diligence_id', 'board_approval_id',
    'acceptance_record_id', 'agreement_version_id'];

const slug = s => String(s || '').normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');

function describe(table, r, versions) {
    switch (table) {
        case 'ofac_screening': return 'Overall result: ' + r.overall_result + (r.list_source_version ? ' (OFAC list ' + r.list_source_version + ')' : '');
        case 'due_diligence': return 'Risk rating: ' + (r.risk_rating || '—') + (r.summary ? '. ' + r.summary : '');
        case 'board_approval': return (r.review_type || '').replace(/_/g, ' ') + ': ' + r.outcome +
            (r.meeting_date ? ' (meeting ' + String(r.meeting_date).slice(0, 10) + ')' : '') +
            (r.data && r.data.delegation && r.data.delegation.scope ? '. Delegation: ' + r.data.delegation.scope : '');
        case 'acceptance_record': return 'Accepted ' + ((versions.get(r.agreement_version_id) || {}).version_label || 'agreement') +
            ' — ' + [r.signer_full_name, r.signer_title].filter(Boolean).join(', ');
        case 'salary_report': return 'Reporting period ' + r.reporting_period +
            (r.data && r.data.totals ? ' — sent ' + r.data.totals.sent + ', applied ' + r.data.totals.applied : '');
        case 'disbursement': return Number(r.amount).toLocaleString('en-US') + ' ' + (r.currency || 'USD') +
            (r.sent_date ? ' sent ' + String(r.sent_date).slice(0, 10) : '') + (r.method ? ' by ' + r.method : '');
        default: return '';
    }
}

async function archiveCheck(table, id, when, hash, content) {
    if (!store.isConfigured()) return { status: 'archive not configured' };
    const name = store.blobName(table, id, when);
    let doc;
    try { doc = await store.readDocument(name); }
    catch (e) { return { status: 'archive unreadable: ' + e.message, name }; }
    if (!doc) return { status: 'missing from archive', name };
    const ev = store.evidenceOf(doc);
    return { status: ev.hash === hash && ev.content === content ? 'matches archive' : 'DIFFERS FROM ARCHIVE',
             name, archived_at: doc.archived_at, late: doc.late === true, doc };
}

/**
 * Build the evidence bundle for one grantee organization.
 * @returns {{ filename: string, zip: Buffer, summary: object, manifest: object }}
 */
export async function exportEvidence(token, granteeOrg) {
    if (!granteeOrg || !String(granteeOrg).trim()) throw new AppError('choose a grantee organization');
    const who = await jwtPayload(token);
    const now = new Date();

    const rows = [];                       // { table, row }
    for (const table of store.RECORD_TABLES) {
        const list = await records.listRecords({ table,
            filters: { [ORG_COLUMN[table] || 'grantee_org']: granteeOrg } });   // server role, all statuses
        for (const row of list || []) rows.push({ table, row });
    }
    if (rows.length === 0) throw new AppError('no grants records found for "' + granteeOrg + '"');
    rows.sort((a, b) => String(a.row.timestamp_utc).localeCompare(String(b.row.timestamp_utc)));

    const versions = new Map();
    for (const { row } of rows)
        if (row.agreement_version_id && !versions.has(row.agreement_version_id))
            versions.set(row.agreement_version_id, await getVersion(undefined, row.agreement_version_id));

    const files = [];
    const add = (name, data) => files.push({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8') });
    const manifestRecords = [];
    let problems = 0;

    for (const { table, row } of rows) {
        const base = table + '/' + row.record_id;
        const hashOk = records.verifyRecord(row);
        const arch = await archiveCheck(table, row.record_id, row.timestamp_utc, row.content_hash, row.canonical_content);
        if (!hashOk || /DIFFERS|missing|unreadable/.test(arch.status)) problems++;
        add('records/' + base + '.json', JSON.stringify(row, null, 2));
        add('records/' + base + '.canonical.txt', row.canonical_content || '');
        if (arch.doc) add('archive/' + base + '.json', JSON.stringify(arch.doc, null, 1));
        let signedPdf = null;
        if (table === 'acceptance_record') {
            try {
                const label = (versions.get(row.agreement_version_id) || {}).version_label;
                add('signed/' + row.record_id + '.pdf', await agreementPdf(row, { versionLabel: label }));
                signedPdf = 'signed/' + row.record_id + '.pdf';
            } catch (e) { console.warn('evidence export: no PDF for ' + row.record_id + ': ' + e.message); }
        }
        manifestRecords.push({
            type: LABEL[table], table, record_id: row.record_id, status: row.status,
            timestamp_utc: row.timestamp_utc, description: describe(table, row, versions),
            submitted_by: { name: row.submitter_name, email: row.submitter_email, login_id: row.submitter_external_user_id,
                            ip_address: row.ip_address, user_agent: row.user_agent },
            links: Object.fromEntries(LINKS.filter(k => row[k]).map(k => [k, row[k]])),
            content_hash: row.content_hash,
            verification: { hash_matches_content: hashOk, archive: arch.status,
                            archive_blob: arch.name || null, archived_at: arch.archived_at || null, archived_late: arch.late || false },
            files: { record: 'records/' + base + '.json', canonical: 'records/' + base + '.canonical.txt',
                     archive: arch.doc ? 'archive/' + base + '.json' : null, signed_pdf: signedPdf },
        });
    }

    const manifestVersions = [];
    for (const [id, v] of versions) {
        if (!v) continue;
        const name = 'agreements/' + slug(v.version_label || id);
        const hashOk = sha256(v.body || '') === v.document_hash;
        const arch = await archiveCheck(store.VERSION_TABLE, id, v.created_on, v.document_hash, v.body);
        if (!hashOk || /DIFFERS|missing|unreadable/.test(arch.status)) problems++;
        add(name + '.md', v.body || '');
        add(name + '.json', JSON.stringify(v, null, 2));
        if (arch.doc) add('archive/' + store.VERSION_TABLE + '/' + id + '.json', JSON.stringify(arch.doc, null, 1));
        manifestVersions.push({ agreement_version_id: id, version_label: v.version_label, published: v.created_on,
            document_hash: v.document_hash, verification: { hash_matches_body: hashOk, archive: arch.status },
            files: { body: name + '.md', record: name + '.json' } });
    }

    const config = await getGovernanceConfig('default').catch(() => ({}));
    const grantorName = (config.grantor && config.grantor.legal_name) || 'Ergatas';
    const summary = {
        export: { grantee_org: granteeOrg, grantor: grantorName, generated_at: now.toISOString(),
                  generated_by: { name: who.name || null, email: who.email || null, login_id: who.sub },
                  records: manifestRecords.length, agreement_versions: manifestVersions.length,
                  verification_problems: problems,
                  archive: store.isConfigured() ? 'checked against the write-once archive' : 'archive not configured' },
        records: manifestRecords,
        agreement_versions: manifestVersions,
    };
    add('manifest.json', JSON.stringify(summary, null, 2));
    add('README.txt', readme(summary));
    add('Evidence-Summary.pdf', await summaryPdf(summary));
    const sums = files.map(f => sha256(f.data) + '  ' + f.name).join('\n') + '\n';
    add('SHA256SUMS', sums);

    console.log('grants evidence export: ' + granteeOrg + ' by ' + (who.email || who.sub) + ' — ' +
        manifestRecords.length + ' records, ' + problems + ' verification problems');
    return { filename: 'Evidence-' + slug(granteeOrg) + '-' + now.toISOString().slice(0, 10) + '.zip',
             zip: buildZip(files, now), summary: summary.export, manifest: summary };
}

function readme(s) {
    return [
        'GRANTS EVIDENCE EXPORT',
        '',
        'Grantee:       ' + s.export.grantee_org,
        'Generated:     ' + s.export.generated_at + ' by ' + [s.export.generated_by.name, s.export.generated_by.email].filter(Boolean).join(' '),
        'Records:       ' + s.export.records + ' (+ ' + s.export.agreement_versions + ' agreement version(s))',
        'Verification:  ' + (s.export.verification_problems ? s.export.verification_problems + ' PROBLEM(S) — see manifest.json' : 'all records verified') +
            ' (' + s.export.archive + ')',
        '',
        'Contents',
        '  Evidence-Summary.pdf   chronology, verification results, custodian certificate template',
        '  manifest.json          every record: ids, links between records, hashes, verification, file names',
        '  records/               each record exactly as stored (.json) and its hashed text (.canonical.txt)',
        '  archive/               the copy of each record held in the write-once archive',
        '  agreements/            the agreement versions that were accepted',
        '  signed/                each acceptance rendered as the signed agreement (PDF)',
        '  SHA256SUMS             a SHA-256 hash of every file in this bundle',
        '',
        'How to verify',
        '  1. Files are unaltered since export:   sha256sum -c SHA256SUMS',
        '  2. A record matches its recorded hash: sha256sum records/<table>/<id>.canonical.txt',
        '     must equal "content_hash" in records/<table>/<id>.json (and in archive/<table>/<id>.json).',
        '  3. An agreement version: sha256sum agreements/<label>.md must equal its "document_hash".',
        '  4. Acceptance hashes were also emailed to the signer and to Ergatas at the time of signing.',
        '',
        'Records are write-once: corrections are new records linked by prior_record_id, and the',
        'corrected record is kept with status "superseded".',
        '',
    ].join('\n');
}

// ---- Evidence-Summary.pdf -------------------------------------------------------
async function summaryPdf(s) {
    const { default: PDFDocument } = await import('pdfkit');
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 56, bottom: 62, left: 56, right: 56 }, bufferPages: true,
        info: { Title: 'Grants evidence export — ' + s.export.grantee_org, Author: 'Ergatas' } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });
    const W = doc.page.width - 112;
    const txt = (t, o = {}) => doc.font(o.bold ? 'Helvetica-Bold' : o.mono ? 'Courier' : 'Helvetica')
        .fontSize(o.size || 10).fillColor(o.color || '#222').text(String(t).replace(/[^\n\x20-\x7E\xA0-\xFF—–’“”•…]/g, '?'),
            { width: o.width || W, lineGap: 2, ...(o.opts || {}) });

    txt('Grants evidence export', { bold: true, size: 17 });
    doc.moveDown(0.3);
    txt(s.export.grantee_org, { bold: true, size: 12 });
    txt('Generated ' + s.export.generated_at + ' by ' + [s.export.generated_by.name, s.export.generated_by.email].filter(Boolean).join(', '),
        { color: '#666', size: 9.5 });
    doc.moveDown(0.6);
    txt((s.export.verification_problems
        ? s.export.verification_problems + ' verification problem(s) found — see the records marked below.'
        : 'All ' + s.export.records + ' records verified: each matches its recorded SHA-256 hash' +
          (/checked/.test(s.export.archive) ? ' and its copy in the write-once archive.' : ' (write-once archive not configured).')),
        { bold: true, color: s.export.verification_problems ? '#b00020' : '#1b5e20' });
    doc.moveDown(0.8);

    txt('Chronology', { bold: true, size: 12.5 });
    doc.moveDown(0.3);
    for (const r of s.records) {
        if (doc.y > doc.page.height - 150) doc.addPage();
        txt(String(r.timestamp_utc).replace('T', ' ').slice(0, 19) + ' UTC — ' + r.type +
            (r.status === 'superseded' ? ' (superseded by a later correction)' : ''), { bold: true, size: 10 });
        txt(r.description, { size: 10 });
        txt('By ' + [r.submitted_by.name, r.submitted_by.email].filter(Boolean).join(', ') +
            '. Reference ' + r.record_id, { size: 8.5, color: '#555' });
        const v = r.verification;
        txt('SHA-256 ' + r.content_hash + '  ·  hash ' + (v.hash_matches_content ? 'OK' : 'MISMATCH') + '  ·  ' + v.archive +
            (v.archived_late ? ' (archived late)' : ''), { size: 8, mono: true,
            color: v.hash_matches_content && !/DIFFERS|missing|unreadable/.test(v.archive) ? '#555' : '#b00020' });
        doc.moveDown(0.55);
    }
    if (s.agreement_versions.length) {
        doc.moveDown(0.4);
        txt('Agreement versions accepted', { bold: true, size: 12.5 });
        doc.moveDown(0.3);
        for (const v of s.agreement_versions) {
            txt(v.version_label + ' — published ' + String(v.published).slice(0, 10), { bold: true });
            txt('SHA-256 ' + v.document_hash + '  ·  ' + (v.verification.hash_matches_body ? 'hash OK' : 'MISMATCH') +
                '  ·  ' + v.verification.archive, { size: 8, mono: true, color: '#555' });
            doc.moveDown(0.5);
        }
    }

    // ---- custodian certificate template ----
    doc.addPage();
    txt('Certification of records (template)', { bold: true, size: 14 });
    txt('For counsel to adapt to the forum. Under Fed. R. Evid. 902(11), 902(13) and 902(14); a state court or ' +
        'arbitral tribunal may use its own form.', { size: 9, color: '#666' });
    doc.moveDown(0.8);
    const para = t => { txt(t, { size: 10.5 }); doc.moveDown(0.6); };
    para('I, ______________________________, declare:');
    const archived = /checked/.test(s.export.archive);
    para('1. I am the ______________________ of ' + s.export.grantor + ' (the "Organization"). I am a custodian of its grant compliance ' +
        'records, or am otherwise qualified by my familiarity with the way those records are created and kept.');
    para('2. The records in the accompanying evidence export for ' + s.export.grantee_org + ', generated on ' +
        s.export.generated_at.slice(0, 10) + ' and listed in its manifest (' + s.export.records + ' records), are true copies ' +
        'of records that were (a) made at or near the time of the acts and events they record, by, or from information ' +
        'transmitted by, a person with knowledge of those matters; (b) kept in the course of the Organization\'s regularly ' +
        'conducted activity of administering grants; and (c) made as a regular practice of that activity.');
    para('3. The records were generated by the Organization\'s grant compliance system, which records each entry with a ' +
        'server-assigned time and the authenticated identity of the person who submitted it, stores it so that it cannot ' +
        'be edited or deleted, and computes a SHA-256 hash of its content when it is created.' +
        (archived ? ' Each record is also copied when created to write-once storage that cannot be altered or deleted ' +
            'for its retention period.' : ''));
    para('4. Each copy in the export was verified by its SHA-256 hash value, which matches the hash recorded when the ' +
        'record was created' + (archived ? ' and the copy held in write-once storage' : '') + ', as shown in the manifest and summary.');
    para('I declare under penalty of perjury under the laws of the United States of America that the foregoing is true and correct.');
    doc.moveDown(1);
    para('Executed on ____________________ at ______________________________.');
    doc.moveDown(1.4);
    para('______________________________________          ______________________________________');
    txt('Signature                                                                       Printed name and title', { size: 9, color: '#666' });

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const bottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor('#888').text(
            'Grants evidence export — ' + s.export.grantee_org.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?') + ' — ' +
            s.export.generated_at.slice(0, 10) + '   ·   Page ' + (i + 1) + ' of ' + range.count,
            56, doc.page.height - bottom + 22, { width: W, align: 'center', lineBreak: false });
        doc.page.margins.bottom = bottom;
    }
    doc.end();
    return done;
}
