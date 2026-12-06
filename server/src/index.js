import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import session from 'express-session';
import RedisStore from 'connect-redis';
import { createClient } from 'redis';
import crypto from 'node:crypto';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcrypt';
import { query } from './db.js';
import { requireAuth, requireSuperAdmin, workspaceAccess, verifyPassword } from './auth.js';
import { encryptSecret, decryptSecret } from './security.js';
import { verifyTelegram } from './telegram.js';
import { generateTelegramCaption } from './ai.js';
import { publishQueue, publishJobOptions } from './queue.js';
import { registerMetaRoutes } from './meta.js';
import { registerLinkedInRoutes } from './linkedin.js';
import { registerYouTubeRoutes } from './youtube.js';
import { registerThreadsRoutes } from './threads.js';
import { registerPinterestRoutes } from './pinterest.js';
import { registerGBPRoutes } from './gbp.js';

if(!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
const redisClient=createClient({url:process.env.REDIS_URL || 'redis://127.0.0.1:6379'});
redisClient.on('error',err=>console.error('Redis session store error:',err.message));
// node-redis reconnects automatically (default socket strategy): a brief
// Redis outage at boot delays listen until Redis is back, and a mid-run drop
// is recovered without crashing the process. The BullMQ worker runs as a
// separate process under scripts/start.js, so it can never take the API down.
await redisClient.connect();
const app=express();
// Behind Render's proxy: needed so secure cookies and req.ip work correctly.
app.set('trust proxy',1);
// The client is a separate Render static site (cross-origin). Allow it, with
// credentials, so the session cookie is sent. APP_ORIGIN is a comma-separated
// list, e.g. https://maypilot-app.onrender.com (later: https://app.maypilot.com).
const allowedOrigins=(process.env.APP_ORIGIN||'').split(',').map(s=>s.trim()).filter(Boolean);
if(allowedOrigins.length) app.use(cors({origin:allowedOrigins,credentials:true}));
app.use(helmet());
app.use(express.json({limit:'1mb',verify:(req,res,buf)=>{req.rawBody=Buffer.from(buf);}}));
app.use(session({name:'maypilot.sid',store:new RedisStore({client:redisClient,prefix:'maypilot:sess:'}),secret:process.env.SESSION_SECRET,resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:process.env.NODE_ENV==='production'?'none':'lax',secure:process.env.NODE_ENV==='production',maxAge:8*60*60*1000}}));
app.get('/api/v1/auth/csrf',(req,res)=>{req.session.csrfToken ||= crypto.randomBytes(32).toString('hex');ok(res,{csrfToken:req.session.csrfToken});});
app.use((req,res,next)=>{
 const safe=['GET','HEAD','OPTIONS'].includes(req.method);
 const exempt=req.path==='/api/v1/auth/login'||req.path==='/api/v1/auth/csrf'||req.path==='/api/v1/webhooks/meta';
 if(safe||exempt)return next();
 if(!req.session?.csrfToken || req.get('x-csrf-token')!==req.session.csrfToken)return res.status(403).json({ok:false,error:{code:'CSRF_INVALID',message:'Refresh the page and retry'}});
 next();
});
registerMetaRoutes(app,{query,requireAuth,encryptSecret});
registerLinkedInRoutes(app,{query,requireAuth,encryptSecret});
registerYouTubeRoutes(app,{query,requireAuth,encryptSecret});
registerThreadsRoutes(app,{query,requireAuth,encryptSecret});
registerPinterestRoutes(app,{query,requireAuth,encryptSecret});
registerGBPRoutes(app,{query,requireAuth,encryptSecret});
const loginLimiter=rateLimit({windowMs:60000,max:5,standardHeaders:true,legacyHeaders:false});
const ok=(res,data,status=200)=>res.status(status).json({ok:true,data});
const fail=(res,status,code,message)=>res.status(status).json({ok:false,error:{code,message}});

