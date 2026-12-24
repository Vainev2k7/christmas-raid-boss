'use strict';
const assert = require('node:assert/strict');
const { computeDamage, rollDrop, expFor } = require('../src/game');

async function testUnit() {
  // Công thức mẫu
  assert.deepEqual(computeDamage('arcaea', 9_934_525), { raw: 993_452, capped: 993_452 });
  assert.deepEqual(computeDamage('phigros', '99.49'), { raw: 994_900, capped: 994_900 });
  assert.deepEqual(computeDamage('phigros', '99,49%'), { raw: 994_900, capped: 994_900 });
  assert.deepEqual(computeDamage('phigros', '100'), { raw: 1_000_000, capped: 1_000_000 });

  // Quy ước > 1M về 1M (Arcaea PM có score > 10M)
  assert.deepEqual(computeDamage('arcaea', 10_001_497), { raw: 1_000_149, capped: 1_000_000 });

  // Không hợp lệ
  assert.throws(() => computeDamage('arcaea', 0));
  assert.throws(() => computeDamage('arcaea', 9)); // floor(9/10) = 0
  assert.throws(() => computeDamage('phigros', '0'));
  assert.throws(() => computeDamage('phigros', '100.01'));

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

  await db.init(1_500_000);
  await db.pool.query('TRUNCATE submissions RESTART IDENTITY');
  await db.pool.query('UPDATE event_state SET max_hp = 1500000, hp = 1500000, ended_at = NULL, end_reason = NULL WHERE id = 1');

  const png = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]);

  // 1. Submit + chống trùng ảnh + delay 5 phút
  const s1 = await svc.createSubmission({ discord: 'Alice#1', ingame: 'Ali', game: 'arcaea', image: png('img1'), mime: 'image/png' });
  assert.match(s1.code, /^XMAS-/);
  await assert.rejects(() => svc.createSubmission({ discord: 'Alice#1', ingame: 'Ali', game: 'arcaea', image: png('img2'), mime: 'image/png' }), /chờ/);
  await assert.rejects(() => svc.createSubmission({ discord: 'Bob#2', ingame: 'Bob', game: 'phigros', image: png('img1'), mime: 'image/png' }), /trùng|trước đó/);

  const s2 = await svc.createSubmission({ discord: 'Bob#2', ingame: 'Bob', game: 'phigros', image: png('img2'), mime: 'image/png' });
  const s3 = await svc.createSubmission({ discord: 'Carol#3', ingame: 'Car', game: 'arcaea', image: png('img3'), mime: 'image/png' });

  // 2. Duyệt đồng thời 1 lượt: chỉ 1 request thành công
  const rConcurrent = await Promise.allSettled([
    svc.approve(1, { game: 'arcaea', value: '10001497' }, () => 0), // capped 1,000,000, hệ số 0.01
    svc.approve(1, { game: 'arcaea', value: '10001497' }, () => 0),
  ]);
  const okCount = rConcurrent.filter((x) => x.status === 'fulfilled').length;
  assert.equal(okCount, 1, 'Không được duyệt 2 lần cùng lúc');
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

  const l3 = await svc.lookup(s3.code);
  assert.equal(l3.status, 'HetSuKien');

  // Boss chết -> đóng submit
  await assert.rejects(() => svc.createSubmission({ discord: 'Dave', ingame: 'D', game: 'arcaea', image: png('img4'), mime: 'image/png' }), /kết thúc/);

  // 4. Xuất Excel 3 sheet
  const wb = await buildWorkbook();
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['LuotDame', 'VatPham', 'NguoiChoi']);
  assert.equal(wb.getWorksheet('LuotDame').rowCount, 4); // header + 3 subs
  assert.equal(wb.getWorksheet('VatPham').rowCount, 3);  // header + 2 DaTinh
  assert.equal(wb.getWorksheet('NguoiChoi').rowCount, 4); // header + 3 players

  // 5. Admin hoàn tác đòn kết liễu -> trả HP, mở lại event, s3 quay lại ChoDuyet
  const undone = await svc.undoApprove(2);
  assert.equal(undone.hpAfter, 500_000);
  const stAfterUndo = await svc.getState();
  assert.equal(stAfterUndo.hp, 500_000);
  assert.equal(stAfterUndo.open, true);
  assert.equal((await svc.lookup(s2.code)).status, 'ChoDuyet');
  assert.equal((await svc.lookup(s3.code)).status, 'ChoDuyet');

  // Người chơi không thể huỷ lượt đã tính (s1), nhưng huỷ được lượt ChoDuyet (s3) và gửi lại ngay cùng ảnh
  await assert.rejects(() => svc.cancelByCode(s1.code), /Không thể huỷ/);
  await svc.cancelByCode(s3.code);
  assert.equal(await svc.lookup(s3.code), null);
  const s3Retry = await svc.createSubmission({ discord: 'Carol#3', ingame: 'Car2', game: 'arcaea', image: png('img3'), mime: 'image/png' });
  assert.match(s3Retry.code, /^XMAS-/);

  // Admin từ chối s2 -> Bob có thể gửi lại đúng ảnh img2 (sau khi hết cooldown)
  await svc.reject(2, 'Nhập sai tên');
  await db.pool.query(`UPDATE submissions SET created_at = now() - interval '10 minutes' WHERE id = 2`);
  const s2Retry = await svc.createSubmission({ discord: 'Bob#2', ingame: 'BobFixed', game: 'phigros', image: png('img2'), mime: 'image/png' });
  assert.match(s2Retry.code, /^XMAS-/);

  // 6. Đổi BOSS_HP: tự cập nhật max_hp và hp = max(0, BOSS_HP - tổng dame đã tính)
  await db.init(2_000_000);
  const stResync = await svc.getState();
  assert.equal(stResync.maxHp, 2_000_000);
  assert.equal(stResync.hp, 1_000_000); // chỉ còn s1 (1,000,000) là DaTinh
  assert.equal(stResync.open, true);

  // 7. Hết giờ nhưng boss chưa chết -> đóng submit, vẫn xuất Excel được
  await db.pool.query('UPDATE event_state SET hp = 100, ended_at = NULL, end_reason = NULL WHERE id = 1');
  svc.cfg.eventEnd = new Date(Date.now() - 1000);
  await assert.rejects(() => svc.createSubmission({ discord: 'Eve', ingame: 'E', game: 'arcaea', image: png('img5'), mime: 'image/png' }), /hết hạn/);
  const wb2 = await buildWorkbook();
  assert.equal(wb2.worksheets.length, 3);

  await db.pool.end();
  console.log('✓ Integration tests (DB, concurrency, kill blow, undo, cancel, cooldown, duplicate, Excel, BOSS_HP sync, time-up)');
}

(async () => {
  await testUnit();
  await testIntegration();
})().catch((e) => { console.error(e); process.exit(1); });
