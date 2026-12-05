import { query } from './db.js';

export async function generateGroqCaption({workspace,brand,brief}) {
 if(!process.env.GROQ_API_KEY) throw new Error('Groq API key is not configured');
 const modelName=process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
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
   const response=await fetch('https://api.groq.com/openai/v1/chat/completions',{
    method:'POST',
    headers:{'content-type':'application/json','authorization':`Bearer ${process.env.GROQ_API_KEY}`},
    body:JSON.stringify({model:modelName,messages:[{role:'user',content:prompt}],temperature:0.7,max_tokens:1024}),
    signal:AbortSignal.timeout(requestTimeoutMs)
   });
   const body=await response.json().catch(()=>({}));
   if(!response.ok){
    const error=new Error(body.error?.message||`Groq HTTP ${response.status}`);
    error.status=response.status;
    throw error;
   }
   const caption=(body.choices?.[0]?.message?.content||'').trim();
   if(!caption)throw new Error('Groq returned an empty caption');
   generated={caption,usage:body.usage||{}};
   break;
  }catch(error){
   const latencyMs=Date.now()-startedAt;
   const message=String(error?.message||error||'Groq request failed').slice(0,1000);
   const status=Number(error?.status||error?.statusCode||error?.response?.status)||null;
   console.error(JSON.stringify({event:'groq.call_failed',provider:'groq',model:modelName,http_status:status,error_message:message,attempt,latency_ms:latencyMs}));
   const timedOut=error?.name==='TimeoutError'||error?.name==='AbortError'||/timed?\s*out|aborted/i.test(message);
   const retryable=timedOut||status===429||(status!==null&&status>=500&&status<=599);
   if(!retryable||attempt>maxRetries){
    if(retryable){
     const busyError=new Error('Groq is temporarily busy. Please try again shortly.');
     busyError.code='provider_busy';busyError.status=status;busyError.provider='groq';busyError.model=modelName;busyError.cause=error;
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
 VALUES($1,$2,'groq',$3,$4,$5,NULL)`,
 [workspace.organization_id,workspace.id,modelName,usage.prompt_tokens||null,usage.completion_tokens||null]);
 return {caption:generated.caption,model:modelName,usage};
}
