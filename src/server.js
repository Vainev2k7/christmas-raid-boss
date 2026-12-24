'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { rateLimit } = require('express-rate-limit');
const db = require('./db');
const svc = require('./service');
const { buildWorkbook } = require('./excel');

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) { console.error('Thiếu biến môi trường ADMIN_PASSWORD'); process.exit(1); }

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "frame-ancestors 'none'");
  next();
});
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

function adminCsrf(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const sfs = req.headers['sec-fetch-site'];
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    return res.status(403).json({ error: 'Yêu cầu cross-site bị chặn (CSRF)' });
  }
  if (req.headers.origin) {
    try {
      if (new URL(req.headers.origin).host !== req.get('host')) {
        return res.status(403).json({ error: 'Origin không hợp lệ (CSRF)' });
      }
    } catch {
      return res.status(403).json({ error: 'Origin không hợp lệ (CSRF)' });
    }
  }
  if (!req.is('application/json') && req.headers['x-requested-with'] !== 'RaidAdmin') {
    return res.status(403).json({ error: 'Thiếu header xác thực thao tác admin' });
  }
  next();
}

function parseId(raw) {
  const s = String(raw || '');
  if (!/^\d+$/.test(s)) throw new svc.UserError('ID không hợp lệ', 400);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new svc.UserError('ID không hợp lệ', 400);
  return n;
}

const limiter = (limit) => rateLimit({
  windowMs: 60_000,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Thao tác quá nhanh, vui lòng thử lại sau ít phút' },
});

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (e instanceof svc.UserError) return res.status(e.status).json({ error: e.message });
  console.error(e);
  res.status(500).json({ error: 'Lỗi máy chủ' });
});

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------- Public ----------
app.get('/api/state', wrap(async (req, res) => res.json(await svc.getState())));
app.get('/api/leaderboard', wrap(async (req, res) => res.json(await svc.leaderboard())));
app.get('/api/lookup/:code', limiter(30), wrap(async (req, res) => {
  const r = await svc.lookup(req.params.code);
  if (!r) return res.status(404).json({ error: 'Không tìm thấy mã submit' });
  res.json({
    ...r,
    applied_damage: r.applied_damage != null ? Number(r.applied_damage) : null,
    raw_damage: r.raw_damage != null ? Number(r.raw_damage) : null,
    exp: r.exp != null ? Number(r.exp) : null,
  });
}));

app.post('/api/submit', limiter(10), (req, res, next) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Ảnh tối đa 5MB' : 'Upload lỗi' });
    next();
  });
}, wrap(async (req, res) => {
  const f = req.file;
  if (!f || !ALLOWED_MIMES.has(f.mimetype)) throw new svc.UserError('Chỉ nhận ảnh PNG, JPEG hoặc WEBP');
  const r = await svc.createSubmission({ ...(req.body || {}), image: f.buffer, ip: req.ip });
  res.json(r);
}));

app.post('/api/cancel/:code', limiter(15), wrap(async (req, res) => {
  res.json(await svc.cancelByCode(req.params.code));
}));

// ---------- Admin ----------
app.use(['/admin', '/api/admin'], limiter(120), adminAuth, adminCsrf);
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '..', 'views', 'admin.html')));

app.get('/api/admin/submissions', wrap(async (req, res) => {
  await svc.finalizeIfExpired();
  const status = ['ChoDuyet', 'DaTinh', 'TuChoi', 'HetSuKien'].includes(req.query.status) ? req.query.status : 'ChoDuyet';
  const { rows } = await db.pool.query(
    `SELECT id, code, discord, ingame, game, status, input_value, raw_damage, applied_damage, multiplier, exp,
            is_kill, reject_reason, created_at, reviewed_at
     FROM submissions WHERE status = $1 ORDER BY created_at ${status === 'ChoDuyet' ? 'ASC' : 'DESC'} LIMIT 1000`,
    [status]
  );
  res.json(rows.map((r) => ({
    ...r,
    raw_damage: r.raw_damage != null ? Number(r.raw_damage) : null,
    applied_damage: r.applied_damage != null ? Number(r.applied_damage) : null,
    exp: r.exp != null ? Number(r.exp) : null,
  })));
}));
app.get('/api/admin/image/:id', wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const { rows } = await db.pool.query('SELECT image, image_mime FROM submissions WHERE id = $1', [id]);
  if (!rows[0]) return res.status(404).end();
  res.set('Content-Type', rows[0].image_mime).set('Cache-Control', 'private, max-age=3600').send(rows[0].image);
}));
app.post('/api/admin/approve/:id', wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const body = req.body || {};
  res.json(await svc.approve(id, { game: body.game, value: body.value }));
}));
app.post('/api/admin/reject/:id', wrap(async (req, res) => {
  const id = parseId(req.params.id);
  const body = req.body || {};
  await svc.reject(id, body.reason);
  res.json({ ok: true });
}));
app.post('/api/admin/undo/:id', wrap(async (req, res) => {
  const id = parseId(req.params.id);
  res.json(await svc.undoApprove(id));
}));
app.get('/api/admin/export.xlsx', wrap(async (req, res) => {
  const wb = await buildWorkbook();
  const vnNow = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' }).slice(0, 16).replace(/[: ]/g, '-');
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="raid-boss-${vnNow}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

const PORT = process.env.PORT || 3000;
db.init(svc.cfg.maxHp, Date.now() >= svc.cfg.eventEnd.getTime()).then(() => {
  app.listen(PORT, () => console.log(`Raid boss chạy tại cổng ${PORT}, hết hạn ${svc.cfg.eventEnd.toISOString()}`));
}).catch((e) => { console.error('Không kết nối được DB', e); process.exit(1); });
