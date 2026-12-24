'use strict';
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { computeDamage, rollDrop, expFor } = require('../src/game');

async function makePng(seed) {
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.charCodeAt(0)) & 0xffffff;
  return sharp({
    create: {
      width: 4,
      height: 4,
      channels: 3,
      background: { r: (h >> 16) & 255, g: (h >> 8) & 255, b: h & 255 },
    },
  }).png().toBuffer();
}

async function testUnit() {
  // Công thức mẫu
  assert.deepEqual(computeDamage('arcaea', 9_934_525), { raw: 993_452, capped: 993_452 });
  assert.deepEqual(computeDamage('phigros', '99.49'), { raw: 994_900, capped: 994_900 });
  assert.deepEqual(computeDamage('phigros', '99,49%'), { raw: 994_900, capped: 994_900 });
  assert.deepEqual(computeDamage('phigros', '100'), { raw: 1_000_000, capped: 1_000_000 });

  // Quy ước > 1M về 1M (Arcaea PM có score > 10M)
  assert.deepEqual(computeDamage('arcaea', 10_001_497), { raw: 1_000_149, capped: 1_000_000 });

  // Không hợp lệ (kể cả ký pháp khoa học, dấu % sai chỗ, 3 chữ số thập phân)
  assert.throws(() => computeDamage('arcaea', 0));
  assert.throws(() => computeDamage('arcaea', 9)); // floor(9/10) = 0
  assert.throws(() => computeDamage('arcaea', '1e6'));
  assert.throws(() => computeDamage('arcaea', '0x100'));
  assert.throws(() => computeDamage('phigros', '0'));
  assert.throws(() => computeDamage('phigros', '100.01'));
  assert.throws(() => computeDamage('phigros', '99%.49'));
  assert.throws(() => computeDamage('phigros', '99.494'));

  // EXP làm tròn xuống
  assert.equal(expFor(993_452, { denom: 100 }), 9934);
  assert.equal(expFor(993_452, { denom: 100_000 }), 9);

  // Mô phỏng phân phối 1 / 9 / 30 / 60% trên 100.000 lần quay
  const counts = { '0.01': 0, '0.001': 0, '0.0001': 0, '0.00001': 0 };
  const N = 100_000;
  for (let i = 0; i < N; i++) counts[rollDrop().label]++;
  const check = (k, target) => {
    const pct = (counts[k] / N) * 100;
    assert.ok(Math.abs(pct - target) < 0.6, `Hệ số ${k}: ${pct.toFixed(2)}% lệch mục tiêu ${target}%`);
  };
  check('0.01', 1);
  check('0.001', 9);
  check('0.0001', 30);
  check('0.00001', 60);
  console.log('✓ Unit & phân phối rơi:', counts);
}

