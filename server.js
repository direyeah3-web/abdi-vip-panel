require('dotenv').config();
const express = require('express');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'abdi.db');
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.JWT_SECRET) console.warn('JWT_SECRET is not set; sessions will reset on restart.');

app.disable('x-powered-by');
app.use(cors({ origin: process.env.CORS_ORIGIN || false }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let db;
function saveDB() { fs.writeFileSync(DB_FILE, Buffer.from(db.export())); }
function queryOne(sql, params = []) {
  const stmt = db.prepare(sql); stmt.bind(params);
  const row = stmt.step() ? stmt.getAsObject() : null;
  stmt.free(); return row;
}
function queryAll(sql, params = []) {
  const stmt = db.prepare(sql); stmt.bind(params); const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free(); return rows;
}
function run(sql, params = []) { db.run(sql, params); saveDB(); }
function code(prefix) { return `${prefix}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`; }
function expiry(duration) {
  const match = String(duration || '30 days').match(/^(\d+)\s*(hour|day|month|year)s?$/i);
  if (!match) return null;
  const date = new Date(); const n = Number(match[1]); const unit = match[2].toLowerCase();
  if (unit === 'hour') date.setHours(date.getHours() + n);
  if (unit === 'day') date.setDate(date.getDate() + n);
  if (unit === 'month') date.setMonth(date.getMonth() + n);
  if (unit === 'year') date.setFullYear(date.getFullYear() + n);
  return date.toISOString();
}
function publicUser(user) {
  return { id: user.id, username: user.username, fullname: user.fullname, role: user.role,
    referral_code: user.referral_code, license_key: user.license_key, status: user.status };
}
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ success: false, message: 'No token provided' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = queryOne('SELECT * FROM users WHERE id = ?', [payload.sub]);
    if (!user || user.status !== 'active') return res.status(401).json({ success: false, message: 'Invalid session' });
    req.user = user; next();
  } catch { return res.status(401).json({ success: false, message: 'Invalid token' }); }
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ success: false, message: 'Admin only' });
  next();
}
async function notifyTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!token || !chatId) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
    });
  } catch (error) { console.warn('Telegram notification failed:', error.message); }
}

async function initDB() {
  const SQL = await initSqlJs();
  db = fs.existsSync(DB_FILE) ? new SQL.Database(fs.readFileSync(DB_FILE)) : new SQL.Database();
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE, password TEXT,
    fullname TEXT, role TEXT DEFAULT 'user', license_key TEXT, referral_code TEXT,
    referred_by TEXT, status TEXT DEFAULT 'active', created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  db.run(`CREATE TABLE IF NOT EXISTS licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT, license_key TEXT UNIQUE, user_id INTEGER,
    device_id TEXT, duration TEXT, expires_at DATETIME, max_devices INTEGER DEFAULT 1,
    status TEXT DEFAULT 'unused', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, used_at DATETIME)`);
  db.run(`CREATE TABLE IF NOT EXISTS referrals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, referrer_code TEXT, referred_user TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
  saveDB();

  const admin = queryOne('SELECT id FROM users WHERE username = ?', [process.env.ADMIN_USERNAME || 'abdi']);
  if (!admin && process.env.ADMIN_PASSWORD) {
    const hash = await bcrypt.hash(process.env.ADMIN_PASSWORD, 12);
    run('INSERT INTO users (username,password,fullname,role,referral_code) VALUES (?,?,?,?,?)',
      [process.env.ADMIN_USERNAME || 'abdi', hash, 'Abdi Admin', 'admin', process.env.ADMIN_REFERRAL_CODE || 'ABDI2026']);
  }
}

app.get('/api/health', (req, res) => res.json({
  status: 'ok', server: 'ABDI VIP PANEL', version: '4.0.0',
  database: { users: queryOne('SELECT COUNT(*) AS c FROM users').c,
    licenses: queryOne('SELECT COUNT(*) AS c FROM licenses').c, status: 'connected' }
}));

app.post('/api/register', async (req, res) => {
  const { username, password, fullname, referral_code } = req.body || {};
  if (!username || !password || String(password).length < 8)
    return res.status(400).json({ success: false, message: 'Username iyo password 8+ xaraf ah waa loo baahan yahay' });
  const ref = String(referral_code || '').trim().toUpperCase();
  const referrer = ref && queryOne('SELECT username FROM users WHERE referral_code = ?', [ref]);
  if (!referrer) return res.status(403).json({ success: false, message: 'Referral code sax ah waa loo baahan yahay' });
  if (queryOne('SELECT id FROM users WHERE username = ?', [username]))
    return res.status(409).json({ success: false, message: 'User-ku horey ayuu u jiray' });
  const hash = await bcrypt.hash(password, 12);
  const myRef = `ABDI${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  run('INSERT INTO users (username,password,fullname,role,referral_code,referred_by) VALUES (?,?,?,?,?,?)',
    [username, hash, fullname || username, 'user', myRef, referrer.username]);
  run('INSERT INTO referrals (referrer_code,referred_user) VALUES (?,?)', [ref, username]);
  const user = queryOne('SELECT * FROM users WHERE username = ?', [username]);
  notifyTelegram(`🆕 <b>User Cusub!</b>\n👤 ${username}`);
  res.status(201).json({ success: true, token: jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: '7d' }), user: publicUser(user) });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const user = username && queryOne('SELECT * FROM users WHERE username = ?', [username]);
  if (!user || user.status !== 'active') return res.status(401).json({ success: false, message: 'Username ama password waa khaldan yahay' });
  const ok = user.password?.startsWith('$2') ? await bcrypt.compare(password || '', user.password) : password === user.password;
  if (!ok) return res.status(401).json({ success: false, message: 'Username ama password waa khaldan yahay' });
  if (!user.password?.startsWith('$2')) run('UPDATE users SET password = ? WHERE id = ?', [await bcrypt.hash(password, 12), user.id]);
  res.json({ success: true, token: jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: '7d' }), user: publicUser(user) });
});

