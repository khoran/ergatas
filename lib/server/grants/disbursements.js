// ============================================================================
// Disbursement records (Phase 5, lifecycle [5]).
//
// Records monthly disbursements WITHIN the board-delegated scope. Enforces:
//   - the linked board approval is current (status 'final') and is an approval
//     outcome (not deferred/denied/suspended/terminated),
//   - delegation was authorized, and
//   - the calendar year's total stays within the delegated yearly limit
//     (approvals recorded before yearly limits carry a per-disbursement
//     monthly_cap, which is still enforced as it was).
// Anything outside scope requires a fresh board decision. Does NOT move money.
//
// NOTE: salary reports no longer prefill "sent" from these records — they use the
// org's actual donations (see lib/server/grants/donations.js). This module now
// serves the board-cap-enforcement / internal-ledger role only. `sentForPeriod` is
// retained for the /api/grants/disbursements/sum staff endpoint.
// ============================================================================
import * as records from './records.js';
import * as board from './board.js';
import { ensureFields } from '../../shared/shared-utils.js';

const APPROVAL_OUTCOMES = new Set(['approved', 'approved_conditions', 'renewed', 'modified']);

async function assertWithinScope(token, payload) {
    const approval = await board.getApproval(token, payload.board_approval_id);
    if (!approval) throw new Error('unknown board approval');
    if (approval.status !== 'final')
        throw new Error('the linked board approval is superseded; use the current approval');
    if (!APPROVAL_OUTCOMES.has(approval.outcome))
        throw new Error('the linked board decision (' + approval.outcome + ') does not authorize disbursement');

    const delegation = (approval.data && approval.data.delegation) || {};
    if (!delegation.authorized)
        throw new Error('this approval did not delegate disbursement authority; a fresh board decision is required');

    const amount = Number(payload.amount);
    if (delegation.yearly_cap != null) {
        // Total for the calendar year the payment falls in, across this grantee's
        // recorded disbursements, must stay within the yearly limit.
        const year = disbursementYear({ ...payload, timestamp_utc: new Date().toISOString() });
        const prior = await listDisbursements(token, payload.grantee_org) || [];
        const used = prior.filter(d => disbursementYear(d) === year)
                          .reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
        if (used + amount > Number(delegation.yearly_cap))
            throw new Error('amount ' + amount + ' would bring ' + year + ' disbursements to ' + (used + amount) +
                ', over the delegated yearly limit of ' + delegation.yearly_cap + ' (' + used +
                ' already disbursed in ' + year + '); a fresh board decision is required');
    } else if (delegation.monthly_cap != null && amount > Number(delegation.monthly_cap)) {
        throw new Error('amount ' + amount + ' exceeds the delegated monthly cap of ' +
                        delegation.monthly_cap + '; a fresh board decision is required');
    }

    return approval;
}

// The calendar year a disbursement counts toward: when it was sent, else when it
// was scheduled, else when it was recorded.
export function disbursementYear(d) {
    return String(d.sent_date || d.scheduled_date || d.timestamp_utc || '').slice(0, 4);
}

export async function recordDisbursement(token, req, payload) {
    ensureFields(payload, ['grantee_org', 'board_approval_id', 'amount']);
    await assertWithinScope(token, payload);
    return records.createRecord({
        table: 'disbursement', token, req, status: 'recorded',
        record: {
            grantee_org: payload.grantee_org,
            board_approval_id: payload.board_approval_id,
            reporting_period: payload.reporting_period || null,
            amount: Number(payload.amount),
            currency: payload.currency || 'USD',
            allocation: payload.allocation || [],
            method: payload.method || null,
            scheduled_date: payload.scheduled_date || null,
            sent_date: payload.sent_date || null,
            note: payload.note || null,
        },
    });
}

export async function listDisbursements(token, granteeOrg, period) {
    return records.listRecords({ table: 'disbursement', token,
        filters: { status: 'recorded', grantee_org: granteeOrg, reporting_period: period } });
}

export async function getDisbursement(token, recordId) {
    return records.getRecord({ table: 'disbursement', recordId, token });
}

/**
 * Sum disbursed amounts for a grantee+period, with a per-employee/role breakdown
 * from each disbursement's allocation — used to pre-fill a salary report's "sent".
 */
export async function sentForPeriod(token, granteeOrg, period) {
    const rows = await listDisbursements(token, granteeOrg, period);
    const byEmployee = {};
    let total = 0;
    for (const d of rows || []) {
        total += Number(d.amount) || 0;
        for (const a of (d.allocation || [])) {
            const key = a.employee || a.role || 'unallocated';
            byEmployee[key] = (byEmployee[key] || 0) + (Number(a.amount) || 0);
        }
    }
    return { total: Math.round(total * 100) / 100, byEmployee };
}
