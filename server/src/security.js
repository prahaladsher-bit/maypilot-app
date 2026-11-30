import crypto from 'node:crypto';
const key = () => {
 const raw = process.env.TOKEN_ENCRYPTION_KEY || '';
 const buf = Buffer.from(raw, 'base64');
 if (buf.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
 return buf;
};
export function encryptSecret(value) {
 const iv = crypto.randomBytes(12);
 const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
 const encrypted = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
 return [iv.toString('base64'),cipher.getAuthTag().toString('base64'),encrypted.toString('base64')].join('.');
}
export function decryptSecret(value) {
 const [iv,tag,data] = value.split('.');
 const decipher = crypto.createDecipheriv('aes-256-gcm',key(),Buffer.from(iv,'base64'));
 decipher.setAuthTag(Buffer.from(tag,'base64'));
 return Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString('utf8');
}
