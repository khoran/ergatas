
import Stripe from 'stripe';
import fs from 'fs';
import { AppError } from './app-error.js';
import * as utils from './utils.js';
import { emailFromSession, metadataFromSession, subscriptionIdFromSession } from './checkout-session-fields.js';
import { isNotableSubscriptionChange, describeSubscriptionChange } from './subscription-change-notice.js';
import { buildStripeReviewChecks, summarizeBankAccounts } from './stripe-account-review.js';

var stripe;

function getStripe(){
    if(stripe == null){
        const private_key = process.env.STRIPE_SECRET_KEY;
        stripe = Stripe(private_key);
    }
    return stripe;
}

export async function makeDonation(data){
    const domain = process.env.DOMAIN;
    const email= data.email;
    const worker_name = data.worker_name;
    const donor_name = data.donor_name;
    const amount = data.amount;
    const address= data.address;
    const phone = data.phone;
    const donation_type=data.donation_type;
    const missionary_profile_key= data.missionary_profile_key;
    const return_url = data.return_url || `https://${domain}` ;
  
    console.info("creating stripe session for worker ",missionary_profile_key);
    try{

        const accountHeader = await getConnectedAccountHeader(missionary_profile_key);
        console.info("found stripe account "+JSON.stringify(accountHeader)+" for MPK "+missionary_profile_key);

        const customer = await getStripeCustomer(donor_name,email,address,phone,accountHeader);
        const product = await getOrCreateProduct(worker_name,missionary_profile_key,accountHeader);
        const accountInfo = await connectedAccountInfo(accountHeader);

        console.info("account info:", accountInfo);

        // Resolve the settlement currency to create the session in. The donor may pick one of the
        // org's settleable currencies (donation_settings.stripe_currencies); anything outside that
        // set falls back to the account default. Adaptive Pricing still localizes on top of this.
        const { org } = await getOrgForProfile(missionary_profile_key);
        const allowedCurrencies = (org && org.donation_settings && org.donation_settings.stripe_currencies) || [];
        const currency = resolveDonationCurrency(data.currency, accountInfo.currency, allowedCurrencies);

        var  sessionData = {
            ui_mode: "embedded",
            // include the profile key so the redirect-return handler can resolve the connected
            // account and retrieve the session (connected-account sessions need the account header).
            return_url: `${return_url}?session_id={CHECKOUT_SESSION_ID}&mpk=${missionary_profile_key}`,
            redirect_on_completion: "if_required",
            customer: customer.id,
  
           metadata:{
                missionary_profile_key:missionary_profile_key,
                worker_name: worker_name,
                donation_type: donation_type,
                product: product.id,
                unit_amount:amount,
                currency: currency,
            },
        }


        if(donation_type=="one-time"){
            console.info("one time donation")
            sessionData.mode = "payment";
            sessionData.submit_type="donate";
            sessionData.payment_method_types = paymentMethodsForCurrency(accountInfo.payment_method_types, currency);
            sessionData.payment_method_options= {
                acss_debit: {
                    mandate_options: {
                        payment_schedule:  'sporadic',
                        transaction_type: 'personal',  // Optional: 'personal' or 'business'
                    },
                },
            };
 
            sessionData.line_items= [
                {
                    price_data:{
                        currency: currency,
                        product: product.id,
                        unit_amount:amount,
                    },
                    quantity: 1
                },
            ];
        }else if(donation_type==="recurring"){
            console.info("recurring donation")

            sessionData.mode = "setup";
            sessionData.payment_method_types = paymentMethodsForCurrency(accountInfo.subscription_payment_types, currency);

            if(sessionData.payment_method_types && sessionData.payment_method_types.includes("acss_debit"))
                sessionData.payment_method_options= {
                    acss_debit:{
                        currency: currency,
                        mandate_options:{
                            default_for:["invoice","subscription"],
                            transaction_type:"personal",
                        }
                    }
                };
            sessionData.currency = currency;
        }

        // Test-mode only: if the donor email carries a Stripe "+location_XX" suffix, create the
        // session with customer_email (instead of an attached customer, which Stripe won't allow
        // alongside customer_email) so Adaptive Pricing simulates that country's currency. Lets us
        // preview local-currency presentment for embedded Checkout without a VPN.
        const testMode = (process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test");
        if(testMode && /\+location_[A-Za-z]{2}@/i.test(email || "")){
            delete sessionData.customer;
            sessionData.customer_email = email;
            console.info("test-mode Adaptive Pricing location simulation via customer_email:", email);
        }

        console.info("session data: ",JSON.stringify(sessionData,null,"  "));

        const session = await getStripe().checkout.sessions.create(sessionData,accountHeader);

        //console.info("session created, url: "+session.url);
        console.info("session : ",JSON.stringify(session,null," "));
        return {
            client_secret:session.client_secret,
            stripeAccount:accountHeader && accountHeader.stripeAccount,
            currency: currency,
        };

    }catch(error){
        console.info("Stripe Error: ",error);
        throw error;
    }


}
async function getConnectedAccountHeader(missionary_profile_key){
    const stripeAccount = await getStripeAccountForProfile(missionary_profile_key);
    return stripeAccount ? {stripeAccount} : undefined;
}
// Resolves a missionary profile's organization in one place. Returns {profile, org};
// either may be null when not found — callers do their own null-handling.
async function getOrgForProfile(missionary_profile_key){
    const db = await utils.getServerDB();
    const profile = await db.getDisplayProfileByKey(missionary_profile_key);
    if(!profile)
        return { profile: null, org: null };
    const org = await db.getOrganization(profile.data.organization_key);
    return { profile, org };
}
//Returns the connected stripe account id for the given missionary profile's organization,
//  or null if there isn't one. Used to pass the Stripe-Account header on retrieve calls.
export async function getStripeAccountForProfile(missionary_profile_key){
    const { org } = await getOrgForProfile(missionary_profile_key);
    if(org && org.stripe_account )
        return org.stripe_account;

    return null;
}
async function connectedAccountInfo(accountHeader){
    if(!accountHeader) // no connected account in use
        return {
            currency: "usd",
        };
    
    const accountId = accountHeader.stripeAccount;
    const blacklist = ["us_bank_transfer","sepa_bank_transfer" ];

    const account = await getStripe().accounts.retrieve(accountId, {
        stripeAccount: accountId
    });
    const name_replacements={
        us_bank_account_ach:  "us_bank_account"
    }
    console.info("account: ",account);

    const activePaymentMethods = Object.entries(account.capabilities).
                filter(cap=>cap[0].includes("_payments") && cap[1]==="active"). //keep only active payment methods
                map(cap =>cap[0].replace("_payments","") ).  //get name by removing '_payments'
                filter(payment_name => ! blacklist.includes(payment_name)).  //exclude certain names
                map(payment_name => name_replacements[payment_name] || payment_name );  //change some names

    const validForSubscriptions=["card","acss_debit","us_bank_account"];

    return {
        country: account.country,
        currency: account.default_currency,
        payment_method_types: activePaymentMethods,
        subscription_payment_types: activePaymentMethods.filter(method => validForSubscriptions.includes(method)),
     }
}
// Payment methods that only support a fixed set of currencies. Methods not listed here are
// treated as currency-agnostic and always kept. Used to drop incompatible methods when the
// donor picks a non-default settlement currency, so session creation doesn't fail.
const CURRENCY_SPECIFIC_PAYMENT_METHODS = {
    acss_debit: ["cad","usd"],
    us_bank_account: ["usd"],
    au_becs_debit: ["aud"],
    bacs_debit: ["gbp"],
    sepa_debit: ["eur"],
};
function paymentMethodsForCurrency(methods, currency){
    const cur = String(currency || "").toLowerCase();
    return (methods || []).filter(method =>{
        const allowed = CURRENCY_SPECIFIC_PAYMENT_METHODS[method];
        return !allowed || allowed.includes(cur);
    });
}
// Validate a donor-requested currency against the org's settleable currencies. Returns a lowercase
// currency code: the request when it's the account default or in the allowed set, else the default.
function resolveDonationCurrency(requested, defaultCurrency, allowedCurrencies){
    const fallback = String(defaultCurrency || "usd").toLowerCase();
    if(!requested)
        return fallback;
    const req = String(requested).toLowerCase();
    const allowed = (allowedCurrencies || []).map(c => String(c).toLowerCase());
    if(req === fallback || allowed.includes(req))
        return req;
    console.info(`requested donation currency '${req}' not in allowed set [${allowed}]; falling back to '${fallback}'`);
    return fallback;
}
export async function handleStripeEvent(body,sig,isConnect = false){
    const endpointSecret = isConnect ? process.env.STRIPE_CONNECT_WEBHOOK_SECRET_KEY : process.env.STRIPE_WEBHOOK_SECRET_KEY;
    let event;

    //console.info(" webook secret: ",endpointSecret);
    //console.info("sig: ",sig);
    //console.info("body: ",body);

    try {
        if(body.account != null && body.type != null)
            event = body;  //connect account events dom't see to be encrypted for some reason
        else
            event = Stripe.webhooks.constructEvent(body, sig, endpointSecret);
    } catch (err) {
        console.error("Stripe event error: ",err.message);
        throw new AppError(`Webhook Error: ${err.message}`);
    }

    console.info("handling a stripe "+(isConnect? "connect ":"")+"event "+event.type+", acct: "+event.account);

    //console.info("got stripe event ",event);
    const obj=event.data.object;

    switch (event.type) {
        case 'checkout.session.completed': //maybe where we send the receipt. check that payment_status = paid
        case 'checkout.session.async_payment_succeeded':
            //console.info("got stripe completion event ",event);
            if(obj.payment_status==="paid"){
                //console.info(JSON.stringify(event,null," "));
                if(obj.mode==="payment")
                    await sendReceipt(obj,event.account);
                else if(obj.mode==="subscription")
                    await sendSubscriptionNotice(obj,event.account);
            }else{
                console.info("checkout.session.completed, but not paid");
                await sendDonationAck(obj,event.account);

                if(obj.mode==="setup"){
                    console.info("got finished checkout in SETUP mode")
                    await finishSubscriptionSetup(obj);
                }
            }
            break;
        case 'invoice.payment_succeeded':
            await sendSubscriptionNotice(obj,event.account);
            break;
        case 'invoice.payment_failed':
        case 'checkout.session.async_payment_failed':
            console.info("async payment failed: ",obj);
            await sendFailureNotice(obj,event.account);
            break;
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted':
        case 'customer.subscription.paused':
        case 'customer.subscription.resumed':
            await sendSubscriptionChangeNotice(event);
            break;
        case 'account.updated':
        case 'account.external_account.created':
        case 'account.external_account.updated':
        case 'account.external_account.deleted':
            // bank accounts (or the default currency) may have changed;
            // refresh the detected no-exchange currencies for this org
            await syncStripeCurrenciesForAccount(event.account);
            break;

        default:
            console.info(`Unhandled event type ${event.type}`);
            //await utils.sendEmail({
            //    from: "information@ergatas.org",
            //    to: "information@ergatas.org",
            //    subject: "Unhandled stripe event",
            //    text: JSON.stringify(event),
            //})
    }

}
// Tell the site admin whenever a recurring donation is set up, changed, paused or canceled.
// Failures here must not fail the webhook: Stripe would retry the event and re-run whatever
// else the handler did for it.
async function sendSubscriptionChangeNotice(event){
    try{
        if(!isNotableSubscriptionChange(event)){
            console.info("ignoring routine subscription update "+event.id);
            return;
        }

        const subscription = event.data.object;
        const accountHeader = event.account ? {stripeAccount: event.account} : undefined;
        const domain = process.env.DOMAIN;
        const metadata = subscription.metadata || {};
        var extra = {};

        if(metadata.missionary_profile_key && domain)
            extra.profileUrl = `https://${domain}/profile-detail/${metadata.missionary_profile_key}`;

        if(subscription.customer){
            try{
                const customer = await getStripe().customers.retrieve(subscription.customer,accountHeader);
                extra.donorEmail = customer.email;
                extra.donorName = customer.name;
            }catch(error){
                console.error("could not look up customer "+subscription.customer+" for subscription notice",error);
            }
        }

        const notice = describeSubscriptionChange(event,extra);
        await utils.sendEmail({
            from: "information@"+process.env.MAIL_DOMAIN,
            to: utils.siteAdminEmail,
            subject: notice.subject,
            text: notice.text,
        });
        console.info("sent subscription change notice for "+event.type+", sub "+subscription.id);
    }catch(error){
        console.error("failed to send subscription change notice for event "+(event && event.id),error);
    }
}
export async function markTxPaid(possible_transaction_key){
    console.info("marking tx "+possible_transaction_key+" as paid");
    await (await utils.getServerDB()).updatePossibleTransaction(possible_transaction_key,{ paid: true });
}
//'StripeId' is what we store in the database. It can be either a payment intent, or a subscription.
export async function getCustomerFromStripeId(stripeId, stripeAccount = null){
    const details = await getStripeTxDetails(stripeId, stripeAccount);
    return details && details.customer;
}
//The customer and currency of a payment intent or subscription. Returns null for an unknown
//stripeId type; customer is null when there's no attached customer.
export async function getStripeTxDetails(stripeId, stripeAccount = null){
    console.info("getting customer from stripe id "+stripeId);
    const accountHeader = stripeAccount ? {stripeAccount} : undefined;
    var stripeObj;
    if(stripeId.startsWith("pi_")){
        stripeObj = await getStripe().paymentIntents.retrieve(stripeId, accountHeader);
    }else if(stripeId.startsWith("sub_")){
        stripeObj = await getStripe().subscriptions.retrieve(stripeId, accountHeader);
    }else{
        console.error("unknown stripeId type: "+stripeId);
        return null;
    }

    var customer = null;
    if(stripeObj.customer == null)
        console.error("failed to find customer from stripe id "+stripeId);
    else
        customer = await getStripe().customers.retrieve(stripeObj.customer, accountHeader);

    return { customer, currency: stripeObj.currency };
}

export async function getDonor(stripe_id, customer_id=null, stripeAccount=null) {
    let customerId = customer_id;
    if (!customerId && stripe_id) {
        const customer = await getCustomerFromStripeId(stripe_id, stripeAccount);
        if (!customer) return null;
        customerId = customer.id;
    }
    if (!customerId) return null;

    // Try to get existing donor
    let donor = await (await utils.getServerDB()).getDonorByCustomerId(customerId);
    if (!donor) { // Insert new donor
        donor = await (await utils.getServerDB()).insertDonor({stripe_customer_id: customerId});
    }
    return donor ? donor.donor_key : null;
}






// Returns the org's configured monthly billing day (1-31) for the profile's organization,
// or null if none is set / it cannot be determined.
async function getOrgBillingDay(missionary_profile_key){
    try{
        const { org } = await getOrgForProfile(missionary_profile_key);
        const day = org.donation_settings && org.donation_settings.billing_day_of_month;
        return day ? parseInt(day) : null;
    }catch(e){
        console.error("error getting billing day from org settings: ",e);
        return null;
    }
}

async function finishSubscriptionSetup(obj){
    console.info("finishing subscription after SETUP",obj);
    //start of recurring donation, should have payment method setup by this point.
    //get setup intent, customer,
    const customerId = obj.customer;
    const metadata = obj.metadata;
    const setupIntentId = obj.setup_intent;
    const accountHeader = await getConnectedAccountHeader(metadata.missionary_profile_key);

    const setupIntent = await getStripe().setupIntents.retrieve(setupIntentId,accountHeader);
    console.info("fetched setupIntent: ",setupIntent);
    //const mandate = await getStripe().mandates.retrieve(setupIntent.mandate,accountHeader);
    //console.info("mandate: ",mandate);

    const billingDay = (await getOrgBillingDay(metadata.missionary_profile_key)) ?? 15;

    const subscription = await getStripe().subscriptions.create({
        customer: customerId,
        default_payment_method:setupIntent.payment_method,
        payment_behavior:"allow_incomplete",
        proration_behavior:"none",

        metadata: metadata,
        items: [
                {
                    price_data:{
                        currency: obj.currency  || metadata.currency,
                        product: metadata.product,
                        unit_amount:metadata.unit_amount,
                        recurring:{
                            interval: "month"
                        }
                    },
                    quantity: 1
                },
            ],
        billing_cycle_anchor_config: {
            day_of_month: billingDay
        },
        expand:["latest_invoice"]
        },accountHeader);

    console.info("created subscription: ",subscription);
}

async function getStripeCustomer(donor_name,email, address,phone,accountHeader){
    var results = await getStripe().customers.list({
        email:email,
        limit: 1,
    },accountHeader);
    if(results.data != null && results.data.length != null && results.data.length > 0){
        console.info("found stripe customer for email "+email);
        return results.data[0];
    }else{ //create a new customer
        console.info("create a new customer with email "+email);
        var options = {email:email};
        if(donor_name != null)
            options.name = donor_name;
        if(phone != null)
            options.phone = phone;
        if(address != null)
            options.address = address;
       
        console.info("new customer options: ",options);
        const customer = await getStripe().customers.create(options,accountHeader);
        console.info("new customer: ",customer);
        return customer;
    }
    //console.info("no stripe customer found with email "+email);
    //return null;
}




function getPaymentMethod(pi){
    const charge = pi && pi.latest_charge;
    if(charge != null && charge.payment_method_details != null){
        var method = "";
        if(charge.payment_method_details.type === "card")
            method = charge.payment_method_details.card.brand;
        else
            method = charge.payment_method_details.type;

        if(charge.payment_method_details[charge.payment_method_details.type] &&
                charge.payment_method_details[charge.payment_method_details.type].last4 )
            method = method+" - "+charge.payment_method_details[charge.payment_method_details.type].last4;

        return method;
    }else
        throw new AppError("Could not find payment method for pi ",pi && pi.id);
}
function getReceiptUrl(pi){
    return pi && pi.latest_charge && pi.latest_charge.receipt_url;
}
// The worker a donation was for. Invoice webhooks only carry a snapshot of the subscription's
// metadata, which can lack worker_name (older subscriptions, newer API shapes), so fall back to
// the subscription itself and then to the profile.
async function resolveWorkerName(obj,metadata,accountHeader){
    if(metadata && metadata.worker_name)
        return metadata.worker_name;
    var missionary_profile_key = metadata && metadata.missionary_profile_key;
    try{
        const subscriptionId = subscriptionIdFromSession(obj);
        if(subscriptionId != null){
            const subscription = await getStripe().subscriptions.retrieve(subscriptionId,accountHeader);
            const subMetadata = subscription.metadata || {};
            if(subMetadata.worker_name)
                return subMetadata.worker_name;
            missionary_profile_key = missionary_profile_key || subMetadata.missionary_profile_key;

            //the product is created per worker (getOrCreateProduct) and records the name too
            const item = subscription.items && subscription.items.data && subscription.items.data[0];
            const productId = item && item.price && item.price.product;
            if(productId){
                const product = typeof productId === "string"
                    ? await getStripe().products.retrieve(productId,accountHeader)
                    : productId;
                const productMetadata = product.metadata || {};
                if(productMetadata.worker_name)
                    return productMetadata.worker_name;
                missionary_profile_key = missionary_profile_key || productMetadata.missionary_profile_key;
            }
        }
        if(missionary_profile_key){
            const profile = await (await utils.getServerDB()).getDisplayProfileByKey(missionary_profile_key);
            const name = profile && profile.data &&
                [profile.data.first_name,profile.data.last_name].filter(Boolean).join(" ");
            if(name)
                return name;
        }
    }catch(error){
        console.error("could not resolve worker name for "+(obj && obj.id),error);
    }
    return null;
}
function itemDescription(worker_name){
    return worker_name ? "Ministry of "+worker_name : "Ergatas donation";
}
async function sendSubscriptionNotice(checkoutSession,stripeAccount){

    try{

        console.info("sending stripe subscription notice. session: ",checkoutSession);
        const accountHeader = {stripeAccount};
        const metadata = metadataFromSession(checkoutSession);
        const missionary_profile_key = metadata.missionary_profile_key;
        const worker_name= await resolveWorkerName(checkoutSession,metadata,accountHeader);
        const email = emailFromSession(checkoutSession);
        var amount, id,created, receipt_url,portal_url,payment_method;

        const subscription = await getStripe().subscriptions.retrieve(subscriptionIdFromSession(checkoutSession),accountHeader);
        console.info("subscription: ",subscription);

        id = subscription.id;
        amount = subscription.plan.amount / 100.0;
        created = subscription.created;

        //record before the receipt check: the donation happened whether or not we send the receipt
        const txNum = await recordDonation(amount, "recurring", id,missionary_profile_key,stripeAccount);

        if(! await isReceiptEnabled(missionary_profile_key)){
            console.info("subscription receipt disabled for org of missionary profile "+missionary_profile_key);
            await sendNoReceiptNotice(checkoutSession);
            return;
        }

        portal_url = await getStripePortalLink(checkoutSession.customer,accountHeader);

        var data = {
            receipt_number: txNum,
            amount_paid: formatMoney(amount, checkoutSession.currency),
            date_paid:  (new Date(created*1000)).toLocaleDateString(),
            item_description: itemDescription(worker_name),
            portal_url: portal_url,
            title: `Your Ergatas Support Commitment`,
        };

        data.preview = `Support Commitment from Ergatas [#${data.receipt_number}]. Commitment ${data.amount_paid} Date ${data.date_paid}`;

        await utils.sendTemplatedEmail("subscription_notice",email,data);

    }catch(error){
        console.error("failed to send stripe subscription notice for checkout session "+(checkoutSession && checkoutSession.id),error);
        throw error;
    }

}

function ordinal(n){
    const s = ["th","st","nd","rd"], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

export function formatMoney(amount,currency="USD"){
    return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: currency,
    }).format(amount);
}

