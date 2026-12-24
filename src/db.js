'use strict';
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

async function init(maxHp) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS event_state (
      id INT PRIMARY KEY CHECK (id = 1),
      max_hp BIGINT NOT NULL,
      hp BIGINT NOT NULL CHECK (hp >= 0),
      ended_at TIMESTAMPTZ,
      end_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS submissions (
      id SERIAL PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      discord TEXT NOT NULL,
      discord_key TEXT NOT NULL,
      ingame TEXT NOT NULL,
      game TEXT NOT NULL CHECK (game IN ('arcaea','phigros')),
      image BYTEA NOT NULL,
      image_mime TEXT NOT NULL,
      image_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ChoDuyet'
        CHECK (status IN ('ChoDuyet','DaTinh','TuChoi','HetSuKien')),
      input_value TEXT,
      raw_damage BIGINT,
      capped_damage BIGINT,
      applied_damage BIGINT,
      multiplier TEXT,
      exp BIGINT,
      is_kill BOOLEAN NOT NULL DEFAULT FALSE,
      hp_before BIGINT,
      hp_after BIGINT,
      reject_reason TEXT,
      ip TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ
    );
    ALTER TABLE submissions DROP CONSTRAINT IF EXISTS submissions_image_hash_key;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_image_hash_active ON submissions (image_hash) WHERE status <> 'TuChoi';
    CREATE INDEX IF NOT EXISTS idx_sub_discord ON submissions (discord_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sub_status ON submissions (status, created_at);
  `);
  await pool.query(
    `INSERT INTO event_state (id, max_hp, hp) VALUES (1, $1, $1) ON CONFLICT (id) DO NOTHING`,
    [maxHp]
  );
  await pool.query(
    `WITH dealt AS (
       SELECT COALESCE(SUM(applied_damage), 0)::bigint AS dmg FROM submissions WHERE status = 'DaTinh'
     )
     UPDATE event_state
     SET max_hp = $1,
         hp = GREATEST(0, $1 - (SELECT dmg FROM dealt)),
         ended_at = CASE
           WHEN $1 - (SELECT dmg FROM dealt) > 0 AND end_reason = 'BossDefeated' THEN NULL
           WHEN $1 - (SELECT dmg FROM dealt) <= 0 AND ended_at IS NULL THEN now()
           ELSE ended_at
         END,
         end_reason = CASE
           WHEN $1 - (SELECT dmg FROM dealt) > 0 AND end_reason = 'BossDefeated' THEN NULL
           WHEN $1 - (SELECT dmg FROM dealt) <= 0 AND end_reason IS NULL THEN 'BossDefeated'
           ELSE end_reason
         END
     WHERE id = 1 AND max_hp <> $1`,
    [maxHp]
  );
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, init, tx };
