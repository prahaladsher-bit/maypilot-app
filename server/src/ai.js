import { GoogleGenerativeAI } from '@google/generative-ai';
import { query } from './db.js';
export async function generateTelegramCaption({workspace,brand,brief}) {
 if(!process.env.GEMINI_API_KEY) throw new Error('Gemini API key is not configured');
 const genAI=new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
 const modelName=process.env.GEMINI_MODEL || 'gemini-3.8-flash';
 const model=genAI.getGenerativeModel({model:modelName});
 const prompt=`You write accurate Telegram social posts. Use only facts supplied below; never invent prices, discounts, statistics, dates or guarantees.
Language: ${brand.language}
Brand: ${brand.name}
Services: ${brand.services}
Tone: ${brand.voice}
Audience: ${brand.audience}
Brief: ${brief}
Return only the post caption. Keep text within 4096 characters.`;
 let result;
 const maxRetries=3;
 for(let attempt=1;attempt<=maxRetries+1;attempt++){
  const startedAt=Date.now();
  try{
   result=await model.generateContent(prompt);
   break;
  }catch(error){
   const latencyMs=Date.now()-startedAt;
   const message=String(error?.message||error||'Gemini request failed').slice(0,1000);
   const match=message.match(/(?:HTTP\\s*)?\\b(429|5\\d\\d)\\b/i);
   const status=Number(error?.status||error?.statusCode||error?.response?.status||match?.[1])||null;
   console.error(JSON.stringify({event:'gemini.call_failed',provider:'google_gemini',model:modelName,http_status:status,error_message:message,attempt,latency_ms:latencyMs}));
   const retryable=status===429||(status!==null&&status>=500&&status<=599);
   if(!retryable||attempt>maxRetries){
    if(retryable){
     const busyError=new Error('Gemini is temporarily busy. Please try again shortly.');
     busyError.code='provider_busy';
     busyError.status=status;
     busyError.provider='google_gemini';
     busyError.model=modelName;
     throw busyError;
    }
    throw error;
   }
   const baseDelay=1000*Math.pow(2,attempt-1);
   const jitter=0.8+Math.random()*0.4;
   await new Promise(resolve=>setTimeout(resolve,Math.round(baseDelay*jitter)));
  }
 }
 const caption=result.response.text().trim();
 const usage=result.response.usageMetadata || {};
 await query(`INSERT INTO usage_events(organization_id,workspace_id,provider,model,input_units,output_units,cost_inr)
 VALUES($1,$2,'google_gemini',$3,$4,$5,NULL)`,
 [workspace.organization_id,workspace.id,modelName,usage.promptTokenCount||null,usage.candidatesTokenCount||null]);
 return {caption,model:modelName,usage};
}
