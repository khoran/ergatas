

import Logger from './lib/shared/logging.js'; 
import dotenv from 'dotenv';
import path from 'path';
import express from 'express';
import serveStatic from 'serve-static';
import expressStaticGzip from 'express-static-gzip';
import compression from 'compression';
import  cookieParser from 'cookie-parser';
import * as utils from './lib/server/utils.js';
import * as stripeUtils from './lib/server/stripe_utils.js';
import * as workerDocs from './lib/server/worker-documents.js';
import * as grantsScreening from './lib/server/grants/screening.js';
import * as grantsOfac from './lib/server/grants/ofac.js';
import * as grantsBoard from './lib/server/grants/board.js';
import * as grantsAgreements from './lib/server/grants/agreements.js';
import * as grantsReports from './lib/server/grants/reports.js';
import * as grantsDisbursements from './lib/server/grants/disbursements.js';
import * as grantsGrantees from './lib/server/grants/grantees.js';
import * as grantsPipeline from './lib/server/grants/pipeline.js';
import * as grantsReportReminders from './lib/server/grants/report-reminders.js';
import * as grantsEvidence from './lib/server/grants/evidence-reconcile.js';
import * as grantsEvidenceExport from './lib/server/grants/evidence-export.js';
import { AppError } from './lib/server/app-error.js';
import helmet from 'helmet';
import cron from 'node-cron';
import {ensureFields} from './lib/shared/shared-utils.js';
import fs from 'fs';
import sitemapXml from 'express-sitemap-xml';
import { Feeds } from './lib/server/feeds.js';
import { JoshuaProject} from './lib/server/joshua-project.js';
import Busboy from 'busboy';
import qrcode from 'qrcode';

dotenv.config(); // read .env files



//setup console logger
const logger = new Logger((buffer) => {
    return utils.recordLokiLog("web_logs",buffer);
});
console.ergatas_debug = true;

console.logWithRequest= function(level,req,message,...args){
  console.local(level,message,args);
  logger.log(level,message,{
    additionalInformation: args,
    remoteIP: req.ip,
    protocol: req.protocol,
    url: req.originalUrl,
    source: "server",
    headers: req.headers,
  });
};
console.logReq = (req,message,...args)=> console.logWithRequest("log",req,message,...args);
console.warnReq = (req,message,...args)=> console.logWithRequest("warn",req,message,...args);
console.errorReq = (req,message,...args)=> console.logWithRequest("error",req,message,...args);


//run once just to generate keys:
//import webPush  from 'web-push';
//console.local("webpush keys: \n",webPush.generateVAPIDKeys());

const app = express();
const port = process.env.PORT || 8080;
const cookieKey=process.env.COOKIE_KEY;
const jpApiKey = process.env.JOSHUA_PROJECT_API_KEY;
const jpBase= process.env.JOSHUA_PROJECT_API_ROOT;
//reCAPTCHA v3 scores run 0.0 (bot) to 1.0 (human); 0.5 is Google's suggested cutoff
const NEWSLETTER_MIN_RECAPTCHA_SCORE = 0.5;
const __dirname = path.resolve();
var orgSlugs = {};
var pageSlugs  = {};
app.set('trust proxy', ['loopback', 'linklocal', 'uniquelocal'])

const feeds = new Feeds();
//do this 10 sec after we start to make sure the db has started first
setTimeout( () =>{

  utils.orgSlugCache().then( slugs => {orgSlugs = slugs;});
  utils.pageSlugCache().then( slugs => {pageSlugs = slugs;});

  utils.randomMissionary().then( profile =>{
    feeds.addRandomMissionary(profile)
  });

   utils.updateJPWorkerCache(joshuaProject);

},5000)

const joshuaProject = new JoshuaProject(jpApiKey, jpBase);

await utils.init();

var page_info_content=    fs.readFileSync(`${__dirname}/lib/data/page_info.json`)
const pageInfo = JSON.parse(page_info_content );
const pages = Object.keys(pageInfo);
//console.local("pages: ",pages);

if(!cookieKey)
  console.error("No COOKIE_KEY set");
 
const errorHandler = (err, req, res) => {
  console.log("handling error")
  
  if(err.name === "JWTExpired"){
    //JWT token provided has expired
    console.errorReq(req, 'Provided JWT token has expired', err);
    res.status(401).send({ title: 'JWT token expired', message: err.message });
  }else if (err.response) {
    // The request was made and the server responded with a status code
    // that falls out of the range of 2xx
    console.errorReq(req, 'Server responded with an error', err);
    res.status(403).send({ title: 'Server responded with an error', message: err.message });
  } else if (err.request) {
    // The request was made but no response was received
    console.errorReq(req, 'Unable to communicate with server', err);
    res.status(503).send({ title: 'Unable to communicate with server', message: err.message });
  } else {
    // Something happened in setting up the request that triggered an Error
    console.errorReq(req, 'An unexpected error occurred', err);
    res.status(500).send({ title: 'An unexpected error occurred', message: err.message });
  }
};

console.local("node env: "+process.env.NODE_ENV);

//run hourly
cron.schedule("0 * * * *", async () =>{
  orgSlugs = await utils.orgSlugCache();
  pageSlugs = await utils.pageSlugCache();
});
//run daily
cron.schedule("0 0 * * *",() =>{
  console.info("CRON: checking for profile updates");
  if(process.env.NODE_ENV === "development")
    console.log("Not running CRON job in development mode");
  else
    utils.checkProfileUpdates();
});
cron.schedule("0 3 * * *", () =>{
  console.info("CRON: syncing stripe account currencies");
  if(process.env.NODE_ENV === "development")
    console.log("Not running CRON job in development mode");
  else
    stripeUtils.syncAllStripeCurrencies()
      .catch( error => {
        console.error("failed to sync stripe currencies: "+error.message,error);
      });
});
cron.schedule("0 0 * * *", () =>{
  console.info("CRON: refreshing joshua project data");

  joshuaProject.refresh()
    .catch( error => {
      console.error("failed to refresh joshua project data: "+error.message,error);
    });
   utils.updateJPWorkerCache(joshuaProject);

});

// runs at midnight, monday morning
cron.schedule("0 2 * * 1", async () =>{
  console.info("CRON: refreshing feeds");
  try{
    feeds.addRandomMissionary(await utils.randomMissionary());
  }catch(error){
    console.error("failed to set random missionary",error);
  }
  feeds.trim();
});

// runs at midnight, monday morning, after refreshing feeds
cron.schedule("0 12 * * 1", async () =>{
  try{
    if(process.env.NODE_ENV !== "development"){
      console.info("CRON: Sending out MOD notifications and emails");
      utils.sendMODNotifications(feeds);
      utils.sendMODEmails(feeds);
    }else
      console.info("CRON: NOT Sending out MOD notifications and emails, not in production mode");
  }catch(error){
    console.error("failed to send MOD notification",error);
  }
});

// run on first day of each month
cron.schedule("0 0 1 * *", async () =>{
  try{
    if(process.env.NODE_ENV !== "development"){
      await utils.pickPrayerCardDrawingWinner();
    }
  }catch(error){
    console.error("failed to send MOD notification",error);
  }
});

// daily: email organization owners as their annual grant salary report comes due
// daily: check every grants record against the write-once evidence archive
// (re-archives anything missing; emails the site admin on any mismatch or
// deletion). Runs only where GRANTS_EVIDENCE_CONNECTION_STRING is configured.
cron.schedule("0 4 * * *", async () =>{
  try{
    const r = await grantsEvidence.reconcileEvidence();
    if(r.configured)
      console.log("grants evidence check: "+r.checked+" checked, "+r.archivedLate.length+" archived late, "+r.problems.length+" problems");
  }catch(error){
    console.error("grants evidence check failed",error);
  }
});

