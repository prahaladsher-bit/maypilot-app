import 'dotenv/config';
import { Worker } from 'bullmq';
import { connection } from './queue.js';
import { query } from './db.js';
import { encryptSecret, decryptSecret } from './security.js';
import { telegramCall } from './telegram.js';
import { publishLinkedIn } from './linkedin.js';
import { publishYouTube } from './youtube.js';
import { publishThreads } from './threads.js';
import { publishPinterest } from './pinterest.js';
import { publishGBP } from './gbp.js';

const graphVersion=()=>String(process.env.META_GRAPH_API_VERSION||'').trim();
const graphCall=async(path,token,payload={})=>{
 const params=new URLSearchParams({...Object.fromEntries(Object.entries(payload).map(([k,v])=>[k,String(v)])),access_token:token});
 const response=await fetch('https://graph.facebook.com/'+graphVersion()+'/'+path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:params});
 const body=await response.json().catch(()=>({}));
 if(!response.ok||body.error)throw new Error(body.error?.message||'Meta publishing API failed');
 return body;
};
const publishMeta=async(r,token)=>{
 if(r.platform==='facebook'){
  const result=await graphCall(r.external_account_id+'/feed',token,{message:r.caption});
  if(!result.id)throw new Error('Facebook did not confirm a Page post ID');
  return result.id;
 }
 if(r.platform==='instagram'){
  if(String(r.caption||'').length>2200)throw new Error('Instagram captions must be 2,200 characters or fewer');
  const imageUrl=r.payload_json?.image_url;
  if(!imageUrl||!/^https:\/\//i.test(imageUrl))throw new Error('Instagram feed publishing requires a publicly reachable HTTPS image URL');
  const media=await graphCall(r.external_account_id+'/media',token,{image_url:imageUrl,caption:r.caption});
  if(!media.id)throw new Error('Instagram did not return a media container ID');
  let published=null,lastError=null;
  for(let i=0;i<6;i++){
   await new Promise(resolve=>setTimeout(resolve,5000));
   try{const status=await fetch('https://graph.facebook.com/'+graphVersion()+'/'+media.id+'?fields=status_code&access_token='+encodeURIComponent(token)).then(x=>x.json());
    if(status.status_code==='FINISHED'){published=await graphCall(r.external_account_id+'/media_publish',token,{creation_id:media.id});break;}
    if(status.status_code==='ERROR')throw new Error('Instagram media container processing failed');
   }catch(e){lastError=e;break;}
  }
  if(!published?.id)throw lastError||new Error('Instagram media container was not ready for publishing');
  return published.id;
 }
 throw new Error('Unsupported publishing platform: '+r.platform);
};

const worker=new Worker('telegram-publish',async job=>{
 const globalPause=await query("SELECT setting_value FROM platform_settings WHERE setting_key='global_publishing_paused'");
 if(globalPause.rows[0]?.setting_value===true||globalPause.rows[0]?.setting_value==='true'){await query("UPDATE publishing_jobs SET status='paused' WHERE id=$1 AND status IN ('scheduled','queued')",[job.data.jobId]);return;}
 const {rows:jobInfo}=await query('SELECT platform FROM publishing_jobs WHERE id=$1',[job.data.jobId]);
 if(!jobInfo[0])return;
 const platform=jobInfo[0].platform;
 const {rows:gate}=await query('SELECT publishing_enabled FROM platform_controls WHERE platform=$1',[platform]);
 if(!gate[0]?.publishing_enabled){await query("UPDATE publishing_jobs SET status='paused' WHERE id=$1 AND status IN ('scheduled','queued')",[job.data.jobId]);return;}
 const {rows}=await query(`SELECT j.*,c.workspace_id,c.version_no,c.content_variant_id,w.paused,sa.external_account_id,
  sc.encrypted_bot_token,oc.access_token_ciphertext,oc.refresh_token_ciphertext,v.format,v.payload_json,ver.caption
  FROM publishing_jobs j JOIN calendar_entries c ON c.id=j.calendar_entry_id JOIN workspaces w ON w.id=c.workspace_id
  JOIN content_variants v ON v.id=c.content_variant_id JOIN content_versions ver ON ver.content_variant_id=v.id AND ver.version_no=c.version_no
  JOIN social_accounts sa ON sa.workspace_id=w.id AND sa.platform=j.platform AND sa.status='active'
  LEFT JOIN social_credentials sc ON sc.social_account_id=sa.id
  LEFT JOIN social_oauth_credentials oc ON oc.social_account_id=sa.id AND oc.credential_status='active'
  JOIN approvals a ON a.content_variant_id=v.id AND a.version_no=c.version_no AND a.status='approved'
  WHERE j.id=$1`,[job.data.jobId]);
 if(!rows[0])throw new Error('Missing approved content, active platform account, or credentials');
 const r=rows[0];if(r.paused){await query("UPDATE publishing_jobs SET status='paused' WHERE id=$1",[r.id]);return;}
 if(r.status==='cancelled'||r.status==='published')return;
 const attemptNo=r.attempts+1;
 await query("INSERT INTO publish_attempts(publishing_job_id,attempt_no,state) VALUES($1,$2,'started')",[r.id,attemptNo]);
 await query("UPDATE publishing_jobs SET status='publishing',attempts=$2 WHERE id=$1",[r.id,attemptNo]);
 const googleHelpers={query,encryptSecret,decryptSecret};
 try{
  let externalId;
  if(r.platform==='telegram'){
   if(!r.encrypted_bot_token)throw new Error('Telegram bot credential missing');
   const token=decryptSecret(r.encrypted_bot_token);
   const result=r.format==='photo'
    ?await telegramCall(token,'sendPhoto',{chat_id:r.external_account_id,photo:r.payload_json?.photo_file_id,caption:r.caption})
    :await telegramCall(token,'sendMessage',{chat_id:r.external_account_id,text:r.caption});
   externalId=String(result.message_id);
  }else if(r.platform==='linkedin'){
   if(!r.access_token_ciphertext)throw new Error('LinkedIn OAuth credential missing');
   externalId=await publishLinkedIn(r,decryptSecret(r.access_token_ciphertext));
  }else if(r.platform==='youtube'){
   if(!r.access_token_ciphertext)throw new Error('YouTube OAuth credential missing');
   externalId=await publishYouTube(r,decryptSecret(r.access_token_ciphertext),googleHelpers);
  }else if(r.platform==='threads'){
   if(!r.access_token_ciphertext)throw new Error('Threads OAuth credential missing');
   externalId=await publishThreads(r,decryptSecret(r.access_token_ciphertext));
  }else if(r.platform==='pinterest'){
   if(!r.access_token_ciphertext)throw new Error('Pinterest OAuth credential missing');
   externalId=await publishPinterest(r,decryptSecret(r.access_token_ciphertext));
  }else if(r.platform==='google_business_profile'){
   if(!r.access_token_ciphertext)throw new Error('Google Business Profile OAuth credential missing');
   externalId=await publishGBP(r,decryptSecret(r.access_token_ciphertext),googleHelpers);
  }else{
   if(!r.access_token_ciphertext)throw new Error('Meta OAuth credential missing');
   externalId=await publishMeta(r,decryptSecret(r.access_token_ciphertext));
  }
  await query("UPDATE publish_attempts SET state='confirmed',finished_at=now() WHERE publishing_job_id=$1 AND attempt_no=$2",[r.id,attemptNo]);
  await query("UPDATE publishing_jobs SET status='published' WHERE id=$1",[r.id]);
  await query("UPDATE calendar_entries SET status='published' WHERE id=$1",[r.calendar_entry_id]);
  await query('INSERT INTO publishing_logs(publishing_job_id,response_summary,external_post_id) VALUES($1,$2,$3)',[r.id,r.platform+' publish confirmed',externalId]);
  if(r.platform==='facebook'||r.platform==='instagram')await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES(NULL,'meta.publish.confirmed','publishing_job',$1,$2)",[r.id,JSON.stringify({platform:r.platform,externalPostId:externalId})]);
  if(r.platform==='linkedin')await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES(NULL,'linkedin.publish.confirmed','publishing_job',$1,$2)",[r.id,JSON.stringify({platform:r.platform,externalPostId:externalId})]);
  if(r.platform==='youtube')await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES(NULL,'youtube.publish.confirmed','publishing_job',$1,$2)",[r.id,JSON.stringify({platform:r.platform,externalPostId:externalId})]);
  if(r.platform==='threads')await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES(NULL,'threads.publish.confirmed','publishing_job',$1,$2)",[r.id,JSON.stringify({platform:r.platform,externalPostId:externalId})]);
  if(r.platform==='pinterest')await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES(NULL,'pinterest.publish.confirmed','publishing_job',$1,$2)",[r.id,JSON.stringify({platform:r.platform,externalPostId:externalId})]);
  if(r.platform==='google_business_profile')await query("INSERT INTO audit_logs(actor,action,target_type,target_id,metadata) VALUES(NULL,'gbp.publish.confirmed','publishing_job',$1,$2)",[r.id,JSON.stringify({platform:r.platform,externalPostId:externalId})]);
 }catch(e){
  const ambiguous=e.name==='TypeError'||/fetch failed|network|timeout/i.test(e.message);
  await query("UPDATE publish_attempts SET state=$3,finished_at=now() WHERE publishing_job_id=$1 AND attempt_no=$2",[r.id,attemptNo,ambiguous?'ambiguous':'failed']);
  const status=ambiguous?'ambiguous':(/token|permission|OAuth|credential/i.test(e.message)?'needs_reauth':'failed');
  await query('UPDATE publishing_jobs SET status=$2 WHERE id=$1',[r.id,status]);
  await query('INSERT INTO publishing_logs(publishing_job_id,response_summary,error_code) VALUES($1,$2,$3)',[r.id,e.message,String(e.code||'PUBLISH_ERROR')]);
  if(status==='failed'&&attemptNo<3)throw e;
 }
},{connection,concurrency:3,settings:{backoffStrategy:(attemptsMade,type)=>{if(type!=='maypilot-staggered')return -1;return [60000,300000][attemptsMade-1]??-1;}}});
worker.on('failed',(job,err)=>console.error('Publish job failed',job?.id,err.message));
console.log('MAYPILOT multi-platform publishing worker started');