async function sendDonationAck(checkoutSession){
    try{
        const email = checkoutSession.email || checkoutSession.customer_details.email;
        // Mailgun only runs its Handlebars template engine when the message carries at least
        // one variable; an empty payload makes it deliver the raw {{#if}} tags. Always include
        // a dummy variable so the template is rendered even when no payment day is sent.
        const variables = { _render: true };
        if(checkoutSession.mode === "setup" && checkoutSession.metadata){
            const billingDay = (await getOrgBillingDay(checkoutSession.metadata.missionary_profile_key)) ?? 15;
            variables.payment_day = billingDay;                  // e.g. 15
            variables.payment_day_ordinal = ordinal(billingDay); // e.g. "15th"
        }
        await utils.sendTemplatedEmail("donation_setup",email,variables);
    }catch(error){
        console.error("failed to send stripe ack email for unpaid donation "+(checkoutSession && checkoutSession.id),error);
        throw error;
    }
}
async function sendReceipt(checkoutSession,stripeAccount){

    try{
        console.info("sending stripe receipt. session: ",checkoutSession);
        const missionary_profile_key = checkoutSession.metadata.missionary_profile_key;
        const worker_name= checkoutSession.metadata.worker_name;
        const email  = checkoutSession.email || checkoutSession.customer_details.email;
        var amount, id,created, receipt_url,paymentMethod;

        const paymentIntent = await getStripe().paymentIntents.retrieve(checkoutSession.payment_intent,{expand: ['latest_charge']},{stripeAccount: stripeAccount});
        console.info("got payment intent: ",paymentIntent);

        id = paymentIntent.id;
        amount = paymentIntent.amount / 100.0;
        created = paymentIntent.created;

        //record before the receipt check: the donation happened whether or not we send the receipt
        const txNum = await recordDonation(amount, "one-time", id,missionary_profile_key,stripeAccount);

        if(! await isReceiptEnabled(missionary_profile_key)){
            console.info("receipt disabled for org of missionary profile "+missionary_profile_key);
            await sendNoReceiptNotice(checkoutSession);
            return;
        }

        receipt_url = getReceiptUrl(paymentIntent);
        paymentMethod = getPaymentMethod(paymentIntent);

        var data = {
            receipt_number: txNum,
            amount_paid: formatMoney(amount, paymentIntent.currency),
            date_paid:  (new Date(created*1000)).toLocaleDateString(),
            payment_method: paymentMethod,
            item_description: itemDescription(worker_name),
            receipt_url: receipt_url,
            title: `Your Ergatas receipt`,
        };

        data.preview = `Receipt from Ergatas [#${data.receipt_number}]. Amount paid ${data.amount_paid} Date paid ${data.date_paid}`;
        console.info("data:",data);
       
        await utils.sendTemplatedEmail("receipt",email,data);

    }catch(error){
        console.error("failed to send stripe receipt for checkout session "+(checkoutSession && checkoutSession.id),error);
        throw error;
    }
}
async function sendFailureNotice(checkoutSession,stripeAccount){

    try{
        console.info("sending stripe failure notice. session: ",checkoutSession);
        const accountHeader = {stripeAccount};
        //const missionary_profile_key = checkoutSession.metadata.missionary_profile_key;
        const metadata = metadataFromSession(checkoutSession) || {};
        const worker_name= await resolveWorkerName(checkoutSession,metadata,accountHeader);
        const email = emailFromSession(checkoutSession);
        const subscriptionId = subscriptionIdFromSession(checkoutSession);
        var amount, created, paymentMethod,message,portal_url;



        if(checkoutSession.payment_intent != null){
            const paymentIntent = await getStripe().paymentIntents.retrieve(checkoutSession.payment_intent,{expand: ['latest_charge']},accountHeader);
            console.info("got payment intent: ",paymentIntent);

            amount = paymentIntent.amount / 100.0;
            created = paymentIntent.created;
            paymentMethod = getPaymentMethod(paymentIntent);

            if(paymentIntent.last_payment_error && paymentIntent.last_payment_error.message){
                message = paymentIntent.last_payment_error.message;
            }else{
                message= "We were unable to process your payment.";
            }


        }else if(subscriptionId != null){
            const subscription = await getStripe().subscriptions.retrieve(subscriptionId,accountHeader);
            console.info("subscription: ",subscription);

            try{
                const invoice = await getStripe().invoices.retrieve(subscription.latest_invoice,accountHeader);
                console.info("invoice: ",invoice);

                const charge = await getStripe().charges.retrieve(invoice.charge,accountHeader);
                console.info("charge: ",charge);
                message = charge.failure_message;

                const paymentIntent = await getStripe().paymentIntents.retrieve(invoice.payment_intent,accountHeader);
                paymentMethod = getPaymentMethod(paymentIntent);
            }catch(error){
                console.error("failed to get invoice or charge for failed subscription payment",subscriptionId);
                message= "We were unable to process your payment.";
            }

            amount = subscription.plan.amount / 100.0;
            created = subscription.created;
            portal_url = await getStripePortalLink(checkoutSession.customer,accountHeader);
        }

        var data = {
            amount_paid: formatMoney(amount,metadata.currency || checkoutSession.currency),
            date_paid:  (new Date(created*1000)).toLocaleDateString(),
            payment_method: paymentMethod,
            item_description: itemDescription(worker_name),
            title: `Payment Failed`,
            message: message,
            portal_url: portal_url,
        };


        data.preview = `Ergatas payment error. Amount ${data.amount_paid}, Date ${data.date_paid}`;

        await utils.sendTemplatedEmail("payment_failure",email,data);

    }catch(error){
        console.error("failed to send stripe receipt for checkout session "+(checkoutSession && checkoutSession.id),error);
        throw error;
    }
}
async function sendNoReceiptNotice(checkoutSession){

    try{
        console.info("sending no receipt notice. session: ",checkoutSession);

        const metadata = metadataFromSession(checkoutSession);
        const missionary_profile_key = metadata.missionary_profile_key;
        const worker_name= metadata.worker_name;
        const email = emailFromSession(checkoutSession);
        //amount should be formatted as a currency 
        const amount = formatMoney(metadata.unit_amount/100.0,metadata.currency);

        const is_monthly = metadata.donation_type === "recurring";

        const { org } = await getOrgForProfile(missionary_profile_key);
        const organization_name = org.display_name;

        var data = {
            worker_name: worker_name,
            amount: amount,
            is_monthly: is_monthly,
            organization_name: organization_name,
        };

        await utils.sendTemplatedEmail("donation_notice_no_receipt",email,data);

    }catch(error){
        console.error("failed to send no receipt notice for checkout session "+(checkoutSession && checkoutSession.id),error);
    }
}
async function isReceiptEnabled(missionary_profile_key){
    console.info("checking if receipt is enabled for missionary profile "+missionary_profile_key);
    const { profile, org } = await getOrgForProfile(missionary_profile_key);

    if(!profile) return true; //default to sending receipt if something isn't right

    if(!org) return true; //default to sending receipt if something isn't right

    //default to true if not set
    return org.donation_settings== null 
           || org.donation_settings.send_receipt== null 
           || org.donation_settings.send_receipt === true;
}
async function recordDonation(amount,donation_type,stripe_id,missionary_profile_key,stripeAccount=null){

    try{
        //see if we already have this tx recorded
        let ptx = await (await utils.getServerDB()).getPossibleTransactionByStripeId(stripe_id);
        if(ptx == null){

            //getDonor returns the donor_key scalar (or null when there's no attached customer,
            //e.g. sessions created with customer_email). null is fine here — the tx is recorded
            //and a later reconciliation pass backfills donor_key (see populate-donor-key below).
            let donor_key = await getDonor(stripe_id, null, stripeAccount);
            ptx = (await (await utils.getServerDB()).insertPossibleTransaction(
                        missionary_profile_key,
                        amount,
                        donation_type,
                        stripe_id,
                        true,
                        donor_key));
        }else{
            console.info("possible transaction already recorded for stripe_id "+stripe_id);
        }

        console.info("possible tx recorded: ",ptx);

        //with stripe connect the money went straight to the agency's account, so there is no
        //manual transfer to wait for before telling the worker.
        if(stripeAccount != null && !ptx.paid)
            await markConnectTxPaid(ptx.possible_transaction_key, stripe_id);

        return ptx.possible_transaction_key;
    }catch(error){
        console.error("Failed to record TX for stripe session "+stripe_id+" to DB: ",error); 
        throw error;
    }
}
// The automatic version of the "Mark Paid" button on the reports page: set paid and send the
// worker their donation notice. Only the call that actually flips paid sends the notice, since the
// first payment of a subscription arrives as two webhooks (checkout + invoice) that can race.
// Failures are logged rather than thrown so they don't fail the webhook; the tx then just shows
// as unpaid on the reports page and can be marked paid by hand.
async function markConnectTxPaid(possible_transaction_key, stripe_id){
    try{
        const db = await utils.getServerDB();
        const changed = await db.markPossibleTransactionPaid(possible_transaction_key);
        if(changed == null || changed.length === 0){
            console.info("tx "+possible_transaction_key+" already marked as paid");
            return;
        }
        console.info("marked stripe connect tx "+possible_transaction_key+" as paid");

        const donation = (await db.getDonationsByStripeIds([stripe_id]))[0];
        if(donation == null || donation.external_user_id == null){
            console.error("no worker user found for tx "+possible_transaction_key+", donation notice not sent");
            return;
        }
        await utils.sendDonationNotice(possible_transaction_key, donation.external_user_id);
    }catch(error){
        console.error("failed to mark stripe connect tx "+possible_transaction_key+" as paid or notify worker",error);
    }
}
async function getStripePortalLink(customerId,accountHeader){
    const portal = await getStripe().billingPortal.sessions.create(
                            {customer: customerId,
                             expand:["configuration"]},accountHeader);

    console.info("portal: ",portal);
    try{
        return portal.configuration.login_page.url;
    }catch(error){
        console.error("failed to get portal login url: ",error);
        return "/";
    }
        
}