cron.schedule("0 14 * * *", async () =>{
  try{
    if(process.env.NODE_ENV !== "development"){
      await grantsReportReminders.checkReportDeadlines();
    }
  }catch(error){
    console.error("failed to check grant report deadlines",error);
  }
});

cron.schedule("0 0 1 * *", async () =>{
  try{
    if(process.env.NODE_ENV !== "development"){
      await workerDocs.checkWorkerDocumentDeadlines();
    }
  }catch(error){
    console.error("failed to check worker document deadlines",error);
  }
});

// Refresh OFAC sanctions list data weekly (Mondays 03:00) so screenings run
// against a current list. Manual refresh is also available via /api/grants/ofac/refresh.
cron.schedule("0 3 * * 1", async () =>{
  try{
    if(process.env.NODE_ENV !== "development"){
      await grantsOfac.refreshOfacLists();
    }
  }catch(error){
    console.error("failed to refresh OFAC lists",error);
  }
});





app.use(helmet({
  contentSecurityPolicy: false,
  dnsPrefetchControl: false,
  crossOriginOpenerPolicy: {
    policy: 'same-origin-allow-popups',
  },
  

}));
app.use(cookieParser(cookieKey));
app.use(compression());

// Set dist and  public folder as roots, with priority for dist.
// expressStaticGzip serves build-time pre-compressed twins (.br preferred, then
// .gz) with zero per-request CPU, falling back to the raw file. serve-static
// options (maxAge, cache headers) are passed through unchanged.
const staticGzipOpts = (maxAge) => ({
  enableBrotli: true,
  orderPreference: ['br', 'gz'],
  index: false,
  serveStatic: { maxAge, setHeaders: utils.setCustomCacheControl },
});
app.use(expressStaticGzip(path.join(__dirname, 'dist'), staticGzipOpts('1h')));
app.use(expressStaticGzip(path.join(__dirname, 'public'), staticGzipOpts('1d')));

app.use(sitemapXml(utils.sitemapUrlsFn(pageInfo),"https://ergatas.org"));

//curated content index for AI engines (https://llmstxt.org)
app.get("/llms.txt",(req,res)=>{
  res.type("text/plain; charset=utf-8");
  res.send(utils.llmsTxt(pageInfo));
});


app.use((req, res, next) => {
  if (req.originalUrl === '/api/stripe') {
    next(); // Do nothing with the body because stripe needs it in a raw state.
  } else {
    express.json({limit: '50mb'})(req, res, next);  // ONLY do express.json() if the received request is NOT a WebHook from Stripe.
  }
});


app.use(express.urlencoded({extended:true,limit: "5mb"}));

function createJsonEndpoint(url,f){
  createEndpoint(url,"application/json",f);
}
function createEndpoint(url,contentType,f){
    app.post(url,async(req,res)=>{
        try{
            res.setHeader("Content-Type",contentType);
            await f(req,res);
        }catch (error){
            errorHandler(error,req,res)
        }
    });
}
function createGetEndpoint(url,f){
    app.get(url,async(req,res)=>{
        try{
            await f(req,res);
        }catch (error){
            errorHandler(error,req,res)
        }
    });
}



createJsonEndpoint("/api/removeUserFile",async(req,res)=>{
  ensureFields(req.body,["filename"]);
  const missionary_profile_key = req.body.missionary_profile_key;
  const filename = req.body.filename;
  const userId= (await utils.jwtPayload(req.body.token)).sub;
  console.logReq(req,"removing file "+filename);
  await utils.removeFile(userId,filename,missionary_profile_key);
  res.send({});
});
createJsonEndpoint("/api/listUserFiles",async(req,res)=>{
  ensureFields(req.body,["prefix"]);
  const prefix = req.body.prefix;
  
  //console.logReq(req,"listing files with prefix"+prefix);
  var files = await utils.userFileLinks(prefix);
  res.send(files);
});

createJsonEndpoint("/api/changeToMPKPrefix",async(req,res)=>{
  const missionary_profile_key = req.body.missionary_profile_key;
  await utils.changeToMPKPrefix(missionary_profile_key);
  res.send({});
});

