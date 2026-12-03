import crypto from 'node:crypto';

const version = () => {
  const v = String(process.env.META_GRAPH_API_VERSION || '').trim();
  if (!/^v\d+\.\d+$/.test(v)) throw new Error('META_GRAPH_API_VERSION must be a valid version such as vXX.0');
  return v;
};
const redirect = () => {
  const v = String(process.env.META_REDIRECT_URI || '').trim();
  if (!v.startsWith('https://')) throw new Error('META_REDIRECT_URI must be an HTTPS URL');
  return v;
};
const graph = () => 'https://graph.facebook.com/' + version();
const apiError = (res,status,code,message) => res.status(status).json({ok:false,error:{code,message}});
const fetchJson = async url => {
  const response = await fetch(url,{headers:{accept:'application/json'}});
  const body = await response.json().catch(()=>({}));
  if (!response.ok || body.error) {
    const e = new Error(body.error?.message || 'Meta API request failed');
    e.code = body.error?.code || 'META_API_ERROR';
    throw e;
  }
  return body;
};
const encryptedUpsert = async (query,encryptSecret,accountId,token,expiresAt,scopes,appId) => query(
  `INSERT INTO social_oauth_credentials(social_account_id,access_token_ciphertext,token_expires_at,granted_scopes,provider_app_id,credential_status,last_verified_at)
   VALUES($1,$2,$3,$4,$5,'active',now())
   ON CONFLICT(social_account_id) DO UPDATE SET access_token_ciphertext=EXCLUDED.access_token_ciphertext,
   token_expires_at=EXCLUDED.token_expires_at,granted_scopes=EXCLUDED.granted_scopes,provider_app_id=EXCLUDED.provider_app_id,
   credential_status='active',last_verified_at=now(),updated_at=now()`,
  [accountId,encryptSecret(token),expiresAt,scopes,appId]
);

