
export class ServerAPI{
    constructor(){
        this.token = ko.observable();
        this.recaptchaSiteKey = process.env.GOOGLE_RECAPTCHA_SITE_KEY;
    }
    toString(){
        return "ServerAPI Object";
    }
    postJson(url,data){
        return jQuery.ajax(url,{
            type: "POST",
            contentType: "application/json",
            data:JSON.stringify(data),
            dataType:"json",
        });

        //return this.postJson(url,data);
    }
    // POST with the session token and receive a file (e.g. a .zip): resolves to
    // { blob, filename }. Errors are thrown like jQuery's ({ status, responseJSON })
    // so callers handle them the same way as authPostJson's; 401 refreshes once.
    async authPostBlob(url,data,noRefresh){
        const self = this;
        const body = Object.assign({}, data, { token: self.token() });
        const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
                                       body: JSON.stringify(body), credentials: "same-origin" });
        if(res.status === 401 && noRefresh !== true){
            await self.refreshToken();
            return self.authPostBlob(url, data, true);
        }
        if(!res.ok){
            const text = await res.text();
            let responseJSON = null;
            try{ responseJSON = JSON.parse(text); }catch(e){ /* not JSON */ }
            throw { status: res.status, responseJSON, responseText: text };
        }
        const cd = res.headers.get("Content-Disposition") || "";
        const m = cd.match(/filename="?([^";]+)"?/);
        return { blob: await res.blob(), filename: m ? m[1] : "download" };
    }
    authPostJson(url,data,noRefresh){
        console.log("authPostJson: "+url+" noRefresh? ",noRefresh);
        const self= this;

        if(data == null)
            data={};
        data.token = self.token();

        return self.postJson(url,data).
            catch((error) =>{
                //check noRefresh to prevent cycles
                if(noRefresh !== true && error.status === 401){
                    console.log("post to "+url+" failed with 401, refreshing token to try again")
                    return self.refreshToken().
                        then(() => self.authPostJson(url,data,true));
                }else
                    throw error;
            });
    }
    refreshToken(){
        const self=this;
        return self.postJson("/api/refresh").
                    then((result) =>{
                        if(result == null || result.access_token == null){
                            //server returns 200 + noSession for anonymous visitors (avoids a
                            // console-logged 401 on every page load); treat it as a failed refresh
                            throw new Error((result && result.message) || "no session");
                        }
                        self.token(result.access_token);
                        return result;
                    }).catch((error)=>{
                        console.info("failed to refresh token: "+
                            ((error.responseJSON && error.responseJSON.message) || error.message || error.responseText));
                        throw error;
                    });
    }
    sendRecaptcha(action){
        const self=this;
        if(window.grecaptcha == null){ // not loaded yet
            console.warn("skipping recaptcha check as not loaded yet");
            return;
        }
        return new Promise((resolve,reject) =>{
            grecaptcha.ready(async function() {
                try{
                    const token = await grecaptcha.execute(self.recaptchaSiteKey, {action: action});
                    const result =  await self.postJson("/api/recaptcha",{ recaptchaToken:token,action:action });
                    console.info("recaptcha score for "+action+": "+result.score);
                    resolve(result.score);
                }catch(error){
                    reject(error);
                }
            });
        });
    }
    //loads the reCAPTCHA script once, whether the lazy third-party startup in
    //main.js or a form needing a token gets there first
    loadRecaptcha(){
        if(this.recaptchaLoaded == null){
            this.recaptchaLoaded = Promise.resolve(
                jQuery.getScript("https://www.google.com/recaptcha/api.js?render="+this.recaptchaSiteKey)
            ).catch((error)=>{
                this.recaptchaLoaded = null; // allow a retry
                throw error;
            });
        }
        return this.recaptchaLoaded;
    }
    //returns a token for the server to verify itself, for endpoints that must
    //not trust a score reported by the client
    async recaptchaToken(action){
        const self=this;
        await self.loadRecaptcha();
        return new Promise((resolve,reject) =>{
            grecaptcha.ready(async function() {
                try{
                    resolve(await grecaptcha.execute(self.recaptchaSiteKey, {action: action}));
                }catch(error){
                    reject(error);
                }
            });
        });
    }
}