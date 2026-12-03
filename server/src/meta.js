import crypto from 'node:crypto';

const graphVersion = () => {
  const value = String(process.env.META_GRAPH_API_VERSION || '').trim();
  if (!/^v\\d+\\.\\d+$/.test(value)) throw new Error('META_GRAPH_API_VERSION must be set, for example vXX.0');
  return value;
};
const redirectUri = () => {
  const value = String(process.env.META_REDIRECT_URI || '').trim();
  if (!value.startsWith('https://')) throw new Error('META_REDIRECT_URI must be an HTTPS URL');
  return value;
};
const graph = () => 'https://graph.facebook.com/' + graphVersion();
const metaFetch = async (url) => {
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.error) {
    const error = new Error(body.error?.message || 'Meta API request failed');
    error.code = body.error?.code || 'META_API_ERROR';
    throw error;
  }
  return body;
};

export function registerMetaRoutes(app, { query, requireAuth, encryptSecret }) {
  app.post('/api/v1/social/meta/connect', requireAuth, async (req, res, next) => {
    try {
      const { workspaceId } = req.body || {};
      if (!workspaceId) return res.status(400).json({ ok:false, error:{code:'VALIDATION_ERROR',message:'workspaceId is required'} });
      const appId = String(process.env.META_APP_ID || '').trim();
      const appSecret = String(process.env.META_APP_SECRET || '').trim();
      if (!appId || !appSecret) return res.status(503).json({ok:false,error:{code:'META_NOT_CONFIGURED',message:'Meta app credentials are not configured by MAYPILOT administrator'}});
      const uri = redirectUri();
      graphVersion();
      const { rows: member } = await query(
        "SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'",
        [workspaceId, req.user.id]
      );
      if (!member[0]) return res.status(403).json({ok:false,error:{code:'FORBIDDEN',message:'Workspace access denied'}});
      const { rows: controls } = await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform IN ('facebook','instagram')");
      if (!controls.some(x => x.platform === 'facebook' && x.customer_connect_enabled) ||
          !controls.some(x => x.platform === 'instagram' && x.customer_connect_enabled)) {
        return res.status(403).json({ok:false,error:{code:'CONNECT_DISABLED',message:'Facebook and Instagram connections are not yet enabled by MAYPILOT administrator'}});
      }
      const rawState = crypto.randomBytes(32).toString('hex');
      const stateHash = crypto.createHash('sha256').update(rawState).digest('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'facebook',$3,now()+interval '10 minutes')",[req.user.id,workspaceId,stateHash]);
      const params = new URLSearchParams({
        client_id: appId,
        redirect_uri: uri,
        state: rawState,
        response_type: 'code',
        scope: 'pages_show_list,pages_manage_posts,pages_read_engagement,instagram_basic,instagram_content_publish'
      });
      if (process.env.META_LOGIN_CONFIG_ID) params.set('config_id', process.env.META_LOGIN_CONFIG_ID.trim());
      res.json({ok:true,data:{authorizationUrl:'https://www.facebook.com/'+graphVersion()+'/dialog/oauth?'+params.toString()}});
    } catch (e) { next(e); }
  });

  // Meta webhook verification and signed event intake. Subscribe only to the
  // fields enabled for this app in Meta Developer Dashboard.
  app.get('/api/v1/webhooks/meta', (req, res) => {
    const mode = req.query['hub.mode'];
    const challenge = req.query['hub.challenge'];
    const verifyToken = String(process.env.META_WEBHOOK_VERIFY_TOKEN || '');
    if (mode === 'subscribe' && verifyToken && req.query['hub.verify_token'] === verifyToken) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.sendStatus(403);
  });
  app.post('/api/v1/webhooks/meta', async (req, res) => {
    const secret = String(process.env.META_APP_SECRET || '');
    const signature = String(req.get('x-hub-signature-256') || '');
    if (!secret || !signature.startsWith('sha256=')) return res.sendStatus(401);
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.alloc(0)).digest('hex');
    const a = Buffer.from(signature), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);
    try {
      await query("INSERT INTO audit_logs(action,target_type,target_id,metadata) VALUES('meta.webhook.received','meta_app','meta',$1)",
        [JSON.stringify({object:req.body?.object || null,entryCount:Array.isArray(req.body?.entry)?req.body.entry.length:0})]);
      return res.sendStatus(200);
    } catch (e) {
      console.error('Meta webhook intake failed:', e.message);
      return res.sendStatus(500);
    }
  });

  app.get('/api/v1/social/meta/callback', async (req, res, next) => {
    try {
      const { code, state, error: oauthError, error_description: errorDescription } = req.query || {};
      const appOrigin = (process.env.APP_ORIGIN || 'https://app.maypilot.com').split(',')[0].trim();
      if (oauthError) return res.redirect(appOrigin + '/?meta_error=' + encodeURIComponent(String(errorDescription || oauthError)));
      if (!code || !state || typeof state !== 'string') return res.status(400).send('Meta OAuth callback is missing code or state.');
      const stateHash = crypto.createHash('sha256').update(state).digest('hex');
      const { rows } = await query(
        "UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='facebook' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]
      );
      if (!rows[0]) return res.status(400).send('Meta connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');
      const appId = String(process.env.META_APP_ID || '').trim();
      const appSecret = String(process.env.META_APP_SECRET || '').trim();
      const uri = redirectUri();
      const tokenParams = new URLSearchParams({client_id:appId,client_secret:appSecret,redirect_uri:uri,code:String(code)});
      const token = await metaFetch(graph() + '/oauth/access_token?' + tokenParams.toString());
      if (!token.access_token) throw new Error('Meta did not return an access token');
      // Exchange the short-lived user token for Meta's long-lived user token (normally ~60 days).
      // Page access tokens obtained from this long-lived token are returned with their own
      // expiry semantics; do not copy the short-lived user's expires_in onto Page tokens.
      const longParams = new URLSearchParams({
        grant_type: 'fb_exchange_token',
        client_id: appId,
        client_secret: appSecret,
        fb_exchange_token: token.access_token
      });
      const longToken = await metaFetch(graph() + '/oauth/access_token?' + longParams.toString());
      if (!longToken.access_token) throw new Error('Meta did not return a long-lived user access token');
      const pages = await metaFetch(graph() + '/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100&access_token=' + encodeURIComponent(longToken.access_token));
      let savedFacebook = 0, savedInstagram = 0;
      for (const page of pages.data || []) {
        if (!page.id || !page.access_token) continue;
        const fb = await query(
          "INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'facebook',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
          [rows[0].workspace_id,String(page.id),String(page.name || 'Facebook Page')]
        );
        await query("INSERT INTO social_oauth_credentials(social_account_id,access_token_ciphertext,token_expires_at,granted_scopes,provider_app_id,credential_status,last_verified_at) VALUES($1,$2,$3,$4,$5,'active',now()) ON CONFLICT(social_account_id) DO UPDATE SET access_token_ciphertext=EXCLUDED.access_token_ciphertext,token_expires_at=EXCLUDED.token_expires_at,granted_scopes=EXCLUDED.granted_scopes,provider_app_id=EXCLUDED.provider_app_id,credential_status='active',last_verified_at=now(),updated_at=now()",
          [fb.rows[0].id,encryptSecret(page.access_token),null,String(longToken.scope||token.scope||'').split(',').filter(Boolean),appId]);
        savedFacebook++;
        const ig = page.instagram_business_account;
        if (ig?.id) {
          const account = await query(
            "INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'instagram',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
            [rows[0].workspace_id,String(ig.id),String(ig.username || 'Instagram account')]
          );
          await query("INSERT INTO social_oauth_credentials(social_account_id,access_token_ciphertext,token_expires_at,granted_scopes,provider_app_id,credential_status,last_verified_at) VALUES($1,$2,$3,$4,$5,'active',now()) ON CONFLICT(social_account_id) DO UPDATE SET access_token_ciphertext=EXCLUDED.access_token_ciphertext,token_expires_at=EXCLUDED.token_expires_at,granted_scopes=EXCLUDED.granted_scopes,provider_app_id=EXCLUDED.provider_app_id,credential_status='active',last_verified_at=now(),updated_at=now()",
            [account.rows[0].id,encryptSecret(page.access_token),token.expires_in?new Date(Date.now()+Number(token.expires_in)*1000):null,String(token.scope||'').split(',').filter(Boolean),appId]);
          savedInstagram++;
        }
      }
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'meta.oauth.connected','workspace',$2,$3)",
        [rows[0].user_id,rows[0].workspace_id,JSON.stringify({facebookPages:savedFacebook,instagramAccounts:savedInstagram})]);
      res.redirect(appOrigin + '/?meta_connected=1&facebook_pages=' + savedFacebook + '&instagram_accounts=' + savedInstagram);
    } catch (e) { next(e); }
  });
}