export function registerMetaRoutes(app,{query,requireAuth,encryptSecret}) {
  app.post('/api/v1/social/meta/connect',requireAuth,async(req,res,next)=>{
    try {
      const {workspaceId}=req.body||{};
      if(!workspaceId)return apiError(res,400,'VALIDATION_ERROR','workspaceId is required');
      const appId=String(process.env.META_APP_ID||'').trim(),appSecret=String(process.env.META_APP_SECRET||'').trim();
      if(!appId||!appSecret)return apiError(res,503,'META_NOT_CONFIGURED','Meta app credentials are not configured by MAYPILOT administrator');
      const uri=redirect();version();
      const {rows:member}=await query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'`,[workspaceId,req.user.id]);
      if(!member[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows:controls}=await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform IN ('facebook','instagram')");
      if(!['facebook','instagram'].every(p=>controls.some(x=>x.platform===p&&x.customer_connect_enabled)))
        return apiError(res,403,'CONNECT_DISABLED','Facebook and Instagram connection access is disabled by MAYPILOT administrator');
      const rawState=crypto.randomBytes(32).toString('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'facebook',$3,now()+interval '10 minutes')",
        [req.user.id,workspaceId,crypto.createHash('sha256').update(rawState).digest('hex')]);
      const params=new URLSearchParams({client_id:appId,redirect_uri:uri,state:rawState,response_type:'code',
        scope:'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish'});
      // If a Facebook Login for Business configuration is used, Meta determines scopes from that configuration.
      if(process.env.META_LOGIN_CONFIG_ID)params.set('config_id',String(process.env.META_LOGIN_CONFIG_ID).trim());
      res.json({ok:true,data:{authorizationUrl:'https://www.facebook.com/'+version()+'/dialog/oauth?'+params.toString()}});
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/meta/callback',async(req,res,next)=>{
    try {
      const appOrigin=(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0].trim();
      const {code,state,error:oauthError,error_description:errorDescription}=req.query||{};
      if(oauthError)return res.redirect(appOrigin+'/?meta_error='+encodeURIComponent(String(errorDescription||oauthError)));
      if(!code||!state||typeof state!=='string')return res.status(400).send('Meta OAuth callback is missing code or state.');
      const appId=String(process.env.META_APP_ID||'').trim(),appSecret=String(process.env.META_APP_SECRET||'').trim();
      if(!appId||!appSecret)throw new Error('Meta app credentials are not configured');
      const uri=redirect(),v=version(),stateHash=crypto.createHash('sha256').update(state).digest('hex');
      const {rows:states}=await query("UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='facebook' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]);
      if(!states[0])return res.status(400).send('Meta connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');

      // Exchange the short-lived OAuth code for a short-lived user token, then exchange
      // that token for a long-lived user token before discovering Page access tokens.
      const shortParams=new URLSearchParams({client_id:appId,client_secret:appSecret,redirect_uri:uri,code:String(code)});
      const shortToken=await fetchJson(graph()+'/oauth/access_token?'+shortParams.toString());
      if(!shortToken.access_token)throw new Error('Meta did not return an OAuth access token');
      const longParams=new URLSearchParams({grant_type:'fb_exchange_token',client_id:appId,client_secret:appSecret,fb_exchange_token:shortToken.access_token});
      const longToken=await fetchJson(graph()+'/oauth/access_token?'+longParams.toString());
      if(!longToken.access_token)throw new Error('Meta did not return a long-lived user access token');
      const expiresAt=longToken.expires_in?new Date(Date.now()+Number(longToken.expires_in)*1000):null;
      const scopeResult=await fetchJson(graph()+'/me/permissions?access_token='+encodeURIComponent(longToken.access_token));
      const scopes=(scopeResult.data||[]).filter(x=>x.status==='granted').map(x=>x.permission);
      const pages=await fetchJson(graph()+'/me/accounts?fields=id,name,access_token,tasks,instagram_business_account{id,username}&limit=100&access_token='+encodeURIComponent(longToken.access_token));
      let savedFacebook=0,savedInstagram=0;
      for(const page of pages.data||[]){
        if(!page.id||!page.access_token)continue;
        const fb=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'facebook',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
          [states[0].workspace_id,String(page.id),String(page.name||'Facebook Page')]);
        await encryptedUpsert(query,encryptSecret,fb.rows[0].id,page.access_token,null,scopes,appId);
        savedFacebook++;
        const ig=page.instagram_business_account;
        if(ig?.id){
          const account=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'instagram',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
            [states[0].workspace_id,String(ig.id),String(ig.username||'Instagram professional account')]);
          // Instagram publishing uses the Page access token returned for the linked Page.
          await encryptedUpsert(query,encryptSecret,account.rows[0].id,page.access_token,null,scopes,appId);
          savedInstagram++;
        }
      }
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'meta.oauth.connected','workspace',$2,$3)",
        [states[0].user_id,states[0].workspace_id,JSON.stringify({facebookPages:savedFacebook,instagramAccounts:savedInstagram,longLivedUserTokenExpiresAt:expiresAt,grantedScopes:scopes})]);
      res.redirect(appOrigin+'/?meta_connected=1&facebook_pages='+savedFacebook+'&instagram_accounts='+savedInstagram);
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/meta/accounts/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query("SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.status='active'",[req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows}=await query("SELECT sa.id,sa.platform,sa.external_account_id,sa.display_name,sa.status,c.credential_status,c.token_expires_at,c.granted_scopes FROM social_accounts sa LEFT JOIN social_oauth_credentials c ON c.social_account_id=sa.id WHERE sa.workspace_id=$1 AND sa.platform IN ('facebook','instagram') ORDER BY sa.platform,sa.display_name",[req.params.workspaceId]);
      res.json({ok:true,data:{accounts:rows}});
    }catch(e){next(e);}
  });

  app.get('/api/v1/webhooks/meta', (req,res)=>{
    const mode=req.query['hub.mode'],token=req.query['hub.verify_token'],challenge=req.query['hub.challenge'];
    const supplied=Buffer.from(String(token||'')),expectedToken=Buffer.from(String(process.env.META_WEBHOOK_VERIFY_TOKEN||''));
    if(mode==='subscribe'&&supplied.length>0&&expectedToken.length>0&&supplied.length===expectedToken.length&&crypto.timingSafeEqual(supplied,expectedToken))
      return res.status(200).send(String(challenge||''));
    return res.sendStatus(403);
  });
  app.post('/api/v1/webhooks/meta',async(req,res)=>{
    try{
      const signature=req.get('x-hub-signature-256')||'',secret=String(process.env.META_APP_SECRET||'');
      if(!secret||!signature.startsWith('sha256='))return res.sendStatus(401);
      const expected='sha256='+crypto.createHmac('sha256',secret).update(req.rawBody||Buffer.alloc(0)).digest('hex');
      const a=Buffer.from(signature),b=Buffer.from(expected);
      if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.sendStatus(401);
      await query("INSERT INTO meta_webhook_events(object_type,payload) VALUES($1,$2)",[String(req.body?.object||'unknown'),JSON.stringify(req.body||{})]);
      return res.sendStatus(200);
    }catch(e){console.error('Meta webhook intake failed:',e.message);return res.sendStatus(500);}
  });
}