app.post('/api/v1/auth/login',loginLimiter,async(req,res,next)=>{
 try { const {email,password}=req.body||{}; if(!email||!password)return fail(res,400,'VALIDATION_ERROR','Email and password are required');
  const user=await verifyPassword(email,password); if(!user)return fail(res,401,'UNAUTHORIZED','Invalid credentials');
  req.session.regenerate(err=>{if(err)return next(err);req.session.userId=user.id;req.session.save(saveErr=>{if(saveErr)return next(saveErr);ok(res,{userId:user.id});});});
 }catch(e){next(e);}
});
app.post('/api/v1/auth/logout',(req,res)=>req.session.destroy(()=>ok(res,{loggedOut:true})));
app.get('/api/v1/auth/me',requireAuth,async(req,res,next)=>{
 try {const {rows}=await query(`SELECT w.id,w.name,w.timezone,w.paused,wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id=w.id JOIN organizations o ON o.id=w.organization_id WHERE wm.user_id=$1 AND wm.status='active' AND o.status='active'`,[req.user.id]);ok(res,{user:req.user,workspaces:rows});}catch(e){next(e);}
});
// MAYPILOT central administration. These routes are isolated from customer workspace roles.
app.get('/api/v1/admin/overview',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{
  const [customers,active,workspaces,queued,failed,usage,settings]=await Promise.all([
   query("SELECT COUNT(*)::int n FROM organizations"),
   query("SELECT COUNT(*)::int n FROM organizations WHERE status='active'"),
   query("SELECT COUNT(*)::int n FROM workspaces"),
   query("SELECT COUNT(*)::int n FROM publishing_jobs WHERE status IN ('scheduled','queued','publishing')"),
   query("SELECT COUNT(*)::int n FROM publishing_jobs WHERE status IN ('failed','needs_reauth','ambiguous')"),
   query("SELECT COUNT(*)::int calls,COALESCE(SUM(cost_inr),0)::numeric(12,4) cost_inr FROM usage_events"),
   query("SELECT setting_key,setting_value FROM platform_settings")
  ]);
  ok(res,{customers:customers.rows[0].n,activeCustomers:active.rows[0].n,workspaces:workspaces.rows[0].n,activePublishingJobs:queued.rows[0].n,attentionJobs:failed.rows[0].n,aiUsage:usage.rows[0],settings:Object.fromEntries(settings.rows.map(x=>[x.setting_key,x.setting_value]))});
 }catch(e){next(e);}
});
app.get('/api/v1/admin/customers',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT o.id,o.name,o.status,u.id owner_id,u.email owner_email,u.full_name owner_name,
  COUNT(DISTINCT w.id)::int workspace_count,
  COALESCE(jsonb_object_agg(e.product,jsonb_build_object('enabled',e.enabled,'plan',e.plan_code,'limits',e.limits_json)) FILTER(WHERE e.product IS NOT NULL),'{}'::jsonb) entitlements
  FROM organizations o JOIN users u ON u.id=o.owner_user_id LEFT JOIN workspaces w ON w.organization_id=o.id
  LEFT JOIN organization_entitlements e ON e.organization_id=o.id GROUP BY o.id,u.id ORDER BY o.name ASC LIMIT 250`);ok(res,{customers:rows});}catch(e){next(e);}
});
app.post('/api/v1/admin/customers',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{
  const {name,email,password,fullName}=req.body||{};
  if(!String(name||'').trim()||!String(email||'').trim()||String(password||'').length<12)return fail(res,400,'VALIDATION_ERROR','Company, email and a temporary password of at least 12 characters are required');
  const {pool}=await import('./db.js');const client=await pool.connect();
  try{await client.query('BEGIN');
   const hash=await bcrypt.hash(password,12);
   const u=await client.query("INSERT INTO users(email,password_hash,full_name,platform_role) VALUES(lower($1),$2,$3,'customer') RETURNING id,email,full_name",[email,hash,fullName||name]);
   const o=await client.query("INSERT INTO organizations(name,owner_user_id) VALUES($1,$2) RETURNING id,name,status",[name,u.rows[0].id]);
   const w=await client.query("INSERT INTO workspaces(organization_id,name) VALUES($1,$2) RETURNING id,name",[o.rows[0].id,name]);
   await client.query("INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'owner')",[w.rows[0].id,u.rows[0].id]);
   await client.query('INSERT INTO brands(workspace_id,name) VALUES($1,$2)',[w.rows[0].id,name]);
   await client.query("INSERT INTO organization_entitlements(organization_id,product,enabled,plan_code,updated_by) VALUES($1,'socialpilot_ai',true,'starter',$2),($1,'helpdesk',false,NULL,$2)",[o.rows[0].id,req.user.id]);
   await client.query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'customer.created','organization',$2,$3)",[req.user.id,o.rows[0].id,JSON.stringify({email:u.rows[0].email})]);
   await client.query('COMMIT');ok(res,{customer:o.rows[0],owner:u.rows[0],workspace:w.rows[0]},201);
  }catch(e){await client.query('ROLLBACK');if(e.code==='23505')return fail(res,409,'VALIDATION_ERROR','This email already exists');throw e;}finally{client.release();}
 }catch(e){next(e);}
});
app.patch('/api/v1/admin/customers/:id/status',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const status=req.body?.status;if(!['active','suspended'].includes(status))return fail(res,400,'VALIDATION_ERROR','Status must be active or suspended');
  const {rows}=await query('UPDATE organizations SET status=$2,suspended_at=CASE WHEN $2=\'suspended\' THEN now() ELSE NULL END WHERE id=$1 RETURNING id,name,status',[req.params.id,status]);
  if(!rows[0])return fail(res,404,'NOT_FOUND','Customer not found');
  await query('INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,$2,\'organization\',$3,$4)',[req.user.id,'customer.'+status,req.params.id,JSON.stringify({status})]);ok(res,{customer:rows[0]});
 }catch(e){next(e);}
});
app.put('/api/v1/admin/customers/:id/entitlements/:product',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const product=req.params.product;if(!['socialpilot_ai','helpdesk'].includes(product))return fail(res,400,'VALIDATION_ERROR','Unknown product');const {enabled,planCode,limits}=req.body||{};if(typeof enabled!=='boolean')return fail(res,400,'VALIDATION_ERROR','enabled boolean required');
  const {rows}=await query(`INSERT INTO organization_entitlements(organization_id,product,enabled,plan_code,limits_json,updated_by) VALUES($1,$2,$3,$4,$5,$6)
   ON CONFLICT(organization_id,product) DO UPDATE SET enabled=EXCLUDED.enabled,plan_code=EXCLUDED.plan_code,limits_json=EXCLUDED.limits_json,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`,[req.params.id,product,enabled,planCode||null,JSON.stringify(limits||{}),req.user.id]);
  await query('INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,\'entitlement.updated\',\'organization\',$2,$3)',[req.user.id,req.params.id,JSON.stringify({product,enabled,planCode:planCode||null})]);ok(res,{entitlement:rows[0]});
 }catch(e){next(e);}
});
app.get('/api/v1/admin/platform-controls',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT r.platform,r.display_name,r.integration_status,r.status_label,r.detail,r.publishing_enabled,c.customer_connect_enabled,c.publishing_enabled AS admin_publishing_enabled,c.admin_note FROM platform_registry r LEFT JOIN platform_controls c USING(platform) ORDER BY r.display_name`);ok(res,{platforms:rows});}catch(e){next(e);}
});
app.put('/api/v1/admin/platform-controls/:platform',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const {customerConnectEnabled=false,publishingEnabled=false,adminNote=null}=req.body||{};
  const {rows}=await query('SELECT integration_status FROM platform_registry WHERE platform=$1',[req.params.platform]);if(!rows[0])return fail(res,404,'NOT_FOUND','Platform not found');
  const platform=req.params.platform;
  if(publishingEnabled && !['telegram','facebook','instagram','linkedin','youtube','threads','pinterest','google_business_profile'].includes(platform))return fail(res,409,'VALIDATION_ERROR','This platform connector is not implemented in the current release');
  if(publishingEnabled && rows[0].integration_status!=='connector_verified')return fail(res,409,'VALIDATION_ERROR','Publishing cannot be enabled until the connector is verified');
  const result=await query(`INSERT INTO platform_controls(platform,customer_connect_enabled,publishing_enabled,admin_note,updated_by) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(platform) DO UPDATE SET customer_connect_enabled=EXCLUDED.customer_connect_enabled,publishing_enabled=EXCLUDED.publishing_enabled,admin_note=EXCLUDED.admin_note,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`,[req.params.platform,!!customerConnectEnabled,!!publishingEnabled,adminNote,req.user.id]);
  await query('INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,\'platform.control.updated\',\'platform\',$2,$3)',[req.user.id,req.params.platform,JSON.stringify({customerConnectEnabled:!!customerConnectEnabled,publishingEnabled:!!publishingEnabled})]);ok(res,{control:result.rows[0]});
 }catch(e){next(e);}
});
app.post('/api/v1/admin/platforms/:platform/verify',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{
  const {socialAccountId,acceptanceNote}=req.body||{};
  const platform=req.params.platform;
  if(!['telegram','facebook','instagram','linkedin','youtube','threads','pinterest','google_business_profile'].includes(platform))return fail(res,409,'VALIDATION_ERROR','This platform cannot be verified in the current release');
  if(!socialAccountId)return fail(res,400,'VALIDATION_ERROR','socialAccountId is required');
  if(platform==='telegram'){
   const {rows:proof}=await query(`SELECT id,metadata FROM audit_logs WHERE action='telegram.acceptance_test' AND target_type='social_account' AND target_id=$1 AND created_at>now()-interval '24 hours' AND metadata->>'passed'='5' AND metadata->>'total'='5' ORDER BY created_at DESC LIMIT 1`,[socialAccountId]);
   if(!proof[0])return fail(res,409,'ACCEPTANCE_TEST_REQUIRED','No genuine 5/5 Telegram test was found in the last 24 hours');
   const {rows}=await query("UPDATE platform_registry SET integration_status='connector_verified',status_label='Connector verified · acceptance 5/5',publishing_enabled=false,detail='Verified from a real five-step Telegram Bot API test; publishing remains disabled until explicitly enabled.',updated_at=now() WHERE platform='telegram' RETURNING platform,integration_status,status_label,detail");
   await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'platform.connector.verified','platform','telegram',$2)",[req.user.id,JSON.stringify({socialAccountId,proofAuditId:proof[0].id})]);
   return ok(res,{platform:rows[0],publishingStillDisabled:true});
  }
  const {rows:account}=await query(`SELECT sa.id,sa.platform,sa.status,c.credential_status
   FROM social_accounts sa JOIN social_oauth_credentials c ON c.social_account_id=sa.id
   WHERE sa.id=$1 AND sa.platform=$2 AND sa.status='active' AND c.credential_status='active'`,[socialAccountId,platform]);
  if(!account[0])return fail(res,409,'ACCOUNT_NOT_READY','An active connected account with valid stored credentials is required');
  const {rows}=await query(`UPDATE platform_registry SET integration_status='connector_verified',
   status_label='Connector verified · admin acceptance recorded',
   detail=$2,publishing_enabled=false,updated_at=now()
   WHERE platform=$1 RETURNING platform,integration_status,status_label,detail`,
   [platform,String(acceptanceNote||'Admin confirmed real-account OAuth and publish/delete acceptance test.').slice(0,500)]);
  await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'platform.connector.verified','platform',$2,$3)",
   [req.user.id,platform,JSON.stringify({socialAccountId,acceptanceNote:acceptanceNote||null,verificationMethod:'admin_confirmed'})]);
  ok(res,{platform:rows[0],publishingStillDisabled:true});
 }catch(e){next(e);}
});
app.put('/api/v1/admin/settings/global-publishing',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const paused=req.body?.paused;if(typeof paused!=='boolean')return fail(res,400,'VALIDATION_ERROR','paused boolean required');
  await query(`INSERT INTO platform_settings(setting_key,setting_value,updated_by) VALUES('global_publishing_paused',$1::jsonb,$2) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value,updated_by=EXCLUDED.updated_by,updated_at=now()`,[JSON.stringify(paused),req.user.id]);
  await query('INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,$2,\'platform\',\'global\',$3)',[req.user.id,paused?'publishing.global_paused':'publishing.global_resumed',JSON.stringify({paused})]);
  let requeued=0;if(!paused){const {rows:held}=await query("UPDATE publishing_jobs j SET status='scheduled' FROM calendar_entries c JOIN platform_controls pc ON pc.publishing_enabled=true WHERE j.calendar_entry_id=c.id AND j.status='paused' AND pc.platform=j.platform RETURNING j.id,c.scheduled_at");for(const item of held){const existing=await publishQueue.getJob(item.id);if(existing){const state=await existing.getState();if(state==='active'||['waiting','delayed','paused','waiting-children'].includes(state))continue;await existing.remove();}await publishQueue.add('publish',{jobId:item.id},{...publishJobOptions,delay:Math.max(0,new Date(item.scheduled_at).getTime()-Date.now()),jobId:item.id});requeued++;}}ok(res,{paused,requeued});
 }catch(e){next(e);}
});
app.get('/api/v1/admin/audit',requireAuth,requireSuperAdmin,async(req,res,next)=>{
 try{const {rows}=await query('SELECT a.id,a.action,a.target_type,a.target_id,a.metadata,a.created_at,u.email actor_email FROM audit_logs a LEFT JOIN users u ON u.id=a.actor ORDER BY a.created_at DESC LIMIT 100');ok(res,{events:rows});}catch(e){next(e);}
});

