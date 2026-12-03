import crypto from 'node:crypto';

// LinkedIn member connector — mirrors the Meta connector (server/src/meta.js).
// OAuth 2.0 authorization-code flow (Sign In with LinkedIn using OpenID Connect
// + Share on LinkedIn) and text publishing through the REST Posts API.
// Confirmed against LinkedIn's own docs (Microsoft Learn):
// - Authorization: GET https://www.linkedin.com/oauth/v2/authorization
// - Token: POST https://www.linkedin.com/oauth/v2/accessToken (form-encoded)
// - Identity: GET https://api.linkedin.com/v2/userinfo -> {sub, name, email, ...}
//   The member author URN is urn:li:person:{sub}.
// - Publish: POST https://api.linkedin.com/rest/posts, headers
//   Linkedin-Version: {YYYYMM} + X-Restli-Protocol-Version: 2.0.0,
//   body {author, commentary, visibility: PUBLIC, distribution, lifecycleState:
//   PUBLISHED, isReshareDisabledByAuthor: false}. Success is HTTP 201 with the
//   post URN in the x-restli-id response header. Text limit: 3,000 characters.
// - Access tokens last 60 days; a refresh token (365 days) is returned when the
//   app is authorized for programmatic refresh tokens. The refresh token is
//   stored encrypted if returned; if the access token expires, the member must
//   reconnect (the worker maps token errors to needs_reauth).

const version = () => {
  const v = String(process.env.LINKEDIN_API_VERSION || '202611').trim();
  if (!/^\d{6}$/.test(v)) throw new Error('LINKEDIN_API_VERSION must be a dated version such as 202611');
  return v;
};
const redirect = () => {
  const v = String(process.env.LINKEDIN_REDIRECT_URI || 'https://api.maypilot.com/api/v1/social/linkedin/callback').trim();
  if (!v.startsWith('https://')) throw new Error('LINKEDIN_REDIRECT_URI must be an HTTPS URL');
  return v;
};
const apiError = (res,status,code,message) => res.status(status).json({ok:false,error:{code,message}});
const linkedinError = body => {
  const e = new Error(body?.message || body?.error_description || (typeof body?.error === 'string' ? body.error : null) || 'LinkedIn API request failed');
  e.code = body?.serviceErrorCode || (typeof body?.error === 'string' ? body.error : null) || 'LINKEDIN_API_ERROR';
  return e;
};
const fetchLinkedIn = async (url, options = {}) => {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw linkedinError(body);
  return body;
};
const encryptedUpsert = async (query,encryptSecret,accountId,token,refreshToken,expiresAt,scopes,clientId) => query(
  `INSERT INTO social_oauth_credentials(social_account_id,access_token_ciphertext,refresh_token_ciphertext,token_expires_at,granted_scopes,provider_app_id,credential_status,last_verified_at)
   VALUES($1,$2,$3,$4,$5,$6,'active',now())
   ON CONFLICT(social_account_id) DO UPDATE SET access_token_ciphertext=EXCLUDED.access_token_ciphertext,
   refresh_token_ciphertext=COALESCE(EXCLUDED.refresh_token_ciphertext,social_oauth_credentials.refresh_token_ciphertext),
   token_expires_at=EXCLUDED.token_expires_at,granted_scopes=EXCLUDED.granted_scopes,provider_app_id=EXCLUDED.provider_app_id,
   credential_status='active',last_verified_at=now(),updated_at=now()`,
  [accountId,encryptSecret(token),refreshToken?encryptSecret(refreshToken):null,expiresAt,scopes,clientId]
);

