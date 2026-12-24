'use strict';
const ExcelJS = require('exceljs');
const { tx } = require('./db');
const { finalizeIfExpired } = require('./service');

const fmtDate = (d) => (d ? new Date(d).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }) : '');

function addSheet(wb, name, columns, rows) {
  const ws = wb.addWorksheet(name);
  ws.columns = columns.map(([header, key, width]) => ({ header, key, width: width || 16 }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  rows.forEach((r) => ws.addRow(r));
  return ws;
}

async function buildWorkbook() {
  await finalizeIfExpired();

  const { subs, players } = await tx(async (c) => {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const s = (await c.query(
      `SELECT id, code, discord, ingame, game, status, input_value, raw_damage, capped_damage, applied_damage,
              multiplier, exp, is_kill, hp_before, hp_after, reject_reason, created_at, reviewed_at
       FROM submissions ORDER BY created_at`
    )).rows;
    const p = (await c.query(
      `SELECT (array_agg(discord ORDER BY created_at DESC))[1] AS discord,
              string_agg(DISTINCT ingame, ', ') AS ingames,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status='DaTinh')::int AS approved,
              COUNT(*) FILTER (WHERE status='TuChoi')::int AS rejected,
              COUNT(*) FILTER (WHERE status='ChoDuyet')::int AS pending,
              COUNT(*) FILTER (WHERE status='HetSuKien')::int AS expired,
              COALESCE(SUM(applied_damage),0)::bigint AS damage,
              COALESCE(SUM(exp),0)::bigint AS exp,
              BOOL_OR(is_kill) AS killer
       FROM submissions GROUP BY discord_key ORDER BY damage DESC`
    )).rows;
    return { subs: s, players: p };
  });

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Christmas Raid Boss';
  const num = (v) => (v == null ? null : Number(v));

  addSheet(wb, 'LuotDame', [
    ['ID', 'id', 6], ['Mã submit', 'code', 16], ['Discord', 'discord', 20], ['Tên game', 'ingame', 20],
    ['Game', 'game', 10], ['Trạng thái', 'status', 12], ['Điểm nhập', 'input_value', 12],
    ['Dame gốc', 'raw_damage'], ['Dame sau cap 1M', 'capped_damage'], ['Dame áp dụng', 'applied_damage'],
    ['HP trước', 'hp_before'], ['HP sau', 'hp_after'], ['Kết liễu', 'is_kill', 9],
    ['Lý do từ chối', 'reject_reason', 24], ['Thời gian gửi', 'created_at', 20], ['Thời gian duyệt', 'reviewed_at', 20],
  ], subs.map((s) => ({
    ...s, raw_damage: num(s.raw_damage), capped_damage: num(s.capped_damage), applied_damage: num(s.applied_damage),
    hp_before: num(s.hp_before), hp_after: num(s.hp_after), is_kill: s.is_kill ? 'X' : '',
    created_at: fmtDate(s.created_at), reviewed_at: fmtDate(s.reviewed_at),
  })));

  addSheet(wb, 'VatPham', [
    ['Mã submit', 'code', 16], ['Discord', 'discord', 20], ['Tên game', 'ingame', 20], ['Vật phẩm', 'item', 10],
    ['Dame áp dụng', 'applied_damage'], ['Hệ số', 'multiplier', 10], ['Số lượng EXP', 'exp'],
    ['Thời gian duyệt', 'reviewed_at', 20],
  ], subs.filter((s) => s.status === 'DaTinh').map((s) => ({
    code: s.code, discord: s.discord, ingame: s.ingame, item: 'EXP', applied_damage: num(s.applied_damage),
    multiplier: s.multiplier != null ? Number(s.multiplier) : null, exp: num(s.exp), reviewed_at: fmtDate(s.reviewed_at),
  })));

  addSheet(wb, 'NguoiChoi', [
    ['Hạng', 'rank', 6], ['Discord', 'discord', 20], ['Tên game', 'ingames', 24], ['Tổng lượt gửi', 'total'],
    ['Đã tính', 'approved'], ['Từ chối', 'rejected'], ['Chờ duyệt', 'pending'], ['Hết sự kiện', 'expired'],
    ['Tổng dame', 'damage'], ['Tổng EXP', 'exp'], ['Kết liễu', 'killer', 9],
  ], players.map((p, i) => ({
    ...p, rank: i + 1, damage: Number(p.damage), exp: Number(p.exp), killer: p.killer ? 'X' : '',
  })));

  for (const ws of wb.worksheets) {
    ws.columns.forEach((col) => {
      if (/dame|HP|EXP|Số lượng/i.test(col.header)) col.numFmt = '#,##0';
    });
  }
  return wb;
}

module.exports = { buildWorkbook };
