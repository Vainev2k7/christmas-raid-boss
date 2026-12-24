'use strict';
const crypto = require('crypto');
const sharp = require('sharp');
const { pool, tx } = require('./db');
const { computeDamage, rollDrop, expFor } = require('./game');

function loadConfig() {
  const maxHp = Number(process.env.BOSS_HP || 50_000_000);
  if (!Number.isSafeInteger(maxHp) || maxHp <= 0) {
    throw new Error(`Biến môi trường BOSS_HP không hợp lệ: ${process.env.BOSS_HP}`);
  }
  const eventEnd = new Date(process.env.EVENT_END || '2026-12-25T23:59:00+07:00');
  if (Number.isNaN(eventEnd.getTime())) {
    throw new Error(`Biến môi trường EVENT_END không hợp lệ: ${process.env.EVENT_END}`);
  }
  const cooldownSec = Number(process.env.COOLDOWN_SECONDS ?? 300);
  if (!Number.isFinite(cooldownSec) || cooldownSec < 0) {
    throw new Error(`Biến môi trường COOLDOWN_SECONDS không hợp lệ: ${process.env.COOLDOWN_SECONDS}`);
  }
  return { maxHp, eventEnd, cooldownMs: Math.round(cooldownSec * 1000) };
}

const cfg = loadConfig();

class UserError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

function newCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[crypto.randomInt(alphabet.length)];
  return 'XMAS-' + s;
}

const cleanText = (s) => String(s ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '').replace(/\s+/g, ' ').trim();
const normKey = (s) => cleanText(s).replace(/^@+/, '').toLowerCase();

function hasValidImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return true;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // WEBP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

async function prepareImage(rawBuffer) {
  if (!hasValidImageMagic(rawBuffer)) {
    throw new UserError('Chỉ nhận ảnh PNG, JPEG hoặc WEBP hợp lệ');
  }
  const hash = crypto.createHash('sha256').update(rawBuffer).digest('hex');
  try {
    const compressed = await sharp(rawBuffer, { limitInputPixels: 40_000_000 })
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    return { data: compressed, mime: 'image/webp', hash };
  } catch {
    throw new UserError('Ảnh bị lỗi hoặc không đọc được, vui lòng chọn ảnh khác');
  }
}

async function finalizeIfExpired() {
  if (Date.now() < cfg.eventEnd.getTime()) return false;
  const { rows } = await pool.query(
    `SELECT (ended_at IS NULL OR EXISTS (SELECT 1 FROM submissions WHERE status = 'ChoDuyet')) AS needs
     FROM event_state WHERE id = 1`
  );
  if (rows[0]?.needs) {
    await tx(async (c) => {
      await c.query('SELECT id FROM event_state WHERE id = 1 FOR UPDATE');
      await c.query(
        `UPDATE event_state
         SET ended_at = COALESCE(ended_at, $1::timestamptz),
             end_reason = COALESCE(end_reason, 'TimeUp')
         WHERE id = 1`,
        [cfg.eventEnd.toISOString()]
      );
      await c.query(
        `UPDATE submissions SET status = 'HetSuKien', reviewed_at = COALESCE(reviewed_at, now())
         WHERE status = 'ChoDuyet'`
      );
    });
  }
  return true;
}

async function assertNotExpired() {
  if (await finalizeIfExpired()) {
    throw new UserError('Event đã hết hạn, mọi thao tác đã bị khoá', 403);
  }
}