app.get('/api/me', auth, (req, res) => {
  const referrals = queryOne('SELECT COUNT(*) AS c FROM referrals WHERE referrer_code = ?', [req.user.referral_code]).c;
  res.json({ ...publicUser(req.user), referrals });
});
app.post('/api/change-password', auth, async (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 8) return res.status(400).json({ success: false, message: 'Password cusub 8+ xaraf ha ahaado' });
  const ok = req.user.password?.startsWith('$2') ? await bcrypt.compare(current_password || '', req.user.password) : current_password === req.user.password;
  if (!ok) return res.status(401).json({ success: false, message: 'Password-ka hadda waa khaldan yahay' });
  run('UPDATE users SET password = ? WHERE id = ?', [await bcrypt.hash(new_password, 12), req.user.id]);
  res.json({ success: true });
});

function verifyLicense(req, res) {
  const key = req.body?.license_key || req.body?.key || req.body?.license;
  const deviceId = req.body?.device_id || null;
  if (!key) return res.status(400).json({ valid: false, error: 'License required' });
  const license = queryOne('SELECT * FROM licenses WHERE license_key = ?', [key]);
  if (!license) return res.status(401).json({ valid: false, error: 'License not found' });
  if (license.expires_at && new Date(license.expires_at) < new Date()) return res.status(403).json({ valid: false, error: 'License expired' });
  if (license.status === 'used' && license.device_id && deviceId && license.device_id !== deviceId)
    return res.status(403).json({ valid: false, error: 'License locked to another device' });
  if (license.status === 'unused') run('UPDATE licenses SET status=?,device_id=?,used_at=CURRENT_TIMESTAMP WHERE id=?', ['used', deviceId, license.id]);
  res.json({ valid: true, success: true, expires_at: license.expires_at, duration: license.duration });
}
app.post('/api/loader/auth', verifyLicense);
app.post('/api/loader/verify', verifyLicense);
app.post('/api/verify', verifyLicense);

app.get(['/api/admin/stats','/api/stats'], auth, adminOnly, (req,res)=>res.json({users:queryOne('SELECT COUNT(*) AS c FROM users').c,licenses:queryOne('SELECT COUNT(*) AS c FROM licenses').c,activeLicenses:queryOne("SELECT COUNT(*) AS c FROM licenses WHERE status='used'").c,referrals:queryOne('SELECT COUNT(*) AS c FROM referrals').c}));
app.get('/api/admin/stats2', auth, adminOnly, (req, res) => res.json({
  users: queryOne('SELECT COUNT(*) AS c FROM users').c,
  licenses: queryOne('SELECT COUNT(*) AS c FROM licenses').c,
  activeLicenses: queryOne("SELECT COUNT(*) AS c FROM licenses WHERE status='used'").c,
  referrals: queryOne('SELECT COUNT(*) AS c FROM referrals').c
}));
app.get('/api/admin/users', auth, adminOnly, (req, res) => res.json(queryAll(
  'SELECT id,username,fullname,role,license_key,referral_code,referred_by,status,created_at FROM users ORDER BY id DESC')));