async function getOrCreateProduct(worker_name, missionary_profile_key,accountHeader){
    try{
        const domain = "https://"+process.env.DOMAIN;
        var product;
        const searchResults = await getStripe().products.search({
            query: `active:'true' AND metadata['missionary_profile_key']:'${missionary_profile_key}'`,
        },accountHeader);
        console.info("product search resuls: ",searchResults);
        if(searchResults.data.length > 0){
            console.info("found existing product");
            return searchResults.data[0]; //just grab first one
        }else{ //create a new product
            console.info("creating a new product");

            var profile = (await (await utils.getServerDB()).getDisplayProfileByKey(missionary_profile_key));
            var images = [];
            if(profile.data.picture_url != null && profile.data.picture_url !== "")
                images.push(`${process.env.BUCKET_BASE_URL}/${process.env.UPLOAD_BUCKET}/${profile.data.picture_url}`);

            console.info("got picture_url: ",images);
            return  await getStripe().products.create({
                name: `Ministry of ${worker_name}`,
                metadata:{
                    missionary_profile_key: missionary_profile_key,
                    worker_name: worker_name,
                    organization_key: profile.data.organization_key,
                },
                images:images,
                //[ "https://ergatasstorage.blob.core.windows.net/dev-public-content/3da6d672-4cce-4ac7-9f9a-141ed25cfe1b/headshot3.jpg", ],
                url:`https://${domain}/profile-detail/${missionary_profile_key}`,
            },accountHeader);
        }
    }catch(error){
        console.error("failed to get or create stripe product: ",error);
        throw error;
    }
}

