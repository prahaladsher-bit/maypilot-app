import crypto from 'node:crypto';

// Pinterest connector — mirrors the LinkedIn connector (server/src/linkedin.js).
// OAuth 2.0 + Pinterest API v5 pin publishing.
// Confirmed against Pinterest's docs and guides citing them (Dec 2026):
// - Authorize: GET https://www.pinterest.com/oauth/
//   (client_id, redirect_uri, response_type=code, scope, state)
// - Token: POST https://api.pinterest.com/v5/oauth/token, HTTP Basic
//   base64(client_id:client_secret), form-encoded
//   grant_type=authorization_code&code=...&redirect_uri=... -> access_token
//   (30 days) + refresh_token (60-day continuous token, rotates on each use).
// - Identity: GET https://api.pinterest.com/v5/user_account -> {username, ...}
//   (username is used as external_account_id; stable and unique).
// - Boards: GET https://api.pinterest.com/v5/boards?page_size=100 (bookmark
//   pagination; first page is enough for MVP). Every Pin needs a board_id —
//   there is no default, so the Content Studio asks for it and generate stores
//   {image_url, board_id} in the variant payload.
// - Publish: POST https://api.pinterest.com/v5/pins
//   {board_id, title, description, media_source:{source_type:'image_url',
//   url:...}} -> 201 with the pin id.
// - Scopes: boards:read, boards:write, pins:read, pins:write,
//   user_accounts:read (ask for the full set on day one — adding a scope later
//   sends every connected user back through OAuth).
// - Limits: title <= 100 chars; description <= 500 chars.
// - Cost: FREE. Trial access (pins visible only to their creator, 1,000
//   requests/day, 300 writes/day) is enough to build and run the acceptance
//   test; Standard access (public pins, 100 writes/min) needs a video of the
//   OAuth flow. A business account is required to register apps.
// - No auto-refresh in this MVP, same as LinkedIn (30-day access token;
//   reconnect is the fallback; refresh-token rotation is a later step).

