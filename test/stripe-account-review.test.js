import chai from 'chai';
const expect = chai.expect;

import { buildStripeReviewChecks, summarizeBankAccounts, normalizeOrgName, hostOf }
    from '../lib/server/stripe-account-review.js';

function account(overrides = {}){
    return Object.assign({
        id: "acct_1",
        business_type: "non_profit",
        email: "treasurer@goodmission.org",
        charges_enabled: true,
        payouts_enabled: true,
        company: { name: "Good Mission Inc.", tax_id_provided: true },
        business_profile: { url: "https://www.goodmission.org", mcc: "8398" },
        requirements: { currently_due: [], past_due: [], pending_verification: [], errors: [], disabled_reason: null },
        external_accounts: { data: [{ object: "bank_account", bank_name: "BANK", routing_number: "110000000",
                                      last4: "6789", fingerprint: "fp1", status: "verified",
                                      account_holder_name: null, account_holder_type: null }] },
    }, overrides);
}
const org = { name: "Good Mission", dba_name: "", website: "goodmission.org" };
const byLabel = checks => Object.fromEntries(checks.map(c => [c.label, c]));

describe("stripe account review checks", function(){
    it("passes everything for a clean non-profit account", function(){
        const checks = buildStripeReviewChecks(account(), org);
        checks.forEach(c => expect(c.status, c.label+": "+c.detail).to.equal("pass"));
    });
    it("fails an individual account", function(){
        expect(byLabel(buildStripeReviewChecks(account({business_type: "individual"}), org))["Business type"].status)
            .to.equal("fail");
    });
    it("fails a legal name that doesn't match, warns on a partial match", function(){
        const other = account({company: {name: "John Smith", tax_id_provided: true}});
        expect(byLabel(buildStripeReviewChecks(other, org))["Legal name"].status).to.equal("fail");
        const partial = account({company: {name: "Good Mission International", tax_id_provided: true}});
        expect(byLabel(buildStripeReviewChecks(partial, org))["Legal name"].status).to.equal("warn");
    });
    it("matches the DBA name too", function(){
        const a = account({company: {name: "GMI Holdings LLC", tax_id_provided: true}});
        expect(byLabel(buildStripeReviewChecks(a, {...org, dba_name: "GMI Holdings"}))["Legal name"].status)
            .to.equal("pass");
    });
    it("flags missing or failed tax ID", function(){
        const none = account({company: {name: "Good Mission", tax_id_provided: false}});
        expect(byLabel(buildStripeReviewChecks(none, org))["EIN / tax ID"].status).to.equal("fail");
        const bad = account({requirements: {currently_due: ["company.tax_id"], past_due: [], pending_verification: [],
            errors: [{requirement: "company.tax_id", reason: "TIN does not match name"}]}});
        const c = byLabel(buildStripeReviewChecks(bad, org))["EIN / tax ID"];
        expect(c.status).to.equal("fail");
        expect(c.detail).to.contain("TIN does not match");
    });
    it("warns on a free-mail login, other MCC and website mismatch", function(){
        const a = account({email: "someone@gmail.com", business_profile: {url: "myshop.com", mcc: "5734"}});
        const c = byLabel(buildStripeReviewChecks(a, org));
        expect(c["Login email"].status).to.equal("warn");
        expect(c["Merchant category"].status).to.equal("warn");
        expect(c["Website"].status).to.equal("warn");
    });
    it("fails when the payout bank is shared with another account", function(){
        const c = byLabel(buildStripeReviewChecks(account(), org, [{stripe_account: "acct_2"}]));
        expect(c["Payout bank shared"].status).to.equal("fail");
        expect(c["Payout bank shared"].detail).to.contain("acct_2");
    });
    it("fails a disabled account", function(){
        const a = account({requirements: {currently_due: [], past_due: [], errors: [], disabled_reason: "rejected.fraud"}});
        expect(byLabel(buildStripeReviewChecks(a, org))["Account standing"].status).to.equal("fail");
    });
    it("normalizes names and hosts", function(){
        expect(normalizeOrgName("The Good Mission, Inc.")).to.equal("good mission");
        expect(hostOf("https://www.Example.org/give")).to.equal("example.org");
        expect(hostOf("example.org")).to.equal("example.org");
        expect(hostOf(null)).to.equal(null);
    });
    it("summarizes bank accounts", function(){
        const [b] = summarizeBankAccounts(account());
        expect(b).to.include({routing_number: "110000000", last4: "6789", fingerprint: "fp1"});
    });
});