createJsonEndpoint("/api/token",async(req,res)=>{
  //console.logReq(req,"in token endpoint",req.params);

  if(utils.validOrigin(req)){
    var jwtData =await utils.getJWT(req.body.code);
    var data = jwtData.clientData;
    var refresh_token = jwtData.refresh_token;

    if(data != null){
      res.cookie("esession",refresh_token,{expires: 0,signed:true,httpOnly:true,secure:true,sameSite:"Strict"});
      res.send(data);
    }
  }else
    console.warnReq(req,"Refusing to issue token due to invalid domain: "+req.headers.origin)
  //res.send({});
});
createJsonEndpoint("/api/refresh",async (req,res) =>{
  try{

    var refresh_token= req.signedCookies.esession;
    if(refresh_token == null || refresh_token === "") {
      // 200 rather than 401: every anonymous page load hits this path, and the
      // browser logs any 4xx response to the console (fails Lighthouse
      // best-practices). The client treats a body without access_token as a
      // failed refresh (see ServerAPI.refreshToken).
      res.send({noSession: true, title: "not authorized",message:"no session cookie found, cannot refresh authorization"});
      return;
    }

    var clientData = await utils.refreshJWT(refresh_token);
    res.send(clientData);
  }catch(error){
    //if we fail to refresh, assume the refresh_token has expired
    res.cookie("esession","deleted",{maxAge:-99999999,signed:true,httpOnly:true,secure:true,sameSite:"Strict"})
    errorHandler(error,req,res)
  }

});
createJsonEndpoint("/api/signOut",async(req,res)=>{
  console.info("signing out");
  res.cookie("esession","deleted",{maxAge:-99999999,signed:true,httpOnly:true,secure:true,sameSite:"Strict"})
  res.send({});
});
createJsonEndpoint("/api/nonProfits",async(req,res)=>{
  console.logReq(req,"in nonProfits endpoint",req.body);
  var query= req.body.query;
  var state = req.body.state;
  var data=await utils.nonProfitSearch(query,state);
  //console.logReq(req,"data: ",data);

  res.send(data);
});
createGetEndpoint("/api/peopleGroupWorkers/:peopleID3", async (req,res) =>{
   const domain = process.env.DOMAIN;
   var peopleID3 = req.params.peopleID3;
   var hasWorker = await joshuaProject.peopleGroupHasWorker(peopleID3);
   //console.log("People group "+peopleID3+" has worker? "+hasWorker);
   if(hasWorker)
      res.send(`https://${domain}/search/peopleGroupID/${peopleID3}\n`);
   else
      res.send("");
});
createGetEndpoint("/api/countryWorkers/:countryCode", async (req,res) =>{
   const domain = process.env.DOMAIN;
   var countryCode= req.params.countryCode
   var hasWorker = await joshuaProject.countryHasWorker(countryCode);
   //console.log("country "+countryCode+" has worker? "+hasWorker);
   if(hasWorker)
      res.send(`https://${domain}/search/countryCode/${countryCode}\n`);
   else
      res.send("");
});
createJsonEndpoint("/api/peopleGroupSearch",async(req,res)=>{
  //console.logReq(req,"in peopleGroupSearch endpoint",req.body);
  var query= req.body.query;
  var limit= req.body.limit;
  var data=await joshuaProject.peopleGroupSearch(query,limit);
  //console.logReq(req,"data: ",data);

  res.send(data);
});
createJsonEndpoint("/api/peopleGroupNames",async(req,res)=>{
  //console.logReq(req,"in peopleGroupNames endpoint",req.body);
  var codes= req.body.codes;
  var data=await joshuaProject.peopleGroupNames(codes);
  //console.logReq(req,"data: ",data);

  res.send(data);
});
createJsonEndpoint("/api/languageSearch",async(req,res)=>{
  //console.logReq(req,"in languageSearch endpoint",req.body);
  var query= req.body.query;
  var limit= req.body.limit;
  var data=await joshuaProject.languageSearch(query,limit);
  //console.logReq(req,"data: ",data);

  res.send(data);
});
createJsonEndpoint("/api/languageNames",async(req,res)=>{
  //console.logReq(req,"in languageNames endpoint",req.body);
  var codes= req.body.codes;
  var data=await joshuaProject.languageNames(codes);
  //console.logReq(req,"data: ",data);

  res.send(data);
});
createJsonEndpoint("/api/orgAppNotify",async(req,res)=>{
  const user_key= req.body.user_key;
  const external_user_id= req.body.external_user_id;
  const organization_key = req.body.organization_key;
  if(user_key == null)
    throw new AppError("no user_key given for orgAppNotify");
  if(organization_key== null)
    throw new AppError("no organization_key given for orgAppNotify");

  utils.notifyOrgApplication(user_key, external_user_id, organization_key);
  res.send({});
});
createJsonEndpoint("/api/log",async(req,res)=>{
  const log_key = process.env.LOG_KEY;
  const given_log_key= req.body.key;
  const logs = req.body.logs;

  if(log_key !== given_log_key)
      throw new AppError("log_key is not correct");
  
  if(utils.validOrigin(req)){
    //inject ip address for each log
    utils.recordLokiLog("web_logs",
      logs.map(log => {
        log.remoteIP = req.ip;
        log.source = "client";
        return log;
      }) );
  }
  else
    console.warnReq(req,"refusing to log data from invalid origin ");

  res.send({});
});
createJsonEndpoint("/api/recaptcha",async(req,res)=>{
  const recaptchaToken = req.body.recaptchaToken;
  const action = req.body.action;
  const remoteIp = req.ip;

  ensureFields(req.body,["recaptchaToken","action"]);

  if(remoteIp == null || req.ip === "")
    console.warn("while validating recaptcha token, could not get remote ip address");

  const score =await  utils.validateRecaptcha(recaptchaToken,action,remoteIp);


  res.send({score:score});
});
createJsonEndpoint("/api/verifyUser",async(req,res)=>{
  const userId= (await utils.jwtPayload(req.body.token)).sub;
  res.send(await utils.isUserVerified(userId));
});
createJsonEndpoint("/api/resendVerifyEmail",async(req,res)=>{
  const email = (await utils.jwtPayload(req.body.token)).email;
  await utils.resendVerifyEmail(email);
  res.send({});
});
createJsonEndpoint("/api/requestEmailChange",async(req,res)=>{
  ensureFields(req.body,["newEmail"]);
  const userId= (await utils.jwtPayload(req.body.token)).sub;
  res.send(await utils.requestEmailChange(userId,req.body.newEmail));
});
//no login needed: the token in the emailed link identifies the user and proves the new address
createJsonEndpoint("/api/confirmEmailChange",async(req,res)=>{
  ensureFields(req.body,["changeToken"]);
  res.send(await utils.confirmEmailChange(req.body.changeToken));
});
createJsonEndpoint("/api/markTxPaid",async (req,res)=>{
  await utils.requireRole(req,"organization_review");
  await stripeUtils.markTxPaid(req.body.possible_transaction_key);
  await utils.sendDonationNotice(req.body.possible_transaction_key, req.body.external_user_id);
  res.send({});
});
createJsonEndpoint("/api/queuedMessages", async (req,res) =>{
   //console.local("fetching queued messages");
   await utils.requireRole(req,"organization_review");
   res.send(await utils.getAllQueuedMessages());
});
createJsonEndpoint("/api/deleteQueuedMessage", async (req,res) =>{
   await utils.requireRole(req,"organization_review");
   //console.local("deleting message ",req.body);
   ensureFields(req.body,["message_queue_key"]);
   await utils.deleteQueuedMessage(req.body.message_queue_key);
   res.send({});
});
createJsonEndpoint("/api/sendQueuedMessage", async (req,res) =>{
   await utils.requireRole(req,"organization_review");
   ensureFields(req.body,["message_queue_key"]);
   const messageQueueKey = req.body.message_queue_key;
   //console.local("sending message ",messageQueueKey);
   await utils.sendQueuedMessage(messageQueueKey);
   await utils.deleteQueuedMessage(messageQueueKey);
   res.send({});
});
createJsonEndpoint("/api/makeDonation",async (req,res)=>{
  ensureFields(req.body,["email","worker_name","amount","donation_type","missionary_profile_key"]);

  //const url = await stripeUtils.makeDonation(req.body);
  //res.send({payment_url:url});
  const result = await stripeUtils.makeDonation(req.body);
  res.send(result);
});
//verify the token's user either manages the given org, or applied for it (is a listener)
async function requireOrgAccess(req,organization_key,allowReadOnly=false){
  const payload = await utils.jwtPayload(req.body.token);
  const serverDB = await utils.getServerDB();

  const perms = await serverDB.getUserOrgSearchFilter(payload.sub);
  if(perms != null && perms.organization_key === Number(organization_key)
        && (allowReadOnly || perms.read_only === false))
    return payload;

  const listeners = await serverDB.selectOrganizationListeners(organization_key);
  if(listeners != null && listeners.some(listener => listener.external_user_id === payload.sub))
    return payload;

  throw new AppError("not authorized to manage organization "+organization_key);
}
createJsonEndpoint("/api/connectStripeAccount",async (req,res)=>{
  ensureFields(req.body,["organization_key","return_path"]);
  const payload = await requireOrgAccess(req,req.body.organization_key);
  console.logReq(req,"creating stripe connect onboarding link for org "+req.body.organization_key);
  res.send(await stripeUtils.createConnectOnboardingLink(
        req.body.organization_key,payload.email,req.body.return_path));
});
createJsonEndpoint("/api/stripeAccountStatus",async (req,res)=>{
  ensureFields(req.body,["organization_key"]);
  await requireOrgAccess(req,req.body.organization_key,true);
  res.send(await stripeUtils.connectAccountStatus(req.body.organization_key));
});
// reviewer-only: facts and checks on whether a pending org's connected Stripe
// account belongs to the organization's legal entity
createJsonEndpoint("/api/stripeAccountReview",async (req,res)=>{
  await utils.requireRole(req,"organization_review");
  ensureFields(req.body,["organization_key"]);
  res.send(await stripeUtils.stripeAccountReview(req.body.organization_key));
});
createJsonEndpoint("/api/mailgun",async (req,res)=>{
  console.local("mailgun request: ",req.body);
  if(utils.verifyMailgunRequest(req.body.signature)){
    await utils.handleMailgunEvent(req.body["event-data"]);
    res.send();
  }
});
createJsonEndpoint("/api/userCleanup512",async (req,res)=>{
  console.debug("userCleanup")
  utils.cleanUpOldUsers(req.body.dryRun !== "false",req.body.count);
  res.send({});
});
createJsonEndpoint("/api/claimOrg",async (req,res)=>{
  console.debug("claimOrg")
  const payload = await utils.jwtPayload(req.body.token);
  if(payload != null)
    utils.claimOrg(req.body.organization_key, 
                   req.body.church_name, 
                   req.body.church_website,
                   req.body.user_key,
                   req.body.read_only,
                   payload.email, payload.sub,
                   req.body.adminName);
  res.send({});
});
createJsonEndpoint("/api/syncOrgCurrencies",async (req,res)=>{
  ensureFields(req.body,["non_profit_key"]);
  const payload = await utils.jwtPayload(req.body.token);

  if(payload.roles != null && payload.roles.includes("organization_review")){
    const nonProfit = await (await utils.getServerDB()).getNonProfit(req.body.non_profit_key);
    if(nonProfit != null && nonProfit.stripe_account)
      await stripeUtils.syncStripeCurrencies(nonProfit.non_profit_key,
              nonProfit.stripe_account, nonProfit.donation_settings);
  }
  res.send({});
});
// Grants a user permission to manage an organization's profiles, and adds them
// to the FusionAuth "ProfileManagers" group (and, with add_to_grantees, to the
// grantees group). The permission is saved even if the
// group step fails; the response reports the group outcome.
createJsonEndpoint("/api/grantUserOrgPerm",async (req,res)=>{
  ensureFields(req.body,["user_key","organization_key","read_only"]);
  await utils.requireRole(req,"organization_review");
  const user = await utils.findUserByKey(req.body.user_key);
  if(!user) throw new AppError("no user with user_key "+req.body.user_key);

  // A user can hold only one organization permission. Re-granting the same one is
  // a no-op (the group step still runs); a different organization is refused.
  const existing = await utils.findUserPermission(user.user_key);
  let permission = "granted";
  if(existing){
    if(String(existing.organization_key) !== String(req.body.organization_key)){
      const org = await (await utils.getServerDB()).getPlainOrganization(existing.organization_key).catch(() => null);
      throw new AppError("user " + user.user_key + " already has " + (existing.read_only ? "read-only " : "") +
        "permission on " + ((org && org.name) || "organization") + " (" + existing.organization_key +
        "); a user can only be linked to one organization");
    }
    permission = "already";
  }else{
    await utils.grantUserOrgPermission(
            user.user_key,
            req.body.organization_key,
            req.body.read_only);
  }
  const group = await utils.addUserToProfileManagers(user.external_user_id);
  // optionally also make them a grantee (sign grant agreements, file salary reports)
  const granteeGroup = req.body.add_to_grantees === true
    ? await utils.addUserToGroup(user.external_user_id, utils.GRANTEES_GROUP) : null;
  res.send({ permission, group, grantee_group: granteeGroup });
});
// The users who can manage an organization's profiles (org-editor).
createJsonEndpoint("/api/orgManagers",async (req,res)=>{
  ensureFields(req.body,["organization_key"]);
  await utils.requireRole(req,"organization_review");
  res.send(await utils.listOrgManagers(req.body.organization_key));
});
// Find a user by user_key, email or worker name (org-editor "Add manager" form).
createJsonEndpoint("/api/searchUsers",async (req,res)=>{
  ensureFields(req.body,["term"]);
  // org reviewers (org-editor managers) and site admins / grant staff (board access)
  await utils.requireAnyRole(req,["organization_review","site_admin","grant_staff"]);
  res.send(await utils.searchUsers(req.body.term));
});
createJsonEndpoint("/api/getManagedProfiles",async (req,res)=>{
  console.debug("getManagedProfiles")
  const payload = await utils.jwtPayload(req.body.token);
  if(payload != null)
    res.send(await utils.getManagedProfiles(payload.sub));
  else
    throw new AppError("not authenticated");
});
app.post('/api/stripe', express.raw({type: 'application/json'}), async (req, res) => {
  try{
    const sig = req.headers['stripe-signature'];

    await stripeUtils.handleStripeEvent(req.body,sig)
    res.send({});
  }catch(err){
    console.error("error in stripe webhook: ",err);
    res.status(400).send(err);
  }
});
app.post('/api/stripe-connect', express.raw({type: 'application/json'}), async (req, res) => {
  try{
    console.log("in stripe connect webhook");
    const sig = req.headers['stripe-signature'];

    await stripeUtils.handleStripeEvent(req.body,sig,true)
    res.send({});
  }catch(err){
    console.error("error in stripe webhook: ",err);
    res.status(400).send(err);
  }
});
createJsonEndpoint("/api/contact/setup",async(req,res)=>{
  if(utils.validOrigin(req)){
    const data = req.body;
    utils.queueMessage(data.profileUserId,data.fromEmail,data.name, data.message);
  }else
    throw new AppError("refusing to setup contact due to invalid origin");

  res.send({});
});
createJsonEndpoint("/api/contact/forward",  async(req,res)=>{
  const contentType = req.get('Content-Type');
  var data = {};
  var finishFn = async ()=>{
      console.info("contact/forward data: ",data);
      // mailgun route forwards put the signature fields at the top level
      if( ! utils.verifyMailgunRequest(data)){
        console.warn("contact/forward: rejecting request with invalid mailgun signature");
        res.status(403).send({});
        return;
      }
      await utils.forwardMessage(data);

      res.send({});
  }
  console.info("contact/forward content type: "+contentType);

  if(contentType.startsWith("multipart/form-data")){
      console.info("processing multipart message");
      var busboy = Busboy({headers: req.headers});
      busboy.on('field', function(fieldname, val ) {
        data[fieldname] = val;
      });
      busboy.on('finish',finishFn );
      req.pipe(busboy);
  }else{
      console.info("processing "+contentType+" message");
      data=req.body;
      finishFn();
  }
});

