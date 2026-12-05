import { query } from './db.js';
import { generateGroqCaption } from './groq.js';

export async function generateTelegramCaption({workspace,brand,brief}) {
 // Caption provider: explicit AI_PROVIDER wins; otherwise Groq is used when
 // GROQ_API_KEY is set, else Gemini (legacy). Groq is the default once its
 // key exists, so the swap needs no code change after the key is added.
 const requested=(process.env.AI_PROVIDER||'').toLowerCase();
 if(requested==='groq'||(!requested&&process.env.GROQ_API_KEY)) return generateGroqCaption({workspace,brand,brief});
 if(!process.env.GEMINI_API_KEY) throw new Error('Gemini API key is not configured');
 const modelName=process.env.GEMINI_MODEL || 'gemini-3.8-flash';
 const prompt=`You write accurate Telegram social posts. Use only facts supplied below; never invent prices, discounts, statistics, dates or guarantees.
Language: ${brand.language}
Brand: ${brand.name}
Services: ${brand.services}
Tone: ${brand.voice}
Audience: ${brand.audience}
Brief: ${brief}
Return only the post caption. Keep text within 4096 characters.`;
 let generated=null;
 const maxRetries=3;
 const requestTimeoutMs=20000;
 for(let attempt=1;attempt<=maxRetries+1;attempt++){
  const startedAt=Date.now();
  try{
   const response=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`,{
    method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({contents:[{role:'user',parts:[{text:prompt}]}]}),
    signal:AbortSignal.timeout(requestTimeoutMs)
   });
   const body=await response.json().catch(()=>({}));
   if(!response.ok){
    const error=new Error(body.error?.message||`Gemini HTTP ${response.status}`);
    error.status=response.status;
    throw error;
   }
   generated={caption:(body.candidates?.[0]?.content?.parts||[]).map(part=>part.text||'').join('').trim(),usage:body.usageMetadata||{}};
   if(!generated.caption)throw new Error('Gemini returned an empty caption');
   break;
  }catch(error){
   const latencyMs=Date.now()-startedAt;
   const message=String(error?.message||error||'Gemini request failed').slice(0,1000);
   const status=Number(error?.status||error?.statusCode||error?.response?.status)||null;
   console.error(JSON.stringify({event:'gemini.call_failed',provider:'google_gemini',model:modelName,http_status:status,error_message:message,attempt,latency_ms:latencyMs}));
   const timedOut=error?.name==='TimeoutError'||error?.name==='AbortError'||/timed?\s*out|aborted/i.test(message);
   const retryable=timedOut||status===429||(status!==null&&status>=500&&status<=599);
   if(!retryable||attempt>maxRetries){
    if(retryable){
     const busyError=new Error('Gemini is temporarily busy. Please try again shortly.');
     busyError.code='provider_busy';busyError.status=status;busyError.provider='google_gemini';busyError.model=modelName;busyError.cause=error;
     throw busyError;
    }
    throw error;
   }
   const baseDelay=1000*Math.pow(2,attempt-1);
   await new Promise(resolve=>setTimeout(resolve,Math.round(baseDelay*(0.8+Math.random()*0.4))));
  }
 }
 const usage=generated.usage||{};
 await query(`INSERT INTO usage_events(organization_id,workspace_id,provider,model,input_units,output_units,cost_inr)
 VALUES($1,$2,'google_gemini',$3,$4,$5,NULL)`,
 [workspace.organization_id,workspace.id,modelName,usage.promptTokenCount||null,usage.candidatesTokenCount||null]);
 return {caption:generated.caption,model:modelName,usage};
}
