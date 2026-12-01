// ============================================================================
// Off-database evidence archive for the grants records (write-once copies).
//
// Every grants evidence record is copied, the moment it is created, to an Azure
// Blob container that has a LOCKED time-based retention (immutability) policy:
// nothing in it can be overwritten or deleted until the retention period ends —
// not by this app, an administrator, or anyone with database access. That makes
// the archive the independent proof that a record has not changed since it was
// written, and the long-term copy of it (see evidence-archive.md for setup and
// the evidence-reconcile.js nightly check).
//
// Each blob is a JSON document named  <table>/<year>/<id>.json  holding the
// record's canonical_content (the exact string that was hashed) and its
// content_hash, so anyone can re-verify it: sha256(canonical_content) === content_hash.
// Agreement versions hold the template body and its document_hash likewise.
//
// Uploads are create-only (If-None-Match: *): an existing blob is never
// replaced. Archiving never blocks the business action — a failed upload is
// logged and picked up by the nightly reconciliation.
//
// Config: GRANTS_EVIDENCE_CONNECTION_STRING (an Azure Storage connection string,
//         ideally a container SAS without delete permission) and
//         GRANTS_EVIDENCE_CONTAINER (default 'grants-evidence', the production one;
//         development uses its own, e.g. 'dev-grants-evidence').
//         Unset → archiving is disabled (logged once).
// ============================================================================
import crypto from 'crypto';
import { BlobServiceClient } from '@azure/storage-blob';

export const FORMAT = 'ergatas-grants-evidence/1';
// The record tables written through records.js (lib/server/grants/records.js).
export const RECORD_TABLES = ['ofac_screening', 'due_diligence', 'board_approval',
    'acceptance_record', 'salary_report', 'disbursement'];
export const VERSION_TABLE = 'grant_agreement_version';

const sha256 = t => crypto.createHash('sha256').update(t).digest('hex');

let container = null;
let configuredFor = null;
let warnedDisabled = false;
let testContainer = null;

/** Tests only: use an in-memory stand-in with the same container API (null to clear). */
export function useContainerForTesting(c) { testContainer = c; }

// A development machine must never write into the production (immutable)
// archive: with NODE_ENV=development, the production container name (the default,
// 'grants-evidence') is refused unless GRANTS_EVIDENCE_ALLOW_DEV=1 is set
// deliberately. Development uses its own container (e.g. dev-grants-evidence).
export const PRODUCTION_CONTAINER = 'grants-evidence';
export const containerName = () => process.env.GRANTS_EVIDENCE_CONTAINER || PRODUCTION_CONTAINER;
const blockedInDev = () => process.env.NODE_ENV === 'development' &&
    containerName() === PRODUCTION_CONTAINER && process.env.GRANTS_EVIDENCE_ALLOW_DEV !== '1';

export function isConfigured() {
    return !!(testContainer || (process.env.GRANTS_EVIDENCE_CONNECTION_STRING && !blockedInDev()));
}

/** The archive container client, or null when archiving isn't configured. */
export function getContainer() {
    if (testContainer) return testContainer;
    const conn = process.env.GRANTS_EVIDENCE_CONNECTION_STRING;
    if (!conn || blockedInDev()) {
        if (!warnedDisabled) {
            console.warn('grants evidence archive: ' + (conn
                ? 'NODE_ENV=development with the production container "' + PRODUCTION_CONTAINER +
                  '" (use a dev container, or set GRANTS_EVIDENCE_ALLOW_DEV=1)'
                : 'GRANTS_EVIDENCE_CONNECTION_STRING not set') + '; archiving disabled');
            warnedDisabled = true;
        }
        return null;
    }
    const name = containerName();
    if (!container || configuredFor !== conn + '|' + name) {
        container = BlobServiceClient.fromConnectionString(conn).getContainerClient(name);
        configuredFor = conn + '|' + name;
    }
    return container;
}

export const blobName = (table, id, when) =>
    table + '/' + String(when || '').slice(0, 4) + '/' + id + '.json';

/** The archive document for a grants record row (as stored in the database). */
export function recordDocument(table, row, { late = false } = {}) {
    return {
        format: FORMAT,
        table,
        record_id: row.record_id,
        timestamp_utc: row.timestamp_utc,
        content_hash: row.content_hash,
        hash_algorithm: 'sha256 of canonical_content (UTF-8)',
        canonical_content: row.canonical_content,
        archived_at: new Date().toISOString(),
        late,
    };
}

