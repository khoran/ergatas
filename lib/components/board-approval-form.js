/**
 * board-approval-form — Phase 2 UI (lifecycle [2]/[7]). Records a grantee-specific
 * board decision: per-member votes (with recusal), the verbatim exempt-purpose
 * finding, motion text, conditions, delegated scope, and outcome. Supports both
 * new-grant approvals and annual reviews (which chain to a prior approval).
 *
 * INPUT (params): appState, user
 */
import {ensureFields, delegationScopeText} from '../shared/shared-utils';
import alertify from 'alertifyjs';
import {peekBoardIntent, clearBoardIntent} from '../shared/grant-steps';

export function register(){
    const name = "board-approval-form";
    ko.components.register(name, {
        viewModel: function(params){
            const self = this;
            ensureFields(params, ["appState"]);
            self.server = params.appState.server;

            const blankVote = () => ({
                member_name: ko.observable(''), board_role: ko.observable(''),
                vote: ko.observable('approve'), conflict_reason: ko.observable(''),
            });

            self.config = ko.observable({});
            self.attestationText = ko.observable('');
            self.nonProfits = ko.observableArray();

            self.reviewType = ko.observable('new_grant');
            self.granteeOrg = ko.observable('');
            self.country = ko.observable('');
            self.granteeOrg.subscribe(name => {
                const np = self.nonProfits().find(n => n.registered_name === name);
                if (np) self.country(np.country_code);
            });
            self.meetingDate = ko.observable(new Date().toISOString().slice(0, 10));
            self.meetingReference = ko.observable('');
            self.motionText = ko.observable('');

            // link a prior screening / due-diligence record (by record id) and prior approval (for annual)
            self.screeningId = ko.observable('');
            self.dueDiligenceId = ko.observable('');
            self.priorApprovalId = ko.observable('');
            self.screenings = ko.observableArray();
            self.dueDiligence = ko.observableArray();
            self.approvals = ko.observableArray();

            // Only organizations that already have BOTH a screening and a
            // due-diligence record on file are eligible for board review.
            self.eligibleNonProfits = ko.computed(() => {
                const screened = new Set(self.screenings().map(s => s.grantee_org));
                const vetted = new Set(self.dueDiligence().map(d => d.grantee_org));
                return self.nonProfits().filter(np =>
                    screened.has(np.registered_name) && vetted.has(np.registered_name));
            });

            // The prerequisite records are auto-linked: the dropdowns only offer the
            // selected grantee's records (newest first, matching the server's list
            // order) and the newest one is pre-selected. Staff only touch these to
            // pick an older record deliberately.
            const forOrg = list => ko.computed(() =>
                list().filter(r => r.grantee_org === self.granteeOrg()));
            self.orgScreenings = forOrg(self.screenings);
            self.orgDueDiligence = forOrg(self.dueDiligence);
            self.orgApprovals = forOrg(self.approvals);
            self.granteeOrg.subscribe(() => {
                const latest = list => (list()[0] || {}).record_id || '';
                self.screeningId(latest(self.orgScreenings));
                self.dueDiligenceId(latest(self.orgDueDiligence));
                self.priorApprovalId(latest(self.orgApprovals));
            });

            // new-grant terms. No up-front amount or schedule is set (funding is
            // variable, as donations arrive) and the term is always annual, so only
            // the charitable purpose is captured here.
            self.proposedPurpose = ko.observable('');

            // Prefill the charitable purpose from the selected grantee. A shell
            // non-profit means a parent entity handles the donations — the parent
            // is the Grantee on the agreement, so the purpose names the local
            // organization as its project. Otherwise the Grantee IS the selected
            // organization. Manual edits are kept: only an empty field or a prior
            // prefill is overwritten.
            let lastPurposePrefill = '';
            self.granteeOrg.subscribe(name => {
                const np = self.nonProfits().find(n => n.registered_name === name);
                if(!np) return;
                const base = 'salaries and related employment costs of staff carrying out the ministry of ';
                const prefill = np.is_shell
                    ? base + name + ', a project of the Grantee'
                    : base + 'the Grantee';
                if(!self.proposedPurpose().trim() || self.proposedPurpose() === lastPurposePrefill)
                    self.proposedPurpose(prefill);
                lastPurposePrefill = prefill;
            });

            // annual review fields
            self.reportsReceived = ko.observable('');
            self.reportsExpected = ko.observable('');
            self.reconciliationStatus = ko.observable('balanced');
            self.reScreeningResult = ko.observable('clear');
            self.complianceFlags = ko.observableArray();

            // Salary-use reports filed for the review period: those submitted since
            // the prior approval being renewed. They prefill "Reports received" and
            // are listed under the field, each expandable to a read-only view.
            self.orgReports = ko.observableArray([]);
            self.reportsLoading = ko.observable(false);
            self.expandedReportId = ko.observable(null);
            self.priorApproval = ko.computed(() =>
                self.approvals().find(a => a.record_id === self.priorApprovalId()) || null);
            self.periodReports = ko.computed(() => {
                const prior = self.priorApproval();
                const since = prior && prior.timestamp_utc ? new Date(prior.timestamp_utc) : null;
                return self.orgReports().filter(r => !since || new Date(r.timestamp_utc) >= since);
            });
            self.reportsSinceText = ko.computed(() => {
                const prior = self.priorApproval();
                return prior && prior.timestamp_utc
                    ? 'since the prior approval on ' + new Date(prior.timestamp_utc).toISOString().slice(0, 10)
                    : 'on file';
            });
            self.fmtDate = ts => ts ? new Date(ts).toISOString().slice(0, 10) : '';
            self.fmtMoney = n => (n == null || n === '' || isNaN(Number(n))) ? '' : Number(n).toFixed(2);
            self.reportTotals = r => (r && r.data && r.data.totals) || { sent: 0, applied: 0, variance: 0 };
            self.reportLines = r => (r && r.data && Array.isArray(r.data.lines)) ? r.data.lines : [];
            self.toggleReport = r => self.expandedReportId(self.expandedReportId() === r.record_id ? null : r.record_id);

            let lastReportsPrefill = '';
            const prefillReportsReceived = () => {
                if(self.isNewGrant()) return;
                const count = String(self.periodReports().length);
                if(String(self.reportsReceived()).trim() === '' || String(self.reportsReceived()) === lastReportsPrefill)
                    self.reportsReceived(count);
                lastReportsPrefill = count;
            };
            async function loadOrgReports(){
                const org = self.granteeOrg();
                self.expandedReportId(null);
                if(!org){ self.orgReports([]); return; }
                self.reportsLoading(true);
                try{
                    const rows = await self.server.authPostJson("/api/grants/salaryReports", { grantee_org: org });
                    if(org !== self.granteeOrg()) return;   // the selection moved on while loading
                    self.orgReports(Array.isArray(rows) ? rows : []);
                }catch(error){
                    console.error("board form reports load failed", error);
                    self.orgReports([]);
                }finally{
                    self.reportsLoading(false);
                }
            }

            // conditions / delegation
            self.conditions = ko.observableArray([]);
            self.newCondition = ko.observable('');
            self.delegationAuthorized = ko.observable(false);
            // A yearly limit on total disbursements (payments can be monthly,
            // quarterly, …) plus optional other limits in words. The recorded scope
            // wording is generated from both — shown here as a preview.
            self.delegationYearlyCap = ko.observable('');
            self.delegationOtherLimits = ko.observable('');
            self.delegationScopePreview = ko.computed(() => {
                const cap = Number(self.delegationYearlyCap());
                return self.delegationAuthorized() && self.delegationYearlyCap() !== '' && cap > 0
                    ? delegationScopeText(cap, self.delegationOtherLimits()) : '';
            });

            // votes
            self.votes = ko.observableArray([ blankVote() ]);
            self.exemptAffirmed = ko.observable(false);
            self.outcome = ko.observable('approved');
            self.recorded = ko.observable(null);

            self.isNewGrant = ko.computed(() => self.reviewType() === 'new_grant');
            self.heading = ko.computed(() => self.isNewGrant() ? 'Board Review & Approval' : 'Annual Review');
            self.outcomeOptions = ko.computed(() => self.isNewGrant()
                ? ['approved', 'approved_conditions', 'deferred', 'denied']
                : ['renewed', 'modified', 'suspended', 'terminated']);
            // switching review type invalidates the current outcome — reset to the
            // type's default so a stale value can't be submitted
            self.reviewType.subscribe(() => self.outcome(self.outcomeOptions()[0]));

            // annual review: keep the report list and the received count current
            self.granteeOrg.subscribe(loadOrgReports);
            self.periodReports.subscribe(prefillReportsReceived);
            self.reviewType.subscribe(prefillReportsReceived);

            self.tally = ko.computed(() => {
                const t = { approve: 0, oppose: 0, abstain: 0, recuse: 0 };
                self.votes().forEach(v => { if (t[v.vote()] != null) t[v.vote()]++; });
                return t;
            });
            self.present = ko.computed(() => self.votes().filter(v => v.vote() !== 'recuse').length);
            self.quorumMet = ko.computed(() => self.present() >= (Number(self.config().quorum) || 0));

            self.addVote = () => self.votes.push(blankVote());
            self.removeVote = (v) => self.votes.remove(v);
            self.addCondition = () => { if (self.newCondition().trim()) { self.conditions.push(self.newCondition().trim()); self.newCondition(''); } };
            self.removeCondition = (c) => self.conditions.remove(c);
            self.addFlag = () => self.complianceFlags.push({ flag: ko.observable(''), disposition: ko.observable('') });
            self.removeFlag = (f) => self.complianceFlags.remove(f);

            // ---- Prefill from the Ergatas defaults page (grants-defaults) ----
            // The board roster seeds one vote row per member, and the default
            // motion seeds the motion box with {{grantee_org}} filled in from the
            // selected organization. Like the purpose prefill above, the user's
            // own edits are kept: rows are only seeded over the untouched blank
            // row, and the motion is only replaced while empty or still equal to
            // the last prefill.
            self.setPage = params.setPage || null;
            self.editDefaults = () => { if(self.setPage) self.setPage('grants-defaults'); };
            self.defaultMotion = ko.observable('');
            let lastMotionPrefill = '';
            const renderMotion = () =>
                self.defaultMotion().replace(/\{\{\s*grantee_org\s*\}\}/g, self.granteeOrg() || '{{grantee_org}}');
            const prefillMotion = () => {
                if(!self.defaultMotion()) return;
                const prefill = renderMotion();
                if(!self.motionText().trim() || self.motionText() === lastMotionPrefill)
                    self.motionText(prefill);
                lastMotionPrefill = prefill;
            };
            self.granteeOrg.subscribe(prefillMotion);

            const prefillVotes = (members) => {
                const untouched = self.votes().length === 1 &&
                    !self.votes()[0].member_name().trim() && !self.votes()[0].board_role().trim();
                if(!untouched || !members.length) return;
                self.votes(members.map(m => {
                    const v = blankVote();
                    v.member_name(m.name || '');
                    v.board_role(m.role || '');
                    return v;
                }));
            };

            async function loadDefaults(){
                try{
                    const d = await self.server.authPostJson("/api/grants/defaults", {});
                    prefillVotes(d.board_members || []);
                    self.defaultMotion(d.default_motion_text || '');
                    prefillMotion();
                }catch(error){ console.error("board form defaults load failed", error); }
            }

            // Opened from the overview's pipeline list: start in the requested
            // review type; the organization is selected once the lists load.
            const intent = peekBoardIntent();
            if(intent && intent.reviewType) self.reviewType(intent.reviewType);

            async function load(){
                loadDefaults();
                try{
                    self.config(await self.server.authPostJson("/api/grants/governance"));
                    self.attestationText((self.config().attestations || {}).exempt_purpose || '');
                    self.nonProfits(await self.server.authPostJson("/api/grants/nonProfits", {}));
                    self.screenings(await self.server.authPostJson("/api/grants/screenings", {}));
                    self.dueDiligence(await self.server.authPostJson("/api/grants/dueDiligence/list", {}));
                    self.approvals(await self.server.authPostJson("/api/grants/approvals", {}));
                    // select the organization handed over by the overview's pipeline
                    // list (only now that the dropdown's options are loaded)
                    if(intent && intent.granteeOrg) self.granteeOrg(intent.granteeOrg);
                }catch(error){ console.error("board form load failed", error); }
            }
            load();

            // Per-field validation messages. Bound inline next to each field (see
            // the .validation-error-message elements in the template) so the form
            // highlights exactly which field needs attention. Mirrors the server's
            // validate() rules (server stays authoritative).
            const APPROVAL_OUTCOMES = ['approved', 'approved_conditions', 'renewed', 'modified'];
            const CONDITIONAL_OUTCOMES = ['approved_conditions', 'modified'];
            self.fieldErrors = {
                granteeOrg:      ko.observable(''),
                screeningId:     ko.observable(''),
                dueDiligenceId:  ko.observable(''),
                priorApprovalId: ko.observable(''),
                outcome:         ko.observable(''),
                votes:           ko.observable(''),
                quorum:          ko.observable(''),
                exempt:          ko.observable(''),
                conditions:      ko.observable(''),
                delegationYearlyCap: ko.observable(''),
            };

            self.validate = function(){
                const fe = self.fieldErrors;
                Object.keys(fe).forEach(k => fe[k](''));   // clear prior messages
                const outcome = self.outcome();

                if(!self.granteeOrg()) fe.granteeOrg('Select an organization.');
                if(!outcome)           fe.outcome('Choose an outcome.');
                if(!self.votes().some(v => v.member_name() && v.member_name().trim()))
                    fe.votes('Record at least one board member.');

                if(self.isNewGrant()){
                    if(!self.screeningId())    fe.screeningId('Select a screening record.');
                    if(!self.dueDiligenceId()) fe.dueDiligenceId('Select a due-diligence record.');
                } else if(!self.priorApprovalId()){
                    fe.priorApprovalId('Select the approval to renew/amend.');
                }

                if(APPROVAL_OUTCOMES.includes(outcome)){
                    if(!self.quorumMet())
                        fe.quorum('Quorum not met for the recorded votes; an approval/renewal requires quorum.');
                    if(!(self.exemptAffirmed() && self.attestationText() && self.attestationText().trim()))
                        fe.exempt('The exempt-purpose & control finding must be affirmed to approve/renew.');
                }
                if(CONDITIONAL_OUTCOMES.includes(outcome) && self.conditions().length === 0)
                    fe.conditions('A conditional/modified outcome requires at least one condition.');
                if(self.delegationAuthorized() && !(self.delegationYearlyCap() !== '' && Number(self.delegationYearlyCap()) > 0))
                    fe.delegationYearlyCap('Enter the yearly limit (an amount greater than 0).');

                return Object.keys(fe).every(k => !fe[k]());
            };

            // Clear a field's message as soon as the user changes it.
            [['granteeOrg', self.granteeOrg], ['screeningId', self.screeningId],
             ['dueDiligenceId', self.dueDiligenceId], ['priorApprovalId', self.priorApprovalId],
             ['outcome', self.outcome], ['delegationYearlyCap', self.delegationYearlyCap]]
                .forEach(([key, obs]) => obs.subscribe(() => self.fieldErrors[key]('')));
            self.exemptAffirmed.subscribe(() => self.fieldErrors.exempt(''));

            self.submit = async function(){
                if(!self.validate()){
                    alertify.error('Please correct the highlighted fields.');
                    return;
                }
                const data = {
                    conditions: self.conditions(),
                    delegation: {
                        authorized: self.delegationAuthorized(),
                        yearly_cap: self.delegationYearlyCap() === '' ? null : Number(self.delegationYearlyCap()),
                        other_limits: self.delegationOtherLimits(),
                    },
                };
                if(self.isNewGrant()){
                    // Funding has no fixed amount/schedule; the term is always annual.
                    data.proposed_terms = { purpose: self.proposedPurpose(), term: 'annual' };
                } else {
                    data.reports_received = Number(self.reportsReceived());
                    data.reports_expected = Number(self.reportsExpected());
                    data.reconciliation_status = self.reconciliationStatus();
                    data.re_screening = { result: self.reScreeningResult() };
                    data.compliance_flags = self.complianceFlags().map(f => ({ flag: f.flag(), disposition: f.disposition() }));
                }

                const payload = {
                    review_type: self.reviewType(), grantee_org: self.granteeOrg(), country: self.country(),
                    meeting_date: self.meetingDate() || null,
                    meeting_reference: self.meetingReference(), motion_text: self.motionText(),
                    outcome: self.outcome(),
                    ofac_screening_id: self.screeningId() || null,
                    due_diligence_id: self.dueDiligenceId() || null,
                    exempt_purpose_finding: { affirmed: self.exemptAffirmed(), text: self.attestationText() },
                    votes: self.votes().map(v => ({ member_name: v.member_name(), board_role: v.board_role(),
                        vote: v.vote(), conflict_reason: v.conflict_reason() })),
                    data,
                };

                try{
                    let rec;
                    if(!self.isNewGrant() && self.priorApprovalId()){
                        payload.prior_approval_id = self.priorApprovalId();
                        rec = await self.server.authPostJson("/api/grants/boardApproval/revise", payload);
                    } else {
                        rec = await self.server.authPostJson("/api/grants/boardApproval", payload);
                    }
                    self.recorded(rec);
                    clearBoardIntent();
                    alertify.success("Board decision recorded: " + rec.outcome);
                }catch(error){
                    const msg = (error.responseJSON && error.responseJSON.message) || "Could not record decision";
                    console.error("board submit failed", error);
                    alertify.error(msg);
                }
            };
        },
        template: require('./board-approval-form.html'),
    });
}