export async function checkoutSessionStatus(checkoutSessionId, missionary_profile_key){
    // The session may have been created on a connected account; retrieving it then requires the
    // same Stripe-Account header, otherwise Stripe reports "no such checkout session".
    const accountHeader = await getConnectedAccountHeader(missionary_profile_key);
    const session = await getStripe().checkout.sessions.retrieve(checkoutSessionId, accountHeader);
    console.info("session status: ",session && session.status);
    const metadata = session && session.metadata || {};

    //When the payment didn't complete (status "open"), surface the decline/failure reason so the
    //client can tell the donor why. Only payment-mode sessions have a payment_intent; setup-mode
    //(recurring) has none, so this stays null there.
    let payment_error = null;
    if(session.status === "open" && session.payment_intent){
        try{
            const pi = await getStripe().paymentIntents.retrieve(session.payment_intent, accountHeader);
            payment_error = pi && pi.last_payment_error ? pi.last_payment_error.message : null;
        }catch(error){
            console.warn("could not retrieve payment intent for failure detail: ",error.message);
        }
    }

    //return the amount/profile so the client can fire a confirmed-donation event on the
    //redirect-return completion path (session.js). amount is in the major currency unit;
    //metadata.unit_amount is set in cents by makeDonation.
    //client_secret + stripeAccount let the client re-mount embedded checkout when status is "open"
    //(redirect-based payment methods that returned without completing).
    return {
        status: session.status,
        missionary_profile_key: metadata.missionary_profile_key,
        amount: metadata.unit_amount != null ? Number(metadata.unit_amount)/100 : undefined,
        donation_type: metadata.donation_type,
        client_secret: session.client_secret,
        stripeAccount: accountHeader && accountHeader.stripeAccount,
        payment_error: payment_error,
    };
}