async function getState(client = pool) {
  if (client === pool) await finalizeIfExpired();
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

async function createSubmission({ discord, ingame, game, image, ip }) {
  discord = cleanText(discord);
  ingame = cleanText(ingame);
  const key = normKey(discord);
  if (!discord || !key || discord.length > 64) throw new UserError('Tên Discord bắt buộc, tối đa 64 ký tự');
  if (!ingame || ingame.length > 64) throw new UserError('Tên game bắt buộc, tối đa 64 ký tự');
  if (!['arcaea', 'phigros'].includes(game)) throw new UserError('Chọn Arcaea hoặc Phigros');
  if (!image || !image.length) throw new UserError('Cần ảnh chụp kết quả');
  if (Date.now() >= cfg.eventEnd.getTime()) {
    await finalizeIfExpired();
    throw new UserError('Event đã hết hạn', 403);
  }

  const prepared = await prepareImage(image);

  return tx(async (c) => {
    // FOR SHARE chặn race với đòn kết liễu hoặc khoá hết hạn.
    const ev = (await c.query('SELECT * FROM event_state WHERE id = 1 FOR SHARE')).rows[0];
    if (Number(ev.hp) <= 0) throw new UserError('Boss đã bị hạ, event kết thúc', 403);
    if (Date.now() >= cfg.eventEnd.getTime()) throw new UserError('Event đã hết hạn', 403);

    // Khoá theo người chơi để kiểm tra delay không bị race.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const last = await c.query(
      `SELECT CEIL(EXTRACT(EPOCH FROM (created_at + ($2::bigint * interval '1 millisecond') - clock_timestamp())))::int AS wait_sec
       FROM submissions WHERE discord_key = $1 ORDER BY created_at DESC LIMIT 1`,
      [key, cfg.cooldownMs]
    );
    const waitSec = last.rows[0]?.wait_sec ?? 0;
    if (waitSec > 0) {
      throw new UserError(`Vui lòng chờ ${waitSec} giây nữa mới được submit tiếp`, 429);
    }

    const dup = await c.query(`SELECT 1 FROM submissions WHERE image_hash = $1 AND status <> 'TuChoi'`, [prepared.hash]);
    if (dup.rowCount) throw new UserError('Ảnh này đã được submit trước đó', 409);

    const code = newCode();
    await c.query(
      `INSERT INTO submissions (code, discord, discord_key, ingame, game, image, image_mime, image_hash, ip, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, clock_timestamp())`,
      [code, discord, key, ingame, game, prepared.data, prepared.mime, prepared.hash, ip || null]
    );
    return { code };
  }).catch((e) => {
    if (e.code === '23505' && /image_hash/.test(e.constraint || '')) throw new UserError('Ảnh này đã được submit trước đó', 409);
    throw e;
  });
}

