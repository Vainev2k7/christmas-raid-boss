'use strict';
const crypto = require('crypto');
const { pool, tx } = require('./db');
const { computeDamage, rollDrop, expFor } = require('./game');

const cfg = {
  maxHp: Number(process.env.BOSS_HP || 50_000_000),
  eventEnd: new Date(process.env.EVENT_END || '2026-12-25T23:59:00+07:00'),
  cooldownMs: Number(process.env.COOLDOWN_SECONDS || 300) * 1000,
};

class UserError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[crypto.randomInt(alphabet.length)];
  return 'XMAS-' + s;
}

const normKey = (s) => s.trim().toLowerCase();

async function getState(client = pool) {
  const { rows } = await client.query('SELECT * FROM event_state WHERE id = 1');
  const st = rows[0];
  const now = new Date();
  let open = true, reason = null;
  if (Number(st.hp) <= 0) { open = false; reason = 'BossDefeated'; }
  else if (now >= cfg.eventEnd) { open = false; reason = 'TimeUp'; }
  return {
    maxHp: Number(st.max_hp), hp: Number(st.hp), open, reason,
    eventEnd: cfg.eventEnd.toISOString(), endedAt: st.ended_at, cooldownSeconds: cfg.cooldownMs / 1000,
  };
}

async function createSubmission({ discord, ingame, game, image, mime, ip }) {
  discord = String(discord || '').trim();
  ingame = String(ingame || '').trim();
  if (!discord || discord.length > 64) throw new UserError('Tên Discord bắt buộc, tối đa 64 ký tự');
  if (!ingame || ingame.length > 64) throw new UserError('Tên game bắt buộc, tối đa 64 ký tự');
  if (!['arcaea', 'phigros'].includes(game)) throw new UserError('Chọn Arcaea hoặc Phigros');
  if (!image || !image.length) throw new UserError('Cần ảnh chụp kết quả');
  const hash = crypto.createHash('sha256').update(image).digest('hex');
  const key = normKey(discord);

  return tx(async (c) => {
    const st = await getState(c);
    if (!st.open) throw new UserError(st.reason === 'BossDefeated' ? 'Boss đã bị hạ, event kết thúc' : 'Event đã hết hạn', 403);
    // Khoá theo người chơi để kiểm tra delay không bị race.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const last = await c.query(
      'SELECT created_at FROM submissions WHERE discord_key = $1 ORDER BY created_at DESC LIMIT 1', [key]);
    if (last.rows[0]) {
      const wait = cfg.cooldownMs - (Date.now() - new Date(last.rows[0].created_at).getTime());
      if (wait > 0) throw new UserError(`Vui lòng chờ ${Math.ceil(wait / 1000)} giây nữa mới được submit tiếp`, 429);
    }
    const dup = await c.query(`SELECT 1 FROM submissions WHERE image_hash = $1 AND status <> 'TuChoi'`, [hash]);
    if (dup.rowCount) throw new UserError('Ảnh này đã được submit trước đó', 409);
    const code = newCode();
    await c.query(
      `INSERT INTO submissions (code, discord, discord_key, ingame, game, image, image_mime, image_hash, ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [code, discord, key, ingame, game, image, mime, hash, ip || null]);
    return { code };
  }).catch((e) => {
    if (e.code === '23505' && /image_hash/.test(e.constraint || '')) throw new UserError('Ảnh này đã được submit trước đó', 409);
    throw e;
  });
}

async function approve(id, { game, value }, rand) {
  return tx(async (c) => {
    const ev = (await c.query('SELECT * FROM event_state WHERE id = 1 FOR UPDATE')).rows[0];
    const sub = (await c.query('SELECT id, status, game FROM submissions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!sub) throw new UserError('Không tìm thấy lượt submit', 404);
    if (sub.status !== 'ChoDuyet') throw new UserError(`Lượt này đã ở trạng thái ${sub.status}`, 409);
    const hp = Number(ev.hp);
    if (hp <= 0) throw new UserError('Boss đã chết', 409);
    game = game || sub.game;
    let dmg;
    try { dmg = computeDamage(game, value); } catch (e) { throw new UserError(e.message); }
    const applied = Math.min(dmg.capped, hp);
    const isKill = applied === hp;
    const drop = rollDrop(rand);
    const exp = expFor(applied, drop);
    const hpAfter = hp - applied;
    await c.query('UPDATE event_state SET hp = $1 WHERE id = 1', [hpAfter]);
    await c.query(
      `UPDATE submissions SET status='DaTinh', game=$2, input_value=$3, raw_damage=$4, capped_damage=$5,
         applied_damage=$6, multiplier=$7, exp=$8, is_kill=$9, hp_before=$10, hp_after=$11, reviewed_at=now()
       WHERE id=$1`,
      [id, game, String(value), dmg.raw, dmg.capped, applied, drop.label, exp, isKill, hp, hpAfter]);
    if (isKill) {
      await c.query(`UPDATE event_state SET ended_at = now(), end_reason = 'BossDefeated' WHERE id = 1`);
      await c.query(`UPDATE submissions SET status='HetSuKien', reviewed_at=now() WHERE status='ChoDuyet'`);
    }
    return { raw: dmg.raw, capped: dmg.capped, applied, multiplier: drop.label, exp, isKill, hpAfter };
  });
}

async function reject(id, reason) {
  const r = await pool.query(
    `UPDATE submissions SET status='TuChoi', reject_reason=$2, reviewed_at=now()
     WHERE id=$1 AND status='ChoDuyet' RETURNING id`, [id, String(reason || '').slice(0, 200) || null]);
  if (!r.rowCount) throw new UserError('Không tìm thấy hoặc lượt đã được xử lý', 409);
}

async function cancelByCode(code) {
  const clean = String(code || '').trim().toUpperCase();
  const r = await pool.query(
    `DELETE FROM submissions WHERE code = $1 AND status = 'ChoDuyet' RETURNING code`,
    [clean]
  );
  if (!r.rowCount) throw new UserError('Không thể huỷ: mã không tồn tại hoặc lượt đã được admin xử lý', 409);
  return { ok: true, code: r.rows[0].code };
}

async function undoApprove(id) {
  return tx(async (c) => {
    const ev = (await c.query('SELECT * FROM event_state WHERE id = 1 FOR UPDATE')).rows[0];
    const sub = (await c.query('SELECT id, status, applied_damage, is_kill FROM submissions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!sub) throw new UserError('Không tìm thấy lượt submit', 404);
    if (sub.status !== 'DaTinh') throw new UserError(`Chỉ hoàn tác được lượt Đã tính (hiện tại: ${sub.status})`, 409);

    const newHp = Math.min(Number(ev.max_hp), Number(ev.hp) + Number(sub.applied_damage || 0));
    await c.query(
      `UPDATE event_state
       SET hp = $1::bigint,
           ended_at = CASE WHEN $1::bigint > 0 AND end_reason = 'BossDefeated' THEN NULL ELSE ended_at END,
           end_reason = CASE WHEN $1::bigint > 0 AND end_reason = 'BossDefeated' THEN NULL ELSE end_reason END
       WHERE id = 1`,
      [newHp]
    );
    await c.query(
      `UPDATE submissions
       SET status = 'ChoDuyet', input_value = NULL, raw_damage = NULL, capped_damage = NULL,
           applied_damage = NULL, multiplier = NULL, exp = NULL, is_kill = FALSE,
           hp_before = NULL, hp_after = NULL, reviewed_at = NULL
       WHERE id = $1`,
      [id]
    );
    if (sub.is_kill && newHp > 0) {
      await c.query(`UPDATE submissions SET status = 'ChoDuyet', reviewed_at = NULL WHERE status = 'HetSuKien'`);
    }
    return { ok: true, hpAfter: newHp };
  });
}

async function lookup(code) {
  const { rows } = await pool.query(
    `SELECT code, discord, ingame, game, status, applied_damage, raw_damage, multiplier, exp, is_kill,
            reject_reason, created_at, reviewed_at FROM submissions WHERE code = $1`,
    [String(code || '').trim().toUpperCase()]);
  return rows[0] || null;
}

async function leaderboard(limit = 50) {
  const { rows } = await pool.query(
    `SELECT (array_agg(discord ORDER BY created_at DESC))[1] AS discord,
            (array_agg(ingame ORDER BY created_at DESC))[1] AS ingame,
            SUM(applied_damage)::bigint AS damage, SUM(exp)::bigint AS exp, COUNT(*)::int AS hits,
            BOOL_OR(is_kill) AS killer
     FROM submissions WHERE status = 'DaTinh'
     GROUP BY discord_key ORDER BY damage DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({ ...r, damage: Number(r.damage), exp: Number(r.exp) }));
}

module.exports = { cfg, UserError, getState, createSubmission, approve, reject, cancelByCode, undoApprove, lookup, leaderboard };