/*
createJsonEndpoint("/api/contact/forward-multipart", multipartMiddleware, async(req,res)=>{

  try{
     //console.info("contact/forward content type: "+req.get('Content-Type'));
     //console.local("body: ",req.body);
    const data = req.body;
    //console.info("contact/forward req.body: "+JSON.stringify(data));

    utils.cleanupFiles(req.files);

    await utils.forwardMessage(data);

    res.send({});
  }catch(error){
    errorHandler(error,req,res)
  }
});
*/

createJsonEndpoint("/api/contact",  async(req,res)=>{
  const name=req.body.name;
  const email=req.body.fromEmail;
  const message=req.body.message;

  await utils.sendMessage(name,email,message);

  res.send({});
});
createJsonEndpoint("/api/contact/bulk",  async(req,res)=>{
  ensureFields(req.body,["token","emails","subject","message"]);
  const payload = await utils.jwtPayload(req.body.token);
  const emails=req.body.emails;
  const subject =req.body.subject;
  const message=req.body.message;
  var result={};

  console.log("payload: ",payload);
  if(payload != null && payload.roles != null && payload.roles.includes("organization_review")){
    result = await utils.sendBulkMessage(emails,subject,message);

    /* for testing
    console.log("SENDING TEST MESSAGE TO test_list@app.ergatas.org");
    utils.sendEmail({
          from: "Ergatas <web@app.ergatas.org>",
          to: "test_list@app.ergatas.org",
          subject: "test list message from api2",
          "h:Reply-To":"Ergatas <web@app.ergatas.org>",
          html: "hi2"
      });
      */



  }else{
    throw new AppError("Not authorized");
  }

  res.send(result);
});
createJsonEndpoint("/api/deleteUser",  async(req,res)=>{
  const payload = await utils.jwtPayload(req.body.token);
  const userId= payload.sub;
  const email = payload.email;
  const result = await utils.deleteUser(userId,email,req.body.token,req.body.missionary_profile_key);
  res.send(result);
});
app.get("/api/checkProfileUpdates",  async(req,res)=>{
  const stats = await utils.checkProfileUpdates();
  res.send(stats);
});
createJsonEndpoint("/api/newUser",  async(req,res)=>{
  const email = (await utils.jwtPayload(req.body.token)).email;
  await utils.addUserToMailinglist(email);
  res.send({});
});
createJsonEndpoint("/api/registerPushSubscriber", async (req,res) =>{
	console.log("registering push subscriber",req.body);
	var subscription =req.body.subscription;
   var lists = req.body.lists;
   if(subscription){
      utils.sendNotification(subscription,{
         title:"Ergatas Notice",
         body: "Yay, your Ergatas notifications are working!",
      });
      utils.savePushSubscription(subscription,lists);

      res.sendStatus(201);
   }else{
      console.error("registerPushSubscriber failed, not subscription sent");
      res.sendStatus(400);
   }

});
createJsonEndpoint("/api/unsubscribePushNotifications", async (req,res) =>{
   var subscription = req.body.subscription;
   utils.unsubscribePushNotifications(subscription);
   res.sendStatus(200);
});
createJsonEndpoint("/api/sendNotification", async (req,res) =>{
  var push_subscription_key = req.body.push_subscription_key;
  utils.sendMODNotification(push_subscription_key,feeds);
	res.sendStatus(200);
});