// Detect which currencies a connected account can receive without an exchange:
// the currencies of its external bank accounts plus its default currency.
// Result is written to donation_settings.stripe_currencies on the non_profit,
// leaving all other donation_settings keys (including the manually chosen
// native_currencies) untouched.
export async function syncStripeCurrencies(non_profit_key, stripe_account, donation_settings = null){
    try{
        if(!stripe_account)
            return;
        console.info(`syncing stripe currencies for non_profit ${non_profit_key}, account ${stripe_account}`);
        const accountHeader = {stripeAccount: stripe_account};
        const account = await getStripe().accounts.retrieve(stripe_account, accountHeader);
        const bankAccounts = await getStripe().accounts.listExternalAccounts(stripe_account,
            {object: "bank_account", limit: 100}, accountHeader);

        var currencies = (bankAccounts.data || []).map(bank => bank.currency);
        if(account.default_currency)
            currencies.push(account.default_currency);
        currencies = [...new Set(currencies.filter(c => c != null).map(c => c.toUpperCase()))].sort();

        // The account's settlement currency: the base currency donations are created in and
        // the one Adaptive Pricing localizes from. Stored uppercase alongside stripe_currencies.
        const settlement_currency = account.default_currency ? account.default_currency.toUpperCase() : null;

        if(donation_settings == null){
            const nonProfit = await (await utils.getServerDB()).getNonProfit(non_profit_key);
            donation_settings = (nonProfit && nonProfit.donation_settings) || {};
        }
        const existing = donation_settings.stripe_currencies || [];
        const existingSettlement = donation_settings.settlement_currency || null;
        if(JSON.stringify(existing) === JSON.stringify(currencies) && existingSettlement === settlement_currency){
            console.info(`stripe currencies unchanged for non_profit ${non_profit_key}: ${currencies}`);
            return currencies;
        }
        donation_settings = Object.assign({},donation_settings,{stripe_currencies: currencies, settlement_currency});
        await (await utils.getServerDB()).updateNonProfit(non_profit_key,{donation_settings});
        console.info(`updated stripe currencies for non_profit ${non_profit_key}: ${currencies}`);
        return currencies;
    }catch(error){
        console.error(`failed to sync stripe currencies for non_profit ${non_profit_key}: `,error.message);
    }
}
export async function syncStripeCurrenciesForAccount(stripe_account){
    try{
        if(!stripe_account)
            return;
        const nonProfit = await (await utils.getServerDB()).getNonProfitByStripeAccount(stripe_account);
        if(!nonProfit){
            console.info(`no non_profit found with stripe account ${stripe_account}, skipping currency sync`);
            return;
        }
        return await syncStripeCurrencies(nonProfit.non_profit_key,stripe_account,nonProfit.donation_settings);
    }catch(error){
        console.error(`failed to sync stripe currencies for account ${stripe_account}: `,error.message);
    }
}
export async function syncAllStripeCurrencies(){
    console.info("syncing stripe currencies for all non profits with stripe accounts");
    const nonProfits = await (await utils.getServerDB()).nonProfitsWithStripeAccounts();
    for(const nonProfit of (nonProfits || [])){
        await syncStripeCurrencies(nonProfit.non_profit_key,nonProfit.stripe_account,nonProfit.donation_settings);
    }
    console.info("finished syncing stripe currencies");
}

