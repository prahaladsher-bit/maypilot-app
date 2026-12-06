import crypto from 'node:crypto';

// Threads connector — mirrors the LinkedIn connector (server/src/linkedin.js).
// OAuth 2.0 (Threads Login, own flow — not the Facebook one) + Threads API
// two-step publishing (create container, then publish), like Instagram.
// Confirmed against Meta's Threads docs and guides citing them (Dec 2026):
// - Authorize: GET https://threads.net/oauth/authorize
//   (client_id, redirect_uri, response_type=code, scope, state)
// - Token: POST https://graph.threads.net/oauth/access_token (form-encoded:
//   client_id, client_secret, grant_type=authorization_code, code, redirect_uri)
//   -> short-lived token (1 hour)
// - Long-lived: GET https://graph.threads.net/access_token
//   ?grant_type=th_exchange_token&client_secret=...&access_token=... -> 60 days
// - Refresh: GET https://graph.threads.net/refresh_access_token
//   ?grant_type=th_refresh_token&access_token=... (only once the token is at
//   least 24 hours old; a token not refreshed within 60 days is gone — the
//   member must reconnect). No auto-refresh in this MVP, same as LinkedIn.
// - Identity: GET https://graph.threads.net/v1.0/me?fields=id,username
// - Publish: POST https://graph.threads.net/v1.0/{user-id}/threads
//   (form-encoded: media_type=TEXT, text=...) -> container id, then
//   POST https://graph.threads.net/v1.0/{user-id}/threads_publish
//   (form-encoded: creation_id=...) -> post id. Images: media_type=IMAGE with
//   image_url + optional text; poll the container until status FINISHED before
//   publishing (same 6x5s loop as Instagram).
// - Scopes (minimum for posting): threads_basic, threads_content_publish.
// - Limits: text <= 500 chars (emoji count as their UTF-8 byte length —
//   enforced by character count here). Rate limit: 250 API-published posts
//   per rolling 24 hours per profile.
// - Cost: FREE, no paid tier. The app is a Meta app with the Threads use case
//   (can be the same MAYPILOT Meta app); tester accounts work without App
//   Review, publishing for other users needs App Review.

