'use strict';
const crypto = require('crypto');

const DAMAGE_CAP = 1_000_000;
const ARCAEA_MAX_SCORE = 20_000_000;

// Bảng rơi: hệ số biểu diễn bằng mẫu số để tính số nguyên (0.01 = 1/100).
const DROP_TABLE = [
  { label: '0.01', denom: 100, weight: 1 },
  { label: '0.001', denom: 1000, weight: 9 },
  { label: '0.0001', denom: 10000, weight: 30 },
  { label: '0.00001', denom: 100000, weight: 60 },
];

/** Arcaea: dame = floor(score / 10). Score chỉ nhận chuỗi chữ số nguyên dương. */
function arcaeaDamage(score) {
  const str = String(score ?? '').trim();
  if (!/^\d+$/.test(str)) throw new Error('Score Arcaea phải là số nguyên (vd: 9934525)');
  const s = Number(str);
  if (!Number.isSafeInteger(s) || s < 0 || s > ARCAEA_MAX_SCORE) {
    throw new Error(`Score Arcaea không hợp lệ (0 – ${ARCAEA_MAX_SCORE.toLocaleString('vi-VN')})`);
  }
  return Math.floor(s / 10);
}

/**
 * Phigros: dame = accuracy × 1.000.000. Nhận chuỗi phần trăm, tối đa 2 chữ số thập phân
 * ("99.49", "99,49", "99.49%"). Tính bằng phần vạn × 100 để tránh lỗi số thực.
 */
function phigrosDamage(accuracy) {
  const str = String(accuracy ?? '').trim();
  const m = /^(\d{1,3})(?:[.,](\d{1,2}))?%?$/.exec(str);
  if (!m) throw new Error('Accuracy Phigros không hợp lệ (vd: 99.49)');
  const bp = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  if (bp > 10000) throw new Error('Accuracy tối đa 100%');
  return bp * 100;
}

/** Trả về { raw, capped }. Dame phải > 0; vượt 1M được quy về 1M. */
function computeDamage(game, value) {
  let raw;
  if (game === 'arcaea') raw = arcaeaDamage(value);
  else if (game === 'phigros') raw = phigrosDamage(value);
  else throw new Error('Game không hợp lệ');
  if (raw <= 0) throw new Error('Dame phải lớn hơn 0');
  return { raw, capped: Math.min(raw, DAMAGE_CAP) };
}

/** Quay hệ số rơi (1/9/30/60%). rand cho phép tiêm hàm random khi test. */
function rollDrop(rand = (n) => crypto.randomInt(n)) {
  const total = DROP_TABLE.reduce((a, d) => a + d.weight, 0);
  let r = rand(total);
  for (const d of DROP_TABLE) {
    if (r < d.weight) return d;
    r -= d.weight;
  }
  return DROP_TABLE[DROP_TABLE.length - 1];
}

/** EXP = floor(dame_áp_dụng × hệ số). */
function expFor(appliedDamage, drop) {
  return Math.floor(appliedDamage / drop.denom);
}

module.exports = { DAMAGE_CAP, ARCAEA_MAX_SCORE, DROP_TABLE, arcaeaDamage, phigrosDamage, computeDamage, rollDrop, expFor };