export async function populateDonorKeys(){
    console.info("populating donor keys for existing possible transactions");
    let transactions = await (await utils.getServerDB()).getAllStripeTransactions();
    //filter out donor_key === null
    transactions = transactions.filter(tx => tx.donor_key === null);
    console.info(`found ${transactions.length} transactions to update`);
    for(const tx of transactions){
        try{
            const stripeAccount = await getStripeAccountForProfile(tx.missionary_profile_key);
            const donor_key = await getDonor(tx.stripe_id, null, stripeAccount);
            if(donor_key){
                await (await utils.getServerDB()).updatePossibleTransaction(tx.possible_transaction_key, {donor_key});
                console.info(`updated tx ${tx.possible_transaction_key} with donor_key ${donor_key}`);
            }
        }catch(error){
            console.error(`failed to populate donor_key for tx ${tx.possible_transaction_key}:`, error.message);
        }
    }
    console.info("finished populating donor keys");
}

export async function customerDetails(customerIds,stripe_account) {
    let accountHeader = undefined;
    if(stripe_account != null)
         accountHeader = {stripeAccount: stripe_account};
    
    // Retrieve customers concurrently; keep the per-id try/catch so one failed
    // lookup yields an {id, error} entry instead of aborting the whole batch.
    const entries = await Promise.all(customerIds.map(async id => {
        try {
            const customer = await getStripe().customers.retrieve(id,accountHeader);
            return [id, {
                id: customer.id,
                name: customer.name,
                email: customer.email,
                phone: customer.phone,
                address: customer.address,
            }];
        } catch (error) {
            console.error(`Error retrieving customer ${id}:`, error);
            return [id, {
                id: id,
                error: error.message,
            }];
        }
    }));
    return Object.fromEntries(entries);
}

const connectReturnPaths = ["dashboard/manage-org","org-application"];

export async function createConnectOnboardingLink(organization_key,email,returnPath){
    const domain = process.env.DOMAIN;

    if( ! connectReturnPaths.includes(returnPath))
        throw new AppError("invalid return path: "+returnPath);

    const org = await (await utils.getServerDB()).getOrganization(organization_key);
    if(org == null)
        throw new AppError("no organization found for key "+organization_key);

    var accountId = org.stripe_account;
    if(accountId == null || accountId === ""){
        console.info("creating new stripe connect account for organization "+organization_key);
        const account = await getStripe().accounts.create({
            type: "standard",
            email: email,
            metadata:{
                organization_key: organization_key,
                non_profit_key: org.non_profit_key,
            },
        });
        accountId = account.id;
        //persist immediately so an abandoned onboarding resumes this same account
        await (await utils.getServerDB()).updateNonProfit(org.non_profit_key,{stripe_account: accountId});
        console.info("created stripe account "+accountId+" for organization "+organization_key);

        try{
            await utils.sendEmail({
                from: "information@ergatas.org",
                to: "information@ergatas.org",
                subject: "New Stripe account connected for "+org.name,
                text: "A new Stripe connected account has been created and set for an organization.\n\n"+
                      "Organization: "+org.name+" (organization_key "+organization_key+
                        ", non_profit_key "+org.non_profit_key+")\n"+
                      "Organization status: "+org.status+"\n"+
                      "Stripe account: "+accountId+"\n"+
                      "Started by: "+email+"\n",
            });
        }catch(error){
            //don't block onboarding if the notification fails
            console.error("failed to send stripe account notification email: ",error);
        }
    }

    const baseUrl = `https://${domain}/${returnPath}?organization_key=${organization_key}&stripe_onboarding=`;
    const link = await getStripe().accountLinks.create({
        account: accountId,
        type: "account_onboarding",
        return_url: baseUrl+"return",
        refresh_url: baseUrl+"refresh",
    });
    return {url: link.url};
}