/** The archive document for a published agreement version. */
export function versionDocument(version, { late = false } = {}) {
    return {
        format: FORMAT,
        table: VERSION_TABLE,
        record_id: version.agreement_version_id,
        timestamp_utc: version.created_on,
        version_label: version.version_label,
        language: version.language,
        governing_version: version.governing_version,
        published_by: version.published_by,
        terms: version.terms,
        document_hash: version.document_hash,
        hash_algorithm: 'sha256 of body (UTF-8)',
        body: version.body,
        archived_at: new Date().toISOString(),
        late,
    };
}

// What must match between the database and the archive for each kind of document.
export const evidenceOf = doc => doc.table === VERSION_TABLE
    ? { hash: doc.document_hash, content: doc.body }
    : { hash: doc.content_hash, content: doc.canonical_content };

async function readJson(blobClient) {
    const res = await blobClient.download(0);
    const chunks = [];
    for await (const c of res.readableStreamBody) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Read an archived document, or null if there is none. */
export async function readDocument(name) {
    const c = getContainer();
    if (!c) return null;
    try { return await readJson(c.getBlockBlobClient(name)); }
    catch (e) { if (e.statusCode === 404) return null; throw e; }
}

/**
 * Upload a document create-only. Returns { status, name }:
 *   'archived'  — written now
 *   'exists'    — already archived with the same evidence (idempotent retry)
 *   'mismatch'  — a DIFFERENT document is already archived under this name
 *                 (the archive copy wins; this is a tamper/consistency alarm)
 *   'disabled'  — archiving not configured
 */
export async function putDocument(name, doc) {
    const c = getContainer();
    if (!c) return { status: 'disabled', name };
    const body = JSON.stringify(doc, null, 1);
    const blob = c.getBlockBlobClient(name);
    try {
        await blob.upload(body, Buffer.byteLength(body), {
            conditions: { ifNoneMatch: '*' },
            blobHTTPHeaders: { blobContentType: 'application/json' },
            metadata: { evidencehash: evidenceOf(doc).hash || '' },
        });
        return { status: 'archived', name };
    } catch (e) {
        // The blob already exists. Azure says so with 409 (BlobAlreadyExists) /
        // 412 (condition failed) — or, for a create-only ("rcl") SAS, with
        // 403 UnauthorizedBlobOverwrite. Either way: compare with what's there.
        const exists = e.statusCode === 409 || e.statusCode === 412 ||
            (e.statusCode === 403 && e.code === 'UnauthorizedBlobOverwrite');
        if (!exists) throw e;
        const existing = await readJson(blob);
        const a = evidenceOf(existing), b = evidenceOf(doc);
        return { status: a.hash === b.hash && a.content === b.content ? 'exists' : 'mismatch', name };
    }
}

/** Archive a just-created grants record. Never throws (logs instead). */
export async function archiveRecord(table, row) {
    try {
        if (!RECORD_TABLES.includes(table) || !row || !row.record_id) return { status: 'skipped' };
        if (sha256(row.canonical_content || '') !== row.content_hash)
            console.error('grants evidence archive: ' + table + ' ' + row.record_id +
                ' does not verify against its own hash at archive time');
        const r = await putDocument(blobName(table, row.record_id, row.timestamp_utc), recordDocument(table, row));
        if (r.status === 'mismatch')
            console.error('grants evidence archive: a different document is already archived as ' + r.name);
        return r;
    } catch (e) {
        console.error('grants evidence archive: could not archive ' + table + ' ' + (row && row.record_id) +
            ' (the nightly reconciliation will retry): ' + e.message);
        return { status: 'error', error: e.message };
    }
}

/** Archive a just-published agreement version. Never throws (logs instead). */
export async function archiveAgreementVersion(version) {
    try {
        if (!version || !version.agreement_version_id) return { status: 'skipped' };
        return await putDocument(blobName(VERSION_TABLE, version.agreement_version_id, version.created_on),
            versionDocument(version));
    } catch (e) {
        console.error('grants evidence archive: could not archive agreement version ' +
            (version && version.agreement_version_id) + ' (the nightly reconciliation will retry): ' + e.message);
        return { status: 'error', error: e.message };
    }
}

/** Names of all archived documents for a table (for the reconciliation). */
export async function listArchived(table) {
    const c = getContainer();
    if (!c) return [];
    const names = [];
    for await (const b of c.listBlobsFlat({ prefix: table + '/' })) names.push(b.name);
    return names;
}
