import crypto from 'node:crypto';
import { googleExchangeCode, googleGet, googlePost, runWithGoogleRefresh } from './google.js';

// Google Business Profile connector — mirrors the LinkedIn connector
// (server/src/linkedin.js). OAuth 2.0 (Google) + Business Profile APIs.
// Confirmed against Google's docs and guides citing them (Dec 2026):
// - Authorize/token: same Google OAuth 2.0 endpoints as YouTube.
// - Scope (single scope for all GBP APIs):
//   https://www.googleapis.com/auth/business.manage
// - Accounts: GET https://mybusinessaccountmanagement.googleapis.com/v1/accounts
// - Locations: GET https://mybusinessbusinessinformation.googleapis.com/v1/
//   accounts/{accountId}/locations?readMask=name,title,storeCode,metadata
//   (readMask is required). Each location is stored as one account:
//   external_account_id is the location resource name
//   (accounts/{accountId}/locations/{locationId}).
// - Publish: POST https://mybusiness.googleapis.com/v4/{locationName}/localPosts
//   {languageCode, summary, topicType:'STANDARD', media:[{mediaFormat:'PHOTO',
//   sourceUrl}]} (media optional). Success returns the post resource name.
// - Limits: summary <= 1,500 chars. STANDARD ("What's New") posts stay visible
//   ~7 days. Product posts cannot be created through the API (not used here).
// - Cost: FREE after approval. Access is NOT automatic: Google reviews every
//   project (needs a profile verified + active 60+ days with a website; apply
//   via the GBP API contact form with the Cloud project number; approval shows
//   as 300 QPM, 0 QPM means not approved). The location must be verified and
//   have Voice of Merchant for posts to appear.
// - Access tokens last 1 hour; the worker refreshes via the stored refresh
//   token (see google.js). Same 7-day Testing-mode refresh caveat as YouTube.

const redirect = () => {
  const v = String(process.env.GBP_REDIRECT_URI || 'https://api.maypilot.com/api/v1/social/google_business_profile/callback').trim();
  if (!v.startsWith('https://')) throw new Error('GBP_REDIRECT_URI must be an HTTPS URL');
  return v;
};
const apiError = (res,status,code,message) => res.status(status).json({ok:false,error:{code,message}});
const encryptedUpsert = async (query,encryptSecret,accountId,token,refreshToken,expiresAt,scopes,clientId) => query(
  `INSERT INTO social_oauth_credentials(social_account_id,access_token_ciphertext,refresh_token_ciphertext,token_expires_at,granted_scopes,provider_app_id,credential_status,last_verified_at)
   VALUES($1,$2,$3,$4,$5,$6,'active',now())
   ON CONFLICT(social_account_id) DO UPDATE SET access_token_ciphertext=EXCLUDED.access_token_ciphertext,
   refresh_token_ciphertext=COALESCE(EXCLUDED.refresh_token_ciphertext,social_oauth_credentials.refresh_token_ciphertext),
   token_expires_at=EXCLUDED.token_expires_at,granted_scopes=EXCLUDED.granted_scopes,provider_app_id=EXCLUDED.provider_app_id,
   credential_status='active',last_verified_at=now(),updated_at=now()`,
  [accountId,encryptSecret(token),refreshToken?encryptSecret(refreshToken):null,expiresAt,scopes,clientId]
);