export async function connectAccountStatus(organization_key){
    const org = await (await utils.getServerDB()).getOrganization(organization_key);
    if(org == null)
        throw new AppError("no organization found for key "+organization_key);

    if(org.stripe_account == null || org.stripe_account === "")
        return {connected: false};

    const account = await getStripe().accounts.retrieve(org.stripe_account);
    return {
        connected: true,
        stripe_account: org.stripe_account,
        details_submitted: account.details_submitted === true,
        charges_enabled: account.charges_enabled === true,
        requirements_due: (account.requirements && account.requirements.currently_due) || [],
    };
}
//---- org review: does the connected account belong to the org's legal entity? ----

// stripe_account -> {at, fingerprints:[...]} so reviewing several pending orgs doesn't
// re-list every connected account's bank accounts each time.
const bankFingerprintCache = new Map();
const BANK_FP_TTL_MS = 15*60*1000;

async function bankFingerprints(stripe_account){
    const hit = bankFingerprintCache.get(stripe_account);
    if(hit && Date.now() - hit.at < BANK_FP_TTL_MS)
        return hit.fingerprints;
    let fingerprints = [];
    try{
        const list = await getStripe().accounts.listExternalAccounts(stripe_account,{limit: 20});
        fingerprints = (list.data || []).map(ba => ba.fingerprint).filter(Boolean);
    }catch(error){
        console.warn("could not list external accounts for "+stripe_account+": "+error.message);
    }
    bankFingerprintCache.set(stripe_account,{at: Date.now(), fingerprints});
    return fingerprints;
}

// other connected accounts (on any non-profit) that pay out to one of these fingerprints
async function findSharedBankAccounts(stripe_account,fingerprints){
    if(fingerprints.length === 0) return [];
    const nonProfits = await (await utils.getServerDB()).nonProfitsWithStripeAccounts();
    const others = [...new Set((nonProfits||[]).map(np => np.stripe_account))]
        .filter(a => a && a !== stripe_account);
    const shared = [];
    const BATCH = 8;
    for(let i=0; i<others.length; i+=BATCH){
        const batch = others.slice(i,i+BATCH);
        const results = await Promise.all(batch.map(a => bankFingerprints(a)));
        results.forEach((fps,j) => {
            if(fps.some(fp => fingerprints.includes(fp)))
                shared.push({stripe_account: batch[j],
                    non_profit_key: (nonProfits.find(np => np.stripe_account === batch[j])||{}).non_profit_key});
        });
    }
    return shared;
}

export async function stripeAccountReview(organization_key){
    const org = await (await utils.getServerDB()).getOrganization(organization_key);
    if(org == null)
        throw new AppError("no organization found for key "+organization_key);
    if(org.stripe_account == null || org.stripe_account === "")
        return {connected: false};

    const account = await getStripe().accounts.retrieve(org.stripe_account);
    const bankAccounts = summarizeBankAccounts(account);
    const fingerprints = bankAccounts.map(b => b.fingerprint).filter(Boolean);
    let duplicates = [];
    try{
        duplicates = await findSharedBankAccounts(org.stripe_account,fingerprints);
    }catch(error){
        console.error("shared bank account check failed for "+org.stripe_account,error);
    }
    const company = account.company || {};
    const profile = account.business_profile || {};
    const testMode = (process.env.STRIPE_SECRET_KEY || "").startsWith("sk_test");

    return {
        connected: true,
        stripe_account: account.id,
        dashboard_url: "https://dashboard.stripe.com/"+(testMode ? "test/" : "")+"connect/accounts/"+account.id,
        type: account.type,
        country: account.country,
        created: account.created,
        business_type: account.business_type || null,
        email: account.email || null,
        company: {
            name: company.name || null,
            phone: company.phone || null,
            address: company.address || null,
            tax_id_provided: company.tax_id_provided === true,
        },
        business_profile: {
            name: profile.name || null,
            url: profile.url || null,
            mcc: profile.mcc || null,
            support_email: profile.support_email || null,
            support_phone: profile.support_phone || null,
        },
        statement_descriptor: (account.settings && account.settings.payments && account.settings.payments.statement_descriptor) || null,
        bank_accounts: bankAccounts.map(({fingerprint, ...rest}) => rest),
        checks: buildStripeReviewChecks(account,{
            name: org.name,                              // registered legal name
            dba_name: org.dba_name || org.display_name,  // name the org goes by on Ergatas
            website: org.website,
            contact_email: org.contact_email,
        },duplicates),
    };
}

//---- donor-side lookups (a logged in user who has given to workers) ----

//Donations settle either on the platform account (orgs with no connected account) or on the
//org's own connected account, so a donor's customer records can live in any of them. Returns
//the full set of accounts to search, with null standing for the platform account.
async function donationAccounts(){
    const accounts = [null];
    try{
        const nonProfits = await (await utils.getServerDB()).nonProfitsWithStripeAccounts();
        (nonProfits || []).forEach( np => {
            if(np.stripe_account && ! accounts.includes(np.stripe_account))
                accounts.push(np.stripe_account);
        });
    }catch(error){
        console.error("failed to list connected accounts for donor lookup: ",error);
    }
    return accounts;
}

//Find every stripe customer with this email address, across the platform and all connected
//accounts. Returns [{id, stripe_account, name, email}]; stripe_account is null on the platform.
export async function findCustomersByEmail(email){
    if(email == null || email === "") return [];

    const accounts = await donationAccounts();
    const perAccount = await Promise.all(accounts.map( async account =>{
        const accountHeader = account ? {stripeAccount: account} : undefined;
        try{
            const results = await getStripe().customers.list({email: email, limit: 100},accountHeader);
            return (results.data || []).map( c => ({
                id: c.id,
                stripe_account: account,
                name: c.name,
                email: c.email,
            }));
        }catch(error){
            //a connected account we can no longer read shouldn't sink the whole lookup
            console.error("failed to search customers on account "+account+": "+error.message);
            return [];
        }
    }));
    return perAccount.flat();
}

//Point every stripe customer with oldEmail at newEmail, so a donor's history and
//subscriptions follow them when they change their account email.
export async function changeCustomerEmail(oldEmail,newEmail){
    const customers = await findCustomersByEmail(oldEmail);
    for(const customer of customers){
        const accountHeader = customer.stripe_account ? {stripeAccount: customer.stripe_account} : undefined;
        try{
            await getStripe().customers.update(customer.id,{email: newEmail},accountHeader);
        }catch(error){
            console.error(`failed to change email of customer ${customer.id} on account ${customer.stripe_account}: `+error.message);
        }
    }
    return customers.length;
}

//statuses worth showing a "manage your subscription" link for
const MANAGEABLE_SUBSCRIPTION_STATUSES = ["active","trialing","past_due","unpaid","paused"];