createJsonEndpoint("/api/profileStats", async (req,res) =>{
  res.send(await utils.getProfileStats(req.body.missionary_profile_key));
});

// the same numbers as /api/profileStats, plus a recent window, the window
// before it to compare against, and a daily series - what the dashboard's
// stats panel draws. `days` is clamped server side.
createJsonEndpoint("/api/profileStatsTrend", async (req,res) =>{
  ensureFields(req.body,["missionary_profile_key"]);
  res.send(await utils.getProfileStatsTrend(req.body.missionary_profile_key,req.body.days));
});

createJsonEndpoint("/api/profilePostPrayer", async (req,res) =>{
  ensureFields(req.body,["post_key"]);
  res.send(await utils.incrementProfilePostPrayer(req.body.post_key));
});

// Regenerate a profile's semantic-search embedding after it is saved. Called
// fire-and-forget from the client; failures here must never break the save.
createJsonEndpoint("/api/updateProfileSimilarity", async (req,res) =>{
  ensureFields(req.body,["missionary_profile_key"]);
  await utils.jwtPayload(req.body.token); // require an authenticated caller
  try{
    const written = await utils.updateProfileEmbedding(req.body.missionary_profile_key);
    res.send({ ok: written });
  }catch(error){
    console.errorReq(req,"failed to update profile embedding for "+
        req.body.missionary_profile_key, error.message);
    res.send({ ok: false }); // non-fatal
  }
});


createJsonEndpoint("/api/peopleGroupIds",async(req,res) =>{
  const setName = req.body.setName;
  res.send(await joshuaProject.peopleGroupIds(setName));
});

// Deprecated
createJsonEndpoint("/api/frontierPeopleGroupIds",async(req,res) =>{
  res.send(await joshuaProject.peopleGroupIds("Frontier"));
});
createJsonEndpoint("/api/newProfile", async(req,res)=>{
    ensureFields(req.body,["firstName","lastName"]);
    const payload = await utils.jwtPayload(req.body.token);
    const email = payload.email;
    const firstName = req.body.firstName;
    const lastName = req.body.lastName;
    const ownerEmail = req.body.ownerEmail; //optional
    const profile_key = req.body.missionary_profile_key; //optional
    var reply = {};
    //when ownerEmail is set an org admin created this profile for someone else,
    //so that person gets an invitation rather than the welcome email.
    await utils.newProfile(email,firstName,lastName,profile_key,ownerEmail == null);


    if(payload.roles != null && payload.roles.includes("profile_manager"))
      await utils.assignNewProfilePermissions(payload.sub,profile_key);
      
    if(ownerEmail != null)
      reply=await utils.inviteProfileOwner(firstName+" "+lastName,ownerEmail,email,
                          profile_key,payload.sub,req.body.token);


    res.send(reply);
});
createJsonEndpoint("/api/deleteProfile", async(req,res)=>{
  ensureFields(req.body,["missionary_profile_key","unlinkOnly"]);
  await utils.deleteProfile(req.body.missionary_profile_key,req.body.token,req.body.unlinkOnly);
  res.send({});
});
createJsonEndpoint("/api/inviteProfileOwner", async(req,res)=>{
    const payload = await utils.jwtPayload(req.body.token);
    const reply = await utils.inviteProfileOwner(
              req.body.ownerName,
              req.body.ownerEmail,
              payload.email,
              req.body.missionary_profile_key,
              payload.sub,req.body.token);
    res.send(reply);
});
createJsonEndpoint("/api/claimProfile", async(req,res)=>{
    const payload = await utils.jwtPayload(req.body.token);
    await utils.claimProfile(req.body.token);

});
createJsonEndpoint("/api/firstPublish", async(req,res)=>{
    const email = (await utils.jwtPayload(req.body.token)).email;
    const missionary_profile_key= req.body.missionary_profile_key;
    const profile = await utils.getMissionaryProfile(missionary_profile_key);

    //console.local("first publish profile ",profile);
    if(profile != null && profile.data.limit_social_media !== true)
      feeds.addNewMissionary(profile);
    res.send({});
});
createJsonEndpoint("/api/getUserEmails",  async(req,res)=>{
  const payload = await utils.jwtPayload(req.body.token);
  var emails;
  ensureFields(req.body,["userIds"]);
  //console.local("payload: ", payload);

  if(payload != null && payload.roles != null && payload.roles.includes("organization_review")){
    emails = await utils.getUserEmails(req.body.userIds);
  }else{
    throw new AppError("Not authorized");
  }
  res.send(emails);

});
createJsonEndpoint("/api/newsletterSignup",  async(req,res)=>{
  console.log("start of newsletterSignup");
  const firstName = req.body.firstName;
  const lastName = req.body.lastName;
  const email = req.body.email;
  const addToPrayerList = req.body.prayer || false;
  const dailyPrayer = req.body.dailyPrayer || false;
  const mobilizer = req.body.mobilizer || false;

  //verify the token here; a score sent by the client can be anything
  ensureFields(req.body,["recaptchaToken"]);
  const recaptchaScore = await utils.validateRecaptcha(req.body.recaptchaToken,"newsletter_signup",req.ip);
  if(recaptchaScore == null || recaptchaScore < NEWSLETTER_MIN_RECAPTCHA_SCORE){
    console.warnReq(req,"rejecting newsletter signup for "+email+", recaptcha score: "+recaptchaScore);
    throw new AppError("newsletter signup rejected");
  }

  await utils.newsletterSignup(firstName,lastName,email, addToPrayerList,recaptchaScore,dailyPrayer, mobilizer);
  res.send({});
});
createJsonEndpoint("/api/notifyOrgUpdate",  async(req,res)=>{
  console.info("sending notifications to org listeners");
  ensureFields(req.body,["organization_key"]);
  var token = req.body.token;
  const organization_key= req.body.organization_key;
  const message = req.body.message;
  
  await utils.notifyOrgUpdate(token,organization_key,message);

  res.send({});
});
app.get("/feeds/missionaryOfTheDay",async(req,res)=>{
  res.setHeader("Content-Type","application/xml");
  res.send(feeds.xml("missionaryOfTheDay"));
});
app.get("/feeds/newMissionaries",async(req,res)=>{
  res.setHeader("Content-Type","application/xml");
  res.send(feeds.xml("newMissionaries"));
});
app.get("/feeds/posts",async(req,res)=>{
  try{
    const posts = await (await utils.getServerDB()).getDueSocialMediaPosts();
    res.setHeader("Content-Type","application/xml");
    res.send(feeds.socialPostsXml(posts));
  }catch(error){
    errorHandler(error,req,res);
  }
});
// Link-preview page for one social media post; the /feeds/posts items link here.
app.get(/^\/social-post\/(\d+)$/,async(req,res)=>{
  try{
    const post = await (await utils.getServerDB()).getPublishedSocialMediaPost(req.params[0]);
    if(post == null){
      await notFound(res);
      return;
    }
    res.send(feeds.socialPostHtml(post));
  }catch(error){
    errorHandler(error,req,res);
  }
});
// Stores an auto-generated sharing card for a social media post (rendered in the
// browser by lib/client/social-post-image.js) and hands back its public URL.
createJsonEndpoint("/api/uploadSocialPostImage", async(req,res)=>{
  await utils.requireRole(req,"site_admin");
  ensureFields(req.body,["filename","png"]);
  const url = await utils.uploadSocialPostImage(req.body.filename,req.body.png);
  console.logReq(req,"stored generated social post image "+url);
  res.send({url:url});
});
// Site admin take-down of a fraudulent profile: unpublishes it.
createJsonEndpoint("/api/disableProfile", async(req,res)=>{
  await utils.requireRole(req,"site_admin");
  ensureFields(req.body,["missionary_profile_key"]);
  await (await utils.getServerDB()).adminUnpublishProfile(req.body.missionary_profile_key);
  console.logReq(req,"site admin unpublished profile "+req.body.missionary_profile_key);
  res.send({});
});
createJsonEndpoint("/api/refreshSlugCache",  async(req,res)=>{
  console.log("refreshing SLUGS");
  orgSlugs = await utils.orgSlugCache();
  pageSlugs = await utils.pageSlugCache();
  res.send({});
});

