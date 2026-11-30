import 'dotenv/config';
import { Worker } from 'bullmq';
import { connection } from './queue.js';
import { query } from './db.js';
import { decryptSecret } from './security.js';
import { telegramCall } from './telegram.js';

const worker=new Worker('telegram-publish',async job=>{
 const globalPause=await query("SELECT setting_value FROM platform_settings WHERE setting_key='global_publishing_paused'");
 if(globalPause.rows[0]?.setting_value===true || globalPause.rows[0]?.setting_value==='true'){await query("UPDATE publishing_jobs SET status='paused' WHERE id=$1 AND status IN ('scheduled','queued')",[job.data.jobId]);return;}
 const platformGate=await query("SELECT publishing_enabled FROM platform_controls WHERE platform='telegram'");
 if(!platformGate.rows[0]?.publishing_enabled){await query("UPDATE publishing_jobs SET status='paused' WHERE id=$1 AND status IN ('scheduled','queued')",[job.data.jobId]);return;}
 const {rows}=await query(`SELECT j.*,c.workspace_id,c.version_no,c.content_variant_id,w.paused,sa.external_account_id,scred.encrypted_bot_token,v.format,v.payload_json,ver.caption
 FROM publishing_jobs j JOIN calendar_entries c ON c.id=j.calendar_entry_id JOIN workspaces w ON w.id=c.workspace_id
 JOIN content_variants v ON v.id=c.content_variant_id JOIN content_versions ver ON ver.content_variant_id=v.id AND ver.version_no=c.version_no
 JOIN social_accounts sa ON sa.workspace_id=w.id AND sa.platform='telegram' AND sa.status='active'
 JOIN social_credentials scred ON scred.social_account_id=sa.id
 JOIN platform_controls pc ON pc.platform=j.platform AND pc.publishing_enabled=true
 JOIN approvals a ON a.content_variant_id=v.id AND a.version_no=c.version_no AND a.status='approved'
 WHERE j.id=$1`,[job.data.jobId]);
 if(!rows[0])throw new Error('Missing approved content or Telegram account');
 const r=rows[0]; if(r.paused){await query("UPDATE publishing_jobs SET status='paused' WHERE id=$1",[r.id]);return;}
 if(r.status==='cancelled'||r.status==='published')return;
 const attemptNo=r.attempts+1;
 await query('INSERT INTO publish_attempts(publishing_job_id,attempt_no,state) VALUES($1,$2,\'started\')',[r.id,attemptNo]);
 await query("UPDATE publishing_jobs SET status='publishing',attempts=$2 WHERE id=$1",[r.id,attemptNo]);
 try{
  const token=decryptSecret(r.encrypted_bot_token);
  let result;
  if(r.format==='photo'){
   const photo=r.payload_json?.photo_file_id;
   if(!photo)throw new Error('Photo format needs a Telegram file_id');
   result=await telegramCall(token,'sendPhoto',{chat_id:r.external_account_id,photo,caption:r.caption});
  } else result=await telegramCall(token,'sendMessage',{chat_id:r.external_account_id,text:r.caption});
  await query("UPDATE publish_attempts SET state='confirmed',finished_at=now() WHERE publishing_job_id=$1 AND attempt_no=$2",[r.id,attemptNo]);
  await query("UPDATE publishing_jobs SET status='published' WHERE id=$1",[r.id]);
  await query("UPDATE calendar_entries SET status='published' WHERE id=$1",[r.calendar_entry_id]);
  await query('INSERT INTO publishing_logs(publishing_job_id,response_summary,external_post_id) VALUES($1,$2,$3)',[r.id,'Telegram publish confirmed',String(result.message_id)]);
 }catch(e){
  const ambiguous=e.name==='TypeError' || /fetch failed|network|timeout/i.test(e.message);
  await query("UPDATE publish_attempts SET state=$3,finished_at=now() WHERE publishing_job_id=$1 AND attempt_no=$2",[r.id,attemptNo,ambiguous?'ambiguous':'failed']);
  const status=ambiguous?'ambiguous':(e.telegramCode===401||e.telegramCode===403?'needs_reauth':'failed');
  await query('UPDATE publishing_jobs SET status=$2 WHERE id=$1',[r.id,status]);
  await query('INSERT INTO publishing_logs(publishing_job_id,response_summary,error_code) VALUES($1,$2,$3)',[r.id,e.message,String(e.telegramCode||'PUBLISH_ERROR')]);
  if(status==='failed' && attemptNo<3)throw e;
 }
},{connection,concurrency:3,settings:{backoffStrategy:(attemptsMade,type)=>{if(type!=='maypilot-staggered')return -1;return [60000,300000][attemptsMade-1]??-1;}}});
worker.on('failed',(job,err)=>console.error('Publish job failed',job?.id,err.message));
console.log('MAYPILOT Telegram publishing worker started');
