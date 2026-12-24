const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const Database = require('better-sqlite3');
const webpush = require('web-push');

const app = express();
const server = http.createServer(app);

// Data directory (mount Railway volume here)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Database
const db = new Database(path.join(DATA_DIR, 'chat.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'text',
    content TEXT,
    filename TEXT,
    original_name TEXT,
    mimetype TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL
  )
`);

// Web Push (VAPID keys from env, otherwise generated once and kept in the data dir)
function loadVapid() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  const file = path.join(DATA_DIR, 'vapid.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = webpush.generateVAPIDKeys();
  fs.writeFileSync(file, JSON.stringify(keys));
  return keys;
}
const vapid = loadVapid();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', vapid.publicKey, vapid.privateKey);

function notifyUser(username, payload) {
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE username = ?').all(username);
  subs.forEach((s) => {
    webpush
      .sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(payload)
      )
      .catch((err) => {
        if (err.statusCode === 404 || err.statusCode === 410) {
          db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(s.endpoint);
        } else {
          console.error('Push failed:', err.statusCode || err.message);
        }
      });
  });
}

function previewText(m) {
  switch (m.type) {
    case 'image': return 'Sent a photo';
    case 'video': return 'Sent a video';
    case 'audio': return 'Sent a voice message';
    case 'file': return 'Sent a file';
    default: return (m.content || '').slice(0, 140);
  }
}

// Users
const USERS = {
  Inaaya: process.env.INAAYA_PASSWORD || 'Inaaya786',
  Neima: process.env.NEIMA_PASSWORD || 'Neima786',
  admin: process.env.ADMIN_PASSWORD || 'admin786786',
};
if (!process.env.INAAYA_PASSWORD || !process.env.NEIMA_PASSWORD || !process.env.ADMIN_PASSWORD) {
  console.warn('WARNING: using default passwords. Set INAAYA_PASSWORD, NEIMA_PASSWORD and ADMIN_PASSWORD.');
}
if (!process.env.SESSION_SECRET) {
  console.warn('WARNING: using default session secret. Set SESSION_SECRET.');
}

// Login throttling: 5 failures per IP+name locks that pair for 15 minutes
const attempts = new Map();
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
function throttleKey(req) {
  return `${req.ip}|${String((req.body && req.body.username) || '').toLowerCase()}`;
}
function isLocked(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (a.until && a.until > Date.now()) return true;
  if (a.until) attempts.delete(key);
  return false;
}
function recordFail(key) {
  const a = attempts.get(key) || { count: 0 };
  a.count += 1;
  if (a.count >= MAX_FAILS) { a.until = Date.now() + LOCK_MS; a.count = 0; }
  attempts.set(key, a);
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Session middleware
const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'inaaya-neima-private-chat-2026',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT,
  },
});

app.set('trust proxy', 1);

app.use(sessionMiddleware);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.get('/sw.js', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.set('Service-Worker-Allowed', '/');
  res.sendFile(path.join(__dirname, 'public', 'sw.js'));
});
app.use(express.static('public'));
app.use('/uploads', requireAuthApi, express.static(UPLOADS_DIR));

// Socket.io
const io = new Server(server);
io.use((socket, next) => {
  sessionMiddleware(socket.request, {}, next);
});

// Auth middleware
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  res.redirect('/');
}

function requireAuthApi(req, res, next) {
  if (req.session && req.session.user) return next();
  res.status(401).end();
}

// Multer
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

// --- Routes ---

app.get('/', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/chat');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', (req, res) => {
  const { username, password } = req.body;
  const key = throttleKey(req);
  if (isLocked(key)) return res.redirect('/?error=2');
  if (
    typeof username === 'string' &&
    Object.prototype.hasOwnProperty.call(USERS, username) &&
    safeEqual(USERS[username], password)
  ) {
    attempts.delete(key);
    return req.session.regenerate((err) => {
      if (err) return res.redirect('/?error=1');
      req.session.user = username;
      res.redirect('/chat');
    });
  }
  recordFail(key);
  res.redirect('/?error=1');
});

app.get('/chat', requireAuth, (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'chat.html'));
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: req.session.user, isAdmin: req.session.user === 'admin' });
});

app.get('/api/push/key', requireAuth, (_req, res) => {
  res.json({ key: vapid.publicKey });
});

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const user = req.session.user;
  if (user === 'admin') return res.status(403).json({ error: 'Forbidden' });
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ error: 'Bad subscription' });
  }
  db.prepare(
    'INSERT OR REPLACE INTO push_subscriptions (endpoint, username, p256dh, auth) VALUES (?, ?, ?, ?)'
  ).run(sub.endpoint, user, sub.keys.p256dh, sub.keys.auth);
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  const endpoint = req.body && req.body.endpoint;
  if (endpoint) {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND username = ?').run(endpoint, req.session.user);
  }
  res.json({ ok: true });
});

app.get('/api/messages', requireAuth, (_req, res) => {
  const messages = db.prepare('SELECT * FROM messages ORDER BY id ASC').all();
  res.json(messages);
});

app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });

  let type = 'file';
  if (req.file.mimetype.startsWith('image/')) type = 'image';
  else if (req.file.mimetype.startsWith('video/')) type = 'video';
  else if (req.file.mimetype.startsWith('audio/')) type = 'audio';

  res.json({
    filename: req.file.filename,
    originalname: req.file.originalname,
    mimetype: req.file.mimetype,
    type,
  });
});

// Delete messages: admin can delete any, Inaaya and Neima only their own
app.post('/api/messages/delete', requireAuth, (req, res) => {
  const user = req.session.user;
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
  if (ids.length === 0) return res.status(400).json({ error: 'No ids' });

  const placeholders = ids.map(() => '?').join(',');
  let rows;
  if (user === 'admin') {
    rows = db.prepare(`SELECT id, filename FROM messages WHERE id IN (${placeholders})`).all(...ids);
  } else {
    rows = db.prepare(`SELECT id, filename FROM messages WHERE id IN (${placeholders}) AND sender = ?`).all(...ids, user);
  }
  if (rows.length === 0) return res.status(403).json({ error: 'Forbidden' });

  const allowed = rows.map((r) => r.id);
  rows.forEach((r) => {
    if (!r.filename) return;
    const fp = path.join(UPLOADS_DIR, path.basename(r.filename));
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  });
  const ph2 = allowed.map(() => '?').join(',');
  db.prepare(`DELETE FROM messages WHERE id IN (${ph2})`).run(...allowed);
  io.emit('messages-deleted', allowed);
  res.json({ deleted: allowed.length });
});

// Admin: delete all messages
app.post('/api/messages/delete-all', requireAuth, (_req, res) => {
  if (_req.session.user !== 'admin') return res.status(403).json({ error: 'Forbidden' });

  const rows = db.prepare('SELECT filename FROM messages WHERE filename IS NOT NULL').all();
  rows.forEach((r) => {
    const fp = path.join(UPLOADS_DIR, r.filename);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
  });
  db.prepare('DELETE FROM messages').run();
  io.emit('messages-cleared');
  res.json({ deleted: 'all' });
});

app.post('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// --- Socket.io ---

const onlineUsers = new Set();

io.on('connection', (socket) => {
  const user = socket.request.session?.user;
  if (!user) return socket.disconnect();

  onlineUsers.add(user);
  io.emit('online-users', Array.from(onlineUsers));

  socket.on('send-message', (data) => {
    const stmt = db.prepare(
      'INSERT INTO messages (sender, type, content, filename, original_name, mimetype) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const result = stmt.run(
      user,
      data.type || 'text',
      data.content || null,
      data.filename || null,
      data.originalname || null,
      data.mimetype || null
    );
    const message = db.prepare('SELECT * FROM messages WHERE id = ?').get(result.lastInsertRowid);
    io.emit('new-message', message);

    const recipient = user === 'Inaaya' ? 'Neima' : user === 'Neima' ? 'Inaaya' : null;
    if (recipient) {
      notifyUser(recipient, { title: user, body: previewText(message), tag: 'chat', url: '/chat' });
    }
  });

  socket.on('typing', () => {
    socket.broadcast.emit('user-typing', user);
  });

  socket.on('stop-typing', () => {
    socket.broadcast.emit('user-stop-typing', user);
  });

  socket.on('disconnect', () => {
    onlineUsers.delete(user);
    io.emit('online-users', Array.from(onlineUsers));
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Inaaya & Neima chat running on port ${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
  const count = db.prepare('SELECT COUNT(*) as c FROM messages').get();
  console.log(`Messages in database: ${count.c}`);
});