createGetEndpoint("/api/qrcode", async(req,res)=>{
  console.log("qrcode slug: ",req.query.slug);
  const domain = process.env.MAILGUN_DOMAIN;
  const link = `https://${domain}/${req.query.slug}`
  console.log("qrcode link: ",link);
  qrcode.toString(link,{type:"svg"},(error,svgStr)=>{
    if(error != null){
      console.log(error);
      throw error;
    }
    res.setHeader("Content-Type","image/svg+xml");
    res.send(svgStr);
  });
});
createJsonEndpoint("/api/addROProfile", async(req,res)=>{
  ensureFields(req.body,["missionary_profile_key"]);
  const userId= (await utils.jwtPayload(req.body.token)).sub;
  const added = await utils.addROProfile(userId, req.body.missionary_profile_key)
  res.send({added:added});

});
createJsonEndpoint("/api/txDetails", async (req,res) => {
  ensureFields(req.body,["possible_transaction_key"]);
  await utils.jwtPayload(req.body.token); //will fail if user not authenticated
  const results = await utils.txDetails(req.body.token,req.body.possible_transaction_key);
  res.send(results);
});
createJsonEndpoint("/api/getWorkerDonations", async (req,res) => {
  let payload=await utils.jwtPayload(req.body.token); //will fail if user not authenticated
  const results = await utils.getWorkerDonations(payload.sub,req.body.token);
  res.send(results);
});
createJsonEndpoint("/api/getDonorDonations", async (req,res) => {
  let payload=await utils.jwtPayload(req.body.token); //will fail if user not authenticated
  res.send(await utils.getDonorDonations(payload.email));
});
createJsonEndpoint("/api/donorPortalLink", async (req,res) => {
  ensureFields(req.body,["customer_id"]);
  let payload=await utils.jwtPayload(req.body.token); //will fail if user not authenticated
  res.send({url: await stripeUtils.donorPortalLink(payload.email,req.body.customer_id,req.body.stripe_account)});
});
//returns the statement as JSON so the client keeps authPostJson's token-refresh handling;
//the html is written into a new tab where the donor can print or save it as a PDF.
createJsonEndpoint("/api/donationReceipt", async (req,res) => {
  ensureFields(req.body,["year"]);
  let payload=await utils.jwtPayload(req.body.token); //will fail if user not authenticated
  res.send({html: await utils.donationReceipt(payload.email,req.body.year)});
});
createJsonEndpoint("/api/updateDonorSubscription", async (req,res) => {
  ensureFields(req.body,["subscription_id","amount"]);
  let payload=await utils.jwtPayload(req.body.token); //will fail if user not authenticated
  res.send(await stripeUtils.updateDonorSubscriptionAmount(payload.email,req.body.subscription_id,
                                                           req.body.stripe_account,req.body.amount));
});
createJsonEndpoint("/api/checkoutSessionStatus", async (req,res) => {
   ensureFields(req.body,["checkoutSessionId"]);
   res.send(await stripeUtils.checkoutSessionStatus(req.body.checkoutSessionId, req.body.missionary_profile_key));
});

createJsonEndpoint("/api/testTemplate",async(req,res)=>{
  const templateName = req.body.templateName || "test";
  await utils.sendTemplatedEmail(templateName,"information@ergatas.org",{
          custom_field: "hello from custom field",
          firstname:"tester",
          receipt_number: 42,
          amount_paid: "$10.00",
          date_paid:  (new Date()).toLocaleDateString(),
          payment_method: "card-4242",
          item_description: "Ministry of test worker",
          receipt_url: "https://ergatas.org/receipt/test_receipt",
          title: `Your Ergatas receipt`,

          amount: "$5.00",
          worker_name: "Test Worker",
          organization_name: "Test Organization",
          is_monthly: false,

          //welcome template
          workerUrl:       "https://ergatas.org/worker/test-worker",
          profileUrl:      "https://ergatas.org/profile/edit/81",
          dashboardUrl:    "https://ergatas.org/dashboard",
          displayPagesUrl: "https://ergatas.org/learn/display-pages",
          givingUrl:       "https://ergatas.org/learn/donation-methods",
          claimOrgUrl:     "https://ergatas.org/claim-org",
          contactUrl:      "https://ergatas.org/contact",

    });

  //await utils.mailingList.sendTemplatedEmail("test",req.body.email,{
  //  custom_field:"hello there",
  //  subject: "custom subject here"
  //});
  res.send({});
});

// Sends the real welcome email to whoever is logged in, so it can be proofed
// against the live Mailgun template. Admin-only: sendTemplatedEmail bcc's
// info@ergatas.org, so this must not be open to every user.
createJsonEndpoint("/api/testWelcomeEmail",async(req,res)=>{
  await utils.requireRole(req,"organization_review");
  const payload = await utils.jwtPayload(req.body.token);

  //use the caller's own name and profile when available so the email renders
  //with realistic values; fall back to a nameless, link-less version otherwise.
  let firstName = "";
  let missionary_profile_key = null;
  try{
    const serverDB = await utils.getServerDB();
    const user = await serverDB.getUserInfoByUserId(payload.sub);
    firstName = (user && user.first_name) || "";
    if(user && user.user_key != null){
      const profiles = await serverDB.getProfileByUser(user.user_key);
      if(profiles != null && profiles.length > 0)
        missionary_profile_key = profiles[0].missionary_profile_key;
    }
  }catch(error){
    console.warn("testWelcomeEmail: failed to look up user/profile for "+payload.email+
                 ": "+error.message);
  }

  const sent = await utils.sendWelcomeEmail(payload.email,firstName,missionary_profile_key);
  res.send({sent: sent, email: payload.email});
});

createJsonEndpoint("/api/testMODEmails",async(req,res)=>{
  const slug = req.body.slug;
  let profileItem = null;
  if(slug){
    const profile = await (await utils.getServerDB()).getProfileBySlug(slug);
    if(profile == null)
      throw new AppError("no profile found for slug "+slug);
    profileItem = feeds.profileItemOptions("",profile,feeds.tags);
  }
  console.logReq(req,"testing MOD emails, sending to 'tests' list"+(slug ? " for slug "+slug : ""));
  await utils.sendMODEmails(feeds,"tests",profileItem);
  res.send({});
});

//createJsonEndpoint("/api/copyTemplate",async(req,res)=>{
//  const sourceTemplate = req.body.sourceTemplate;
//  const destTemplate = req.body.destTemplate;
//  utils.copyEmailTemplate(sourceTemplate,destTemplate);
//  res.send({});
//});


createJsonEndpoint("/api/slugExists",async(req,res)=>{
  ensureFields(req.body,["slug"]);
  const slug = req.body.slug;
  const excludeMissionaryProfileKey = req.body.excludeMissionaryProfileKey;
  const exists = await (await utils.getServerDB()).profileSlugExists(slug, excludeMissionaryProfileKey);
  res.send({exists: exists});
});


// worker documents
createJsonEndpoint("/api/workerDocuments/record", async (req, res) => {
  ensureFields(req.body, ["token", "missionary_profile_key", "document_type", "storage_path", "original_filename", "submission_period"]);
  await workerDocs.recordWorkerDocument(req.body.token, {
    missionary_profile_key: req.body.missionary_profile_key,
    document_type:    req.body.document_type,
    storage_path:     req.body.storage_path,
    original_filename: req.body.original_filename,
    submission_period: req.body.submission_period,
  });
  res.send({});
});

