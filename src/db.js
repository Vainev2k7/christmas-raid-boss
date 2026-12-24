'use strict';
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

pool.on('error', (err) => {
  console.error('Unexpected PostgreSQL idle client error:', err.message);
});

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

async function init(maxHp, isExpired = false) {
  if (!Number.isSafeInteger(maxHp) || maxHp <= 0) {
    throw new Error(`BOSS_HP không hợp lệ: ${maxHp}`);
  }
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
      created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      reviewed_at TIMESTAMPTZ
    );
    ALTER TABLE submissions DROP CONSTRAINT IF EXISTS submissions_image_hash_key;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_image_hash_active ON submissions (image_hash) WHERE status <> 'TuChoi';
    CREATE INDEX IF NOT EXISTS idx_sub_discord ON submissions (discord_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sub_status ON submissions (status, created_at);
  `);

  await tx(async (c) => {
    await c.query(
      `INSERT INTO event_state (id, max_hp, hp) VALUES (1, $1, $1) ON CONFLICT (id) DO NOTHING`,
      [maxHp]
    );
    const ev = (await c.query('SELECT * FROM event_state WHERE id = 1 FOR UPDATE')).rows[0];
    const dealt = Number(
      (await c.query(`SELECT COALESCE(SUM(applied_damage), 0)::bigint AS dmg FROM submissions WHERE status = 'DaTinh'`)).rows[0].dmg
    );
    const newHp = Math.max(0, maxHp - dealt);
    if (Number(ev.max_hp) !== maxHp || Number(ev.hp) !== newHp) {
      await c.query(
        `UPDATE event_state
         SET max_hp = $1::bigint,
             hp = $2::bigint,
             ended_at = CASE
               WHEN $2::bigint > 0 AND end_reason = 'BossDefeated' THEN NULL
               WHEN $2::bigint <= 0 AND ended_at IS NULL THEN now()
               ELSE ended_at
             END,
             end_reason = CASE
               WHEN $2::bigint > 0 AND end_reason = 'BossDefeated' THEN NULL
               WHEN $2::bigint <= 0 AND end_reason IS NULL THEN 'BossDefeated'
               ELSE end_reason
             END
         WHERE id = 1`,
        [maxHp, newHp]
      );
      if (newHp > 0) {
        await c.query(`UPDATE submissions SET is_kill = FALSE WHERE status = 'DaTinh' AND is_kill = TRUE`);
        if (!isExpired && ev.end_reason === 'BossDefeated') {
          await c.query(`UPDATE submissions SET status = 'ChoDuyet', reviewed_at = NULL WHERE status = 'HetSuKien'`);
        }
      } else {
        await c.query(`UPDATE submissions SET status = 'HetSuKien', reviewed_at = COALESCE(reviewed_at, now()) WHERE status = 'ChoDuyet'`);
      }
    }
  });
}

module.exports = { pool, init, tx };
