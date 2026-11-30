export async function telegramCall(token, method, payload) {
 const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
  method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(payload)
 });
 const body=await response.json();
 if(!response.ok || !body.ok) {
  const error=new Error(body.description || 'Telegram API error');
  error.telegramCode=body.error_code || response.status;
  throw error;
 }
 return body.result;
}
export async function verifyTelegram(token, chatId) {
 const me=await telegramCall(token,'getMe',{});
 const chat=await telegramCall(token,'getChat',{chat_id:chatId});
 return {bot:me,chat};
}
