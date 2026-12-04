import 'dotenv/config';
import bcrypt from 'bcrypt';
import { query, pool } from './db.js';

// One-time admin password reset. The seed-admin upsert only sets
// platform_role on conflict, so it can NOT change an existing admin's
// password — this script does the UPDATE instead.
// Run once via a temporary build-command addition:
//   npm ci --legacy-peer-deps && npm run migrate && npm run reset-admin-password
// then remove it from the build command. Reads the new password from the
// ADMIN_PASSWORD env var (Render dashboard) — never from chat or code.
const email = process.env.ADMIN_EMAIL, password = process.env.ADMIN_PASSWORD;
if (!email || !password || password === 'change-this-before-use') throw new Error('Set ADMIN_EMAIL and a strong ADMIN_PASSWORD in .env');
const hash = await bcrypt.hash(password, 12);
const { rowCount } = await query(
  `UPDATE users SET password_hash=$2 WHERE email=$1 AND platform_role='super_admin' RETURNING id`,
  [email, hash]
);
if (!rowCount) throw new Error(`No super_admin user found for ${email}`);
console.log(`MAYPILOT Super Admin password reset: ${email}.`);
await pool.end();
