// Live integration check for the write-once evidence archive (evidence-store.js
// + evidence-reconcile.js) against the LOCAL stack. The Azure container is
// replaced by an in-memory stand-in with the same API and the same create-only
// rule, so this covers the app's logic — not the Azure SDK's network calls or
// the container's retention lock (see lib/server/grants/evidence-archive.md).
//
// Tampering is simulated the way an attacker with database superuser access
// would do it: bypassing the write-once triggers (session_replication_role).
// Needs PGUSER/PGPASSWORD (set by run-integration.sh).
import { SignJWT } from 'jose';
import assert from 'assert';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const store = await import('../../lib/server/grants/evidence-store.js');
const reconcile = await import('../../lib/server/grants/evidence-reconcile.js');
const screening = await import('../../lib/server/grants/screening.js');
const agreements = await import('../../lib/server/grants/agreements.js');

// ---- in-memory stand-in for an Azure container (create-only uploads) ----------
class FakeContainer {
    constructor() { this.blobs = new Map(); }
    getBlockBlobClient(name) {
        const blobs = this.blobs;
        return {
            async upload(body, _len, opts = {}) {
                // like Azure with a create-only ("rcl") SAS: an existing blob is never replaced
                if (blobs.has(name))
                    throw Object.assign(new Error('This request is not authorized to perform blob overwrites.'),
                        { statusCode: 403, code: 'UnauthorizedBlobOverwrite' });
                blobs.set(name, String(body));
            },
            async download() {
                if (!blobs.has(name)) throw Object.assign(new Error('BlobNotFound'), { statusCode: 404 });
                const data = Buffer.from(blobs.get(name));
                return { readableStreamBody: (async function* () { yield data; })() };
            },
        };
    }
    async *listBlobsFlat({ prefix = '' } = {}) {
        for (const name of [...this.blobs.keys()].sort()) if (name.startsWith(prefix)) yield { name };
    }
}
const fake = new FakeContainer();
store.useContainerForTesting(fake);

const secret = new TextEncoder().encode(process.env.JWT_SECRET);
const token = await new SignJWT({ sub: 'ext-staff-6', email: 's6@example.org', name: 'Staff6',
        roles: ['grant_staff', 'board_member'], role: 'ergatas_server' })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('5m').sign(secret);
const req = { ip: '198.51.100.60', headers: { 'user-agent': 'evidence-itest/1.0' } };

let pass = 0;
const ok = (l, c) => { assert(c, 'FAILED: ' + l); console.log('  ✔', l); pass++; };
const sha256 = t => crypto.createHash('sha256').update(t).digest('hex');
const asSuperuser = sql => execFileSync('psql', ['-h', 'localhost', '-p', '5435', '-U', process.env.PGUSER,
    '-d', 'ergatas', '-X', '-q', '-v', 'ON_ERROR_STOP=1',
    '-c', 'BEGIN; SET LOCAL session_replication_role = replica; ' + sql + ' COMMIT;'], { env: process.env });
const quiet = { notify: async () => {} };

console.log('1. records are archived the moment they are created (write-through)');
const s1 = await screening.recordScreening(token, req, {
    grantee_org: 'Bright Future Mission', results: [{ name: 'Bright Future Mission', result: 'clear' }] });