const redirect = () => {
  const v = String(process.env.THREADS_REDIRECT_URI || 'https://api.maypilot.com/api/v1/social/threads/callback').trim();
  if (!v.startsWith('https://')) throw new Error('THREADS_REDIRECT_URI must be an HTTPS URL');
  return v;
};
const apiError = (res,status,code,message) => res.status(status).json({ok:false,error:{code,message}});
const threadsError = (body) => {
  const e = new Error(body?.error?.message || body?.error_description || (typeof body?.error === 'string' ? body.error : null) || 'Threads API request failed');
  e.code = body?.error?.code || (typeof body?.error === 'string' ? body.error : null) || 'THREADS_API_ERROR';
  return e;
};
const threadsFetch = async (url, options = {}) => {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw threadsError(body);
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

export function registerThreadsRoutes(app,{query,requireAuth,encryptSecret}) {
  app.post('/api/v1/social/threads/connect',requireAuth,async(req,res,next)=>{
    try {
      const {workspaceId}=req.body||{};
      if(!workspaceId)return apiError(res,400,'VALIDATION_ERROR','workspaceId is required');
      const clientId=String(process.env.THREADS_CLIENT_ID||'').trim(),clientSecret=String(process.env.THREADS_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)return apiError(res,503,'THREADS_NOT_CONFIGURED','Threads app credentials are not configured by MAYPILOT administrator');
      const uri=redirect();
      const {rows:member}=await query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'`,[workspaceId,req.user.id]);
      if(!member[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows:controls}=await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform='threads'");
      if(!controls.some(x=>x.platform==='threads'&&x.customer_connect_enabled))
        return apiError(res,403,'CONNECT_DISABLED','Threads connection access is disabled by MAYPILOT administrator');
      const rawState=crypto.randomBytes(32).toString('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'threads',$3,now()+interval '10 minutes')",
        [req.user.id,workspaceId,crypto.createHash('sha256').update(rawState).digest('hex')]);
      const params=new URLSearchParams({client_id:clientId,redirect_uri:uri,response_type:'code',state:rawState,
        scope:'threads_basic,threads_content_publish'});
      res.json({ok:true,data:{authorizationUrl:'https://threads.net/oauth/authorize?'+params.toString()}});
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/threads/callback',async(req,res,next)=>{
    try {
      const appOrigin=(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0].trim();
      const {code,state,error:oauthError,error_description:errorDescription}=req.query||{};
      if(oauthError)return res.redirect(appOrigin+'/?threads_error='+encodeURIComponent(String(errorDescription||oauthError)));
      if(!code||!state||typeof state!=='string')return res.status(400).send('Threads OAuth callback is missing code or state.');
      const clientId=String(process.env.THREADS_CLIENT_ID||'').trim(),clientSecret=String(process.env.THREADS_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)throw new Error('Threads app credentials are not configured');
      const uri=redirect(),stateHash=crypto.createHash('sha256').update(state).digest('hex');
      const {rows:states}=await query("UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='threads' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]);
      if(!states[0])return res.status(400).send('Threads connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');
      const shortToken=await threadsFetch('https://graph.threads.net/oauth/access_token',{
        method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,grant_type:'authorization_code',code:String(code),redirect_uri:uri})});
      if(!shortToken.access_token)throw new Error('Threads did not return an OAuth access token');
      const longToken=await threadsFetch('https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret='+encodeURIComponent(clientSecret)+'&access_token='+encodeURIComponent(shortToken.access_token));
      if(!longToken.access_token)throw new Error('Threads did not return a long-lived access token');
      const expiresAt=longToken.expires_in?new Date(Date.now()+Number(longToken.expires_in)*1000):null;
      const me=await threadsFetch('https://graph.threads.net/v1.0/me?fields=id,username&access_token='+encodeURIComponent(longToken.access_token));
      if(!me.id)throw new Error('Threads did not return a user ID');
      const account=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'threads',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
        [states[0].workspace_id,String(me.id),String(me.username||'Threads profile')]);
      await encryptedUpsert(query,encryptSecret,account.rows[0].id,longToken.access_token,null,expiresAt,['threads_basic','threads_content_publish'],clientId);
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'threads.oauth.connected','workspace',$2,$3)",
        [states[0].user_id,states[0].workspace_id,JSON.stringify({username:me.username||null,grantedScopes:['threads_basic','threads_content_publish'],accessTokenExpiresAt:expiresAt})]);
      res.redirect(appOrigin+'/?threads_connected=1');
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/threads/accounts/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query("SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.status='active'",[req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows}=await query("SELECT sa.id,sa.platform,sa.external_account_id,sa.display_name,sa.status,c.credential_status,c.token_expires_at,c.granted_scopes FROM social_accounts sa LEFT JOIN social_oauth_credentials c ON c.social_account_id=sa.id WHERE sa.workspace_id=$1 AND sa.platform='threads' ORDER BY sa.display_name",[req.params.workspaceId]);
      res.json({ok:true,data:{accounts:rows}});
    }catch(e){next(e);}
  });
}

export async function publishThreads(r, token) {
  const caption=String(r.caption||'');
  if(!caption.trim())throw new Error('Threads post text is empty');
  if(caption.length>500)throw new Error('Threads posts must be 500 characters or fewer');
  const imageUrl=r.payload_json?.image_url;
  const userId=String(r.external_account_id);
  const form=(fields)=>({method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...fields,access_token:token})});
  const container=await threadsFetch('https://graph.threads.net/v1.0/'+userId+'/threads',
    form(imageUrl&&/^https:\/\//i.test(imageUrl)?{media_type:'IMAGE',image_url:imageUrl,text:caption}:{media_type:'TEXT',text:caption}));
  if(!container.id)throw new Error('Threads did not return a media container ID');
  if(imageUrl&&/^https:\/\//i.test(imageUrl)){
    let ready=null,lastError=null;
    for(let i=0;i<6;i++){
      await new Promise((resolve)=>setTimeout(resolve,5000));
      try{
        const status=await threadsFetch('https://graph.threads.net/v1.0/'+container.id+'?fields=status&access_token='+encodeURIComponent(token));
        if(status.status==='FINISHED'){ready=true;break;}
        if(status.status==='ERROR')throw new Error('Threads media container processing failed');
      }catch(e){lastError=e;break;}
    }
    if(!ready)throw lastError||new Error('Threads media container was not ready for publishing');
  }
  const published=await threadsFetch('https://graph.threads.net/v1.0/'+userId+'/threads_publish',form({creation_id:container.id}));
  if(!published.id)throw new Error('Threads did not confirm a post ID');
  return published.id;
}
