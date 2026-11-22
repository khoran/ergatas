// Pure helpers that turn a Stripe connected-account object into reviewer-facing
// checks for the pending-organizations page. The goal is to judge whether the
// account belongs to the organization's legal entity rather than to an individual
// who connected a personal account. No Stripe calls here so it can be unit tested.

// MCCs that fit a charity / ministry. Anything else is worth a second look.
const NONPROFIT_MCCS = {
    "8398": "Charitable and social service organizations",
    "8661": "Religious organizations",
};
const FREE_MAIL_DOMAINS = new Set([
    "gmail.com","googlemail.com","yahoo.com","hotmail.com","outlook.com","live.com",
    "msn.com","aol.com","icloud.com","me.com","mac.com","protonmail.com","proton.me",
    "gmx.com","mail.com","yandex.com","zoho.com",
]);
const LEGAL_SUFFIXES = new Set([
    "the","inc","incorporated","corp","corporation","co","company","llc","ltd","limited",
    "foundation","org","of",
]);

export function normalizeOrgName(name){
    if(!name) return "";
    return name.toLowerCase()
        .replace(/&/g," and ")
        .replace(/[^a-z0-9 ]/g," ")
        .split(/\s+/)
        .filter(w => w && !LEGAL_SUFFIXES.has(w))
        .join(" ");
}

export function hostOf(urlOrHost){
    if(!urlOrHost) return null;
    let s = String(urlOrHost).trim().toLowerCase();
    if(!/^[a-z]+:\/\//.test(s)) s = "http://"+s;
    try{
        return new URL(s).hostname.replace(/^www\./,"");
    }catch(e){
        return null;
    }
}

// true when host is domain or a subdomain of it (either direction, so
// "give.theorg.org" vs "theorg.org" matches).
function sameSite(a,b){
    if(!a || !b) return false;
    return a === b || a.endsWith("."+b) || b.endsWith("."+a);
}

function check(label,status,detail){
    return {label,status,detail};
}

/**
 * account: Stripe Account object (with external_accounts expanded/listed)
 * org: { name (registered legal name), dba_name, website, contact_email }
 * duplicates: [{ organization_key?, non_profit_key, stripe_account, last4 }] other
 *             connected accounts paying out to the same bank fingerprint
 */
export function buildStripeReviewChecks(account,org,duplicates=[]){
    const checks = [];
    const company = account.company || {};
    const profile = account.business_profile || {};
    const req = account.requirements || {};

    // --- entity type
    const bt = account.business_type;
    if(bt === "non_profit" || bt === "company" || bt === "government_entity")
        checks.push(check("Business type","pass",bt));
    else if(bt === "individual")
        checks.push(check("Business type","fail","individual: a personal account, not an organization"));
    else
        checks.push(check("Business type","warn",bt ? bt : "not provided"));

    // --- legal name vs application. Stripe matches company.name + EIN against the IRS.
    const appNames = [org.name, org.dba_name].filter(Boolean);
    const stripeName = company.name;
    if(!stripeName){
        checks.push(check("Legal name","warn","no company name on the Stripe account"));
    }else{
        const sn = normalizeOrgName(stripeName);
        const exact = appNames.some(n => normalizeOrgName(n) === sn);
        const partial = !exact && sn && appNames.some(n => {
            const an = normalizeOrgName(n);
            return an && (an.includes(sn) || sn.includes(an));
        });
        const detail = `Stripe: "${stripeName}"  /  application: ${appNames.map(n => `"${n}"`).join(" or ") || "(none)"}`;
        checks.push(check("Legal name", exact ? "pass" : partial ? "warn" : "fail", detail));
    }

    // --- tax id provided and not stuck in verification
    const taxReqs = [].concat(req.currently_due||[], req.past_due||[], req.pending_verification||[])
        .filter(r => r.startsWith("company.tax_id"));
    const taxErrors = (req.errors||[]).filter(e => (e.requirement||"").startsWith("company.tax_id"));
    if(company.tax_id_provided !== true)
        checks.push(check("EIN / tax ID","fail","no tax ID provided"));
    else if(taxErrors.length > 0)
        checks.push(check("EIN / tax ID","fail","provided, but verification failed: "+taxErrors.map(e=>e.reason).join("; ")));
    else if(taxReqs.length > 0)
        checks.push(check("EIN / tax ID","warn","provided, still outstanding: "+taxReqs.join(", ")));
    else
        checks.push(check("EIN / tax ID","pass","provided; Stripe has no outstanding tax ID requirements"));

    // --- overall account standing
    const due = [].concat(req.currently_due||[], req.past_due||[]);
    if(req.disabled_reason)
        checks.push(check("Account standing","fail","disabled: "+req.disabled_reason));
    else if(due.length > 0)
        checks.push(check("Account standing","warn","requirements due: "+due.join(", ")));
    else if(!account.charges_enabled || !account.payouts_enabled)
        checks.push(check("Account standing","warn",
            `charges ${account.charges_enabled ? "enabled" : "disabled"}, payouts ${account.payouts_enabled ? "enabled" : "disabled"}`));
    else
        checks.push(check("Account standing","pass","charges and payouts enabled, nothing due"));

    // --- login email domain
    const emailDomain = account.email && account.email.includes("@") ? account.email.split("@").pop().toLowerCase() : null;
    const orgSite = hostOf(org.website);
    const stripeSite = hostOf(profile.url);
    if(!emailDomain)
        checks.push(check("Login email","warn","not visible"));
    else if(sameSite(emailDomain,orgSite) || sameSite(emailDomain,stripeSite))
        checks.push(check("Login email","pass",account.email+" (matches org website domain)"));
    else if(FREE_MAIL_DOMAINS.has(emailDomain))
        checks.push(check("Login email","warn",account.email+" (free email provider)"));
    else
        checks.push(check("Login email","warn",account.email+" (domain differs from org website)"));

    // --- website on Stripe profile vs application
    if(!stripeSite)
        checks.push(check("Website","warn","no website on the Stripe profile"));
    else if(sameSite(stripeSite,orgSite))
        checks.push(check("Website","pass",profile.url));
    else
        checks.push(check("Website","warn",`Stripe: ${profile.url}  /  application: ${org.website || "(none)"}`));

    // --- merchant category
    const mcc = profile.mcc;
    if(mcc && NONPROFIT_MCCS[mcc])
        checks.push(check("Merchant category","pass",`${mcc}: ${NONPROFIT_MCCS[mcc]}`));
    else
        checks.push(check("Merchant category","warn",mcc ? `${mcc} (not a charity/religious code)` : "not set"));

    // --- payout bank reused by another organization
    if(duplicates.length > 0)
        checks.push(check("Payout bank shared","fail",
            "same bank account is used by "+duplicates.map(d => d.stripe_account).join(", ")));
    else
        checks.push(check("Payout bank shared","pass","no other connected account uses this bank account"));

    return checks;
}

// Bank account facts worth showing the reviewer, to compare against a bank letter.
export function summarizeBankAccounts(account){
    const list = (account.external_accounts && account.external_accounts.data) || [];
    return list.map(ba => ({
        object: ba.object,
        bank_name: ba.bank_name || null,
        routing_number: ba.routing_number || null,
        last4: ba.last4 || null,
        account_holder_name: ba.account_holder_name || null,
        account_holder_type: ba.account_holder_type || null,
        status: ba.status || null,
        country: ba.country || null,
        currency: ba.currency || null,
        default_for_currency: ba.default_for_currency === true,
        fingerprint: ba.fingerprint || null,
    }));
}
