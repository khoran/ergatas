// ============================================================================
// Nightly check of the grants evidence archive (see evidence-store.js).
//
// For every grants record and agreement version in the database:
//   - the database copy must still verify against its own hash;
//   - it must have an archived copy, and the two must match;
//   - a record with no archived copy is archived now (marked late).
// And for every archived document, its record must still exist in the database
// (a missing row means a record was deleted).
//
// Anything other than "archived late" is a problem: the site admin is emailed.
// ============================================================================
import crypto from 'crypto';
import * as records from './records.js';
import * as store from './evidence-store.js';
import { getServerDB, sendEmail, siteAdminEmail } from '../utils.js';

const sha256 = t => crypto.createHash('sha256').update(t).digest('hex');
const idFromName = name => name.slice(name.lastIndexOf('/') + 1).replace(/\.json$/, '');

async function checkTable(table, rows, { idOf, whenOf, verifies, docOf }, summary) {
    const archived = new Set(await store.listArchived(table));
    const ids = new Set();
    for (const row of rows || []) {
        const id = idOf(row);
        ids.add(id);
        summary.checked++;
        const name = store.blobName(table, id, whenOf(row));
        if (!verifies(row))
            summary.problems.push(table + ' ' + id + ': the database copy no longer matches its own hash');
        const doc = docOf(row);
        if (!archived.has(name)) {
            const r = await store.putDocument(name, { ...doc, late: true });
            if (r.status === 'archived' || r.status === 'exists') summary.archivedLate.push(table + ' ' + id);
            else summary.problems.push(table + ' ' + id + ': not archived and could not be archived (' + r.status + ')');
            continue;
        }
        const stored = await store.readDocument(name);
        const a = store.evidenceOf(stored), b = store.evidenceOf(doc);
        if (!stored || a.hash !== b.hash || a.content !== b.content)
            summary.problems.push(table + ' ' + id + ': the database copy differs from the archived copy (' + name + ')');
    }
    for (const name of archived)
        if (!ids.has(idFromName(name)))
            summary.problems.push(table + ' ' + idFromName(name) + ': archived (' + name + ') but missing from the database');
}

/**
 * Run the check. Returns { configured, checked, archivedLate[], problems[] }.
 * `notify` (default: email the site admin) is called only when there are problems.
 */
export async function reconcileEvidence({ notify = notifyAdmin } = {}) {
    const summary = { configured: store.isConfigured(), checked: 0, archivedLate: [], problems: [] };
    if (!summary.configured) return summary;

    for (const table of store.RECORD_TABLES) {
        const rows = await records.listRecords({ table });                 // server role, all statuses
        await checkTable(table, rows, {
            idOf: r => r.record_id,
            whenOf: r => r.timestamp_utc,
            verifies: r => records.verifyRecord(r),
            docOf: r => store.recordDocument(table, r),
        }, summary);
    }
    const db = await getServerDB();
    const versions = await db.grants.listGrantAgreementVersions();
    await checkTable(store.VERSION_TABLE, versions, {
        idOf: v => v.agreement_version_id,
        whenOf: v => v.created_on,
        verifies: v => sha256(v.body || '') === v.document_hash,
        docOf: v => store.versionDocument(v),
    }, summary);

    if (summary.problems.length) await notify(summary);
    return summary;
}

async function notifyAdmin(summary) {
    const domain = process.env.DOMAIN;
    console.error('grants evidence check found problems:\n' + summary.problems.join('\n'));
    // A dev archive keeps copies of records that re-seeding the local database
    // removes, so "missing from the database" is expected there: log, don't email.
    if (process.env.NODE_ENV === 'development') return;
    try {
        await sendEmail({
            from: 'information@' + domain, to: siteAdminEmail,
            subject: 'Grants evidence check: ' + summary.problems.length + ' problem(s) on ' + domain,
            text: 'The nightly grants evidence check compared ' + summary.checked + ' records with the write-once ' +
                'archive and found problems that may mean evidence was altered or deleted:\n\n' +
                summary.problems.map(p => '- ' + p).join('\n') +
                (summary.archivedLate.length ? '\n\nArchived late (were missing from the archive):\n' +
                    summary.archivedLate.map(p => '- ' + p).join('\n') : '') +
                '\n\nThe archived copies cannot be changed; compare them with the database before acting.',
        });
    } catch (e) {
        console.error('grants evidence check: could not email the site admin: ' + e.message);
    }
}
