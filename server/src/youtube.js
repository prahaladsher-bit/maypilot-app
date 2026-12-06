import crypto from 'node:crypto';
import { googleExchangeCode, googleGet, googleError, runWithGoogleRefresh } from './google.js';

// YouTube connector — mirrors the LinkedIn connector (server/src/linkedin.js).
// OAuth 2.0 (Google) + YouTube Data API v3 resumable video upload.
// Confirmed against Google's docs and guides citing them (Dec 2026):
// - Authorize: GET https://accounts.google.com/o/oauth2/v2/auth
//   (response_type=code, access_type=offline, prompt=consent for a refresh token)
// - Token: POST https://oauth2.googleapis.com/token (form-encoded)
// - Channel: GET https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true
// - Upload: POST https://www.googleapis.com/upload/youtube/v3/videos
//   ?uploadType=resumable&part=snippet,status (metadata + X-Upload-Content-Length
//   / X-Upload-Content-Type) -> session URI in the Location header,
//   then PUT the video bytes to that URI -> 200/201 with the video id.
// - Scopes: youtube.upload (upload) + youtube.readonly (channel discovery).
// - Title <= 100 chars; description <= 5,000 bytes; snippet.categoryId required
//   (MVP uses '22' = People & Blogs). privacyStatus defaults to 'unlisted'
//   (env YOUTUBE_PRIVACY_STATUS) so the acceptance test does not go public.
// - Quota: FREE, no paid tier. videos.insert has its own bucket since Jun 2026
//   (100 uploads/day by default) — re-confirm in Cloud Console at setup.
// - Access tokens last 1 hour; the worker refreshes via the stored refresh
//   token (see google.js). If the OAuth consent screen is in Testing, refresh
//   tokens expire after 7 days — publish the consent screen before real use.
// - RE-CONFIRM at the first live test: status.selfDeclaredMadeForKids and
//   status.hasPaidProductPlacement are sent as false (COPPA / paid-placement
//   declarations); drop them if the API rejects the call.