export function registerLinkedInRoutes(app,{query,requireAuth,encryptSecret}) {
  app.post('/api/v1/social/linkedin/connect',requireAuth,async(req,res,next)=>{
    try {
      const {workspaceId}=req.body||{};
      if(!workspaceId)return apiError(res,400,'VALIDATION_ERROR','workspaceId is required');
      const clientId=String(process.env.LINKEDIN_CLIENT_ID||'').trim(),clientSecret=String(process.env.LINKEDIN_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)return apiError(res,503,'LINKEDIN_NOT_CONFIGURED','LinkedIn app credentials are not configured by MAYPILOT administrator');
      const uri=redirect();version();
      const {rows:member}=await query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'`,[workspaceId,req.user.id]);
      if(!member[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows:controls}=await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform='linkedin'");
      if(!controls.some(x=>x.platform==='linkedin'&&x.customer_connect_enabled))
        return apiError(res,403,'CONNECT_DISABLED','LinkedIn connection access is disabled by MAYPILOT administrator');
      const rawState=crypto.randomBytes(32).toString('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'linkedin',$3,now()+interval '10 minutes')",
        [req.user.id,workspaceId,crypto.createHash('sha256').update(rawState).digest('hex')]);
      const params=new URLSearchParams({response_type:'code',client_id:clientId,redirect_uri:uri,state:rawState,
        scope:'openid profile email w_member_social'});
      res.json({ok:true,data:{authorizationUrl:'https://www.linkedin.com/oauth/v2/authorization?'+params.toString()}});
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/linkedin/callback',async(req,res,next)=>{
    try {
      const appOrigin=(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0].trim();
      const {code,state,error:oauthError,error_description:errorDescription}=req.query||{};
      if(oauthError)return res.redirect(appOrigin+'/?linkedin_error='+encodeURIComponent(String(errorDescription||oauthError)));
      if(!code||!state||typeof state!=='string')return res.status(400).send('LinkedIn OAuth callback is missing code or state.');
      const clientId=String(process.env.LINKEDIN_CLIENT_ID||'').trim(),clientSecret=String(process.env.LINKEDIN_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)throw new Error('LinkedIn app credentials are not configured');
      const uri=redirect(),stateHash=crypto.createHash('sha256').update(state).digest('hex');
      const {rows:states}=await query("UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='linkedin' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]);
      if(!states[0])return res.status(400).send('LinkedIn connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');

      // Exchange the authorization code for an access token (60 days) and, when
      // LinkedIn returns one, a refresh token (365 days).
      const tokenBody=await fetchLinkedIn('https://www.linkedin.com/oauth/v2/accessToken',{
        method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'authorization_code',code:String(code),client_id:clientId,client_secret:clientSecret,redirect_uri:uri})});
      if(!tokenBody.access_token)throw new Error('LinkedIn did not return an OAuth access token');
      const expiresAt=tokenBody.expires_in?new Date(Date.now()+Number(tokenBody.expires_in)*1000):null;
      const scopes=String(tokenBody.scope||'').split(/\s+/).filter(Boolean);
      const me=await fetchLinkedIn('https://api.linkedin.com/v2/userinfo',{
        headers:{authorization:'Bearer '+tokenBody.access_token,'linkedin-version':version(),'x-restli-protocol-version':'2.0.0'}});
      if(!me.sub)throw new Error('LinkedIn did not return a member ID');
      const account=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'linkedin',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
        [states[0].workspace_id,String(me.sub),String(me.name||'LinkedIn member')]);
      await encryptedUpsert(query,encryptSecret,account.rows[0].id,tokenBody.access_token,tokenBody.refresh_token||null,expiresAt,scopes,clientId);
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'linkedin.oauth.connected','workspace',$2,$3)",
        [states[0].user_id,states[0].workspace_id,JSON.stringify({memberName:me.name||null,grantedScopes:scopes,accessTokenExpiresAt:expiresAt,refreshTokenReturned:!!tokenBody.refresh_token})]);
      res.redirect(appOrigin+'/?linkedin_connected=1');
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/linkedin/accounts/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query("SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.status='active'",[req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows}=await query("SELECT sa.id,sa.platform,sa.external_account_id,sa.display_name,sa.status,c.credential_status,c.token_expires_at,c.granted_scopes FROM social_accounts sa LEFT JOIN social_oauth_credentials c ON c.social_account_id=sa.id WHERE sa.workspace_id=$1 AND sa.platform='linkedin' ORDER BY sa.display_name",[req.params.workspaceId]);
      res.json({ok:true,data:{accounts:rows}});
    }catch(e){next(e);}
  });
}

export async function publishLinkedIn(r,token){
  const caption=String(r.caption||'');
  if(!caption.trim())throw new Error('LinkedIn post text is empty');
  if(caption.length>3000)throw new Error('LinkedIn posts must be 3,000 characters or fewer');
  const author='urn:li:person:'+String(r.external_account_id);
  const response=await fetch('https://api.linkedin.com/rest/posts',{
    method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json','x-restli-protocol-version':'2.0.0','linkedin-version':version()},
    body:JSON.stringify({author,commentary:caption,visibility:'PUBLIC',
      distribution:{feedDistribution:'MAIN_FEED',targetEntities:[],thirdPartyDistributionChannels:[]},
      lifecycleState:'PUBLISHED',isReshareDisabledByAuthor:false})});
  if(response.status!==201){
    const body=await response.json().catch(()=>({}));
    throw linkedinError(body);
  }
  const postId=response.headers.get('x-restli-id');
  if(!postId)throw new Error('LinkedIn did not confirm a post ID');
  return postId;
}