app.put('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  const { role, status } = req.body || {};
  if (role && !['admin', 'user'].includes(role)) return res.status(400).json({ success: false });
  if (status && !['active', 'disabled'].includes(status)) return res.status(400).json({ success: false });
  if (role) run('UPDATE users SET role=? WHERE id=?', [role, req.params.id]);
  if (status) run('UPDATE users SET status=? WHERE id=?', [status, req.params.id]);
  res.json({ success: true });
});
app.delete('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ success: false, message: 'Naftaada ma tirtiri kartid' });
  run('DELETE FROM users WHERE id=?', [req.params.id]); res.json({ success: true });
});
app.get('/api/licenses', auth, adminOnly, (req,res)=>res.json(queryAll('SELECT * FROM licenses ORDER BY id DESC')));
app.get('/api/admin/licenses', auth, adminOnly, (req, res) => res.json(queryAll('SELECT * FROM licenses ORDER BY id DESC')));
app.post(['/api/admin/licenses','/api/admin/licenses/bulk','/api/licenses/generate'], auth, adminOnly, (req, res) => {
  const count = Math.min(Math.max(Number(req.body?.count) || 1, 1), 100);
  const duration = req.body?.duration || '30 days'; const expires = expiry(duration);
  if (!expires) return res.status(400).json({ success: false, message: 'Duration khaldan' });
  const keys = [];
  for (let i = 0; i < count; i++) {
    const key = code('ABDI-VIP'); keys.push(key);
    db.run('INSERT INTO licenses (license_key,duration,expires_at,max_devices) VALUES (?,?,?,?)',
      [key, duration, expires, Number(req.body?.max_devices) || 1]);
  }
  saveDB(); res.status(201).json({ success: true, keys, expires_at: expires });
});
app.delete('/api/admin/licenses/:id', auth, adminOnly, (req, res) => {
  run('DELETE FROM licenses WHERE id=?', [req.params.id]); res.json({ success: true });
});
app.get('/api/admin/referrals', auth, adminOnly, (req, res) => res.json(queryAll('SELECT * FROM referrals ORDER BY id DESC')));

app.get('/api/telegram/status', auth, adminOnly, async (req, res) => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return res.json({ configured: false });
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const data = await response.json();
    res.json({ configured: true, ok: data.ok, username: data.result?.username || null });
  } catch { res.status(502).json({ configured: true, ok: false }); }
});
app.post('/api/telegram/test', auth, adminOnly, async (req, res) => {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_ADMIN_CHAT_ID)
    return res.status(400).json({ success: false, message: 'Telegram env vars ma diyaarsana' });
  await notifyTelegram('✅ ABDI VIP PANEL Telegram test');
  res.json({ success: true });
});

app.post('/api/ai/chat', auth, async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  const message = String(req.body?.message || '').slice(0, 4000);
  if (!apiKey) return res.status(503).json({ success: false, message: 'GEMINI_API_KEY ma diyaarsana' });
  if (!message) return res.status(400).json({ success: false, message: 'Message waa loo baahan yahay' });
  try {
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: process.env.GEMINI_MODEL || 'gemini-2.0-flash' });
    const result = await model.generateContent(message);
    res.json({ success: true, reply: result.response.text() });
  } catch (error) { res.status(502).json({ success: false, message: error.message }); }
});

async function cloudflare(pathname, options = {}) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) throw new Error('Cloudflare env vars ma diyaarsana');
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${pathname}`, {
    ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) }
  });
  if (!response.ok) throw new Error(`Cloudflare HTTP ${response.status}`);
  return response;
}
app.get('/api/worker-check', auth, adminOnly, async (req,res)=>{try{const url=req.query.worker_url||'https://a.dirxx.workers.dev';const r=await fetch(url);res.json({success:true,url,status:r.status,reachable:r.ok})}catch(e){res.status(502).json({success:false,message:e.message})}});
app.get('/api/worker/status', auth, adminOnly, async (req, res) => {
  try {
    const name = process.env.CLOUDFLARE_WORKER_NAME || 'a';
    const response = await cloudflare(`/workers/scripts/${encodeURIComponent(name)}`);
    res.json({ success: true, worker: name, reachable: response.ok });
  } catch (error) { res.status(502).json({ success: false, message: error.message }); }
});

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ success: false, message: 'Not found' });
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDB().then(() => app.listen(PORT, () => console.log(`ABDI VIP PANEL running on port ${PORT}`)))
  .catch(error => { console.error(error); process.exit(1); });