const redirect = () => {
  const v = String(process.env.PINTEREST_REDIRECT_URI || 'https://api.maypilot.com/api/v1/social/pinterest/callback').trim();
  if (!v.startsWith('https://')) throw new Error('PINTEREST_REDIRECT_URI must be an HTTPS URL');
  return v;
};
const apiError = (res,status,code,message) => res.status(status).json({ok:false,error:{code,message}});
const pinterestError = (body) => {
  const e = new Error(body?.message || body?.error_description || (typeof body?.error === 'string' ? body.error : null) || 'Pinterest API request failed');
  e.code = body?.code || (typeof body?.error === 'string' ? body.error : null) || 'PINTEREST_API_ERROR';
  return e;
};
const pinterestFetch = async (url, options = {}) => {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw pinterestError(body);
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

export function registerPinterestRoutes(app,{query,requireAuth,encryptSecret}) {
  app.post('/api/v1/social/pinterest/connect',requireAuth,async(req,res,next)=>{
    try {
      const {workspaceId}=req.body||{};
      if(!workspaceId)return apiError(res,400,'VALIDATION_ERROR','workspaceId is required');
      const clientId=String(process.env.PINTEREST_CLIENT_ID||'').trim(),clientSecret=String(process.env.PINTEREST_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)return apiError(res,503,'PINTEREST_NOT_CONFIGURED','Pinterest app credentials are not configured by MAYPILOT administrator');
      const uri=redirect();
      const {rows:member}=await query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'`,[workspaceId,req.user.id]);
      if(!member[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows:controls}=await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform='pinterest'");
      if(!controls.some(x=>x.platform==='pinterest'&&x.customer_connect_enabled))
        return apiError(res,403,'CONNECT_DISABLED','Pinterest connection access is disabled by MAYPILOT administrator');
      const rawState=crypto.randomBytes(32).toString('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'pinterest',$3,now()+interval '10 minutes')",
        [req.user.id,workspaceId,crypto.createHash('sha256').update(rawState).digest('hex')]);
      const params=new URLSearchParams({client_id:clientId,redirect_uri:uri,response_type:'code',state:rawState,
        scope:'boards:read,boards:write,pins:read,pins:write,user_accounts:read'});
      res.json({ok:true,data:{authorizationUrl:'https://www.pinterest.com/oauth/?'+params.toString()}});
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/pinterest/callback',async(req,res,next)=>{
    try {
      const appOrigin=(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0].trim();
      const {code,state,error:oauthError,error_description:errorDescription}=req.query||{};
      if(oauthError)return res.redirect(appOrigin+'/?pinterest_error='+encodeURIComponent(String(errorDescription||oauthError)));
      if(!code||!state||typeof state!=='string')return res.status(400).send('Pinterest OAuth callback is missing code or state.');
      const clientId=String(process.env.PINTEREST_CLIENT_ID||'').trim(),clientSecret=String(process.env.PINTEREST_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)throw new Error('Pinterest app credentials are not configured');
      const uri=redirect(),stateHash=crypto.createHash('sha256').update(state).digest('hex');
      const {rows:states}=await query("UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='pinterest' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]);
      if(!states[0])return res.status(400).send('Pinterest connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');
      const basic=Buffer.from(clientId+':'+clientSecret).toString('base64');
      const tokenBody=await pinterestFetch('https://api.pinterest.com/v5/oauth/token',{
        method:'POST',headers:{authorization:'Basic '+basic,'content-type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams({grant_type:'authorization_code',code:String(code),redirect_uri:uri})});
      if(!tokenBody.access_token)throw new Error('Pinterest did not return an OAuth access token');
      const expiresAt=tokenBody.expires_in?new Date(Date.now()+Number(tokenBody.expires_in)*1000):null;
      const me=await pinterestFetch('https://api.pinterest.com/v5/user_account',{headers:{authorization:'Bearer '+tokenBody.access_token,accept:'application/json'}});
      if(!me.username)throw new Error('Pinterest did not return an account username');
      const scopes=['boards:read','boards:write','pins:read','pins:write','user_accounts:read'];
      const account=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'pinterest',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
        [states[0].workspace_id,String(me.username),String(me.username)]);
      await encryptedUpsert(query,encryptSecret,account.rows[0].id,tokenBody.access_token,tokenBody.refresh_token||null,expiresAt,scopes,clientId);
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'pinterest.oauth.connected','workspace',$2,$3)",
        [states[0].user_id,states[0].workspace_id,JSON.stringify({username:me.username,grantedScopes:scopes,accessTokenExpiresAt:expiresAt,refreshTokenReturned:!!tokenBody.refresh_token})]);
      res.redirect(appOrigin+'/?pinterest_connected=1');
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/pinterest/accounts/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query("SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.status='active'",[req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows}=await query("SELECT sa.id,sa.platform,sa.external_account_id,sa.display_name,sa.status,c.credential_status,c.token_expires_at,c.granted_scopes FROM social_accounts sa LEFT JOIN social_oauth_credentials c ON c.social_account_id=sa.id WHERE sa.workspace_id=$1 AND sa.platform='pinterest' ORDER BY sa.display_name",[req.params.workspaceId]);
      res.json({ok:true,data:{accounts:rows}});
    }catch(e){next(e);}
  });

  // Read-only board list so the user can copy a board ID into Content Studio.
  // First page only (100 boards); bookmark pagination is a later step.
  app.get('/api/v1/social/pinterest/boards/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query(`SELECT sa.id,sc.access_token_ciphertext FROM social_accounts sa JOIN social_oauth_credentials sc ON sc.social_account_id=sa.id
       JOIN workspace_members m ON m.workspace_id=sa.workspace_id JOIN workspaces w ON w.id=sa.workspace_id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE sa.workspace_id=$1 AND sa.platform='pinterest' AND sa.status='active' AND sc.credential_status='active' AND m.user_id=$2 AND m.status='active' LIMIT 1`,
       [req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','No active Pinterest account with credentials in this workspace');
      const { decryptSecret } = await import('./security.js');
      const boards=await pinterestFetch('https://api.pinterest.com/v5/boards?page_size=100',{headers:{authorization:'Bearer '+decryptSecret(access[0].access_token_ciphertext),accept:'application/json'}});
      res.json({ok:true,data:{boards:(boards.items||[]).map((b)=>({id:b.id,name:b.name}))}});
    }catch(e){next(e);}
  });
}

export async function publishPinterest(r, token) {
  const caption=String(r.caption||'');
  if(!caption.trim())throw new Error('Pinterest pin text is empty');
  const boardId=r.payload_json?.board_id;
  if(!boardId)throw new Error('Pinterest publishing requires a board ID');
  const imageUrl=r.payload_json?.image_url;
  if(!imageUrl||!/^https:\/\//i.test(imageUrl))throw new Error('Pinterest publishing requires a publicly reachable HTTPS image URL');
  const title=caption.slice(0,100).trim();
  const description=caption.slice(0,500);
  const pin=await pinterestFetch('https://api.pinterest.com/v5/pins',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({board_id:String(boardId),title,description,media_source:{source_type:'image_url',url:imageUrl}})});
  if(!pin.id)throw new Error('Pinterest did not confirm a pin ID');
  return pin.id;
}