createJsonEndpoint("/api/workerDocuments/list", async (req, res) => {
  ensureFields(req.body, ["token", "missionary_profile_key"]);
  res.send(await workerDocs.listWorkerDocuments(req.body.token, req.body.missionary_profile_key));
});

createJsonEndpoint("/api/workerDocuments/delete", async (req, res) => {
  ensureFields(req.body, ["token", "worker_document_key"]);
  await workerDocs.deleteWorkerDocument(req.body.token, req.body.worker_document_key);
  res.send({});
});

createJsonEndpoint("/api/workerDocuments/orgCompliance", async (req, res) => {
  ensureFields(req.body, ["token"]);
  res.send(await workerDocs.getOrgCompliance(req.body.token, req.body.submission_period));
});

createJsonEndpoint("/api/workerDocuments/updateOrgConfig", async (req, res) => {
  ensureFields(req.body, ["token", "organization_key", "worker_documents_config"]);
  await workerDocs.updateOrgDocSettings(req.body.token, req.body.organization_key, req.body.worker_documents_config);
  res.send({});
});

createJsonEndpoint("/api/workerDocuments/checkDeadlines", async (req, res) => {
  await utils.requireRole(req, "organization_review");
  await workerDocs.checkWorkerDocumentDeadlines();
  res.send({});
});

createJsonEndpoint("/api/workerDocuments/testReminderEmail", async (req, res) => {
  ensureFields(req.body, ["token"]);
  res.send(await workerDocs.sendTestReminderEmail(req.body.token, req.body));
});

// ---- Foreign Grant Compliance: shared grantee (non-profit) lookup -----------
createJsonEndpoint("/api/grants/nonProfits", async (req, res) => {
  ensureFields(req.body, ["token"]);
  res.send(await grantsGrantees.listNonProfits(req.body.token));
});
// The org(s) the signed-in grantee may accept an agreement for (their managed
// org, or the orgs on their writable worker profiles). Empty when none resolve.
createJsonEndpoint("/api/grants/myGranteeOrgs", async (req, res) => {
  await utils.requireRole(req, "grantee");
  res.send(await grantsGrantees.granteeOrgOptions(req.body.token));
});

// ---- Foreign Grant Compliance: OFAC screening + due diligence (Phase 1) -----
// Preview: fuzzy-match grantee targets against the loaded OFAC lists (no record).
createJsonEndpoint("/api/grants/ofac/match", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  ensureFields(req.body, ["token", "targets"]);
  res.send(await grantsOfac.screenTargets(req.body.targets, req.body.threshold));
});
// Finalize an immutable screening record (after staff disposition).
createJsonEndpoint("/api/grants/screen", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsScreening.recordScreening(req.body.token, req, req.body));
});
// List screenings (optionally for one grantee).
// Grant records are read by staff and by board members (the board page needs the
// screenings, due diligence, approvals, governance rules and salary reports).
// The role is checked here and the read runs under the server role, as the
// pipeline and grantee lists do, so it does not depend on the caller's DB role.
const GRANT_READERS = ["grant_staff", "board_member"];
createJsonEndpoint("/api/grants/screenings", async (req, res) => {
  await utils.requireAnyRole(req, GRANT_READERS);
  res.send(await grantsScreening.listScreenings(undefined, req.body.grantee_org));
});
// Finalize an immutable due-diligence record.
createJsonEndpoint("/api/grants/dueDiligence", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsScreening.recordDueDiligence(req.body.token, req, req.body));
});
// List due-diligence records (optionally for one grantee).
createJsonEndpoint("/api/grants/dueDiligence/list", async (req, res) => {
  await utils.requireAnyRole(req, GRANT_READERS);
  res.send(await grantsScreening.listDueDiligence(undefined, req.body.grantee_org));
});
// Refresh OFAC list data (download + ingest). Also runs on a schedule (below).
createJsonEndpoint("/api/grants/ofac/refresh", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsOfac.refreshOfacLists());
});

// ---- Board review & approval (Phase 2, lifecycle [2]/[7]) -------------------
createJsonEndpoint("/api/grants/boardApproval", async (req, res) => {
  await utils.requireRole(req, "board_member");
  res.send(await grantsBoard.recordApproval(req.body.token, req, req.body));
});
createJsonEndpoint("/api/grants/boardApproval/revise", async (req, res) => {
  await utils.requireRole(req, "board_member");
  ensureFields(req.body, ["prior_approval_id"]);
  res.send(await grantsBoard.reviseApproval(req.body.token, req, req.body.prior_approval_id, req.body));
});
createJsonEndpoint("/api/grants/approvals", async (req, res) => {
  await utils.requireAnyRole(req, GRANT_READERS);
  res.send(await grantsBoard.listApprovals(undefined, req.body.grantee_org));
});
createJsonEndpoint("/api/grants/governance", async (req, res) => {
  await utils.requireAnyRole(req, GRANT_READERS);
  res.send(await grantsBoard.getGovernanceConfig(req.body.scope));
});
createJsonEndpoint("/api/grants/governance/update", async (req, res) => {
  await utils.requireRole(req, "board_member");
  ensureFields(req.body, ["config"]);
  res.send(await grantsBoard.updateGovernanceConfig(req.body.scope, req.body.config));
});
// Organization defaults (board roster + default motion text) that prefill the
// board-approval form. Editable by anyone who can open Grant Compliance.
// One status row per organization that has started the grant process, for the
// Grant Compliance overview.
// Evidence export: one .zip with a grantee's records, their verification against
// their hashes and the write-once archive, signed-agreement PDFs, a summary and a
// custodian certificate template (lib/server/grants/evidence-export.js).
createEndpoint("/api/grants/evidence/export", "application/zip", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  ensureFields(req.body, ["grantee_org"]);
  const r = await grantsEvidenceExport.exportEvidence(req.body.token, req.body.grantee_org);
  res.setHeader("Content-Disposition", 'attachment; filename="' + r.filename.replace(/"/g, '') + '"');
  res.send(r.zip);
});
createJsonEndpoint("/api/grants/pipeline", async (req, res) => {
  await utils.requireAnyRole(req, ["grant_staff", "board_member"]);
  res.send(await grantsPipeline.listPipeline());
});
// Board access: whether linked board members are in the FusionAuth BoardMembers
// group (anyone who can open the defaults page), and granting it (site admins
// and grant staff only, so board members cannot add board members).
createJsonEndpoint("/api/grants/boardAccess", async (req, res) => {
  await utils.requireAnyRole(req, ["grant_staff", "board_member", "site_admin"]);
  res.send(await utils.boardAccessStatus(req.body.user_keys || []));
});
createJsonEndpoint("/api/grants/boardAccess/grant", async (req, res) => {
  ensureFields(req.body, ["user_key"]);
  await utils.requireAnyRole(req, ["site_admin", "grant_staff"]);
  res.send(await utils.grantBoardAccess(req.body.user_key));
});
createJsonEndpoint("/api/grants/defaults", async (req, res) => {
  await utils.requireAnyRole(req, ["grant_staff", "board_member"]);
  res.send(await grantsBoard.getOrgDefaults(req.body.scope));
});
createJsonEndpoint("/api/grants/defaults/update", async (req, res) => {
  await utils.requireAnyRole(req, ["grant_staff", "board_member"]);
  ensureFields(req.body, ["board_members"]);
  res.send(await grantsBoard.updateOrgDefaults(req.body.scope, req.body));
});

// ---- Grant agreements + clickwrap acceptance (Phase 3, lifecycle [3]/[4]) ---
// The canonical (counsel-reviewed) agreement template + suggested terms, used to
// pre-fill the publish form so staff never hand-paste legal text.
createJsonEndpoint("/api/grants/agreement/template", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(grantsAgreements.defaultTemplate());
});
createJsonEndpoint("/api/grants/agreement/publish", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsAgreements.publishVersion(req.body.token, req, req.body));
});
createJsonEndpoint("/api/grants/agreements", async (req, res) => {
  ensureFields(req.body, ["token"]);
  res.send(await grantsAgreements.listVersions(req.body.token));
});
// Render a version's agreement with {{token}} values substituted for the grantee
// context (returns substituted markdown + formatted HTML for display/PDF).
createJsonEndpoint("/api/grants/agreements/render", async (req, res) => {
  ensureFields(req.body, ["token", "agreement_version_id"]);
  res.send(await grantsAgreements.renderForGrantee(req.body.token, req.body));
});
createJsonEndpoint("/api/grants/acceptance", async (req, res) => {
  await utils.requireRole(req, "grantee");
  res.send(await grantsAgreements.recordAcceptance(req.body.token, req, req.body));
});
createJsonEndpoint("/api/grants/acceptance/reaccept", async (req, res) => {
  await utils.requireRole(req, "grantee");
  ensureFields(req.body, ["prior_record_id"]);
  res.send(await grantsAgreements.reAccept(req.body.token, req, req.body.prior_record_id, req.body));
});
createJsonEndpoint("/api/grants/acceptances", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsAgreements.listAcceptances(req.body.token, req.body.grantee_org));
});
createJsonEndpoint("/api/grants/acceptance/get", async (req, res) => {
  ensureFields(req.body, ["token", "record_id"]);
  res.send(await grantsAgreements.getAcceptance(req.body.token, req.body.record_id));
});
// The signed-in grantee's own accepted agreements (scoped server-side to their
// authorized orgs; grantees have no DB read access so this runs under server role).
createJsonEndpoint("/api/grants/myAcceptances", async (req, res) => {
  await utils.requireRole(req, "grantee");
  res.send(await grantsAgreements.listAcceptancesForGrantee(req.body.token));
});

