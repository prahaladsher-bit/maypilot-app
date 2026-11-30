import pg from 'pg';
import dotenv from 'dotenv';
dotenv.config();
const { Pool } = pg;
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Supabase (pooler and direct) requires SSL. Set DATABASE_SSL=true on Render.
  // Matches server/scripts/migrate.js.
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' } : undefined,
});
export async function query(text, params=[]) { return pool.query(text, params); }
