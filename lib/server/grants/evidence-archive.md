# Grants evidence archive (write-once Azure Blob container)

Every grants evidence record (OFAC screening, due diligence, board approval,
agreement acceptance, salary report, disbursement) and every published agreement
version is copied, the moment it is created, to an Azure Blob container whose
**time-based retention policy is locked**. Nothing in that container can be
overwritten or deleted until the retention period ends — not by the app, an
Azure administrator, or anyone with database access. It is both the independent
proof that a record has not changed and its long-term copy.

- Code: `evidence-store.js` (create-only uploads), `evidence-reconcile.js`
  (nightly check, 04:00 cron in `server.js`), hooks in `records.js` and
  `agreements.js#publishVersion`.
- Blob names: `<table>/<year>/<id>.json`. Each holds `canonical_content` and
  `content_hash` (agreement versions: `body` and `document_hash`), so anyone can
  verify a copy: `sha256(canonical_content) == content_hash`.
- Archiving never blocks saving a record. Anything missing from the archive is
  copied by the nightly check (marked `"late": true`).
- The nightly check emails the site admin if a database record no longer matches
  its own hash, differs from its archived copy, or has been deleted (archived but
  missing from the database).
- With no configuration, archiving and the check are simply off (logged once).

> The archive holds personal data (signer names, emails, IP addresses, salary
> report employee names) that cannot be erased until the retention period ends.
> Counsel should confirm the retention period and that this is covered by the
> legal-obligation basis, and the grant agreement should say so.

## Evidence export (for court, arbitration, audits)

Grants staff use **Export evidence** on each organization's row of the Grants
overview page (`POST /api/grants/evidence/export`, `evidence-export.js`). It
downloads one `.zip` with every record for that organization (superseded ones
too), each verified against its own hash and its archived copy:

- `Evidence-Summary.pdf` — chronology with each record's verification result, and
  a custodian certificate template (Fed. R. Evid. 902(11), (13), (14)) for counsel
  to adapt and a records custodian to sign.
- `manifest.json` — ids, links between records, hashes, verification, file names.
- `records/` (as stored, plus the exact hashed text as `.canonical.txt`),
  `archive/` (the archived copies), `agreements/`, `signed/` (signed-agreement PDFs).
- `README.txt` and `SHA256SUMS` (`sha256sum -c SHA256SUMS`).

Deleted records can't appear in an export (they are no longer in the database);
the nightly check reports those, and their archived copies remain in the container.

## One-time setup (Azure CLI)

Replace `RG`, `ACCOUNT` and the region. Use a **dedicated** storage account so no
other app credential can reach it.

```bash
# 1. Storage account + private container
az storage account create -g RG -n ACCOUNT -l westus2 --sku Standard_GRS \
    --kind StorageV2 --min-tls-version TLS1_2 --allow-blob-public-access false
KEY=$(az storage account keys list -g RG -n ACCOUNT --query '[0].value' -o tsv)
az storage container create --account-name ACCOUNT --account-key "$KEY" -n grants-evidence

# 2. Retention policy, UNLOCKED for testing (period in days; e.g. 3650 = 10 years —
#    decide with counsel. A locked period can be extended later, never shortened.)
az storage container immutability-policy create -g RG --account-name ACCOUNT \
    -c grants-evidence --period 3650

# 3. App credential: a SAS from a stored access policy (revocable) with
#    read + CREATE + list only. "create" can add new blobs but never overwrite or
#    delete one, so the app can't alter evidence even before the lock.
az storage container policy create --account-name ACCOUNT --account-key "$KEY" \
    -c grants-evidence -n app-create --permissions rcl --expiry 2031-12-31T00:00Z
SAS=$(az storage container generate-sas --account-name ACCOUNT --account-key "$KEY" \
    -n grants-evidence --policy-name app-create -o tsv)
echo "GRANTS_EVIDENCE_CONNECTION_STRING=BlobEndpoint=https://ACCOUNT.blob.core.windows.net/;SharedAccessSignature=$SAS"
```

4. Set in the production environment:
   - `GRANTS_EVIDENCE_CONNECTION_STRING` — the value printed above
   - `GRANTS_EVIDENCE_CONTAINER=grants-evidence` (the default)
5. Deploy, then archive the existing records right away instead of waiting for
   04:00 (from the server, with its environment loaded):
   ```bash
   node -e "import('./lib/server/grants/evidence-reconcile.js').then(m => m.reconcileEvidence()).then(r => console.log(r))"
   ```
   Expect `problems: []` and every existing record under `archivedLate`.
6. Test before locking: confirm blobs appear in the container, and that deleting
   one fails (an unlocked policy already blocks deletes; only the policy itself
   can still be removed).
7. **Lock the policy — irreversible.**
   ```bash
   ETAG=$(az storage container immutability-policy show -g RG --account-name ACCOUNT \
       -c grants-evidence --query etag -o tsv)
   az storage container immutability-policy lock -g RG --account-name ACCOUNT \
       -c grants-evidence --if-match "$ETAG"
   ```
8. Optional: `az lock create -n no-delete -g RG --resource-type Microsoft.Storage/storageAccounts
   --resource ACCOUNT --lock-type CanNotDelete` (a locked container with blobs
   already blocks account deletion; this adds a visible guard).

Renew the SAS before the stored access policy expires (update the policy's
expiry; the existing SAS keeps working).

## Development

Development uses its own container, `dev-grants-evidence` (retention policy left
unlocked), with its own `rcl` SAS, set in the local `.env`:

```
GRANTS_EVIDENCE_CONNECTION_STRING=BlobEndpoint=https://ergatasstorage.blob.core.windows.net/;SharedAccessSignature=<dev token>
GRANTS_EVIDENCE_CONTAINER=dev-grants-evidence
```

Safeguards: with `NODE_ENV=development` the production container
(`grants-evidence`, also the default when `GRANTS_EVIDENCE_CONTAINER` is unset)
is refused unless `GRANTS_EVIDENCE_ALLOW_DEV=1`; and the nightly check only logs
problems there (re-seeding the local database leaves archived copies of records
that no longer exist, which would otherwise email "missing from the database").

With a create-only (`rcl`) SAS, Azure answers an attempt to overwrite an
existing blob with `403 UnauthorizedBlobOverwrite`; the store treats that as
"already archived" and compares the copies. A delete is refused with
`403 AuthorizationPermissionMismatch`.

## Local testing

`test/grants/run-integration.sh` (Phase 6) tests the archive and the nightly
check against an in-memory stand-in for the container, including simulated
database tampering and deletion. It does not exercise the Azure SDK's network
calls or the lock. To try those locally, run the Azurite emulator, create the
container, and set
`GRANTS_EVIDENCE_CONNECTION_STRING=UseDevelopmentStorage=true` (Azurite does
not enforce immutability policies).