async function approve(id, { game, value } = {}, rand) {
  await assertNotExpired();
  return tx(async (c) => {
    const ev = (await c.query('SELECT * FROM event_state WHERE id = 1 FOR UPDATE')).rows[0];
    if (Date.now() >= cfg.eventEnd.getTime()) throw new UserError('Event đã hết hạn, mọi thao tác đã bị khoá', 403);

    const sub = (await c.query('SELECT id, status, game FROM submissions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!sub) throw new UserError('Không tìm thấy lượt submit', 404);
    if (sub.status !== 'ChoDuyet') throw new UserError(`Lượt này đã ở trạng thái ${sub.status}`, 409);

    const dealt = Number(
      (await c.query(`SELECT COALESCE(SUM(applied_damage), 0)::bigint AS dmg FROM submissions WHERE status = 'DaTinh'`)).rows[0].dmg
    );
    const hp = Math.max(0, Number(ev.max_hp) - dealt);
    if (hp <= 0) throw new UserError('Boss đã chết', 409);

    const chosenGame = game || sub.game;
    let dmg;
    try { dmg = computeDamage(chosenGame, value); } catch (e) { throw new UserError(e.message); }

    const applied = Math.min(dmg.capped, hp);
    const hpAfter = hp - applied;
    const isKill = hpAfter === 0;
    const drop = rollDrop(rand);
    const exp = expFor(applied, drop);

    await c.query('UPDATE event_state SET hp = $1::bigint WHERE id = 1', [hpAfter]);
    await c.query(
      `UPDATE submissions SET status='DaTinh', game=$2, input_value=$3, raw_damage=$4, capped_damage=$5,
         applied_damage=$6, multiplier=$7, exp=$8, is_kill=$9, hp_before=$10, hp_after=$11, reviewed_at=now()
       WHERE id=$1`,
      [id, chosenGame, String(value).trim(), dmg.raw, dmg.capped, applied, drop.label, exp, isKill, hp, hpAfter]
    );
    if (isKill) {
      await c.query(`UPDATE event_state SET ended_at = now(), end_reason = 'BossDefeated' WHERE id = 1`);
      await c.query(`UPDATE submissions SET status='HetSuKien', reviewed_at=now() WHERE status='ChoDuyet'`);
    }
    return { raw: dmg.raw, capped: dmg.capped, applied, multiplier: drop.label, exp, isKill, hpAfter };
  });
}

async function reject(id, reason) {
  await assertNotExpired();
  const r = await pool.query(
    `UPDATE submissions SET status='TuChoi', reject_reason=$2, reviewed_at=now()
     WHERE id=$1 AND status='ChoDuyet' RETURNING id`,
    [id, cleanText(reason).slice(0, 200) || null]
  );
  if (!r.rowCount) throw new UserError('Không tìm thấy hoặc lượt đã được xử lý', 409);
}

async function cancelByCode(code) {
  await assertNotExpired();
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) throw new UserError('Mã submit không hợp lệ');
  const r = await pool.query(
    `DELETE FROM submissions WHERE code = $1 AND status = 'ChoDuyet' RETURNING code`,
    [clean]
  );
  if (!r.rowCount) throw new UserError('Không thể huỷ: mã không tồn tại hoặc lượt đã được admin xử lý', 409);
  return { ok: true, code: r.rows[0].code };
}

async function undoApprove(id) {
  await assertNotExpired();
  return tx(async (c) => {
    const ev = (await c.query('SELECT * FROM event_state WHERE id = 1 FOR UPDATE')).rows[0];
    if (Date.now() >= cfg.eventEnd.getTime()) throw new UserError('Event đã hết hạn, mọi thao tác đã bị khoá', 403);

    const sub = (await c.query('SELECT id, status FROM submissions WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!sub) throw new UserError('Không tìm thấy lượt submit', 404);
    if (sub.status !== 'DaTinh') throw new UserError(`Chỉ hoàn tác được lượt Đã tính (hiện tại: ${sub.status})`, 409);

    await c.query(
      `UPDATE submissions
       SET status = 'ChoDuyet', input_value = NULL, raw_damage = NULL, capped_damage = NULL,
           applied_damage = NULL, multiplier = NULL, exp = NULL, is_kill = FALSE,
           hp_before = NULL, hp_after = NULL, reviewed_at = NULL
       WHERE id = $1`,
      [id]
    );

    const dealt = Number(
      (await c.query(`SELECT COALESCE(SUM(applied_damage), 0)::bigint AS dmg FROM submissions WHERE status = 'DaTinh'`)).rows[0].dmg
    );
    const newHp = Math.max(0, Number(ev.max_hp) - dealt);

    await c.query(
      `UPDATE event_state
       SET hp = $1::bigint,
           ended_at = CASE WHEN $1::bigint > 0 AND end_reason = 'BossDefeated' THEN NULL ELSE ended_at END,
           end_reason = CASE WHEN $1::bigint > 0 AND end_reason = 'BossDefeated' THEN NULL ELSE end_reason END
       WHERE id = 1`,
      [newHp]
    );

    if (newHp > 0) {
      await c.query(`UPDATE submissions SET is_kill = FALSE WHERE status = 'DaTinh' AND is_kill = TRUE`);
      await c.query(`UPDATE submissions SET status = 'ChoDuyet', reviewed_at = NULL WHERE status = 'HetSuKien'`);
    }
    return { ok: true, hpAfter: newHp };
  });
}

async function lookup(code) {
  await finalizeIfExpired();
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return null;
  const { rows } = await pool.query(
    `SELECT code, discord, ingame, game, status, applied_damage, raw_damage, multiplier, exp, is_kill,
            reject_reason, created_at, reviewed_at FROM submissions WHERE code = $1`,
    [clean]
  );
  return rows[0] || null;
}

async function leaderboard(limit = 50) {
  const { rows } = await pool.query(
    `SELECT (array_agg(discord ORDER BY created_at DESC))[1] AS discord,
            (array_agg(ingame ORDER BY created_at DESC))[1] AS ingame,
            SUM(applied_damage)::bigint AS damage, SUM(exp)::bigint AS exp, COUNT(*)::int AS hits,
            BOOL_OR(is_kill) AS killer
     FROM submissions WHERE status = 'DaTinh'
     GROUP BY discord_key ORDER BY damage DESC LIMIT $1`,
    [limit]
  );
  return rows.map((r) => ({ ...r, damage: Number(r.damage), exp: Number(r.exp) }));
}

module.exports = {
  cfg, UserError, finalizeIfExpired, getState, createSubmission,
  approve, reject, cancelByCode, undoApprove, lookup, leaderboard,
};
