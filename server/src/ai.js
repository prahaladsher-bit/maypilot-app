import { GoogleGenerativeAI } from '@google/generative-ai';
import { query } from './db.js';
export async function generateTelegramCaption({workspace,brand,brief}) {
 if(!process.env.GEMINI_API_KEY) throw new Error('Gemini API key is not configured');
 const genAI=new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
 const modelName=process.env.GEMINI_MODEL || 'gemini-2.0-flash';
 const model=genAI.getGenerativeModel({model:modelName});
 const prompt=`You write accurate Telegram social posts. Use only facts supplied below; never invent prices, discounts, statistics, dates or guarantees.
Language: ${brand.language}
Brand: ${brand.name}
Services: ${brand.services}
Tone: ${brand.voice}
Audience: ${brand.audience}
Brief: ${brief}
Return only the post caption. Keep text within 4096 characters.`;
 const result=await model.generateContent(prompt);
 const caption=result.response.text().trim();
 const usage=result.response.usageMetadata || {};
 await query(`INSERT INTO usage_events(organization_id,workspace_id,provider,model,input_units,output_units,cost_inr)
 VALUES($1,$2,'google_gemini',$3,$4,$5,NULL)`,
 [workspace.organization_id,workspace.id,modelName,usage.promptTokenCount||null,usage.candidatesTokenCount||null]);
 return {caption,model:modelName,usage};
}
