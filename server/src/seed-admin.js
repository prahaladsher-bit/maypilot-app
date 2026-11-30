import 'dotenv/config';
import bcrypt from 'bcrypt';
import { query, pool } from './db.js';
const email=process.env.ADMIN_EMAIL,password=process.env.ADMIN_PASSWORD;
if(!email||!password||password==='change-this-before-use')throw new Error('Set ADMIN_EMAIL and a strong ADMIN_PASSWORD in .env');
const hash=await bcrypt.hash(password,12);
await query(`INSERT INTO users(email,password_hash,full_name,platform_role) VALUES($1,$2,'MAYPILOT Super Admin','super_admin') ON CONFLICT(email) DO UPDATE SET platform_role='super_admin'`,[email,hash]);
console.log(`MAYPILOT Super Admin provisioned: ${email}. No public signup is enabled.`);
await pool.end();