// ---- Salary-use report (Phase 4, lifecycle [6]) -----------------------------
createJsonEndpoint("/api/grants/salaryReport", async (req, res) => {
  await utils.requireRole(req, "grantee");
  res.send(await grantsReports.recordSalaryReport(req.body.token, req, req.body));
});
createJsonEndpoint("/api/grants/salaryReport/revise", async (req, res) => {
  await utils.requireRole(req, "grantee");
  ensureFields(req.body, ["prior_record_id"]);
  res.send(await grantsReports.reviseReport(req.body.token, req, req.body.prior_record_id, req.body));
});
// Form context for the grantee: current agreement + per-worker donation totals for
// the period (pre-fills "sent" from the org's actual donations for that period).
createJsonEndpoint("/api/grants/salaryReport/context", async (req, res) => {
  await utils.requireRole(req, "grantee");
  ensureFields(req.body, ["grantee_org"]);
  res.send(await grantsReports.reportContext(req.body.token, req.body.grantee_org, req.body.reporting_period));
});
createJsonEndpoint("/api/grants/salaryReports", async (req, res) => {
  await utils.requireAnyRole(req, GRANT_READERS);
  res.send(await grantsReports.listReports(undefined, req.body.grantee_org));
});
// The signed-in grantee's own reports (scoped server-side to their authorized
// orgs; grantees have no DB read access so this runs under the server role).
createJsonEndpoint("/api/grants/myReports", async (req, res) => {
  await utils.requireRole(req, "grantee");
  res.send(await grantsReports.listReportsForGrantee(req.body.token));
});
createJsonEndpoint("/api/grants/salaryReport/get", async (req, res) => {
  ensureFields(req.body, ["token", "record_id"]);
  res.send(await grantsReports.getReport(req.body.token, req.body.record_id));
});

// ---- Disbursements (Phase 5, lifecycle [5]) ---------------------------------
createJsonEndpoint("/api/grants/disbursement", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsDisbursements.recordDisbursement(req.body.token, req, req.body));
});
createJsonEndpoint("/api/grants/disbursements", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  res.send(await grantsDisbursements.listDisbursements(req.body.token, req.body.grantee_org, req.body.reporting_period));
});
createJsonEndpoint("/api/grants/disbursements/sum", async (req, res) => {
  await utils.requireRole(req, "grant_staff");
  ensureFields(req.body, ["grantee_org", "reporting_period"]);
  res.send(await grantsDisbursements.sentForPeriod(req.body.token, req.body.grantee_org, req.body.reporting_period));
});

async function notFound(res){
  res.status(404);
  res.send(await utils.buildIndex("not-found",pageInfo["not-found"]));
}

//const templatePages = pages.map((p)=> new RegExp("/("+p+")\\b"));
const templatePages = pages.map((p)=>{
  var pattern = (pageInfo[p] && pageInfo[p].pattern) || p;
  var path = (pageInfo[p] && pageInfo[p].path) || "";
  return new RegExp("^/"+path+"("+pattern+")(?![-\\w])") 
});
templatePages.push(/\/()$/);
//console.local("page patterns: ",templatePages);
app.get(templatePages, async (req, res) =>{
  //console.local(" ==== building index page ==== ");
  //console.local("params: ",req.params);
  //console.local("url: ",req.url);
  var page= req.params[0] ;
  //console.local("page: "+page);

  if(utils.subdomainRedirect(res,req.hostname,page)) return;


  if( page == null || page === "" || page === "index" || page === "index.html" || page === "index.htm"){
    if(req.query.state)
      page =req.query.state;
    else
      page="home";
  } 
  //console.local("serving page: "+page);
  try{
    const info = pageInfo[page];

    if(info.alias_for && pageInfo[info.alias_for] != null)
      page = info.alias_for;

    res.send(await utils.buildIndex(page,info,req.url));
  }catch(error){
    console.log("failed to build index page for "+page+": "+error);
    if(error==="not-found"){
      await notFound(res);
    }else{
      console.warn("error building index page for "+page+", just sending back the unmodified index."+
                  " error message: "+error.message);
      res.sendFile(`${__dirname}/lib/page-templates/index.html`)
    }
  }

} );

//match /org/*, see if we have an org with that slug
app.get(/^\/org\/([^./]+)$/, async (req, res) =>{
  try{
    const slug = req.params[0];

    if(utils.subdomainRedirect(res,req.hostname,slug)) return;

    console.log("found org path, testing for org slug ",slug);
    const org = orgSlugs[slug];
    const page = "organization";

    if(org == null){
      await notFound(res);
    }else{
      const info = pageInfo[page];
      info.title = org.display_name  || info.title || "";
      info.description = org.description || info.description || "";
      info.sharing_image = utils.bucketUrl(org.logo_url) || info.sharing_image || "";
      res.send(await utils.buildIndex(page,info,req.url));
    }
  }catch(error){
    console.warn("error building index page for slug "+req.params[0]+", just sending back the unmodified index."+
                 " error message: "+error.message);
    res.sendFile(`${__dirname}/lib/page-templates/index.html`)
  }

});
//see if it matches a wiki page from database
app.get(/^\/(.*)$/, async (req, res) =>{
  try{
    const path = req.params[0];
    //console.log("testing "+path+" for wiki page, known slugs: ",pageSlugs);
    const page_info = pageSlugs[path];
    if(page_info != null){
      const info = pageInfo["wiki-page"];
      //merge info and page_info into page_info
      Object.assign(page_info,info);
      //console.log("found wiki page for path "+path+": ",page_info);
      res.send(await utils.buildIndex("wiki-page",page_info,req.url));
    }else{
      //console.log("no wiki page found for path "+path);
      await notFound(res);
    }
  }catch(error){
    console.error("failed to match wiki page: "+error.message);
    res.sendFile(`${__dirname}/lib/page-templates/index.html`)
  }

});

app.get('*', async (req, res) =>{
  try{
    await notFound(res);
  }catch(error){
    console.error("failed to build not-found page: "+error.message);
    res.sendFile(`${__dirname}/lib/page-templates/index.html`)
  }
});

// Listen for HTTP requests on port 8080
app.listen(port, () => {
  console.log('listening on %d', port);
});