//A donation is only ever charged once per invoice, but our possible_transactions table keys a
//recurring gift on the subscription id, so it holds a single row at the original amount no matter
//how many months have been billed. Anything that has to be accurate about money actually given -
//the giving history and the tax receipt - therefore comes from stripe's charges, not our table.
//Returns succeeded, non-refunded charges (net of partial refunds) across all of the donor's
//customer records, newest first.
export async function donorCharges(customers){
    const perCustomer = await Promise.all((customers || []).map( async customer =>{
        const accountHeader = customer.stripe_account ? {stripeAccount: customer.stripe_account} : undefined;
        try{
            const charges = await getStripe().charges.list(
                {customer: customer.id, limit: 100, expand: ["data.invoice"]},accountHeader)
                .autoPagingToArray({limit: 1000});

            return (charges || [])
                .filter( charge => charge.paid && charge.status === "succeeded")
                .map( charge =>{
                    //partial refunds reduce what was actually given; fully refunded gifts drop out
                    const net = (charge.amount - (charge.amount_refunded || 0)) / 100;
                    return {
                        id: charge.id,
                        customer_id: customer.id,
                        stripe_account: customer.stripe_account,
                        created: charge.created,
                        amount: net,
                        currency: charge.currency,
                        receipt_url: charge.receipt_url,
                        //what our own records are keyed on: a subscription id for recurring
                        //gifts (via the invoice), otherwise the payment intent
                        stripe_id: subscriptionIdForCharge(charge) || charge.payment_intent || null,
                        donation_type: subscriptionIdForCharge(charge) ? "recurring" : "one-time",
                    };
                })
                .filter( charge => charge.amount > 0);
        }catch(error){
            console.error("failed to list charges for customer "+customer.id+": "+error.message);
            return [];
        }
    }));
    return perCustomer.flat().sort( (a,b) => b.created - a.created);
}

//the invoice field moved under parent.subscription_details in later api versions; read both
function subscriptionIdForCharge(charge){
    const invoice = charge && charge.invoice;
    if(invoice == null || typeof invoice === "string") return null;
    const subscription = invoice.subscription ||
        (invoice.parent && invoice.parent.subscription_details && invoice.parent.subscription_details.subscription);
    if(subscription == null) return null;
    return typeof subscription === "string" ? subscription : subscription.id;
}

//The donor-facing view of a subscription, shared by the list and the amount-update endpoint.
function summarizeSubscription(sub,customerId,stripeAccount){
    const item = sub.items && sub.items.data && sub.items.data[0];
    const price = item && item.price;
    return {
        id: sub.id,
        customer_id: customerId,
        stripe_account: stripeAccount || null,
        status: sub.status,
        cancel_at_period_end: sub.cancel_at_period_end,
        current_period_end: sub.current_period_end,
        //amounts come back in the currency's minor unit
        amount: price && price.unit_amount != null ? price.unit_amount / 100 : null,
        currency: price && price.currency,
        interval: price && price.recurring && price.recurring.interval,
        worker_name: sub.metadata && sub.metadata.worker_name,
        missionary_profile_key: sub.metadata && sub.metadata.missionary_profile_key,
    };
}

//Recurring donations the given customers currently have, flattened across accounts.
export async function donorSubscriptions(customers){
    const perCustomer = await Promise.all((customers || []).map( async customer =>{
        const accountHeader = customer.stripe_account ? {stripeAccount: customer.stripe_account} : undefined;
        try{
            const results = await getStripe().subscriptions.list(
                {customer: customer.id, status: "all", limit: 100},accountHeader);
            return (results.data || [])
                .filter( sub => MANAGEABLE_SUBSCRIPTION_STATUSES.includes(sub.status))
                .map( sub => summarizeSubscription(sub,customer.id,customer.stripe_account));
        }catch(error){
            console.error("failed to list subscriptions for customer "+customer.id+": "+error.message);
            return [];
        }
    }));
    return perCustomer.flat();
}

//One-time link into stripe's billing portal, where a donor can change the amount or payment
//method, or pause/cancel. Re-checks the customer's email against the logged in user so a
//customer id from the client can't be used to open someone else's portal.
export async function donorPortalLink(email,customerId,stripeAccount){
    if(email == null || email === "" || customerId == null)
        throw new AppError("missing email or customer id for portal link");

    const accountHeader = stripeAccount ? {stripeAccount} : undefined;
    const customer = await getStripe().customers.retrieve(customerId,accountHeader);

    if(customer == null || customer.email == null ||
            customer.email.toLowerCase() !== email.toLowerCase()){
        console.warn("refusing portal link: customer "+customerId+" doesn't belong to "+email);
        throw new AppError("that customer does not belong to you");
    }

    const portal = await getStripe().billingPortal.sessions.create({
        customer: customerId,
        return_url: `https://${process.env.DOMAIN}/dashboard`,
    },accountHeader);

    return portal.url;
}

//The stripe billing portal can only swap between pre-registered Price objects, and our
//subscriptions are created with inline price_data (see finishSubscriptionSetup), so changing
//the giving amount is done here instead: the item's price_data is rewritten in place, keeping
//the same product, currency, interval and billing cycle anchor.
const MIN_DONATION_AMOUNT = 1;
const MAX_DONATION_AMOUNT = 100000;

export async function updateDonorSubscriptionAmount(email,subscriptionId,stripeAccount,amount){
    if(email == null || email === "" || subscriptionId == null)
        throw new AppError("missing email or subscription id");

    const value = Number(amount);
    if(!isFinite(value) || value < MIN_DONATION_AMOUNT || value > MAX_DONATION_AMOUNT)
        throw new AppError(`donation amount must be between ${MIN_DONATION_AMOUNT} and ${MAX_DONATION_AMOUNT}`);

    const accountHeader = stripeAccount ? {stripeAccount} : undefined;
    const subscription = await getStripe().subscriptions.retrieve(subscriptionId,accountHeader);

    if(subscription == null)
        throw new AppError("no such subscription");
    if(! MANAGEABLE_SUBSCRIPTION_STATUSES.includes(subscription.status))
        throw new AppError("that donation is no longer active");

    //same ownership check as donorPortalLink: a subscription id from the client is only
    //actionable if its customer's email is the logged in user's.
    const customerId = typeof subscription.customer === "string" ?
                            subscription.customer : subscription.customer && subscription.customer.id;
    const customer = await getStripe().customers.retrieve(customerId,accountHeader);
    if(customer == null || customer.email == null ||
            customer.email.toLowerCase() !== email.toLowerCase()){
        console.warn("refusing subscription update: "+subscriptionId+" doesn't belong to "+email);
        throw new AppError("that donation does not belong to you");
    }

    const item = subscription.items && subscription.items.data && subscription.items.data[0];
    const price = item && item.price;
    if(item == null || price == null)
        throw new AppError("could not find the price on that donation");

    //matches how the amount was set at creation time (metadata.unit_amount is in minor units)
    const unit_amount = Math.round(value * 100);
    const product = typeof price.product === "string" ? price.product : price.product && price.product.id;

    console.info("updating subscription "+subscriptionId+" to "+unit_amount+" "+price.currency);

    const updated = await getStripe().subscriptions.update(subscriptionId,{
        items: [{
            id: item.id,
            quantity: item.quantity || 1,
            price_data: {
                currency: price.currency,
                product: product,
                unit_amount: unit_amount,
                recurring: {interval: (price.recurring && price.recurring.interval) || "month"},
            },
        }],
        //the new amount takes effect on the next invoice; don't bill or credit a partial month
        proration_behavior: "none",
        metadata: Object.assign({},subscription.metadata,{unit_amount: String(unit_amount)}),
    },accountHeader);

    return summarizeSubscription(updated,customerId,stripeAccount || null);
}
