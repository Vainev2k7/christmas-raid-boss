'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const db = require('./db');
const svc = require('./service');
const { buildWorkbook } = require('./excel');

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) { console.error('Thiếu biến môi trường ADMIN_PASSWORD'); process.exit(1); }

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function adminAuth(req, res, next) {
  const [type, token] = (req.headers.authorization || '').split(' ');
  if (type === 'Basic' && token) {
    const [u, ...p] = Buffer.from(token, 'base64').toString().split(':');
    if (safeEq(u, ADMIN_USER) && safeEq(p.join(':'), ADMIN_PASSWORD)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="Raid Admin", charset="UTF-8"').status(401).send('Cần đăng nhập admin');
}

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof svc.UserError) return res.status(e.status).json({ error: e.message });
  console.error(e);
  res.status(500).json({ error: 'Lỗi máy chủ' });
});

const IMG_MIME = { 'image/png': [0x89, 0x50], 'image/jpeg': [0xff, 0xd8], 'image/webp': [0x52, 0x49] };
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

// ---------- Public ----------
app.get('/api/state', wrap(async (req, res) => res.json(await svc.getState())));
app.get('/api/leaderboard', wrap(async (req, res) => res.json(await svc.leaderboard())));
app.get('/api/lookup/:code', rateLimit({ windowMs: 60_000, limit: 30 }), wrap(async (req, res) => {
  const r = await svc.lookup(req.params.code);
  if (!r) return res.status(404).json({ error: 'Không tìm thấy mã submit' });
  res.json({ ...r, applied_damage: r.applied_damage && Number(r.applied_damage), raw_damage: r.raw_damage && Number(r.raw_damage), exp: r.exp && Number(r.exp) });
}));

app.post('/api/submit', rateLimit({ windowMs: 60_000, limit: 10 }), (req, res, next) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Ảnh tối đa 5MB' : 'Upload lỗi' });
    next();
  });
}, wrap(async (req, res) => {
  const f = req.file;
  const magic = f && IMG_MIME[f.mimetype];
  if (!f || !magic || f.buffer[0] !== magic[0] || f.buffer[1] !== magic[1]) throw new svc.UserError('Chỉ nhận ảnh PNG/JPEG/WEBP');
  const r = await svc.createSubmission({ ...req.body, image: f.buffer, mime: f.mimetype, ip: req.ip });
  res.json(r);
}));

app.post('/api/cancel/:code', rateLimit({ windowMs: 60_000, limit: 15 }), wrap(async (req, res) => {
  res.json(await svc.cancelByCode(req.params.code));
}));

// ---------- Admin ----------
app.use(['/admin', '/api/admin'], adminAuth);
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '..', 'views', 'admin.html')));

app.get('/api/admin/submissions', wrap(async (req, res) => {
  const status = ['ChoDuyet', 'DaTinh', 'TuChoi', 'HetSuKien'].includes(req.query.status) ? req.query.status : 'ChoDuyet';
  const { rows } = await db.pool.query(
    `SELECT id, code, discord, ingame, game, status, input_value, raw_damage, applied_damage, multiplier, exp,
            is_kill, reject_reason, created_at, reviewed_at
     FROM submissions WHERE status = $1 ORDER BY created_at ${status === 'ChoDuyet' ? 'ASC' : 'DESC'} LIMIT 200`, [status]);
  res.json(rows);
}));
app.get('/api/admin/image/:id', wrap(async (req, res) => {
  const { rows } = await db.pool.query('SELECT image, image_mime FROM submissions WHERE id = $1', [Number(req.params.id)]);
  if (!rows[0]) return res.status(404).end();
  res.set('Content-Type', rows[0].image_mime).set('Cache-Control', 'private, max-age=3600').send(rows[0].image);
}));
app.post('/api/admin/approve/:id', wrap(async (req, res) => {
  res.json(await svc.approve(Number(req.params.id), { game: req.body.game, value: req.body.value }));
}));
app.post('/api/admin/reject/:id', wrap(async (req, res) => {
  await svc.reject(Number(req.params.id), req.body.reason);
  res.json({ ok: true });
}));
app.post('/api/admin/undo/:id', wrap(async (req, res) => {
  res.json(await svc.undoApprove(Number(req.params.id)));
}));
app.get('/api/admin/export.xlsx', wrap(async (req, res) => {
  const wb = await buildWorkbook();
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="raid-boss-${stamp}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

const PORT = process.env.PORT || 3000;
db.init(svc.cfg.maxHp).then(() => {
  app.listen(PORT, () => console.log(`Raid boss chạy tại cổng ${PORT}, hết hạn ${svc.cfg.eventEnd.toISOString()}`));
}).catch((e) => { console.error('Không kết nối được DB', e); process.exit(1); });