const name1 = store.blobName('ofac_screening', s1.record_id, s1.timestamp_utc);
const doc1 = await store.readDocument(name1);
ok('archived as <table>/<year>/<id>.json', doc1 != null && /^ofac_screening\/\d{4}\//.test(name1));
ok('archive holds the exact hashed content', doc1.canonical_content === s1.canonical_content &&
    sha256(doc1.canonical_content) === doc1.content_hash && doc1.late === false);
const v = await agreements.publishVersion(token, req, {
    version_label: 'evidence-test ' + Math.random().toString(36).slice(2, 8), body: 'Evidence test agreement body.' });
const vdoc = await store.readDocument(store.blobName(store.VERSION_TABLE, v.agreement_version_id, v.created_on));
ok('published agreement version archived with its body', vdoc && vdoc.body === v.body && sha256(vdoc.body) === vdoc.document_hash);

console.log('2. an archived document is never overwritten');
const forged = { ...store.recordDocument('ofac_screening', s1), canonical_content: s1.canonical_content + 'x' };
const put = await store.putDocument(name1, forged);
ok('a different document under the same name is refused (mismatch)', put.status === 'mismatch');
ok('the archived copy is unchanged', (await store.readDocument(name1)).canonical_content === s1.canonical_content);
ok('re-archiving the same record is idempotent', (await store.archiveRecord('ofac_screening', s1)).status === 'exists');

console.log('3. reconciliation archives records that predate the archive, then finds nothing');
const r1 = await reconcile.reconcileEvidence(quiet);
ok('no problems; earlier records archived late', r1.problems.length === 0 && r1.archivedLate.length > 0);
const lateName = (() => { const [t, id] = r1.archivedLate[0].split(' ');
    return [...fake.blobs.keys()].find(n => n.startsWith(t + '/') && n.endsWith('/' + id + '.json')); })();
ok('late copies are marked late', (await store.readDocument(lateName)).late === true);
const r2 = await reconcile.reconcileEvidence(quiet);
ok('second run: everything archived and matching', r2.problems.length === 0 && r2.archivedLate.length === 0 && r2.checked === r1.checked);

console.log('4. tampering and deletion in the database are detected');
const s2 = await screening.recordScreening(token, req, {
    grantee_org: 'Bright Future Mission', results: [{ name: 'Bright Future Mission', result: 'clear' }] });
const dd = await screening.recordDueDiligence(token, req, { grantee_org: 'Bright Future Mission', summary: 'ok' });
const s3 = await screening.recordScreening(token, req, {
    grantee_org: 'Bright Future Mission', results: [{ name: 'Bright Future Mission', result: 'clear' }] });
// (a) content edited without fixing the hash
asSuperuser(`UPDATE grants.ofac_screening SET canonical_content = replace(canonical_content, '"clear"', '"escalated"') WHERE record_id = '${s2.record_id}';`);
// (b) content edited AND the hash recomputed — invisible to the database alone
const editedDd = dd.canonical_content.replace('"summary":"ok"', '"summary":"falsified"');
asSuperuser(`UPDATE grants.due_diligence SET canonical_content = '${editedDd.replace(/'/g, "''")}', content_hash = '${sha256(editedDd)}' WHERE record_id = '${dd.record_id}';`);
// (c) a record deleted
asSuperuser(`DELETE FROM grants.ofac_screening WHERE record_id = '${s3.record_id}';`);
let notified = null;
const r3 = await reconcile.reconcileEvidence({ notify: async s => { notified = s; } });
const has = re => r3.problems.some(p => re.test(p));
ok('edited content is caught (fails its own hash)', has(new RegExp(s2.record_id + ': the database copy no longer matches its own hash')));
ok('edited content is caught (differs from the archive)', has(new RegExp(s2.record_id + ': the database copy differs from the archived copy')));
ok('edit with a recomputed hash is caught by the archive', has(new RegExp(dd.record_id + ': the database copy differs')) &&
    !has(new RegExp(dd.record_id + ': the database copy no longer matches')));
ok('deleted record is caught', has(new RegExp(s3.record_id + ': archived .* but missing from the database')));
ok('the site admin is notified with the problems', notified && notified.problems.length === r3.problems.length && r3.problems.length === 4);

console.log('5. a missing archive copy is re-archived (late)');
const s4 = await screening.recordScreening(token, req, {
    grantee_org: 'Bright Future Mission', results: [{ name: 'Bright Future Mission', result: 'clear' }] });
fake.blobs.delete(store.blobName('ofac_screening', s4.record_id, s4.timestamp_utc));
const r4 = await reconcile.reconcileEvidence(quiet);
ok('missing copy archived late', r4.archivedLate.includes('ofac_screening ' + s4.record_id));

console.log('5b. the evidence export verifies each record and flags the tampered ones');
const ex = await import('../../lib/server/grants/evidence-export.js');
const out = await ex.exportEvidence(token, 'Bright Future Mission');
const byId = new Map(out.manifest.records.map(r => [r.record_id, r]));
ok('export covers the organization\'s records', out.manifest.records.length >= 4 && byId.has(s1.record_id));
ok('a clean record verifies against its hash and the archive',
    byId.get(s1.record_id).verification.hash_matches_content === true && byId.get(s1.record_id).verification.archive === 'matches archive');
ok('an edited record is flagged (hash mismatch and differs from archive)',
    byId.get(s2.record_id).verification.hash_matches_content === false && byId.get(s2.record_id).verification.archive === 'DIFFERS FROM ARCHIVE');
ok('an edit with a recomputed hash is flagged by the archive',
    byId.get(dd.record_id).verification.hash_matches_content === true && byId.get(dd.record_id).verification.archive === 'DIFFERS FROM ARCHIVE');
ok('the summary counts the problems', out.summary.verification_problems >= 2);
ok('the zip holds the summary, manifest, checksums and record files',
    out.zip.slice(0, 2).toString() === 'PK' && ['Evidence-Summary.pdf', 'manifest.json', 'SHA256SUMS', 'README.txt',
        'records/ofac_screening/' + s1.record_id + '.canonical.txt', 'archive/ofac_screening/' + s1.record_id + '.json']
        .every(n => out.zip.includes(Buffer.from(n))));
let noOrg = false;
try { await ex.exportEvidence(token, 'No Such Organization'); } catch (e) { noOrg = /no grants records/.test(e.message); }
ok('an organization with no records is refused', noOrg);

console.log('6. with no archive configured, records still save and nothing is checked');
store.useContainerForTesting(null);
const saved = process.env.GRANTS_EVIDENCE_CONNECTION_STRING;
delete process.env.GRANTS_EVIDENCE_CONNECTION_STRING;
const s5 = await screening.recordScreening(token, req, {
    grantee_org: 'Bright Future Mission', results: [{ name: 'Bright Future Mission', result: 'clear' }] });
ok('record saved without an archive', s5.record_id != null);
ok('archiving reports disabled', (await store.archiveRecord('ofac_screening', s5)).status === 'disabled');
ok('reconciliation reports not configured', (await reconcile.reconcileEvidence(quiet)).configured === false);
if (saved) process.env.GRANTS_EVIDENCE_CONNECTION_STRING = saved;

console.log('7. a development machine never writes to the production archive');
const env = { conn: process.env.GRANTS_EVIDENCE_CONNECTION_STRING, node: process.env.NODE_ENV,
              allow: process.env.GRANTS_EVIDENCE_ALLOW_DEV, cont: process.env.GRANTS_EVIDENCE_CONTAINER };
process.env.GRANTS_EVIDENCE_CONNECTION_STRING = 'BlobEndpoint=https://example.invalid/;SharedAccessSignature=sv=x&sig=y';
process.env.NODE_ENV = 'development'; delete process.env.GRANTS_EVIDENCE_ALLOW_DEV;
delete process.env.GRANTS_EVIDENCE_CONTAINER;
ok('development + production container (default name): archive off', store.isConfigured() === false && store.getContainer() === null);
process.env.GRANTS_EVIDENCE_CONTAINER = 'grants-evidence';
ok('development + production container (explicit name): archive off', store.isConfigured() === false);
process.env.GRANTS_EVIDENCE_CONTAINER = 'dev-grants-evidence';
ok('development + its own container: archive on', store.isConfigured() === true);
process.env.GRANTS_EVIDENCE_CONTAINER = 'grants-evidence'; process.env.GRANTS_EVIDENCE_ALLOW_DEV = '1';
ok('explicit GRANTS_EVIDENCE_ALLOW_DEV=1 overrides', store.isConfigured() === true);
process.env.NODE_ENV = 'production'; delete process.env.GRANTS_EVIDENCE_ALLOW_DEV;
ok('production + production container: archive on', store.isConfigured() === true);
for (const [k, val] of [['GRANTS_EVIDENCE_CONNECTION_STRING', env.conn], ['NODE_ENV', env.node],
                        ['GRANTS_EVIDENCE_ALLOW_DEV', env.allow], ['GRANTS_EVIDENCE_CONTAINER', env.cont]])
    if (val == null) delete process.env[k]; else process.env[k] = val;

console.log(`\nALL ${pass} evidence-archive integration assertions passed.`);