async function testIntegration() {
  if (!process.env.DATABASE_URL) {
    console.log('Bỏ qua integration test (chưa có DATABASE_URL)');
    return;
  }
  const db = require('../src/db');
  const svc = require('../src/service');
  const { buildWorkbook } = require('../src/excel');

  await db.pool.query('TRUNCATE submissions RESTART IDENTITY').catch(() => {});
  await db.pool.query('DELETE FROM event_state').catch(() => {});
  await db.init(1_500_000);

  const img1 = await makePng('img1');
  const img2 = await makePng('img2');
  const img3 = await makePng('img3');
  const img4 = await makePng('img4');
  const img5 = await makePng('img5');

  // 1. Submit + chống trùng ảnh + delay 5 phút (kể cả biến thể zero-width / @ / fullwidth)
  const s1 = await svc.createSubmission({ discord: 'Alice#1', ingame: 'Ali', game: 'arcaea', image: img1 });
  assert.match(s1.code, /^XMAS-/);
  await assert.rejects(() => svc.createSubmission({ discord: 'Alice#1', ingame: 'Ali', game: 'arcaea', image: img2 }), /chờ/);
  await assert.rejects(() => svc.createSubmission({ discord: '@alice#1\u200B', ingame: 'Ali', game: 'arcaea', image: img2 }), /chờ/);
  await assert.rejects(() => svc.createSubmission({ discord: 'Bob#2', ingame: 'Bob', game: 'phigros', image: img1 }), /trùng|trước đó/);

  const s2 = await svc.createSubmission({ discord: 'Bob#2', ingame: 'Bob', game: 'phigros', image: img2 });
  const s3 = await svc.createSubmission({ discord: 'Carol#3', ingame: 'Car', game: 'arcaea', image: img3 });

  // 2. Duyệt đồng thời 1 lượt: chỉ 1 request thành công
  const rConcurrent = await Promise.allSettled([
    svc.approve(1, { game: 'arcaea', value: '10001497' }, () => 0), // capped 1,000,000, hệ số 0.01
    svc.approve(1, { game: 'arcaea', value: '10001497' }, () => 0),
  ]);
  assert.equal(rConcurrent.filter((x) => x.status === 'fulfilled').length, 1, 'Không được duyệt 2 lần cùng lúc');
  const first = rConcurrent.find((x) => x.status === 'fulfilled').value;
  assert.equal(first.applied, 1_000_000);
  assert.equal(first.exp, 10_000);
  assert.equal(first.hpAfter, 500_000);

  // 3. Đòn kết liễu: dame 994,900 nhưng HP còn 500,000 -> applied = 500,000, HP = 0, s3 -> HetSuKien
  const kill = await svc.approve(2, { game: 'phigros', value: '99.49' }, () => 0);
  assert.equal(kill.applied, 500_000);
  assert.equal(kill.exp, 5_000);
  assert.equal(kill.hpAfter, 0);
  assert.equal(kill.isKill, true);
  assert.equal((await svc.lookup(s3.code)).status, 'HetSuKien');

  // Boss chết -> đóng submit
  await assert.rejects(() => svc.createSubmission({ discord: 'Dave', ingame: 'D', game: 'arcaea', image: img4 }), /kết thúc/);

  // 4. Xuất Excel 3 sheet & tổng lượt NguoiChoi khớp 100%
  const wb = await buildWorkbook();
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['LuotDame', 'VatPham', 'NguoiChoi']);
  const ng = wb.getWorksheet('NguoiChoi');
  ng.eachRow((row, idx) => {
    if (idx === 1) return;
    const total = row.getCell(4).value;
    const sumParts = row.getCell(5).value + row.getCell(6).value + row.getCell(7).value + row.getCell(8).value;
    assert.equal(total, sumParts, 'Tổng lượt gửi phải khớp tổng các trạng thái');
  });

  // 5. Hoàn tác một lượt KHÔNG phải kết liễu (s1) sau khi boss chết:
  //    HP = 1,500,000 - 500,000 = 1,000,000; mở lại event; s2 bỏ cờ is_kill; s3 (HetSuKien) về ChoDuyet.
  const undoneNonKill = await svc.undoApprove(1);
  assert.equal(undoneNonKill.hpAfter, 1_000_000);
  const stAfterUndo1 = await svc.getState();
  assert.equal(stAfterUndo1.open, true);
  assert.equal(stAfterUndo1.hp, 1_000_000);
  assert.equal((await svc.lookup(s1.code)).status, 'ChoDuyet');
  assert.equal((await svc.lookup(s2.code)).is_kill, false);
  assert.equal((await svc.lookup(s3.code)).status, 'ChoDuyet');

  // Duyệt lại s1 sẽ quay hệ số MỚI (vd rand trả về 5 -> hệ số 0.001 thay vì 0.01 cũ)
  const reApproved = await svc.approve(1, { game: 'arcaea', value: '10001497' }, () => 5);
  assert.equal(reApproved.multiplier, '0.001');
  assert.equal(reApproved.exp, 1_000);
  assert.equal(reApproved.isKill, true); // HP 1,000,000 - 1,000,000 = 0

  // Hoàn tác s2 rồi từ chối s2 -> vẫn tính cooldown 5 phút, nhưng hết cooldown gửi lại được cùng ảnh img2
  await svc.undoApprove(2);
  await svc.reject(2, 'Nhập sai tên');
  await assert.rejects(() => svc.createSubmission({ discord: 'Bob#2', ingame: 'BobFixed', game: 'phigros', image: img2 }), /chờ/);
  await db.pool.query(`UPDATE submissions SET created_at = clock_timestamp() - interval '10 minutes' WHERE id = 2`);
  const s2Retry = await svc.createSubmission({ discord: 'Bob#2', ingame: 'BobFixed', game: 'phigros', image: img2 });
  assert.match(s2Retry.code, /^XMAS-/);

  // Người chơi huỷ lượt ChoDuyet (s3) và gửi lại ngay
  await assert.rejects(() => svc.cancelByCode(s1.code), /Không thể huỷ/);
  await svc.cancelByCode(s3.code);
  assert.equal(await svc.lookup(s3.code), null);
  const s3Retry = await svc.createSubmission({ discord: 'Carol#3', ingame: 'Car2', game: 'arcaea', image: img3 });
  assert.match(s3Retry.code, /^XMAS-/);

  // 6. Đổi BOSS_HP: tự cập nhật max_hp và hp = max(0, BOSS_HP - tổng dame đã tính)
  await db.init(2_000_000);
  const stResync = await svc.getState();
  assert.equal(stResync.maxHp, 2_000_000);
  assert.equal(stResync.hp, 1_000_000); // chỉ còn s1 (1,000,000) là DaTinh
  assert.equal(stResync.open, true);

  // 7. Sau khi hết hạn: khoá luôn submit, approve, reject, undo, cancel; ChoDuyet -> HetSuKien; vẫn xuất Excel
  svc.cfg.eventEnd = new Date(Date.now() - 1000);
  await assert.rejects(() => svc.createSubmission({ discord: 'Eve', ingame: 'E', game: 'arcaea', image: img5 }), /hết hạn/);
  await assert.rejects(() => svc.approve(4, { game: 'phigros', value: '99.00' }), /hết hạn|khoá/);
  await assert.rejects(() => svc.reject(4, 'Trễ'), /hết hạn|khoá/);
  await assert.rejects(() => svc.undoApprove(1), /hết hạn|khoá/);
  await assert.rejects(() => svc.cancelByCode(s3Retry.code), /hết hạn|khoá/);
  assert.equal((await svc.lookup(s3Retry.code)).status, 'HetSuKien');
  const wb2 = await buildWorkbook();
  assert.equal(wb2.worksheets.length, 3);

  await db.pool.end();
  console.log('✓ Integration tests (DB, concurrency, kill blow, non-kill undo, re-roll, cooldown on reject, cancel, duplicate, Excel, BOSS_HP sync, deadline lock)');
}

(async () => {
  await testUnit();
  await testIntegration();
})().catch((e) => { console.error(e); process.exit(1); });