app.get('/api/v1/platforms',requireAuth,async(req,res,next)=>{
 try{
  const {rows}=await query(`SELECT r.platform,r.display_name,r.integration_status AS status,r.status_label,r.detail,COALESCE(c.customer_connect_enabled,false) AS customer_connect_enabled,COALESCE(c.publishing_enabled,false) AS publishing_enabled
   FROM platform_registry r LEFT JOIN platform_controls c USING(platform) ORDER BY CASE r.platform WHEN 'telegram' THEN 0 WHEN 'instagram' THEN 1 WHEN 'facebook' THEN 2 WHEN 'youtube' THEN 3 WHEN 'linkedin' THEN 4 WHEN 'x' THEN 5 WHEN 'threads' THEN 6 WHEN 'pinterest' THEN 7 WHEN 'google_business_profile' THEN 8 ELSE 9 END,r.display_name`);
  ok(res,{platforms:rows});
 }catch(e){next(e);}
});
app.get('/api/v1/workspaces/:id/brand',requireAuth,workspaceAccess,async(req,res,next)=>{
 try{const {rows}=await query('SELECT * FROM brands WHERE workspace_id=$1',[req.workspace.id]);ok(res,{brand:rows[0]||null});}catch(e){next(e);}
});
app.get('/api/v1/social/telegram/:workspaceId',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT sa.id,sa.display_name,sa.external_account_id,sa.status FROM social_accounts sa JOIN workspaces w ON w.id=sa.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true WHERE sa.workspace_id=$1 AND sa.platform='telegram' AND sa.workspace_id IN (SELECT workspace_id FROM workspace_members WHERE user_id=$2 AND status='active')`,[req.params.workspaceId,req.user.id]);ok(res,{account:rows[0]||null});}catch(e){next(e);}
});
app.get('/api/v1/content',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT i.id item_id,i.brief,i.status item_status,i.created_at,v.id variant_id,v.caption,ver.version_no,ver.caption version_caption,a.status approval_status
 FROM content_items i JOIN workspace_members m ON m.workspace_id=i.workspace_id AND m.user_id=$1 AND m.status='active'
 JOIN organizations o ON o.id=(SELECT organization_id FROM workspaces WHERE id=i.workspace_id) AND o.status='active'
 JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true
 JOIN content_variants v ON v.content_item_id=i.id
 JOIN LATERAL (SELECT version_no,caption FROM content_versions WHERE content_variant_id=v.id ORDER BY version_no DESC LIMIT 1) ver ON true
 LEFT JOIN approvals a ON a.content_variant_id=v.id AND a.version_no=ver.version_no
 WHERE i.workspace_id=$2 ORDER BY i.created_at DESC LIMIT 50`,[req.user.id,req.query.workspaceId]);ok(res,{items:rows});}catch(e){next(e);}
});
app.get('/api/v1/calendar',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT c.*,v.caption,j.status job_status FROM calendar_entries c JOIN workspace_members m ON m.workspace_id=c.workspace_id AND m.user_id=$1 AND m.status='active' JOIN workspaces w ON w.id=c.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true JOIN content_variants v ON v.id=c.content_variant_id LEFT JOIN publishing_jobs j ON j.calendar_entry_id=c.id WHERE c.workspace_id=$2 ORDER BY c.scheduled_at`,[req.user.id,req.query.workspaceId]);ok(res,{entries:rows});}catch(e){next(e);}
});
app.post('/api/v1/workspaces',requireAuth,async(req,res,next)=>{
 try {
  const name=String(req.body?.name||'').trim(); if(!name)return fail(res,400,'VALIDATION_ERROR','Workspace name required');
  const existing=await query('SELECT 1 FROM workspace_members WHERE user_id=$1 AND status=\'active\' LIMIT 1',[req.user.id]);if(existing.rows[0])return fail(res,409,'WORKSPACE_EXISTS','MVP allows one workspace per account');
  const {pool}=await import('./db.js');
  const client=await pool.connect(); try{
   await client.query('BEGIN');
   const u=await client.query('INSERT INTO organizations(name,owner_user_id) VALUES($1,$2) RETURNING id',[name,req.user.id]);
   const w=await client.query('INSERT INTO workspaces(organization_id,name) VALUES($1,$2) RETURNING *',[u.rows[0].id,name]);
   await client.query('INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,\'owner\')',[w.rows[0].id,req.user.id]);
   await client.query('INSERT INTO brands(workspace_id,name) VALUES($1,$2)',[w.rows[0].id,name]);
   await client.query("INSERT INTO organization_entitlements(organization_id,product,enabled,plan_code) VALUES($1,'socialpilot_ai',true,'starter'),($1,'helpdesk',false,NULL) ON CONFLICT(organization_id,product) DO NOTHING",[u.rows[0].id]);
   await client.query('COMMIT');ok(res,{workspace:w.rows[0]},201);
  }catch(e){await client.query('ROLLBACK');throw e;} finally {client.release();}
 }catch(e){next(e);}
});
app.put('/api/v1/workspaces/:id/brand',requireAuth,workspaceAccess,async(req,res,next)=>{
 try{const b=req.body||{};const {rows}=await query(`INSERT INTO brands(workspace_id,name,website,services,voice,audience,language)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id) DO UPDATE SET name=EXCLUDED.name,website=EXCLUDED.website,services=EXCLUDED.services,voice=EXCLUDED.voice,audience=EXCLUDED.audience,language=EXCLUDED.language,updated_at=now() RETURNING *`,
 [req.workspace.id,b.name||'',b.website||null,b.services||'',b.voice||'Professional and helpful',b.audience||'',b.language||'Hinglish']);ok(res,{brand:rows[0]});}catch(e){next(e);}
});
app.post('/api/v1/workspaces/:id/pause',requireAuth,workspaceAccess,async(req,res,next)=>{
 try{
  await query('UPDATE workspaces SET paused=true WHERE id=$1',[req.workspace.id]);
  const {rows}=await query("SELECT j.id FROM publishing_jobs j JOIN calendar_entries c ON c.id=j.calendar_entry_id WHERE c.workspace_id=$1 AND j.status IN ('scheduled','queued')",[req.workspace.id]);
  for(const row of rows){
   const queued=await publishQueue.getJob(row.id);
   if(queued){const state=await queued.getState();if(['waiting','delayed','paused','waiting-children'].includes(state))await queued.remove();}
  }
  await query("UPDATE publishing_jobs j SET status='paused' FROM calendar_entries c WHERE j.calendar_entry_id=c.id AND c.workspace_id=$1 AND j.status IN ('scheduled','queued')",[req.workspace.id]);
  ok(res,{paused:true,held:rows.length,inFlightMayFinish:true});
 }catch(e){next(e);}
});
app.post('/api/v1/workspaces/:id/resume',requireAuth,workspaceAccess,async(req,res,next)=>{
 try{
  await query('UPDATE workspaces SET paused=false WHERE id=$1',[req.workspace.id]);
  const {rows}=await query("UPDATE publishing_jobs j SET status='scheduled' FROM calendar_entries c WHERE j.calendar_entry_id=c.id AND c.workspace_id=$1 AND j.status='paused' RETURNING j.id,c.scheduled_at",[req.workspace.id]);
  let requeued=0;
  for(const job of rows){
   const existing=await publishQueue.getJob(job.id);
   if(existing){const state=await existing.getState();if(state==='active'||['waiting','delayed','paused','waiting-children'].includes(state))continue;await existing.remove();}
   await publishQueue.add('publish',{jobId:job.id},{...publishJobOptions,delay:Math.max(0,new Date(job.scheduled_at).getTime()-Date.now()),jobId:job.id});
   requeued++;
  }
  ok(res,{paused:false,requeued});
 }catch(e){next(e);}
});
app.post('/api/v1/social/telegram/connect',requireAuth,async(req,res,next)=>{
 try{const {workspaceId,botToken,chatId}=req.body||{};if(!workspaceId||!botToken||!chatId)return fail(res,400,'VALIDATION_ERROR','workspaceId, botToken and chatId required');
  const {rows:platformAccess}=await query("SELECT customer_connect_enabled FROM platform_controls WHERE platform='telegram'");if(!platformAccess[0]?.customer_connect_enabled)return fail(res,403,'FORBIDDEN','Telegram connection is currently disabled by MAYPILOT administrator');
  const {rows:access}=await query('SELECT w.id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id WHERE w.id=$1 AND m.user_id=$2 AND m.status=\'active\'',[workspaceId,req.user.id]);if(!access[0])return fail(res,403,'FORBIDDEN','Workspace access denied');
  const verified=await verifyTelegram(botToken,chatId);
  const {rows}=await query('INSERT INTO social_accounts(workspace_id,platform,external_account_id,display_name) VALUES($1,\'telegram\',$2,$3) ON CONFLICT(workspace_id,platform,external_account_id) DO UPDATE SET display_name=EXCLUDED.display_name,status=\'active\' RETURNING id,display_name,external_account_id',[workspaceId,String(chatId),verified.chat.title||verified.chat.username||String(chatId)]);
  await query('INSERT INTO social_credentials(social_account_id,encrypted_bot_token) VALUES($1,$2) ON CONFLICT(social_account_id) DO UPDATE SET encrypted_bot_token=EXCLUDED.encrypted_bot_token',[rows[0].id,encryptSecret(botToken)]);
  ok(res,{account:rows[0]});
 }catch(e){next(e);}
});

app.post('/api/v1/social/telegram/:workspaceId/test',requireAuth,async(req,res,next)=>{
 try{
  const {rows}=await query(`SELECT sa.id,sa.external_account_id,sc.encrypted_bot_token,wm.role
   FROM social_accounts sa JOIN social_credentials sc ON sc.social_account_id=sa.id
   JOIN workspace_members wm ON wm.workspace_id=sa.workspace_id AND wm.user_id=$2 AND wm.status='active'
   JOIN workspaces w ON w.id=sa.workspace_id AND w.status='active'
   JOIN organizations o ON o.id=w.organization_id AND o.status='active'
   WHERE sa.workspace_id=$1 AND sa.platform='telegram' AND sa.status='active'`,[req.params.workspaceId,req.user.id]);
  if(!rows[0])return fail(res,404,'TELEGRAM_NOT_CONNECTED','Connect a Telegram bot before running the test');
  if(!['owner','admin'].includes(rows[0].role))return fail(res,403,'FORBIDDEN','Workspace owner/admin required');
  // NOTE: no publishing_enabled gate here on purpose. This test only sends one
  // clearly-marked message and deletes it in the same call, so it cannot publish
  // user content. Requiring publishing ON would deadlock: verify needs this 5/5
  // proof, and enabling publishing needs verify.
  const token=decryptSecret(rows[0].encrypted_bot_token),chatId=rows[0].external_account_id;
  const checks=[];
  const bot=await (await import('./telegram.js')).telegramCall(token,'getMe',{});
  checks.push({name:'Bot authentication',passed:!!bot.id});
  const chat=await (await import('./telegram.js')).telegramCall(token,'getChat',{chat_id:chatId});
  // getChat returns a numeric id while the stored chatId is the @username, so
  // accept either form; the publish+delete checks below prove write access anyway.
  checks.push({name:'Channel/chat access',passed:String(chat.id)===String(chatId)||String(chat.username||'')===String(chatId).replace(/^@/, '')});
  const member=await (await import('./telegram.js')).telegramCall(token,'getChatMember',{chat_id:chatId,user_id:bot.id});
  checks.push({name:'Bot channel membership',passed:['administrator','creator'].includes(member.status)});
  const testMessage=await (await import('./telegram.js')).telegramCall(token,'sendMessage',{chat_id:chatId,text:'MAYPILOT connector verification test — this message will be removed automatically.'});
  checks.push({name:'Test message publish',passed:!!testMessage.message_id});
  const deleted=await (await import('./telegram.js')).telegramCall(token,'deleteMessage',{chat_id:chatId,message_id:testMessage.message_id});
  checks.push({name:'Test message cleanup',passed:deleted===true});
  const passed=checks.filter(x=>x.passed).length;
  await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,'telegram.acceptance_test','social_account',$2,$3)",[req.user.id,rows[0].id,JSON.stringify({passed,total:5,checks})]);
  ok(res,{passed,total:5,checks,verified:passed===5,notice:'A temporary test post was sent and deleted.'});
 }catch(e){next(e);}
});

app.post('/api/v1/content/generate',requireAuth,async(req,res,next)=>{
 try{const {workspaceId,brief,photoFileId,platform='telegram',imageUrl,videoUrl,boardId}=req.body||{};if(!['telegram','facebook','instagram','linkedin','youtube','threads','pinterest','google_business_profile'].includes(platform))return fail(res,400,'VALIDATION_ERROR','Unsupported platform');if(platform==='instagram'&&(!imageUrl||!/^https:\/\//i.test(imageUrl)))return fail(res,400,'VALIDATION_ERROR','Instagram publishing requires a public HTTPS image URL');if(platform==='youtube'&&(!videoUrl||!/^https:\/\//i.test(videoUrl)))return fail(res,400,'VALIDATION_ERROR','YouTube publishing requires a public HTTPS video URL');if(platform==='pinterest'&&(!imageUrl||!/^https:\/\//i.test(imageUrl)||!String(boardId||'').trim()))return fail(res,400,'VALIDATION_ERROR','Pinterest publishing requires a public HTTPS image URL and a board ID');if(!workspaceId||!brief?.trim())return fail(res,400,'VALIDATION_ERROR','workspaceId and brief required');
  const {rows:w}=await query(`SELECT ws.*,o.id organization_id FROM workspaces ws JOIN organizations o ON o.id=ws.organization_id JOIN workspace_members m ON m.workspace_id=ws.id JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true WHERE ws.id=$1 AND m.user_id=$2 AND m.status='active' AND o.status='active'`,[workspaceId,req.user.id]);if(!w[0])return fail(res,403,'FORBIDDEN','Workspace access denied');
  const {rows:b}=await query('SELECT * FROM brands WHERE workspace_id=$1',[workspaceId]);if(!b[0]?.name)return fail(res,400,'VALIDATION_ERROR','Complete Brand Kit first');
  const generated=await generateTelegramCaption({workspace:w[0],brand:b[0],brief});
  if(req.aborted||res.destroyed)return;
  const item=await query('INSERT INTO content_items(workspace_id,brief,status,created_by) VALUES($1,$2,\'awaiting_approval\',$3) RETURNING id',[workspaceId,brief,req.user.id]);
  const payload=platform==='instagram'?{image_url:imageUrl}:platform==='youtube'?{video_url:videoUrl}:platform==='pinterest'?{image_url:imageUrl,board_id:String(boardId).trim()}:platform==='threads'&&imageUrl?{image_url:imageUrl}:platform==='google_business_profile'&&imageUrl?{image_url:imageUrl}:platform==='telegram'&&photoFileId?{photo_file_id:photoFileId}:{};
  const format=platform==='instagram'||platform==='pinterest'?'photo':platform==='youtube'?'video':(platform==='threads'||platform==='google_business_profile')&&imageUrl?'photo':photoFileId?'photo':'text';
  const variant=await query('INSERT INTO content_variants(content_item_id,platform,caption,format,payload_json) VALUES($1,$2,$3,$4,$5) RETURNING id',[item.rows[0].id,platform,generated.caption,format,JSON.stringify(payload)]);
  await query('INSERT INTO content_versions(content_variant_id,version_no,caption,edited_by) VALUES($1,1,$2,$3)',[variant.rows[0].id,generated.caption,req.user.id]);
  ok(res,{contentItemId:item.rows[0].id,variantId:variant.rows[0].id,versionNo:1,caption:generated.caption,model:generated.model},201);
 }catch(e){next(e);}
});
app.post('/api/v1/content/variants/:variantId/versions',requireAuth,async(req,res,next)=>{
 try{const caption=String(req.body?.caption||'');const {rows:v}=await query(`SELECT v.id,ci.workspace_id FROM content_variants v JOIN content_items ci ON ci.id=v.content_item_id JOIN workspace_members m ON m.workspace_id=ci.workspace_id JOIN workspaces w ON w.id=ci.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true WHERE v.id=$1 AND m.user_id=$2 AND m.status='active'`,[req.params.variantId,req.user.id]);if(!v[0])return fail(res,403,'FORBIDDEN','Content access denied');
  const {rows:last}=await query('SELECT COALESCE(MAX(version_no),0)+1 n FROM content_versions WHERE content_variant_id=$1',[v[0].id]);
  const {rows}=await query('INSERT INTO content_versions(content_variant_id,version_no,caption,edited_by) VALUES($1,$2,$3,$4) RETURNING *',[v[0].id,last[0].n,caption,req.user.id]);
  await query("UPDATE content_items SET status='awaiting_approval' WHERE id=(SELECT content_item_id FROM content_variants WHERE id=$1)",[v[0].id]);
  ok(res,{version:rows[0]},201);
 }catch(e){next(e);}
});
app.post('/api/v1/content/variants/:variantId/approve',requireAuth,async(req,res,next)=>{
 try{const {versionNo,decision,comment}=req.body||{};if(!versionNo||!['approved','rejected'].includes(decision))return fail(res,400,'VALIDATION_ERROR','versionNo and decision required');
  const {rows:v}=await query(`SELECT v.id,ci.id item_id,ci.workspace_id FROM content_variants v JOIN content_items ci ON ci.id=v.content_item_id JOIN workspace_members m ON m.workspace_id=ci.workspace_id JOIN workspaces w ON w.id=ci.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true WHERE v.id=$1 AND m.user_id=$2 AND m.status='active'`,[req.params.variantId,req.user.id]);if(!v[0])return fail(res,403,'FORBIDDEN','Content access denied');
  if(decision==='rejected'&&!String(comment||'').trim())return fail(res,400,'VALIDATION_ERROR','Rejection reason is required');
  const {rows:versionExists}=await query('SELECT 1 FROM content_versions WHERE content_variant_id=$1 AND version_no=$2',[v[0].id,versionNo]);if(!versionExists[0])return fail(res,404,'NOT_FOUND','Content version not found');
  await query('INSERT INTO approvals(content_variant_id,version_no,approver_id,status,comment) VALUES($1,$2,$3,$4,$5) ON CONFLICT(content_variant_id,version_no) DO UPDATE SET approver_id=EXCLUDED.approver_id,status=EXCLUDED.status,comment=EXCLUDED.comment,decided_at=now()',[v[0].id,versionNo,req.user.id,decision,comment||null]);
  await query('UPDATE content_items SET status=$2 WHERE id=$1',[v[0].item_id,decision==='approved'?'approved':'rejected']);
  ok(res,{decision,versionNo});
 }catch(e){next(e);}
});
app.post('/api/v1/calendar/entries',requireAuth,async(req,res,next)=>{
 try{const {workspaceId,variantId,versionNo,scheduledAt}=req.body||{};if(!workspaceId||!variantId||!versionNo||!scheduledAt)return fail(res,400,'VALIDATION_ERROR','Missing schedule fields');
  const {rows}=await query(`SELECT v.id,v.platform FROM content_variants v JOIN content_items i ON i.id=v.content_item_id JOIN workspace_members m ON m.workspace_id=i.workspace_id JOIN workspaces w ON w.id=i.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true JOIN approvals a ON a.content_variant_id=v.id AND a.version_no=$3 AND a.status='approved' WHERE v.id=$2 AND i.workspace_id=$1 AND m.user_id=$4 AND m.status='active'`,[workspaceId,variantId,versionNo,req.user.id]);if(!rows[0])return fail(res,403,'FORBIDDEN','Only an approved version in your workspace can be scheduled');
  const e=await query('INSERT INTO calendar_entries(workspace_id,content_variant_id,version_no,scheduled_at) VALUES($1,$2,$3,$4) RETURNING *',[workspaceId,variantId,versionNo,scheduledAt]);
  const j=await query('INSERT INTO publishing_jobs(calendar_entry_id,platform) VALUES($1,$2) RETURNING *',[e.rows[0].id,rows[0].platform]);await publishQueue.add('publish',{jobId:j.rows[0].id},{...publishJobOptions,delay:Math.max(0,new Date(scheduledAt).getTime()-Date.now()),jobId:j.rows[0].id});
  ok(res,{entry:e.rows[0],job:j.rows[0]},201);
 }catch(e){next(e);}
});
app.get('/api/v1/publishing/jobs',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT j.*,c.workspace_id,c.scheduled_at,c.status calendar_status,v.caption FROM publishing_jobs j JOIN calendar_entries c ON c.id=j.calendar_entry_id JOIN content_variants v ON v.id=c.content_variant_id JOIN workspace_members m ON m.workspace_id=c.workspace_id JOIN workspaces w ON w.id=c.workspace_id JOIN organizations o ON o.id=w.organization_id AND o.status='active' JOIN organization_entitlements oe ON oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true WHERE m.user_id=$1 AND m.status='active' ORDER BY c.scheduled_at DESC LIMIT 100`,[req.user.id]);ok(res,{jobs:rows});}catch(e){next(e);}
});
app.post('/api/v1/publishing/jobs/:id/cancel',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`UPDATE publishing_jobs j SET status='cancelled' FROM calendar_entries c,workspace_members m,workspaces w,organizations o,organization_entitlements oe WHERE j.calendar_entry_id=c.id AND m.workspace_id=c.workspace_id AND w.id=c.workspace_id AND o.id=w.organization_id AND o.status='active' AND oe.organization_id=o.id AND oe.product='socialpilot_ai' AND oe.enabled=true AND m.user_id=$2 AND m.status='active' AND j.id=$1 AND j.status IN ('scheduled','queued') RETURNING j.id`,[req.params.id,req.user.id]);if(!rows[0])return fail(res,409,'VALIDATION_ERROR','Job cannot be cancelled');ok(res,{cancelled:true});}catch(e){next(e);}
});
app.get('/api/v1/usage',requireAuth,async(req,res,next)=>{try{const {rows}=await query(`SELECT provider,model,COUNT(*) calls,COALESCE(SUM(input_units),0) input_units,COALESCE(SUM(output_units),0) output_units,COALESCE(SUM(cost_inr),0) recorded_cost_inr FROM usage_events u JOIN workspace_members m ON m.workspace_id=u.workspace_id JOIN workspaces w ON w.id=u.workspace_id JOIN organization_entitlements oe ON oe.organization_id=w.organization_id AND oe.product='socialpilot_ai' AND oe.enabled=true WHERE m.user_id=$1 GROUP BY provider,model`,[req.user.id]);ok(res,{usage:rows});}catch(e){next(e);}});

