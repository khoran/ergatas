/**
 * Stripe facts + automated checks used to judge whether an organization's connected
 * Stripe account belongs to its legal entity (see lib/server/stripe-account-review.js).
 * Requires the organization_review role (enforced by /api/stripeAccountReview).
 *
 * INPUT
 * ------
 *      - organization_key: value or observable; reloads when an observable changes
 *      - server: server api object
 */
const CHECK_STYLE = {
    pass: {icon: "fas fa-check-circle",         css: "text-success"},
    warn: {icon: "fas fa-exclamation-triangle", css: "text-warning"},
    fail: {icon: "fas fa-times-circle",         css: "text-danger"},
};

function decorate(review){
    if(review && review.connected){
        review.checks = (review.checks || []).map( c => ({...c, ...(CHECK_STYLE[c.status] || CHECK_STYLE.warn)}));
        review.failCount = review.checks.filter(c => c.status === "fail").length;
        review.warnCount = review.checks.filter(c => c.status === "warn").length;
        review.createdText = review.created ? new Date(review.created*1000).toLocaleDateString() : "";
        const a = review.company && review.company.address;
        review.addressText = a ? [a.line1,a.line2,a.city,a.state,a.postal_code,a.country].filter(Boolean).join(", ") : "";
    }
    return review;
}

export function register(){
    const name="stripe-review-panel";
    ko.components.register(name, {
        viewModel: function(params){
            const self = this;
            self.review = ko.observable(null);
            self.error = ko.observable(null);
            self.loading = ko.observable(false);

            let latestKey = null;
            const load = async (organization_key) =>{
                latestKey = organization_key;
                self.review(null);
                self.error(null);
                if(organization_key == null || organization_key === "") return;
                self.loading(true);
                try{
                    // authPostJson returns a jQuery deferred (no .finally), so await it
                    const review = await params.server.authPostJson("/api/stripeAccountReview",
                                                                    {organization_key});
                    if(organization_key === latestKey) self.review(decorate(review));
                }catch(error){
                    console.error("stripe review failed for org "+organization_key,error);
                    const msg = (error && error.responseJSON && error.responseJSON.message) || (error && error.message);
                    if(organization_key === latestKey) self.error(msg || "failed to load Stripe details");
                }finally{
                    if(organization_key === latestKey) self.loading(false);
                }
            };

            load(ko.unwrap(params.organization_key));
            const sub = ko.isObservable(params.organization_key)
                ? params.organization_key.subscribe(load) : null;
            self.dispose = () => sub && sub.dispose();
        },
        template: require(`./${name}.html`),
    });
}
