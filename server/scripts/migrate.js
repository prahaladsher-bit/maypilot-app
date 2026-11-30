import 'dotenv/config';
import pg from 'pg';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const { Pool } = pg;
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' } : undefined });
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../migrations');
try {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await fs.readdir(dir)).filter(x => /^\d+_.+\.sql$/.test(x)).sort();
  for (const filename of files) {
    const seen = await pool.query('SELECT 1 FROM schema_migrations WHERE filename=$1', [filename]);
    if (seen.rowCount) { console.log(`skip ${filename}`); continue; }
    const sql = await fs.readFile(path.join(dir, filename), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(filename) VALUES($1)', [filename]);
      await client.query('COMMIT');
      console.log(`applied ${filename}`);
    } catch (e) { await client.query('ROLLBACK'); throw new Error(`${filename}: ${e.message}`); }
    finally { client.release(); }
  }
} finally { await pool.end(); }