/* Billing API — provider secrets are read only from server environment variables.
 * Configure provider plan/price IDs in Render; never send secret keys to the browser.
 */
const billingPlan = async (product, planCode, interval) => {
 const {rows}=await query("SELECT * FROM product_plans WHERE product=$1 AND plan_code=$2 AND billing_interval=$3 AND active=true AND currency='INR'",[product,planCode,interval]);
 return rows[0]||null;
};
const billingOrg = async (userId, workspaceId) => {
 const {rows}=await query(`SELECT w.organization_id,wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id=w.id WHERE w.id=$1 AND wm.user_id=$2 AND wm.status='active'`,[workspaceId,userId]);
 return rows[0]||null;
};
const providerFetch = async (url, options={}) => {
 const response=await fetch(url,options); const body=await response.json().catch(()=>({}));
 if(!response.ok) throw new Error(body.error?.description||body.error?.message||body.message||'Payment provider request failed');
 return body;
};
const razorpayAuth=()=> 'Basic '+Buffer.from((process.env.RAZORPAY_KEY_ID||'')+':'+(process.env.RAZORPAY_KEY_SECRET||'')).toString('base64');
const stripeAuth=()=> 'Bearer '+(process.env.STRIPE_SECRET_KEY||'');
const createInvoice = async (client, orgId, subscriptionId, plan, paymentId=null) => {
 const sellerGstin=process.env.BILLING_SELLER_GSTIN||'',sellerState=sellerGstin.slice(0,2);
 const {rows:org}=await client.query('SELECT name FROM organizations WHERE id=$1',[orgId]);
 const {rows:buyer}=await client.query('SELECT * FROM billing_customer_profiles WHERE organization_id=$1',[orgId]);
 const rate=sellerGstin?Number(process.env.BILLING_GST_RATE_PERCENT||18):0;
 if(!Number.isFinite(rate)||rate<0||rate>100)throw new Error('Invalid BILLING_GST_RATE_PERCENT');
 const taxable=Number(plan.amount_minor),tax=Math.round(taxable*rate/100),sameState=!!sellerState&&!!buyer[0]?.state_code&&sellerState===buyer[0].state_code;
 const cgst=sameState?Math.floor(tax/2):0,sgst=sameState?tax-cgst:0,igst=sameState?0:tax;
 const details={seller_name:process.env.BILLING_LEGAL_NAME||'MAYPILOT',seller_gstin:sellerGstin,seller_address:process.env.BILLING_SELLER_ADDRESS||'',seller_email:process.env.BILLING_SELLER_EMAIL||'',buyer_name:buyer[0]?.legal_name||org[0]?.name||'Customer',buyer_gstin:buyer[0]?.gstin||'',buyer_address:buyer[0]?.billing_address||'',buyer_state_code:buyer[0]?.state_code||'',buyer_email:buyer[0]?.billing_email||'',place_of_supply:buyer[0]?.state_code||'',description:plan.display_name||'SaaS subscription',gst_rate_percent:rate,cgst_minor:cgst,sgst_minor:sgst,igst_minor:igst};
 const invoiceNo='MP-'+Date.now().toString(36).toUpperCase()+'-'+crypto.randomBytes(3).toString('hex').toUpperCase();
 const {rows}=await client.query(`INSERT INTO invoices(organization_id,subscription_id,invoice_number,currency,subtotal_minor,tax_minor,total_minor,status,issued_at,paid_at,invoice_details,provider_payment_reference)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),CASE WHEN $8='paid' THEN now() ELSE NULL END,$9,$10)
 ON CONFLICT(provider_payment_reference) WHERE provider_payment_reference IS NOT NULL DO NOTHING RETURNING *`,
 [orgId,subscriptionId,invoiceNo,plan.currency,taxable,tax,taxable+tax,paymentId?'paid':'issued',JSON.stringify(details),paymentId]);
 return rows[0]||null;
};
app.get('/api/v1/billing/plans',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query('SELECT id,product,plan_code,display_name,billing_interval,currency,amount_minor,limits_json FROM product_plans WHERE active=true ORDER BY product,amount_minor');ok(res,{plans:rows});}catch(e){next(e);}
});
app.post('/api/v1/billing/subscriptions',requireAuth,async(req,res,next)=>{
 try{
  const {workspaceId,product,planCode,billingInterval='monthly',provider='razorpay'}=req.body||{};
  if(!workspaceId||!['socialpilot_ai','helpdesk','bundle'].includes(product)||!['razorpay','stripe'].includes(provider))return fail(res,400,'VALIDATION_ERROR','workspaceId, product and supported provider are required');
  if(!['monthly','yearly'].includes(billingInterval))return fail(res,400,'VALIDATION_ERROR','Invalid billing interval');
  const org=await billingOrg(req.user.id,workspaceId);if(!org)return fail(res,403,'FORBIDDEN','Workspace access denied');
  if(!['owner','admin'].includes(org.role))return fail(res,403,'FORBIDDEN','Workspace owner/admin required for billing');
  const plan=await billingPlan(product,planCode,billingInterval);if(!plan)return fail(res,404,'PLAN_NOT_FOUND','Active plan not found');
  let providerCustomerId=null,providerSubscriptionId=null,checkoutUrl=null,checkoutId=null;
  if(provider==='razorpay'){
   if(!process.env.RAZORPAY_KEY_ID||!process.env.RAZORPAY_KEY_SECRET)return fail(res,503,'BILLING_NOT_CONFIGURED','Razorpay is not configured by the platform administrator');
   const key=process.env['RAZORPAY_PLAN_'+String(product).toUpperCase()+'_'+String(planCode).toUpperCase()+'_'+billingInterval.toUpperCase()];
   if(!key)return fail(res,503,'BILLING_PLAN_NOT_CONFIGURED','Razorpay plan mapping is missing for this plan');
   const sub=await providerFetch('https://api.razorpay.com/v1/subscriptions',{method:'POST',headers:{authorization:razorpayAuth(),'content-type':'application/json'},body:JSON.stringify({plan_id:key,total_count:billingInterval==='yearly'?5:60,customer_notify:1,notes:{organization_id:org.organization_id,product,plan_code:planCode,billing_interval:billingInterval}})});
   providerSubscriptionId=sub.id;checkoutUrl=sub.short_url||null;checkoutId=sub.id;
  }else{
   if(!process.env.STRIPE_SECRET_KEY)return fail(res,503,'BILLING_NOT_CONFIGURED','Stripe is not configured by the platform administrator');
   const priceId=process.env['STRIPE_PRICE_'+String(product+'_'+planCode+'_'+billingInterval).toUpperCase()];
   if(!priceId)return fail(res,503,'BILLING_PLAN_NOT_CONFIGURED','Stripe price mapping is missing for this plan');
   const form=new URLSearchParams({mode:'subscription','line_items[0][price]':priceId,'line_items[0][quantity]':'1','success_url':(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0]+'/billing/success?session_id={CHECKOUT_SESSION_ID}','cancel_url':(process.env.APP_ORIGIN||'https://app.maypilot.com').split(',')[0]+'/billing/cancel','client_reference_id':org.organization_id,'metadata[product]':product,'metadata[plan_code]':planCode,'metadata[billing_interval]':billingInterval,'metadata[workspace_id]':workspaceId});
   const session=await providerFetch('https://api.stripe.com/v1/checkout/sessions',{method:'POST',headers:{authorization:stripeAuth(),'content-type':'application/x-www-form-urlencoded'},body:form});
   checkoutUrl=session.url;checkoutId=session.id;providerCustomerId=session.customer||null;
  }
  const {rows}=await query(`INSERT INTO subscriptions(organization_id,product,plan_id,status,billing_provider,provider_customer_id,provider_subscription_id)
   VALUES($1,$2,$3,'pending',$4,$5,$6) RETURNING id,product,status,billing_provider,provider_subscription_id`,
   [org.organization_id,product,plan.id,provider,providerCustomerId,providerSubscriptionId]);
  await query('INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES($1,$2,\'subscription\',$3,$4)',[req.user.id,'billing.subscription.created',rows[0].id,JSON.stringify({provider,product,planCode,billingInterval})]);
  ok(res,{subscription:rows[0],checkoutUrl,checkoutId,providerPublicKey:provider==='razorpay'?process.env.RAZORPAY_KEY_ID:undefined},201);
 }catch(e){next(e);}
});
app.get('/api/v1/billing/subscriptions',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT s.id,s.product,s.status,s.billing_provider,s.current_period_start,s.current_period_end,s.cancel_at_period_end,p.plan_code,p.display_name,p.billing_interval,p.amount_minor,p.currency FROM subscriptions s JOIN product_plans p ON p.id=s.plan_id JOIN workspace_members m ON m.user_id=$1 JOIN workspaces w ON w.id=m.workspace_id AND w.organization_id=s.organization_id WHERE m.status='active' ORDER BY s.created_at DESC LIMIT 100`,[req.user.id]);ok(res,{subscriptions:rows});}catch(e){next(e);}
});
app.post('/api/v1/billing/subscriptions/:id/change-plan',requireAuth,async(req,res,next)=>{
 try{const {workspaceId,planCode,billingInterval='monthly'}=req.body||{};const org=await billingOrg(req.user.id,workspaceId);if(!org||!['owner','admin'].includes(org.role))return fail(res,403,'FORBIDDEN','Workspace owner/admin required');
  const {rows:s}=await query('SELECT s.*,p.product,p.currency FROM subscriptions s JOIN product_plans p ON p.id=s.plan_id WHERE s.id=$1 AND s.organization_id=$2',[req.params.id,org.organization_id]);if(!s[0])return fail(res,404,'NOT_FOUND','Subscription not found');
  const plan=await billingPlan(s[0].product,planCode,billingInterval);if(!plan)return fail(res,404,'PLAN_NOT_FOUND','Active plan not found');
  if(!s[0].provider_subscription_id)return fail(res,409,'PROVIDER_ACTION_REQUIRED','Subscription has no provider subscription ID');
  if(s[0].billing_provider==='razorpay'){
   const razorPlan=process.env['RAZORPAY_PLAN_'+String(s[0].product).toUpperCase()+'_'+String(planCode).toUpperCase()+'_'+billingInterval.toUpperCase()];
   if(!process.env.RAZORPAY_KEY_ID||!process.env.RAZORPAY_KEY_SECRET)return fail(res,503,'BILLING_NOT_CONFIGURED','Razorpay is not configured');
   if(!razorPlan)return fail(res,503,'BILLING_PLAN_NOT_CONFIGURED','Razorpay plan mapping missing');
   const scheduleChangeAt=req.body?.scheduleChangeAt==='now'?'now':'cycle_end';
   const updated=await providerFetch('https://api.razorpay.com/v1/subscriptions/'+encodeURIComponent(s[0].provider_subscription_id),{method:'PATCH',headers:{authorization:razorpayAuth(),'content-type':'application/json'},body:JSON.stringify({plan_id:razorPlan,schedule_change_at:scheduleChangeAt,customer_notify:true})});
   if(scheduleChangeAt==='now')await query('UPDATE subscriptions SET plan_id=$2,updated_at=now() WHERE id=$1',[s[0].id,plan.id]);
   ok(res,{subscriptionId:s[0].id,providerSubscriptionId:updated.id,changeSubmitted:true,scheduleChangeAt,planChangePending:scheduleChangeAt==='cycle_end'});return;
  }
  if(s[0].billing_provider!=='stripe'||!process.env.STRIPE_SECRET_KEY)return fail(res,503,'BILLING_NOT_CONFIGURED','Stripe is not configured');
  const priceId=process.env['STRIPE_PRICE_'+String(s[0].product+'_'+planCode+'_'+billingInterval).toUpperCase()];if(!priceId)return fail(res,503,'BILLING_PLAN_NOT_CONFIGURED','Stripe price mapping missing');
  const current=await providerFetch('https://api.stripe.com/v1/subscriptions/'+encodeURIComponent(s[0].provider_subscription_id),{headers:{authorization:stripeAuth()}});
  const item=current.items?.data?.[0];if(!item)return fail(res,409,'PROVIDER_STATE_INVALID','Stripe subscription item not found');
  await providerFetch('https://api.stripe.com/v1/subscriptions/'+encodeURIComponent(s[0].provider_subscription_id),{method:'POST',headers:{authorization:stripeAuth(),'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({'items[0][id]':item.id,'items[0][price]':priceId,'proration_behavior':'create_prorations'})});
  const {rows}=await query('UPDATE subscriptions SET plan_id=$2,updated_at=now() WHERE id=$1 RETURNING id,product,status',[s[0].id,plan.id]);ok(res,{subscription:rows[0],changeSubmitted:true});
 }catch(e){next(e);}
});
app.post('/api/v1/billing/subscriptions/:id/cancel',requireAuth,async(req,res,next)=>{
 try{const {workspaceId,atPeriodEnd=true}=req.body||{};const org=await billingOrg(req.user.id,workspaceId);if(!org||!['owner','admin'].includes(org.role))return fail(res,403,'FORBIDDEN','Workspace owner/admin required');
  const {rows:s}=await query('SELECT * FROM subscriptions WHERE id=$1 AND organization_id=$2',[req.params.id,org.organization_id]);if(!s[0])return fail(res,404,'NOT_FOUND','Subscription not found');
  if(s[0].provider_subscription_id&&s[0].billing_provider==='stripe'){await providerFetch('https://api.stripe.com/v1/subscriptions/'+encodeURIComponent(s[0].provider_subscription_id),{method:'POST',headers:{authorization:stripeAuth(),'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({cancel_at_period_end:atPeriodEnd?'true':'false'})});}
  else if(s[0].provider_subscription_id&&s[0].billing_provider==='razorpay'){await providerFetch('https://api.razorpay.com/v1/subscriptions/'+encodeURIComponent(s[0].provider_subscription_id)+'/cancel',{method:'POST',headers:{authorization:razorpayAuth(),'content-type':'application/json'},body:JSON.stringify({cancel_at_cycle_end:atPeriodEnd})});}
  await query('UPDATE subscriptions SET cancel_at_period_end=$2,status=CASE WHEN $2 THEN status ELSE \'cancelled\' END,updated_at=now() WHERE id=$1',[s[0].id,!!atPeriodEnd]);ok(res,{cancelRequested:true,atPeriodEnd:!!atPeriodEnd});
 }catch(e){next(e);}
});
app.get('/api/v1/billing/payments',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT t.id,t.provider,t.provider_payment_id,t.amount_minor,t.currency,t.status,t.created_at FROM payment_transactions t JOIN workspace_members m ON m.user_id=$1 AND m.status='active' JOIN workspaces w ON w.id=m.workspace_id AND w.organization_id=t.organization_id ORDER BY t.created_at DESC LIMIT 100`,[req.user.id]);ok(res,{payments:rows});}catch(e){next(e);}
});
app.get('/api/v1/billing/profile',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT p.* FROM billing_customer_profiles p JOIN workspaces w ON w.organization_id=p.organization_id JOIN workspace_members m ON m.workspace_id=w.id WHERE m.user_id=$1 AND m.status='active' LIMIT 1`,[req.user.id]);ok(res,{profile:rows[0]||null});}catch(e){next(e);}
});
app.put('/api/v1/billing/profile',requireAuth,async(req,res,next)=>{
 try{const {workspaceId,legalName,gstin,billingAddress,stateCode,billingEmail}=req.body||{};const org=await billingOrg(req.user.id,workspaceId);if(!org||!['owner','admin'].includes(org.role))return fail(res,403,'FORBIDDEN','Workspace owner/admin required');
  if(!String(legalName||'').trim()||!String(billingAddress||'').trim()||!/^\\d{2}$/.test(String(stateCode||'')))return fail(res,400,'VALIDATION_ERROR','Legal name, billing address and 2-digit state code are required');
  const normalizedGstin=String(gstin||'').trim().toUpperCase()||null;if(normalizedGstin&&!/^\\d{2}[A-Z]{5}\\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(normalizedGstin))return fail(res,400,'VALIDATION_ERROR','GSTIN format is invalid');
  if(normalizedGstin&&normalizedGstin.slice(0,2)!==String(stateCode))return fail(res,400,'VALIDATION_ERROR','GSTIN state code must match billing state code');
  const {rows}=await query(`INSERT INTO billing_customer_profiles(organization_id,legal_name,gstin,billing_address,state_code,billing_email) VALUES($1,$2,$3,$4,$5,$6)
   ON CONFLICT(organization_id) DO UPDATE SET legal_name=EXCLUDED.legal_name,gstin=EXCLUDED.gstin,billing_address=EXCLUDED.billing_address,state_code=EXCLUDED.state_code,billing_email=EXCLUDED.billing_email,updated_at=now() RETURNING *`,
   [org.organization_id,legalName,normalizedGstin,billingAddress,stateCode,billingEmail||null]);ok(res,{profile:rows[0]});
 }catch(e){next(e);}
});
app.get('/api/v1/billing/invoices',requireAuth,async(req,res,next)=>{
 try{const {rows}=await query(`SELECT i.id,i.invoice_number,i.currency,i.subtotal_minor,i.tax_minor,i.total_minor,i.status,i.issued_at,i.due_at,i.paid_at FROM invoices i JOIN workspace_members m ON m.user_id=$1 AND m.status='active' JOIN workspaces w ON w.id=m.workspace_id AND w.organization_id=i.organization_id ORDER BY i.created_at DESC LIMIT 100`,[req.user.id]);ok(res,{invoices:rows});}catch(e){next(e);}
});
app.get('/api/v1/billing/invoices/:id/pdf',requireAuth,async(req,res,next)=>{
 try{
  const {rows}=await query(`SELECT i.* FROM invoices i JOIN workspace_members m ON m.user_id=$2 AND m.status='active' JOIN workspaces w ON w.id=m.workspace_id AND w.organization_id=i.organization_id WHERE i.id=$1 LIMIT 1`,[req.params.id,req.user.id]);
  if(!rows[0])return fail(res,404,'NOT_FOUND','Invoice not found');
  const {renderInvoicePdf}=await import('./invoice-pdf.js');const pdf=renderInvoicePdf(rows[0]);
  res.setHeader('Content-Type','application/pdf');res.setHeader('Content-Disposition','attachment; filename="'+rows[0].invoice_number+'.pdf"');res.setHeader('Content-Length',pdf.length);res.send(pdf);
 }catch(e){next(e);}
});
const safeEqualHex=(a,b)=>{try{const x=Buffer.from(a,'hex'),y=Buffer.from(b,'hex');return x.length===y.length&&crypto.timingSafeEqual(x,y);}catch{return false;}};
app.post('/api/v1/billing/webhooks/razorpay',async(req,res)=>{
 try{const secret=process.env.RAZORPAY_WEBHOOK_SECRET;if(!secret)return fail(res,503,'WEBHOOK_NOT_CONFIGURED','Razorpay webhook secret is not configured');
  const signature=req.get('x-razorpay-signature')||'';const expected=crypto.createHmac('sha256',secret).update(req.rawBody||Buffer.alloc(0)).digest('hex');if(!safeEqualHex(signature,expected))return fail(res,400,'INVALID_SIGNATURE','Webhook signature verification failed');
  const event=req.body||{},eventId=event.event_id||req.get('x-razorpay-event-id');if(!eventId)return fail(res,400,'INVALID_EVENT','Webhook event id missing');
  await query("INSERT INTO billing_webhook_events(provider,provider_event_id,event_type,payload) VALUES('razorpay',$1,$2,$3) ON CONFLICT(provider,provider_event_id) DO NOTHING",[eventId,event.event||'unknown',JSON.stringify(event)]);
  const sub=event.payload?.subscription?.entity,pay=event.payload?.payment?.entity;
  if(sub?.id){const status=({active:'active',authenticated:'active',cancelled:'cancelled',completed:'expired',halted:'past_due',pending:'pending'})[sub.status]||null;if(status)await query("UPDATE subscriptions SET status=$2,current_period_start=to_timestamp(NULLIF($3,0)),current_period_end=to_timestamp(NULLIF($4,0)),updated_at=now() WHERE provider_subscription_id=$1",[sub.id,status,sub.current_start||0,sub.current_end||0]);}
  if(pay?.id){const {rows:s}=await query('SELECT id,organization_id,plan_id FROM subscriptions WHERE provider_subscription_id=$1',[pay.subscription_id]);if(s[0]){const {rows:p}=await query('SELECT * FROM product_plans WHERE id=$1',[s[0].plan_id]);await query(`INSERT INTO payment_transactions(organization_id,subscription_id,provider,provider_payment_id,provider_order_id,amount_minor,currency,status,provider_payload) VALUES($1,$2,'razorpay',$3,$4,$5,$6,$7,$8) ON CONFLICT(provider,provider_payment_id) DO UPDATE SET status=EXCLUDED.status,provider_payload=EXCLUDED.provider_payload,updated_at=now()`,[s[0].organization_id,s[0].id,pay.id,pay.order_id,pay.amount,pay.currency?.toUpperCase()||'INR',pay.status==='captured'?'captured':pay.status==='failed'?'failed':'authorized',JSON.stringify(pay)]);if(pay.status==='captured'&&p[0]){const client=(await import('./db.js')).pool;const c=await client.connect();try{await c.query('BEGIN');await createInvoice(c,s[0].organization_id,s[0].id,p[0],pay.id);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}}}
  await query("UPDATE billing_webhook_events SET processing_status='processed',processed_at=now() WHERE provider='razorpay' AND provider_event_id=$1",[eventId]);res.json({ok:true});
 }catch(e){console.error('Razorpay webhook:',e.message);res.status(500).json({ok:false});}
});
app.post('/api/v1/billing/webhooks/stripe',async(req,res)=>{
 try{const secret=process.env.STRIPE_WEBHOOK_SECRET;if(!secret)return fail(res,503,'WEBHOOK_NOT_CONFIGURED','Stripe webhook secret is not configured');
  const header=req.get('stripe-signature')||'',parts=Object.fromEntries(header.split(',').map(x=>x.split('='))),timestamp=parts.t,signature=parts.v1;if(!timestamp||!signature||Math.abs(Date.now()/1000-Number(timestamp))>300)return fail(res,400,'INVALID_SIGNATURE','Stripe webhook timestamp is invalid');
  const expected=crypto.createHmac('sha256',secret).update(timestamp+'.').update(req.rawBody||Buffer.alloc(0)).digest('hex');if(!safeEqualHex(signature,expected))return fail(res,400,'INVALID_SIGNATURE','Webhook signature verification failed');
  const event=req.body||{};if(!event.id)return fail(res,400,'INVALID_EVENT','Stripe event id missing');
  const inserted=await query("INSERT INTO billing_webhook_events(provider,provider_event_id,event_type,payload) VALUES('stripe',$1,$2,$3) ON CONFLICT(provider,provider_event_id) DO NOTHING RETURNING id",[event.id,event.type||'unknown',JSON.stringify(event)]);
  if(inserted.rowCount){const obj=event.data?.object||{},providerSub=obj.subscription||obj.id;const status=event.type==='customer.subscription.deleted'?'cancelled':event.type==='customer.subscription.updated'?({active:'active',past_due:'past_due',canceled:'cancelled',unpaid:'past_due'}[obj.status]||null):null;
   if(status)await query('UPDATE subscriptions SET status=$2,cancel_at_period_end=$3,current_period_start=to_timestamp(NULLIF($4,0)),current_period_end=to_timestamp(NULLIF($5,0)),updated_at=now() WHERE provider_subscription_id=$1',[providerSub,status,!!obj.cancel_at_period_end,obj.current_period_start||0,obj.current_period_end||0]);
   if(event.type==='checkout.session.completed'&&obj.mode==='subscription'){await query('UPDATE subscriptions SET provider_customer_id=$2,provider_subscription_id=$3,status=CASE WHEN $4=\'paid\' THEN \'active\' ELSE status END,updated_at=now() WHERE organization_id=$1 AND status=\'pending\' AND provider_subscription_id IS NULL',[obj.client_reference_id,obj.customer,obj.subscription,obj.payment_status]);}
   if(event.type==='invoice.paid'||event.type==='invoice.payment_failed'){const {rows:s}=await query('SELECT id,organization_id,plan_id FROM subscriptions WHERE provider_subscription_id=$1',[obj.subscription]);if(s[0]){const {rows:p}=await query('SELECT * FROM product_plans WHERE id=$1',[s[0].plan_id]);await query(`INSERT INTO payment_transactions(organization_id,subscription_id,provider,provider_payment_id,amount_minor,currency,status,provider_payload) VALUES($1,$2,'stripe',$3,$4,$5,$6,$7) ON CONFLICT(provider,provider_payment_id) DO UPDATE SET status=EXCLUDED.status,provider_payload=EXCLUDED.provider_payload,updated_at=now()`,[s[0].organization_id,s[0].id,obj.payment_intent||obj.id,obj.amount_paid||obj.amount_due,obj.currency?.toUpperCase()||'INR',event.type==='invoice.paid'?'captured':'failed',JSON.stringify(obj)]);if(event.type==='invoice.paid'&&p[0]){const client=(await import('./db.js')).pool;const c=await client.connect();try{await c.query('BEGIN');await createInvoice(c,s[0].organization_id,s[0].id,{...p[0],amount_minor:obj.amount_paid||p[0].amount_minor},obj.id);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}}}
  }
  await query("UPDATE billing_webhook_events SET processing_status='processed',processed_at=now() WHERE provider='stripe' AND provider_event_id=$1",[event.id]);res.json({received:true});
 }catch(e){console.error('Stripe webhook:',e.message);res.status(500).json({ok:false});}
});

app.use((err,req,res,next)=>{
 if(err?.code==='provider_busy')return res.status(503).json({ok:false,error:{code:'provider_busy',message:`${err.provider==='groq'?'Groq':'Gemini'} is temporarily busy. Please try again shortly.`}});
 console.error(err.message);
 res.status(500).json({ok:false,error:{code:'INTERNAL',message:'Unexpected server error'}});
});
app.listen(process.env.PORT||4000,()=>console.log(`MAYPILOT API listening on ${process.env.PORT||4000}`));