export function registerGBPRoutes(app,{query,requireAuth,encryptSecret}) {
  app.post('/api/v1/social/google_business_profile/connect',requireAuth,async(req,res,next)=>{
    try {
      const {workspaceId}=req.body||{};
      if(!workspaceId)return apiError(res,400,'VALIDATION_ERROR','workspaceId is required');
      const clientId=String(process.env.GBP_CLIENT_ID||'').trim(),clientSecret=String(process.env.GBP_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)return apiError(res,503,'GBP_NOT_CONFIGURED','Google Business Profile app credentials are not configured by MAYPILOT administrator');
      const uri=redirect();
      const {rows:member}=await query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'`,[workspaceId,req.user.id]);
      if(!member[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows:controls}=await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform='google_business_profile'");
      if(!controls.some(x=>x.platform==='google_business_profile'&&x.customer_connect_enabled))
        return apiError(res,403,'CONNECT_DISABLED','Google Business Profile connection access is disabled by MAYPILOT administrator');
      const rawState=crypto.randomBytes(32).toString('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'google_business_profile',$3,now()+interval '10 minutes')",
        [req.user.id,workspaceId,crypto.createHash('sha256').update(rawState).digest('hex')]);
      const params=new URLSearchParams({client_id:clientId,redirect_uri:uri,response_type:'code',state:rawState,
        scope:'https://www.googleapis.com/auth/business.manage',
        access_type:'offline',prompt:'consent'});
      res.json({ok:true,data:{authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth?'+params.toString()}});
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/google_business_profile/callback',async(req,res,next)=>{
    try {
      const appOrigin=(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0].trim();
      const {code,state,error:oauthError,error_description:errorDescription}=req.query||{};
      if(oauthError)return res.redirect(appOrigin+'/?gbp_error='+encodeURIComponent(String(errorDescription||oauthError)));
      if(!code||!state||typeof state!=='string')return res.status(400).send('Google Business Profile OAuth callback is missing code or state.');
      const clientId=String(process.env.GBP_CLIENT_ID||'').trim(),clientSecret=String(process.env.GBP_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)throw new Error('Google Business Profile app credentials are not configured');
      const uri=redirect(),stateHash=crypto.createHash('sha256').update(state).digest('hex');
      const {rows:states}=await query("UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='google_business_profile' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]);
      if(!states[0])return res.status(400).send('Google Business Profile connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');
      const tokenBody=await googleExchangeCode({clientId,clientSecret,code:String(code),redirectUri:uri});
      if(!tokenBody.access_token)throw new Error('Google did not return an OAuth access token');
      const expiresAt=tokenBody.expires_in?new Date(Date.now()+Number(tokenBody.expires_in)*1000):null;
      const scopes=String(tokenBody.scope||'').split(/\s+/).filter(Boolean);
      const accounts=await googleGet('https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20',tokenBody.access_token);
      let savedLocations=0;
      for(const account of accounts.accounts||[]){
        if(!account.name)continue;
        const locations=await googleGet('https://mybusinessbusinessinformation.googleapis.com/v1/'+account.name+'/locations?readMask=name,title,storeCode,metadata&pageSize=100',tokenBody.access_token);
        for(const location of locations.locations||[]){
          if(!location.name)continue;
          const row=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'google_business_profile',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
            [states[0].workspace_id,String(location.name),String(location.title||location.name)]);
          await encryptedUpsert(query,encryptSecret,row.rows[0].id,tokenBody.access_token,tokenBody.refresh_token||null,expiresAt,scopes,clientId);
          savedLocations++;
        }
      }
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'gbp.oauth.connected','workspace',$2,$3)",
        [states[0].user_id,states[0].workspace_id,JSON.stringify({accountsFound:(accounts.accounts||[]).length,locationsSaved:savedLocations,grantedScopes:scopes,accessTokenExpiresAt:expiresAt,refreshTokenReturned:!!tokenBody.refresh_token})]);
      res.redirect(appOrigin+'/?gbp_connected=1&locations='+savedLocations);
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/google_business_profile/accounts/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query("SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.status='active'",[req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows}=await query("SELECT sa.id,sa.platform,sa.external_account_id,sa.display_name,sa.status,c.credential_status,c.token_expires_at,c.granted_scopes FROM social_accounts sa LEFT JOIN social_oauth_credentials c ON c.social_account_id=sa.id WHERE sa.workspace_id=$1 AND sa.platform='google_business_profile' ORDER BY sa.display_name",[req.params.workspaceId]);
      res.json({ok:true,data:{accounts:rows}});
    }catch(e){next(e);}
  });
}

export async function publishGBP(r, token, helpers) {
  const clientId=String(process.env.GBP_CLIENT_ID||'').trim();
  const clientSecret=String(process.env.GBP_CLIENT_SECRET||'').trim();
  return runWithGoogleRefresh({r,token,helpers,clientId,clientSecret,fn:async(accessToken)=>{
    const caption=String(r.caption||'');
    if(!caption.trim())throw new Error('Google Business Profile post text is empty');
    if(caption.length>1500)throw new Error('Google Business Profile posts must be 1,500 characters or fewer');
    const imageUrl=r.payload_json?.image_url;
    const body={languageCode:'en',summary:caption,topicType:'STANDARD'};
    if(imageUrl&&/^https:\/\//i.test(imageUrl))body.media=[{mediaFormat:'PHOTO',sourceUrl:imageUrl}];
    const post=await googlePost('https://mybusiness.googleapis.com/v4/'+r.external_account_id+'/localPosts',accessToken,body);
    if(!post.name)throw new Error('Google Business Profile did not confirm a post ID');
    return post.name;
  }});
}