const redirect = () => {
  const v = String(process.env.YOUTUBE_REDIRECT_URI || 'https://api.maypilot.com/api/v1/social/youtube/callback').trim();
  if (!v.startsWith('https://')) throw new Error('YOUTUBE_REDIRECT_URI must be an HTTPS URL');
  return v;
};
const privacyStatus = () => {
  const v = String(process.env.YOUTUBE_PRIVACY_STATUS || 'unlisted').trim().toLowerCase();
  return ['public', 'unlisted', 'private'].includes(v) ? v : 'unlisted';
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

export function registerYouTubeRoutes(app,{query,requireAuth,encryptSecret}) {
  app.post('/api/v1/social/youtube/connect',requireAuth,async(req,res,next)=>{
    try {
      const {workspaceId}=req.body||{};
      if(!workspaceId)return apiError(res,400,'VALIDATION_ERROR','workspaceId is required');
      const clientId=String(process.env.YOUTUBE_CLIENT_ID||'').trim(),clientSecret=String(process.env.YOUTUBE_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)return apiError(res,503,'YOUTUBE_NOT_CONFIGURED','YouTube app credentials are not configured by MAYPILOT administrator');
      const uri=redirect();
      const {rows:member}=await query(`SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
       JOIN organizations o ON o.id=w.organization_id AND o.status='active'
       WHERE w.id=$1 AND m.user_id=$2 AND m.status='active' AND w.status='active'`,[workspaceId,req.user.id]);
      if(!member[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows:controls}=await query("SELECT platform,customer_connect_enabled FROM platform_controls WHERE platform='youtube'");
      if(!controls.some(x=>x.platform==='youtube'&&x.customer_connect_enabled))
        return apiError(res,403,'CONNECT_DISABLED','YouTube connection access is disabled by MAYPILOT administrator');
      const rawState=crypto.randomBytes(32).toString('hex');
      await query("INSERT INTO platform_oauth_states(user_id,workspace_id,platform,state_hash,expires_at) VALUES($1,$2,'youtube',$3,now()+interval '10 minutes')",
        [req.user.id,workspaceId,crypto.createHash('sha256').update(rawState).digest('hex')]);
      const params=new URLSearchParams({client_id:clientId,redirect_uri:uri,response_type:'code',state:rawState,
        scope:'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
        access_type:'offline',prompt:'consent'});
      res.json({ok:true,data:{authorizationUrl:'https://accounts.google.com/o/oauth2/v2/auth?'+params.toString()}});
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/youtube/callback',async(req,res,next)=>{
    try {
      const appOrigin=(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0].trim();
      const {code,state,error:oauthError,error_description:errorDescription}=req.query||{};
      if(oauthError)return res.redirect(appOrigin+'/?youtube_error='+encodeURIComponent(String(errorDescription||oauthError)));
      if(!code||!state||typeof state!=='string')return res.status(400).send('YouTube OAuth callback is missing code or state.');
      const clientId=String(process.env.YOUTUBE_CLIENT_ID||'').trim(),clientSecret=String(process.env.YOUTUBE_CLIENT_SECRET||'').trim();
      if(!clientId||!clientSecret)throw new Error('YouTube app credentials are not configured');
      const uri=redirect(),stateHash=crypto.createHash('sha256').update(state).digest('hex');
      const {rows:states}=await query("UPDATE platform_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND platform='youtube' AND consumed_at IS NULL AND expires_at>now() RETURNING user_id,workspace_id",
        [stateHash]);
      if(!states[0])return res.status(400).send('YouTube connection state is invalid, expired, or already used. Return to MAYPILOT and try again.');
      const tokenBody=await googleExchangeCode({clientId,clientSecret,code:String(code),redirectUri:uri});
      if(!tokenBody.access_token)throw new Error('Google did not return an OAuth access token');
      const expiresAt=tokenBody.expires_in?new Date(Date.now()+Number(tokenBody.expires_in)*1000):null;
      const scopes=String(tokenBody.scope||'').split(/\s+/).filter(Boolean);
      const channels=await googleGet('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',tokenBody.access_token);
      const channel=(channels.items||[])[0];
      if(!channel?.id)throw new Error('YouTube did not return a channel for this account');
      const account=await query("INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name,status) VALUES($1,'youtube',$2,$3,'active') ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status='active' RETURNING id",
        [states[0].workspace_id,String(channel.id),String(channel.snippet?.title||'YouTube channel')]);
      await encryptedUpsert(query,encryptSecret,account.rows[0].id,tokenBody.access_token,tokenBody.refresh_token||null,expiresAt,scopes,clientId);
      await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'youtube.oauth.connected','workspace',$2,$3)",
        [states[0].user_id,states[0].workspace_id,JSON.stringify({channelTitle:channel.snippet?.title||null,grantedScopes:scopes,accessTokenExpiresAt:expiresAt,refreshTokenReturned:!!tokenBody.refresh_token})]);
      res.redirect(appOrigin+'/?youtube_connected=1');
    } catch(e){next(e);}
  });

  app.get('/api/v1/social/youtube/accounts/:workspaceId',requireAuth,async(req,res,next)=>{
    try{
      const {rows:access}=await query("SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.status='active'",[req.params.workspaceId,req.user.id]);
      if(!access[0])return apiError(res,403,'FORBIDDEN','Workspace access denied');
      const {rows}=await query("SELECT sa.id,sa.platform,sa.external_account_id,sa.display_name,sa.status,c.credential_status,c.token_expires_at,c.granted_scopes FROM social_accounts sa LEFT JOIN social_oauth_credentials c ON c.social_account_id=sa.id WHERE sa.workspace_id=$1 AND sa.platform='youtube' ORDER BY sa.display_name",[req.params.workspaceId]);
      res.json({ok:true,data:{accounts:rows}});
    }catch(e){next(e);}
  });
}

export async function publishYouTube(r, token, helpers) {
  const clientId=String(process.env.YOUTUBE_CLIENT_ID||'').trim();
  const clientSecret=String(process.env.YOUTUBE_CLIENT_SECRET||'').trim();
  return runWithGoogleRefresh({r,token,helpers,clientId,clientSecret,fn:async(accessToken)=>{
    const caption=String(r.caption||'');
    if(!caption.trim())throw new Error('YouTube video title/description is empty');
    const videoUrl=r.payload_json?.video_url;
    if(!videoUrl||!/^https:\/\//i.test(videoUrl))throw new Error('YouTube publishing requires a publicly reachable HTTPS video URL');
    const title=caption.slice(0,100).trim();
    if(!title)throw new Error('YouTube video title is empty');
    const encoder=new TextEncoder();
    let description=caption;
    while(encoder.encode(description).length>5000)description=description.slice(0,-1);
    // Fetch the video and stream it straight into the resumable upload: the
    // file is never buffered in memory (Render free has 512 MB RAM).
    const source=await fetch(videoUrl,{headers:{accept:'video/*'}});
    if(!source.ok||!source.body)throw new Error('YouTube could not fetch the video file from its public URL');
    const contentLength=source.headers.get('content-length');
    const contentType=source.headers.get('content-type')||'video/mp4';
    if(!contentLength){try{await source.body.cancel();}catch(e){}throw new Error('YouTube upload needs the video URL to report a content length');}
    const init=await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',{
      method:'POST',
      headers:{authorization:'Bearer '+accessToken,'content-type':'application/json','x-upload-content-length':contentLength,'x-upload-content-type':contentType},
      body:JSON.stringify({snippet:{title,description,categoryId:'22'},status:{privacyStatus:privacyStatus(),selfDeclaredMadeForKids:false,hasPaidProductPlacement:false}})});
    const sessionUri=init.ok?init.headers.get('location'):null;
    if(!sessionUri){
      const body=await init.json().catch(()=>({}));
      try{await source.body.cancel();}catch(e){}
      throw googleError(body,init.status);
    }
    const upload=await fetch(sessionUri,{method:'PUT',headers:{'content-type':contentType,'content-length':contentLength},body:source.body,duplex:'half'});
    const result=await upload.json().catch(()=>({}));
    if(!upload.ok)throw googleError(result,upload.status);
    if(!result.id)throw new Error('YouTube did not confirm a video ID');
    return result.id;
  }});
}
