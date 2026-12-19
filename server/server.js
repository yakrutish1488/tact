import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { createConnectHub } from './ws.js';
import { createDiscordRpc } from './discord.js';
import { assertPublicUrl, clearStreamCache, detectTools, downloadToCache, findCachedTrackFile, getTrendingCharts, isSafePublicUrl, lookupCoverArt, resolveStreamInfo, resolveTrackFromUrl, searchExternal, setYtdlpCookiesPath } from './sources.js';
import { findOnlineLyrics, generateLyricsFromSubtitles, subtitlesToLrc } from './lyrics.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');
const DATA_DIR = path.resolve(process.env.TACT_DATA_DIR || path.join(ROOT_DIR, 'data'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const MAX_CACHE_BYTES = 500 * 1024 * 1024;
const PORT = Number(process.env.PORT || 4321);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_BYTES = 150 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_BYTES = Number(process.env.MAX_TOTAL_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024);
const MAX_COVER_BYTES = 4 * 1024 * 1024;
const rateBuckets = new Map();

function checkRateLimit(key, maxHits, windowMs) {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (rateBuckets.size > 5000) rateBuckets.clear();
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= maxHits) return false;
  bucket.count++;
  return true;
}

function isLocalHostRequest(req) {
  const addr = req.socket.remoteAddress || '';
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  // Requests relayed via Cloudflare Tunnel / reverse proxy arrive from loopback with forwarding headers
  return loopback && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'] && !req.headers['x-real-ip'];
}

function clientIpKey(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function hasValidAudioMagic(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return true;
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return true;
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') return true;
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') return true;
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  // MPEG ADTS / MP3 frame sync
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true;
  return false;
}

function getDirSizeBytes(dir) {
  let total = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      try { total += fs.statSync(path.join(dir, f)).size; } catch {}
    }
  } catch {}
  return total;
}

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(COVERS_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });

const activeDownloads = new Map();

function pruneAudioCache() {
  try {
    const entries = fs.readdirSync(CACHE_DIR)
      .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
      .map((f) => {
        const full = path.join(CACHE_DIR, f);
        const st = fs.statSync(full);
        return { full, size: st.size, mtime: st.mtimeMs };
      });
    let total = entries.reduce((acc, e) => acc + e.size, 0);
    if (total <= MAX_CACHE_BYTES) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const e of entries) {
      if (total <= MAX_CACHE_BYTES * 0.85) break;
      try { fs.rmSync(e.full, { force: true }); total -= e.size; } catch {}
    }
  } catch {}
}

function cacheStats() {
  try {
    const files = fs.readdirSync(CACHE_DIR).filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'));
    let bytes = 0;
    for (const f of files) {
      try { bytes += fs.statSync(path.join(CACHE_DIR, f)).size; } catch {}
    }
    return { files: files.length, mb: Math.round((bytes / 1024 / 1024) * 10) / 10 };
  } catch {
    return { files: 0, mb: 0 };
  }
}

function ensureCachedTrack(track) {
  if (!track || !track.id || track.source === 'community') return Promise.resolve(null);
  const hit = findCachedTrackFile(CACHE_DIR, track.id);
  if (hit) {
    try { const now = new Date(); fs.utimesSync(hit, now, now); } catch {}
    return Promise.resolve(hit);
  }
  if (activeDownloads.has(track.id)) return activeDownloads.get(track.id);
  const p = downloadToCache(track, CACHE_DIR)
    .then((file) => { pruneAudioCache(); return file; })
    .catch(() => null)
    .finally(() => activeDownloads.delete(track.id));
  activeDownloads.set(track.id, p);
  return p;
}

const db = new DatabaseSync(path.join(DATA_DIR, 'tact.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL,
    pass_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pair_codes (
    code TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL DEFAULT '',
    genre TEXT NOT NULL DEFAULT '',
    duration REAL NOT NULL DEFAULT 0,
    file_path TEXT,
    mime_type TEXT,
    cover_path TEXT,
    cover_url TEXT NOT NULL DEFAULT '',
    stream_url TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    is_public INTEGER NOT NULL DEFAULT 1,
    is_preview INTEGER NOT NULL DEFAULT 0,
    uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    play_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(source, external_id)
  );

  CREATE TABLE IF NOT EXISTS likes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, track_id)
  );

  CREATE TABLE IF NOT EXISTS playlists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_public INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY(playlist_id, track_id)
  );

  CREATE TABLE IF NOT EXISTS lyrics (
    track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    synced INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'manual',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
    played_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS friends (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    PRIMARY KEY(user_id, friend_id)
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  );
`);

function ensureColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
ensureColumn('users', 'avatar_path', 'TEXT');
ensureColumn('users', 'bio', "TEXT NOT NULL DEFAULT ''");
ensureColumn('playlists', 'cover_path', 'TEXT');

function getSetting(key) {
  const r = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return r ? r.value : '';
}
function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(key, String(value || ''));
}

const DEFAULT_DISCORD_CLIENT_ID = '1583956530020098181';
const isDiscordEnabled = () => getSetting('discord_enabled') !== '0';
const getDiscordClientId = () => getSetting('discord_client_id') || process.env.DISCORD_CLIENT_ID || DEFAULT_DISCORD_CLIENT_ID;

let geniusToken = process.env.GENIUS_ACCESS_TOKEN || getSetting('genius_token');
setYtdlpCookiesPath(getSetting('ytdlp_cookies_path'));
const discordRpc = createDiscordRpc();
discordRpc.configure({
  enabled: isDiscordEnabled(),
  clientId: getDiscordClientId()
});

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${key}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const derived = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

// Remove legacy iTunes preview tracks cleanly (cascades likes/history/playlist entries).
db.exec("DELETE FROM tracks WHERE source = 'itunes';");

function formatUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    bio: row.bio || '',
    avatar_url: row.avatar_path ? `/api/users/${row.id}/avatar?t=${encodeURIComponent(row.avatar_path.slice(0, 8))}` : ''
  };
}

function getUserPublic(id) {
  const row = db.prepare('SELECT id, username, display_name, bio, avatar_path FROM users WHERE id = ?').get(id);
  return formatUser(row);
}

let defaultUser = getUserPublic(
  (db.prepare('SELECT id FROM users WHERE username = ?').get('local') || {}).id || 0
);
if (!defaultUser) {
  const info = db
    .prepare('INSERT INTO users (username, display_name, pass_hash, created_at) VALUES (?, ?, ?, ?)')
    .run('local', 'Основной', '', Date.now());
  defaultUser = getUserPublic(Number(info.lastInsertRowid));
}

function createSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, Date.now());
  return token;
}

function authFromToken(token) {
  if (!token) return null;
  const row = db
    .prepare('SELECT u.id, u.username, u.display_name, u.bio, u.avatar_path FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?')
    .get(token);
  return formatUser(row);
}

function getReqUser(req, urlObj) {
  const auth = req.headers.authorization || '';
  let token = '';
  if (auth.startsWith('Bearer ')) token = auth.slice(7).trim();
  else if (urlObj) token = urlObj.searchParams.get('token') || '';
  return authFromToken(token);
}

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

const AUDIO_EXT_BY_MIME = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/webm': '.webm'
};

const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
};

const IMAGE_EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function formatTrack(row, likedSet, uploaderNames) {
  return {
    id: row.id,
    source: row.source,
    external_id: row.external_id,
    title: row.title,
    artist: row.artist,
    album: row.album || '',
    genre: row.genre || '',
    duration: Number(row.duration) || 0,
    cover_url: row.cover_path ? `/api/tracks/${row.id}/cover` : (row.cover_url || ''),
    stream_url: row.source === 'community' ? `/api/tracks/${row.id}/stream` : (row.stream_url || ''),
    source_url: row.source_url || '',
    is_public: Boolean(row.is_public),
    is_preview: Boolean(row.is_preview),
    uploaded_by: row.uploaded_by || null,
    uploader_name: row.uploaded_by && uploaderNames ? (uploaderNames.get(row.uploaded_by) || '') : '',
    play_count: row.play_count || 0,
    created_at: row.created_at,
    liked: likedSet ? likedSet.has(row.id) : false
  };
}

function getLikedSet(userId) {
  const rows = db.prepare('SELECT track_id FROM likes WHERE user_id = ?').all(userId);
  return new Set(rows.map((r) => r.track_id));
}

function getUploaderMap() {
  const rows = db.prepare('SELECT id, display_name FROM users').all();
  return new Map(rows.map((r) => [r.id, r.display_name]));
}

function upsertExternalTrack(input, userId) {
  const source = String(input.source || 'external').slice(0, 32);
  const externalId = String(input.external_id || input.source_url || input.stream_url || crypto.randomUUID()).slice(0, 512);
  const existing = db.prepare('SELECT * FROM tracks WHERE source = ? AND external_id = ?').get(source, externalId);
  if (existing) {
    if (input.stream_url && input.stream_url !== existing.stream_url) {
      db.prepare('UPDATE tracks SET stream_url = ? WHERE id = ?').run(String(input.stream_url), existing.id);
      existing.stream_url = String(input.stream_url);
    }
    if (input.cover_url && !existing.cover_url && !existing.cover_path) {
      db.prepare('UPDATE tracks SET cover_url = ? WHERE id = ?').run(String(input.cover_url), existing.id);
      existing.cover_url = String(input.cover_url);
    }
    return existing;
  }
  const info = db
    .prepare(
      `INSERT INTO tracks (
        source, external_id, title, artist, album, genre, duration,
        cover_url, stream_url, source_url, is_public, is_preview, uploaded_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      source,
      externalId,
      String(input.title || 'Без названия').slice(0, 200),
      String(input.artist || 'Неизвестный исполнитель').slice(0, 200),
      String(input.album || '').slice(0, 200),
      String(input.genre || '').slice(0, 64),
      Number.isFinite(Number(input.duration)) ? Number(input.duration) : 0,
      String(input.cover_url || '').slice(0, 1024),
      String(input.stream_url || '').slice(0, 2048),
      String(input.source_url || '').slice(0, 1024),
      input.is_public === false ? 0 : 1,
      input.is_preview ? 1 : 0,
      userId || null,
      Date.now()
    );
  return db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(info.lastInsertRowid));
}

function getLanUrls() {
  const ifaces = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(ifaces)) {
    for (const addr of ifaces[name] || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        urls.push(`http://${addr.address}:${PORT}`);
      }
    }
  }
  return urls;
}

function listNativeAudioDevices() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ native: false, devices: [] });
    const exe = path.join(ROOT_DIR, 'desktop', 'tact.exe');
    if (!fs.existsSync(exe)) return resolve({ native: false, devices: [] });
    execFile(exe, ['--devices'], { timeout: 3500, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return resolve({ native: false, devices: [] });
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve({ native: true, devices: Array.isArray(parsed) ? parsed : [] });
      } catch {
        resolve({ native: false, devices: [] });
      }
    });
  });
}

function safeAudioPath(filePath) {
  if (!filePath) return null;
  const resolved = path.resolve(UPLOADS_DIR, path.basename(filePath));
  if (!resolved.startsWith(UPLOADS_DIR + path.sep)) return null;
  return resolved;
}

function safeCoverPath(coverPath) {
  if (!coverPath) return null;
  const resolved = path.resolve(COVERS_DIR, path.basename(coverPath));
  if (!resolved.startsWith(COVERS_DIR + path.sep)) return null;
  return resolved;
}

function streamLocalFile(req, res, filePath, mimeHint) {
  if (!filePath || !fs.existsSync(filePath)) {
    return sendJson(res, 404, { error: 'Аудиофайл не найден' });
  }
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const mime = mimeHint || AUDIO_MIME_BY_EXT[ext] || 'application/octet-stream';
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    let start = match[1] ? Number(match[1]) : 0;
    let end = match[2] ? Number(match[2]) : size - 1;
    if (!match[1] && match[2]) {
      start = Math.max(0, size - Number(match[2]));
      end = size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    end = Math.min(end, size - 1);
    res.writeHead(206, {
      'Content-Type': mime,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'private, max-age=3600'
    });
    const stream = fs.createReadStream(filePath, { start, end });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': size,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'private, max-age=3600'
    });
    const stream = fs.createReadStream(filePath);
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}

function streamAudioFile(req, res, row) {
  return streamLocalFile(req, res, safeAudioPath(row.file_path), row.mime_type);
}

const hub = createConnectHub(authFromToken, getUserPublic, (uid, devName, state) => {
  discordRpc.updatePlayback(uid, devName, state);
});

function saveImageUpload(req, oldFile) {
  return new Promise((resolve, reject) => {
    const rawMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = IMAGE_EXT_BY_MIME[rawMime];
    if (!ext) return reject(new Error('Поддерживаются PNG, JPEG или WebP'));
    const name = crypto.randomUUID() + ext;
    const target = path.join(COVERS_DIR, name);
    let written = 0;
    let failed = false;
    const out = fs.createWriteStream(target);
    req.on('data', (chunk) => {
      written += chunk.length;
      if (written > MAX_COVER_BYTES && !failed) {
        failed = true;
        out.destroy();
        fs.rm(target, { force: true }, () => {});
        reject(new Error('Файл больше 4 МБ'));
        req.destroy();
      }
    });
    req.on('error', (err) => {
      out.destroy();
      fs.rm(target, { force: true }, () => {});
      if (!failed) reject(err);
    });
    out.on('error', (err) => {
      fs.rm(target, { force: true }, () => {});
      if (!failed) reject(err);
    });
    out.on('finish', () => {
      if (failed) return;
      if (written === 0) {
        fs.rmSync(target, { force: true });
        return reject(new Error('Пустой файл'));
      }
      const old = safeCoverPath(oldFile);
      if (old) fs.rmSync(old, { force: true });
      resolve(name);
    });
    req.pipe(out);
  });
}

function formatPlaylist(pl) {
  const mosaicRows = db
    .prepare(
      `SELECT t.id, t.cover_path, t.cover_url FROM playlist_tracks pt
       JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = ?
       ORDER BY pt.position ASC, pt.added_at ASC LIMIT 8`
    )
    .all(pl.id);
  const mosaic = [];
  for (const r of mosaicRows) {
    const u = r.cover_path ? `/api/tracks/${r.id}/cover` : (r.cover_url || '');
    if (u && !mosaic.includes(u)) mosaic.push(u);
    if (mosaic.length >= 4) break;
  }
  const owner = getUserPublic(pl.user_id);
  return {
    ...pl,
    cover_url: pl.cover_path ? `/api/playlists/${pl.id}/cover?t=${encodeURIComponent(pl.cover_path.slice(0, 8))}` : '',
    mosaic_covers: mosaic,
    owner_name: owner?.display_name || ''
  };
}

function friendRelation(meId, otherId) {
  if (meId === otherId) return 'self';
  const r = db
    .prepare('SELECT user_id, friend_id, status FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)')
    .get(meId, otherId, otherId, meId);
  if (!r) return 'none';
  if (r.status === 'accepted') return 'friends';
  return r.user_id === meId ? 'sent' : 'incoming';
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = urlObj.pathname;
  const method = req.method || 'GET';

  try {
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Track-Meta',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
      });
      return res.end();
    }

    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, version: '2026-12-19.22', uptime: Math.round(process.uptime()) });
    }

    if (pathname === '/api/media-key' && method === 'POST') {
      if (!isLocalHostRequest(req) || req.headers.origin) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      const body = await readJson(req, 4096);
      const allowed = new Set(['toggle', 'next', 'prev', 'pause']);
      const action = allowed.has(body?.action) ? body.action : '';
      if (!action) return sendJson(res, 400, { error: 'Invalid media action' });
      const sent = hub.sendMediaKey(action);
      return sendJson(res, 200, { ok: true, sent });
    }

    // Auth endpoints
    if (pathname === '/api/auth/bootstrap' && method === 'POST') {
      const token = createSession(defaultUser.id);
      return sendJson(res, 200, { token, user: defaultUser });
    }

    if (pathname === '/api/auth/register' && method === 'POST') {
      if (!checkRateLimit('auth:' + clientIpKey(req), 25, 5 * 60 * 1000)) {
        return sendJson(res, 429, { error: 'Слишком много попыток — подождите пару минут' });
      }
      const body = await readJson(req);
      const username = String(body.username || '').trim();
      const displayName = String(body.displayName || username).trim().slice(0, 40);
      const password = String(body.password || '');
      if (username.length < 2 || username.length > 32 || !/^[a-zA-Z0-9_.-]+$/.test(username)) {
        return sendJson(res, 400, { error: 'Логин: 2-32 символа (латиница, цифры, _ . -)' });
      }
      if (password.length < 4) {
        return sendJson(res, 400, { error: 'Пароль должен быть не короче 4 символов' });
      }
      const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (exists) return sendJson(res, 409, { error: 'Такой логин уже занят' });
      const info = db
        .prepare('INSERT INTO users (username, display_name, pass_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(username, displayName || username, hashPassword(password), Date.now());
      const user = getUserPublic(Number(info.lastInsertRowid));
      const token = createSession(user.id);
      return sendJson(res, 201, { token, user });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      if (!checkRateLimit('auth:' + clientIpKey(req), 25, 5 * 60 * 1000)) {
        return sendJson(res, 429, { error: 'Слишком много попыток — подождите пару минут' });
      }
      const body = await readJson(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const row = db.prepare('SELECT id, username, display_name, bio, avatar_path, pass_hash FROM users WHERE username = ?').get(username);
      if (!row || !row.pass_hash || !verifyPassword(password, row.pass_hash)) {
        return sendJson(res, 401, { error: 'Неверный логин или пароль' });
      }
      const user = formatUser(row);
      const token = createSession(user.id);
      return sendJson(res, 200, { token, user });
    }

    if (pathname === '/api/auth/claim-pair' && method === 'POST') {
      const body = await readJson(req);
      const code = String(body.code || '').trim().toUpperCase();
      db.prepare('DELETE FROM pair_codes WHERE expires_at < ?').run(Date.now());
      const row = db.prepare('SELECT code, user_id FROM pair_codes WHERE code = ?').get(code);
      if (!row) return sendJson(res, 404, { error: 'Код подключения истёк или не найден' });
      const user = getUserPublic(row.user_id);
      if (!user) return sendJson(res, 404, { error: 'Пользователь не найден' });
      db.prepare('DELETE FROM pair_codes WHERE code = ?').run(code);
      const token = createSession(user.id);
      return sendJson(res, 200, { token, user });
    }

    // Stream & cover routes (no auth header required for <audio>/<img> tags)
    const streamMatch = /^\/api\/tracks\/(\d+)\/stream$/.exec(pathname);
    if (streamMatch && method === 'GET') {
      const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(streamMatch[1]));
      if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
      if (!row.is_public) {
        const user = getReqUser(req, urlObj);
        if (!user || user.id !== row.uploaded_by) return sendJson(res, 403, { error: 'Нет доступа' });
      }
      return streamAudioFile(req, res, row);
    }

    // Same-origin proxy with local disk cache (instant Range 206 seeking + full duration + CORS)
    const proxyMatch = /^\/api\/tracks\/(\d+)\/proxy$/.exec(pathname);
    if (proxyMatch && method === 'GET') {
      const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(proxyMatch[1]));
      if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
      if (row.source === 'community') return streamAudioFile(req, res, row);

      // Fast path: already cached on disk -> perfect Range 206, exact duration, instant seek!
      const cachedFile = findCachedTrackFile(CACHE_DIR, row.id);
      if (cachedFile) {
        try { const now = new Date(); fs.utimesSync(cachedFile, now, now); } catch {}
        return streamLocalFile(req, res, cachedFile, null);
      }

      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      let info = null;
      try {
        info = await resolveStreamInfo(row, ac.signal);
      } catch (err) {
        if (ac.signal.aborted || res.writableEnded) return;
        return sendJson(res, 502, { error: err?.message || 'Поток недоступен' });
      }
      if (!info || !info.url || !isSafePublicUrl(info.url)) {
        return sendJson(res, 400, { error: 'Недоступный источник потока' });
      }
      try {
        await assertPublicUrl(info.url);
      } catch {
        return sendJson(res, 400, { error: 'Запрещённый адрес источника потока' });
      }
      // For HLS (.m3u8) tracks (common on SoundCloud/YouTube), download full file cleanly first so seeking & duration work properly
      if (info.isHls) {
        const downloaded = await ensureCachedTrack(row);
        if (downloaded && !res.writableEnded && !ac.signal.aborted) {
          return streamLocalFile(req, res, downloaded, null);
        }
        return sendJson(res, 502, { error: 'Не удалось кэшировать HLS-поток. Попробуйте другую версию.' });
      }
      const makeHeaders = (h) => {
        const out = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' };
        for (const [k, v] of Object.entries(h || {})) {
          const lk = k.toLowerCase();
          if (lk === 'user-agent' || lk === 'referer' || lk === 'origin' || lk === 'cookie' || lk === 'accept-language') {
            out[k] = String(v);
          }
        }
        if (req.headers.range) out.Range = req.headers.range;
        return out;
      };
      let upRes;
      try {
        upRes = await fetch(info.url, { headers: makeHeaders(info.headers), signal: ac.signal, redirect: 'follow' });
      } catch {
        if (ac.signal.aborted || res.writableEnded) return;
        const downloaded = await ensureCachedTrack(row);
        if (downloaded) return streamLocalFile(req, res, downloaded, null);
        return sendJson(res, 502, { error: 'Не удалось подключиться к источнику потока' });
      }
      if ((upRes.status === 403 || upRes.status === 410) && (row.source === 'youtube' || row.source === 'soundcloud' || row.source === 'bandcamp')) {
        clearStreamCache(row);
        const downloaded = await ensureCachedTrack(row);
        if (downloaded) return streamLocalFile(req, res, downloaded, null);
        return sendJson(res, 502, { error: 'Источник отклонил поток' });
      }
      if (!upRes.ok && upRes.status !== 206) {
        return sendJson(res, upRes.status === 416 ? 416 : 502, { error: 'Источник отклонил поток' });
      }
      // Cache in background so replays and seeks are instantaneous
      if (row.source !== 'direct') ensureCachedTrack(row).catch(() => {});
      const respHeaders = {
        'Content-Type': upRes.headers.get('content-type') || 'audio/mpeg',
        'Access-Control-Allow-Origin': '*',
        'Accept-Ranges': upRes.headers.get('accept-ranges') || 'bytes',
        'Cache-Control': 'no-store'
      };
      const cl = upRes.headers.get('content-length');
      const cr = upRes.headers.get('content-range');
      if (cl) respHeaders['Content-Length'] = cl;
      if (cr) respHeaders['Content-Range'] = cr;
      res.writeHead(upRes.status, respHeaders);
      if (!upRes.body) return res.end();
      const nodeStream = Readable.fromWeb(upRes.body);
      res.on('close', () => nodeStream.destroy());
      nodeStream.on('error', () => { if (!res.writableEnded) res.end(); });
      return nodeStream.pipe(res);
    }

    const coverMatch = /^\/api\/tracks\/(\d+)\/cover$/.exec(pathname);
    if (coverMatch && method === 'GET') {
      const row = db.prepare('SELECT cover_path FROM tracks WHERE id = ?').get(Number(coverMatch[1]));
      const coverFile = row ? safeCoverPath(row.cover_path) : null;
      if (!coverFile || !fs.existsSync(coverFile)) return sendJson(res, 404, { error: 'Обложка не найдена' });
      const ext = path.extname(coverFile).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400'
      });
      return fs.createReadStream(coverFile).pipe(res);
    }

    const plCoverGet = /^\/api\/playlists\/(\d+)\/cover$/.exec(pathname);
    if (plCoverGet && method === 'GET') {
      const row = db.prepare('SELECT cover_path FROM playlists WHERE id = ?').get(Number(plCoverGet[1]));
      const coverFile = row ? safeCoverPath(row.cover_path) : null;
      if (!coverFile || !fs.existsSync(coverFile)) return sendJson(res, 404, { error: 'Обложка не найдена' });
      const ext = path.extname(coverFile).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400'
      });
      return fs.createReadStream(coverFile).pipe(res);
    }

    const avatarGet = /^\/api\/users\/(\d+)\/avatar$/.exec(pathname);
    if (avatarGet && method === 'GET') {
      const row = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(Number(avatarGet[1]));
      const file = row ? safeCoverPath(row.avatar_path) : null;
      if (!file || !fs.existsSync(file)) return sendJson(res, 404, { error: 'Аватар не найден' });
      const ext = path.extname(file).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'image/jpeg',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400'
      });
      return fs.createReadStream(file).pipe(res);
    }

    // Authenticated API routes
    if (pathname.startsWith('/api/')) {
      const user = getReqUser(req, urlObj);
      if (!user) return sendJson(res, 401, { error: 'Требуется вход' });

      if (pathname === '/api/me' && method === 'GET') {
        return sendJson(res, 200, { user });
      }

      if (pathname === '/api/me/profile' && method === 'PATCH') {
        const body = await readJson(req);
        const cur = db.prepare('SELECT display_name, bio FROM users WHERE id = ?').get(user.id);
        const displayName = body.displayName !== undefined ? String(body.displayName).trim().slice(0, 40) : cur.display_name;
        const bio = body.bio !== undefined ? String(body.bio).trim().slice(0, 160) : cur.bio;
        db.prepare('UPDATE users SET display_name = ?, bio = ? WHERE id = ?').run(displayName || cur.display_name, bio, user.id);
        return sendJson(res, 200, { user: getUserPublic(user.id) });
      }

      if (pathname === '/api/me/avatar' && method === 'POST') {
        const cur = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(user.id);
        const name = await saveImageUpload(req, cur?.avatar_path);
        db.prepare('UPDATE users SET avatar_path = ? WHERE id = ?').run(name, user.id);
        return sendJson(res, 200, { user: getUserPublic(user.id) });
      }

      if (pathname === '/api/settings' && method === 'GET') {
        return sendJson(res, 200, {
          ytdlp_cookies_path: getSetting('ytdlp_cookies_path'),
          has_genius_token: Boolean(geniusToken),
          discord_enabled: isDiscordEnabled(),
          discord_client_id: getDiscordClientId(),
          discord_status: discordRpc.status()
        });
      }

      if (pathname === '/api/settings' && method === 'POST') {
        if (!isLocalHostRequest(req)) {
          return sendJson(res, 403, { error: 'Изменять системные настройки можно только локально на ПК' });
        }
        const body = await readJson(req);
        if (body.ytdlp_cookies_path !== undefined) {
          const p = String(body.ytdlp_cookies_path || '').trim().slice(0, 512);
          setSetting('ytdlp_cookies_path', p);
          setYtdlpCookiesPath(p);
        }
        if (body.genius_token !== undefined) {
          const t = String(body.genius_token || '').trim().slice(0, 256);
          setSetting('genius_token', t);
          geniusToken = t || process.env.GENIUS_ACCESS_TOKEN || '';
        }
        if (body.discord_enabled !== undefined || body.discord_client_id !== undefined) {
          const en = body.discord_enabled !== undefined ? Boolean(body.discord_enabled) : isDiscordEnabled();
          const cid = body.discord_client_id !== undefined
            ? (String(body.discord_client_id || '').replace(/[^0-9]/g, '').slice(0, 32) || DEFAULT_DISCORD_CLIENT_ID)
            : getDiscordClientId();
          setSetting('discord_enabled', en ? '1' : '0');
          setSetting('discord_client_id', cid);
          discordRpc.configure({ enabled: en, clientId: cid });
        }
        return sendJson(res, 200, {
          ok: true,
          ytdlp_cookies_path: getSetting('ytdlp_cookies_path'),
          has_genius_token: Boolean(geniusToken),
          discord_enabled: isDiscordEnabled(),
          discord_client_id: getDiscordClientId(),
          discord_status: discordRpc.status()
        });
      }

      if (pathname === '/api/system/install-deps' && method === 'POST') {
        if (!isLocalHostRequest(req)) {
          return sendJson(res, 403, { error: 'Установка компонентов доступна только локально на ПК' });
        }
        if (process.platform !== 'win32') {
          return sendJson(res, 400, { error: 'Автоустановка через PowerShell доступна только на Windows' });
        }
        const body = await readJson(req);
        const cmds = [];
        if (body.ytdlp !== false) {
          cmds.push('winget install --id yt-dlp.yt-dlp --source winget -e --accept-source-agreements --accept-package-agreements');
        }
        if (body.ffmpeg !== false) {
          cmds.push('winget install --id Gyan.FFmpeg --source winget -e --accept-source-agreements --accept-package-agreements');
        }
        if (body.whisper) {
          cmds.push('python -m pip install --upgrade faster-whisper');
        }
        if (!cmds.length) return sendJson(res, 400, { error: 'Не выбраны компоненты' });
        const script = `Write-Host "[tact] Установка компонентов..." -ForegroundColor Cyan; ${cmds.join('; ')}; Write-Host ""; Write-Host "[tact] Готово! Перезапустите tact.exe чтобы обновить статус." -ForegroundColor Green`;
        const child = spawn('powershell.exe', ['-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', script], {
          detached: true,
          stdio: 'ignore'
        });
        child.unref();
        return sendJson(res, 200, { ok: true, message: 'Открыто окно PowerShell для установки компонентов.' });
      }

      if (pathname === '/api/users/search' && method === 'GET') {
        const q = (urlObj.searchParams.get('q') || '').trim();
        const like = `%${q}%`;
        const rows = q
          ? db.prepare('SELECT id, username, display_name, bio, avatar_path FROM users WHERE username LIKE ? OR display_name LIKE ? ORDER BY display_name ASC LIMIT 20').all(like, like)
          : db.prepare('SELECT id, username, display_name, bio, avatar_path FROM users WHERE id != ? ORDER BY created_at DESC LIMIT 20').all(user.id);
        const items = rows.map((r) => ({
          ...formatUser(r),
          relation: friendRelation(user.id, r.id),
          ...hub.getUserStatus(r.id)
        }));
        return sendJson(res, 200, { items });
      }

      if (pathname === '/api/friends' && method === 'GET') {
        const rows = db
          .prepare('SELECT user_id, friend_id, status FROM friends WHERE user_id = ? OR friend_id = ? ORDER BY created_at DESC')
          .all(user.id, user.id);
        const friends = [];
        const incoming = [];
        const outgoing = [];
        for (const r of rows) {
          const otherId = r.user_id === user.id ? r.friend_id : r.user_id;
          const pub = getUserPublic(otherId);
          if (!pub) continue;
          const enriched = { ...pub, ...hub.getUserStatus(otherId) };
          if (r.status === 'accepted') friends.push(enriched);
          else if (r.friend_id === user.id) incoming.push(enriched);
          else outgoing.push(enriched);
        }
        return sendJson(res, 200, { friends, incoming, outgoing });
      }

      if (pathname === '/api/friends/request' && method === 'POST') {
        const body = await readJson(req);
        const targetId = Number(body.targetUserId || 0);
        if (!targetId || targetId === user.id) return sendJson(res, 400, { error: 'Некорректный пользователь' });
        const target = db.prepare('SELECT id FROM users WHERE id = ?').get(targetId);
        if (!target) return sendJson(res, 404, { error: 'Пользователь не найден' });
        const rel = friendRelation(user.id, targetId);
        if (rel === 'friends') return sendJson(res, 200, { status: 'accepted' });
        if (rel === 'incoming') {
          db.prepare("UPDATE friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ?").run(targetId, user.id);
          hub.notifyUser(targetId, { type: 'friends_update' });
          hub.notifyUser(user.id, { type: 'friends_update' });
          return sendJson(res, 200, { status: 'accepted' });
        }
        if (rel === 'none') {
          db.prepare("INSERT INTO friends (user_id, friend_id, status, created_at) VALUES (?, ?, 'pending', ?)").run(user.id, targetId, Date.now());
          hub.notifyUser(targetId, { type: 'friends_update' });
        }
        return sendJson(res, 200, { status: 'pending' });
      }

      if (pathname === '/api/friends/accept' && method === 'POST') {
        const body = await readJson(req);
        const fromId = Number(body.fromUserId || 0);
        const r = db.prepare("UPDATE friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ? AND status = 'pending'").run(fromId, user.id);
        if (!r.changes) return sendJson(res, 404, { error: 'Заявка не найдена' });
        hub.notifyUser(fromId, { type: 'friends_update' });
        hub.notifyUser(user.id, { type: 'friends_update' });
        return sendJson(res, 200, { status: 'accepted' });
      }

      const friendDelMatch = /^\/api\/friends\/(\d+)$/.exec(pathname);
      if (friendDelMatch && method === 'DELETE') {
        const otherId = Number(friendDelMatch[1]);
        db.prepare('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').run(user.id, otherId, otherId, user.id);
        hub.notifyUser(otherId, { type: 'friends_update' });
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/auth/pair' && method === 'POST') {
        db.prepare('DELETE FROM pair_codes WHERE expires_at < ?').run(Date.now());
        const code = crypto.randomBytes(4).toString('hex').toUpperCase();
        const expiresAt = Date.now() + 3 * 60 * 1000;
        db.prepare('INSERT INTO pair_codes (code, user_id, expires_at) VALUES (?, ?, ?)').run(code, user.id, expiresAt);
        const lanUrls = getLanUrls();
        return sendJson(res, 200, {
          code,
          expiresAt,
          lanUrls: lanUrls.map((u) => `${u}/?pair=${code}`)
        });
      }

      if (pathname === '/api/status' && method === 'GET') {
        const tools = await detectTools(urlObj.searchParams.get('refresh') === '1');
        const count = db.prepare('SELECT COUNT(*) AS c FROM tracks WHERE is_public = 1 OR uploaded_by = ?').get(user.id).c;
        const mem = process.memoryUsage();
        return sendJson(res, 200, {
          rssMB: Math.round(mem.rss / 1024 / 1024),
          heapMB: Math.round(mem.heapUsed / 1024 / 1024),
          uptime: Math.round(process.uptime()),
          trackCount: count,
          lanUrls: getLanUrls(),
          tools: {
            ytdlp: Boolean(tools.ytdlp),
            ffmpeg: Boolean(tools.ffmpeg),
            whisper: Boolean(tools.whisper)
          }
        });
      }

      if (pathname === '/api/audio-devices' && method === 'GET') {
        const info = await listNativeAudioDevices();
        return sendJson(res, 200, info);
      }

      if (pathname === '/api/connect/devices' && method === 'GET') {
        return sendJson(res, 200, hub.snapshot(user.id));
      }

      if (pathname === '/api/history' && method === 'DELETE') {
        db.prepare('DELETE FROM history WHERE user_id = ?').run(user.id);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/tracks' && method === 'GET') {
        const filter = urlObj.searchParams.get('filter') || 'all';
        const limit = Math.min(200, Math.max(1, Number(urlObj.searchParams.get('limit') || 80)));
        const likedSet = getLikedSet(user.id);
        const uploaders = getUploaderMap();
        let rows;
        if (filter === 'community') {
          rows = db
            .prepare("SELECT * FROM tracks WHERE source = 'community' AND (is_public = 1 OR uploaded_by = ?) ORDER BY created_at DESC LIMIT ?")
            .all(user.id, limit);
        } else if (filter === 'mine') {
          rows = db
            .prepare("SELECT * FROM tracks WHERE source = 'community' AND uploaded_by = ? ORDER BY created_at DESC LIMIT ?")
            .all(user.id, limit);
        } else if (filter === 'recent') {
          rows = db
            .prepare(
              `SELECT t.*, MAX(h.played_at) AS last_played
               FROM history h JOIN tracks t ON t.id = h.track_id
               WHERE h.user_id = ?
               GROUP BY t.id ORDER BY last_played DESC LIMIT ?`
            )
            .all(user.id, limit);
        } else {
          rows = db
            .prepare('SELECT * FROM tracks WHERE is_public = 1 OR uploaded_by = ? ORDER BY created_at DESC LIMIT ?')
            .all(user.id, limit);
        }
        return sendJson(res, 200, { items: rows.map((r) => formatTrack(r, likedSet, uploaders)) });
      }

      if (pathname === '/api/tracks/upload' && method === 'POST') {
        if (!checkRateLimit('upload:' + clientIpKey(req), 12, 60 * 1000)) {
          return sendJson(res, 429, { error: 'Слишком частая загрузка файлов' });
        }
        if (getDirSizeBytes(UPLOADS_DIR) >= MAX_TOTAL_UPLOAD_BYTES) {
          return sendJson(res, 507, { error: 'Лимит хранилища загрузок исчерпан' });
        }
        let meta = {};
        const metaHdr = req.headers['x-track-meta'];
        if (typeof metaHdr === 'string' && metaHdr) {
          try {
            meta = JSON.parse(Buffer.from(metaHdr, 'base64url').toString('utf8'));
          } catch {
            return sendJson(res, 400, { error: 'Некорректные метаданные трека' });
          }
        }
        const rawMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const origExt = path.extname(String(meta.filename || '')).toLowerCase();
        const ext = AUDIO_EXT_BY_MIME[rawMime] || (AUDIO_MIME_BY_EXT[origExt] ? origExt : null);
        if (!ext) {
          return sendJson(res, 400, { error: 'Поддерживаются MP3, WAV, FLAC, OGG, Opus, M4A, AAC, WebM' });
        }
        const mime = AUDIO_MIME_BY_EXT[ext] || rawMime || 'application/octet-stream';
        const storedName = crypto.randomUUID() + ext;
        const targetPath = path.join(UPLOADS_DIR, storedName);
        let bytesWritten = 0;
        let headBuf = Buffer.alloc(0);

        await new Promise((resolve, reject) => {
          const out = fs.createWriteStream(targetPath);
          let aborted = false;
          req.on('data', (chunk) => {
            if (headBuf.length < 16) {
              headBuf = Buffer.concat([headBuf, chunk.subarray(0, 16 - headBuf.length)]);
            }
            bytesWritten += chunk.length;
            if (bytesWritten > MAX_UPLOAD_BYTES && !aborted) {
              aborted = true;
              out.destroy();
              fs.rm(targetPath, { force: true }, () => {});
              reject(new Error('Файл больше 150 МБ'));
              req.destroy();
            }
          });
          req.on('error', (err) => {
            out.destroy();
            fs.rm(targetPath, { force: true }, () => {});
            reject(err);
          });
          out.on('error', (err) => {
            fs.rm(targetPath, { force: true }, () => {});
            reject(err);
          });
          out.on('finish', () => {
            if (!aborted) resolve();
          });
          req.pipe(out);
        });

        if (bytesWritten === 0) {
          fs.rmSync(targetPath, { force: true });
          return sendJson(res, 400, { error: 'Пустой файл' });
        }
        if (!hasValidAudioMagic(headBuf)) {
          fs.rmSync(targetPath, { force: true });
          return sendJson(res, 400, { error: 'Файл не похож на поддерживаемый аудиофайл' });
        }

        const fallbackTitle = path.basename(String(meta.filename || 'Трек'), path.extname(String(meta.filename || '')))
          .replace(/[_-]+/g, ' ')
          .trim() || 'Новый трек';
        const title = String(meta.title || fallbackTitle).trim().slice(0, 200);
        const artist = String(meta.artist || user.display_name).trim().slice(0, 200);
        const album = String(meta.album || '').trim().slice(0, 200);
        const genre = String(meta.genre || '').trim().slice(0, 64);
        const duration = Number.isFinite(Number(meta.duration)) ? Math.max(0, Number(meta.duration)) : 0;
        const isPublic = meta.isPublic === false ? 0 : 1;

        const info = db
          .prepare(
            `INSERT INTO tracks (
              source, external_id, title, artist, album, genre, duration,
              file_path, mime_type, is_public, uploaded_by, created_at
            ) VALUES ('community', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(storedName, title, artist, album, genre, duration, storedName, mime, isPublic, user.id, Date.now());
        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(info.lastInsertRowid));
        const formatted = formatTrack(row, getLikedSet(user.id), getUploaderMap());
        if (isPublic) hub.broadcastLibraryEvent('track_added', formatted);
        // Best-effort cover art lookup in background for uploads without a custom cover
        lookupCoverArt(row.artist, row.title).then((url) => {
          if (url) {
            const cur = db.prepare('SELECT cover_path, cover_url FROM tracks WHERE id = ?').get(row.id);
            if (cur && !cur.cover_path && !cur.cover_url) {
              db.prepare('UPDATE tracks SET cover_url = ? WHERE id = ?').run(url, row.id);
              hub.broadcastLibraryEvent('track_updated', { id: row.id, cover_url: url });
            }
          }
        }).catch(() => {});
        return sendJson(res, 201, { track: formatted });
      }

      if (pathname === '/api/tracks/ensure' && method === 'POST') {
        const body = await readJson(req);
        const row = upsertExternalTrack(body, user.id);
        return sendJson(res, 200, { track: formatTrack(row, getLikedSet(user.id), getUploaderMap()) });
      }

      if (pathname === '/api/tracks/from-url' && method === 'POST') {
        const body = await readJson(req);
        const rawUrl = String(body.url || '').trim();
        let meta;
        try {
          meta = await resolveTrackFromUrl(rawUrl);
        } catch (err) {
          return sendJson(res, 400, { error: err?.message || 'Некорректная или недоступная ссылка' });
        }
        if (body.title) meta.title = String(body.title).trim();
        if (body.artist) meta.artist = String(body.artist).trim();
        meta.is_public = body.isPublic !== false;
        const row = upsertExternalTrack(meta, user.id);
        const formatted = formatTrack(row, getLikedSet(user.id), getUploaderMap());
        if (row.is_public) hub.broadcastLibraryEvent('track_added', formatted);
        return sendJson(res, 201, { track: formatted });
      }

      const trackCoverPost = /^\/api\/tracks\/(\d+)\/cover$/.exec(pathname);
      if (trackCoverPost && method === 'POST') {
        const trackId = Number(trackCoverPost[1]);
        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
        if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
        if (row.uploaded_by && row.uploaded_by !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        const name = await saveImageUpload(req, row.cover_path);
        db.prepare('UPDATE tracks SET cover_path = ? WHERE id = ?').run(name, trackId);
        return sendJson(res, 200, { cover_url: `/api/tracks/${trackId}/cover` });
      }

      const trackIdMatch = /^\/api\/tracks\/(\d+)$/.exec(pathname);
      if (trackIdMatch && method === 'DELETE') {
        const trackId = Number(trackIdMatch[1]);
        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
        if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
        if (row.uploaded_by && row.uploaded_by !== user.id) {
          return sendJson(res, 403, { error: 'Удалить можно только свой загруженный трек' });
        }
        const fp = safeAudioPath(row.file_path);
        const cp = safeCoverPath(row.cover_path);
        if (fp) fs.rmSync(fp, { force: true });
        if (cp) fs.rmSync(cp, { force: true });
        db.prepare('DELETE FROM tracks WHERE id = ?').run(trackId);
        hub.broadcastLibraryEvent('track_deleted', { id: trackId });
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/cache' && method === 'GET') {
        return sendJson(res, 200, cacheStats());
      }
      if (pathname === '/api/cache' && method === 'DELETE') {
        let removed = 0;
        for (const f of fs.readdirSync(CACHE_DIR)) {
          try { fs.rmSync(path.join(CACHE_DIR, f), { force: true }); removed++; } catch {}
        }
        return sendJson(res, 200, { ok: true, removed, ...cacheStats() });
      }

      const warmMatch = /^\/api\/tracks\/(\d+)\/warm$/.exec(pathname);
      if (warmMatch && method === 'POST') {
        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(warmMatch[1]));
        if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
        if (row.source === 'community' || findCachedTrackFile(CACHE_DIR, row.id)) {
          return sendJson(res, 200, { cached: true, url: row.source === 'community' ? `/api/tracks/${row.id}/stream` : `/api/tracks/${row.id}/proxy` });
        }
        ensureCachedTrack(row).catch(() => {});
        return sendJson(res, 202, { cached: false, warming: true, url: `/api/tracks/${row.id}/proxy` });
      }

      const resolveMatch = /^\/api\/tracks\/(\d+)\/resolve$/.exec(pathname);
      if (resolveMatch && method === 'GET') {
        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(resolveMatch[1]));
        if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
        if (!row.is_public && row.uploaded_by !== user.id) return sendJson(res, 403, { error: 'Нет доступа' });
        if (row.source === 'community') {
          return sendJson(res, 200, { url: `/api/tracks/${row.id}/stream`, cached: true, source: row.source });
        }
        // Already downloaded in local disk cache -> instant 0ms playback & full Range seeking!
        if (findCachedTrackFile(CACHE_DIR, row.id)) {
          return sendJson(res, 200, { url: `/api/tracks/${row.id}/proxy`, cached: true, source: row.source });
        }
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        const info = await resolveStreamInfo(row, ac.signal);
        if (ac.signal.aborted || res.writableEnded) return;
        if (info.isHls) {
          // Download HLS track completely so duration and seeking work properly
          const downloaded = await ensureCachedTrack(row);
          if (downloaded) {
            return sendJson(res, 200, { url: `/api/tracks/${row.id}/proxy`, cached: true, source: row.source });
          }
          return sendJson(res, 502, { error: 'Не удалось подготовить поток. Попробуйте другую версию.' });
        }
        // Kick off background cache so future plays & seeks are instantaneous
        ensureCachedTrack(row).catch(() => {});
        const useProxy = row.source === 'youtube' || row.source === 'soundcloud' || row.source === 'bandcamp' || row.source === 'external';
        return sendJson(res, 200, {
          url: useProxy ? `/api/tracks/${row.id}/proxy` : info.url,
          proxy_url: `/api/tracks/${row.id}/proxy`,
          cached: false,
          source: row.source,
          is_preview: Boolean(row.is_preview)
        });
      }

      const playMatch = /^\/api\/tracks\/(\d+)\/played$/.exec(pathname);
      if (playMatch && method === 'POST') {
        const trackId = Number(playMatch[1]);
        const exists = db.prepare('SELECT id FROM tracks WHERE id = ?').get(trackId);
        if (exists) {
          db.prepare('UPDATE tracks SET play_count = play_count + 1 WHERE id = ?').run(trackId);
          db.prepare('INSERT INTO history (user_id, track_id, played_at) VALUES (?, ?, ?)').run(user.id, trackId, Date.now());
        }
        return sendJson(res, 200, { ok: true });
      }

      const enrichCoverMatch = /^\/api\/tracks\/(\d+)\/enrich-cover$/.exec(pathname);
      if (enrichCoverMatch && method === 'POST') {
        const trackId = Number(enrichCoverMatch[1]);
        const row = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
        if (!row) return sendJson(res, 404, { error: 'Трек не найден' });
        if (row.cover_path) return sendJson(res, 200, { cover_url: `/api/tracks/${trackId}/cover` });
        if (row.cover_url) return sendJson(res, 200, { cover_url: row.cover_url });
        const found = await lookupCoverArt(row.artist, row.title);
        if (found) {
          db.prepare('UPDATE tracks SET cover_url = ? WHERE id = ?').run(found, trackId);
        }
        return sendJson(res, 200, { cover_url: found || '' });
      }

      if (pathname === '/api/charts' && method === 'GET') {
        const charts = await getTrendingCharts();
        return sendJson(res, 200, charts);
      }

      if (pathname === '/api/search' && method === 'GET') {
        const q = (urlObj.searchParams.get('q') || '').trim();
        const sourcesParam = urlObj.searchParams.get('sources') || 'audius,hearthis,archive,youtube,soundcloud';
        const sources = sourcesParam.split(',').map((s) => s.trim()).filter((s) => s && s !== 'itunes');
        const limit = Math.max(1, Math.min(30, Math.floor(Number(urlObj.searchParams.get('limit') || 20))));
        const offset = Math.max(0, Math.min(200, Math.floor(Number(urlObj.searchParams.get('offset') || 0))));
        const likedSet = getLikedSet(user.id);
        const uploaders = getUploaderMap();
        let community = [];
        let communityHasMore = false;
        if (q && offset === 0) {
          const like = `%${q}%`;
          const rows = db
            .prepare(
              `SELECT * FROM tracks
               WHERE (is_public = 1 OR uploaded_by = ?)
               AND (title LIKE ? OR artist LIKE ? OR album LIKE ? OR genre LIKE ?)
               ORDER BY play_count DESC, created_at DESC LIMIT 31`
            )
            .all(user.id, like, like, like, like);
          communityHasMore = rows.length > 30;
          community = rows.slice(0, 30).map((r) => formatTrack(r, likedSet, uploaders));
        }
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        const includeExternal = urlObj.searchParams.get('external') !== '0' && q.length >= 2;
        const ext = includeExternal
          ? await searchExternal(q, sources, limit, ac.signal, offset)
          : { items: [], errors: {}, hasMore: false, sourceCounts: {}, tools: await detectTools() };
        if (ac.signal.aborted || res.writableEnded) return;
        const usersFound = q.length >= 2 && offset === 0
          ? db.prepare('SELECT id, username, display_name, bio, avatar_path FROM users WHERE username LIKE ? OR display_name LIKE ? LIMIT 8')
              .all(`%${q}%`, `%${q}%`)
              .map((r) => ({ ...formatUser(r), relation: friendRelation(user.id, r.id), ...hub.getUserStatus(r.id) }))
          : [];
        return sendJson(res, 200, {
          community,
          communityHasMore,
          external: ext.items,
          hasMore: Boolean(ext.hasMore),
          sourceCounts: ext.sourceCounts || {},
          suggestions: ext.suggestions || [],
          users: usersFound,
          errors: ext.errors,
          tools: {
            ytdlp: Boolean(ext.tools.ytdlp),
            ffmpeg: Boolean(ext.tools.ffmpeg),
            whisper: Boolean(ext.tools.whisper)
          }
        });
      }

      // Likes / Favorites
      if (pathname === '/api/likes' && method === 'GET') {
        const rows = db
          .prepare(
            `SELECT t.* FROM likes l
             JOIN tracks t ON t.id = l.track_id
             WHERE l.user_id = ?
             ORDER BY l.created_at DESC`
          )
          .all(user.id);
        const likedSet = new Set(rows.map((r) => r.id));
        const uploaders = getUploaderMap();
        return sendJson(res, 200, { items: rows.map((r) => formatTrack(r, likedSet, uploaders)) });
      }

      const likeMatch = /^\/api\/likes\/(\d+)$/.exec(pathname);
      if (likeMatch && method === 'POST') {
        const trackId = Number(likeMatch[1]);
        const exists = db.prepare('SELECT id FROM tracks WHERE id = ?').get(trackId);
        if (!exists) return sendJson(res, 404, { error: 'Трек не найден' });
        const cur = db.prepare('SELECT 1 FROM likes WHERE user_id = ? AND track_id = ?').get(user.id, trackId);
        if (cur) {
          db.prepare('DELETE FROM likes WHERE user_id = ? AND track_id = ?').run(user.id, trackId);
          return sendJson(res, 200, { liked: false, trackId });
        } else {
          db.prepare('INSERT INTO likes (user_id, track_id, created_at) VALUES (?, ?, ?)').run(user.id, trackId, Date.now());
          return sendJson(res, 200, { liked: true, trackId });
        }
      }

      // Playlists
      if (pathname === '/api/playlists' && method === 'GET') {
        const rows = db
          .prepare(
            `SELECT p.*, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS track_count
             FROM playlists p
             WHERE p.user_id = ? OR p.is_public = 1
             ORDER BY p.created_at DESC`
          )
          .all(user.id);
        return sendJson(res, 200, { items: rows.map(formatPlaylist) });
      }

      if (pathname === '/api/playlists' && method === 'POST') {
        const body = await readJson(req);
        const name = String(body.name || '').trim().slice(0, 80);
        if (!name) return sendJson(res, 400, { error: 'Введите название плейлиста' });
        const desc = String(body.description || '').trim().slice(0, 300);
        const isPublic = body.isPublic ? 1 : 0;
        const info = db
          .prepare('INSERT INTO playlists (user_id, name, description, is_public, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(user.id, name, desc, isPublic, Date.now());
        const pl = db.prepare('SELECT *, 0 AS track_count FROM playlists WHERE id = ?').get(Number(info.lastInsertRowid));
        return sendJson(res, 201, { playlist: formatPlaylist(pl) });
      }

      const plCoverPost = /^\/api\/playlists\/(\d+)\/cover$/.exec(pathname);
      if (plCoverPost && method === 'POST') {
        const plId = Number(plCoverPost[1]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        const name = await saveImageUpload(req, pl.cover_path);
        db.prepare('UPDATE playlists SET cover_path = ? WHERE id = ?').run(name, plId);
        const updated = db.prepare('SELECT *, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = playlists.id) AS track_count FROM playlists WHERE id = ?').get(plId);
        return sendJson(res, 200, { playlist: formatPlaylist(updated) });
      }
      if (plCoverPost && method === 'DELETE') {
        const plId = Number(plCoverPost[1]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        const old = safeCoverPath(pl.cover_path);
        if (old) fs.rmSync(old, { force: true });
        db.prepare('UPDATE playlists SET cover_path = NULL WHERE id = ?').run(plId);
        const updated = db.prepare('SELECT *, (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = playlists.id) AS track_count FROM playlists WHERE id = ?').get(plId);
        return sendJson(res, 200, { playlist: formatPlaylist(updated) });
      }

      const plMatch = /^\/api\/playlists\/(\d+)$/.exec(pathname);
      if (plMatch && method === 'GET') {
        const plId = Number(plMatch[1]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (!pl.is_public && pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет доступа' });
        const rows = db
          .prepare(
            `SELECT t.*, pt.position, pt.added_at FROM playlist_tracks pt
             JOIN tracks t ON t.id = pt.track_id
             WHERE pt.playlist_id = ?
             ORDER BY pt.position ASC, pt.added_at ASC`
          )
          .all(plId);
        const likedSet = getLikedSet(user.id);
        const uploaders = getUploaderMap();
        return sendJson(res, 200, {
          playlist: formatPlaylist({ ...pl, track_count: rows.length }),
          tracks: rows.map((r) => ({ ...formatTrack(r, likedSet, uploaders), added_at: r.added_at }))
        });
      }

      if (plMatch && method === 'PATCH') {
        const plId = Number(plMatch[1]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        const body = await readJson(req);
        const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) : pl.name;
        const desc = body.description !== undefined ? String(body.description).trim().slice(0, 300) : pl.description;
        const isPublic = body.isPublic !== undefined ? (body.isPublic ? 1 : 0) : pl.is_public;
        db.prepare('UPDATE playlists SET name = ?, description = ?, is_public = ? WHERE id = ?').run(name || pl.name, desc, isPublic, plId);
        return sendJson(res, 200, { playlist: db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId) });
      }

      if (plMatch && method === 'DELETE') {
        const plId = Number(plMatch[1]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        const old = safeCoverPath(pl.cover_path);
        if (old) fs.rmSync(old, { force: true });
        db.prepare('DELETE FROM playlists WHERE id = ?').run(plId);
        return sendJson(res, 200, { ok: true });
      }

      const plTracksMatch = /^\/api\/playlists\/(\d+)\/tracks$/.exec(pathname);
      if (plTracksMatch && method === 'POST') {
        const plId = Number(plTracksMatch[1]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        const body = await readJson(req);
        let trackId = Number(body.trackId || 0);
        if (!trackId && body.track) {
          trackId = upsertExternalTrack(body.track, user.id).id;
        }
        if (!trackId) return sendJson(res, 400, { error: 'Не указан трек' });
        const maxPos = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM playlist_tracks WHERE playlist_id = ?').get(plId).m;
        db.prepare('INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)').run(plId, trackId, maxPos + 1, Date.now());
        return sendJson(res, 200, { ok: true, trackId });
      }

      const plTrackDel = /^\/api\/playlists\/(\d+)\/tracks\/(\d+)$/.exec(pathname);
      if (plTrackDel && method === 'DELETE') {
        const plId = Number(plTrackDel[1]);
        const trackId = Number(plTrackDel[2]);
        const pl = db.prepare('SELECT * FROM playlists WHERE id = ?').get(plId);
        if (!pl) return sendJson(res, 404, { error: 'Плейлист не найден' });
        if (pl.user_id !== user.id) return sendJson(res, 403, { error: 'Нет прав' });
        db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?').run(plId, trackId);
        return sendJson(res, 200, { ok: true });
      }

      // Lyrics
      const lyricsMatch = /^\/api\/tracks\/(\d+)\/lyrics$/.exec(pathname);
      if (lyricsMatch && method === 'GET') {
        const trackId = Number(lyricsMatch[1]);
        const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
        if (!track) return sendJson(res, 404, { error: 'Трек не найден' });
        let row = db.prepare('SELECT * FROM lyrics WHERE track_id = ?').get(trackId);
        if (!row && urlObj.searchParams.get('auto') !== '0') {
          const found = await findOnlineLyrics(track, geniusToken);
          if (found) {
            db.prepare(
              'INSERT OR REPLACE INTO lyrics (track_id, content, synced, source, updated_at) VALUES (?, ?, ?, ?, ?)'
            ).run(trackId, found.content, found.synced ? 1 : 0, found.source, Date.now());
            row = db.prepare('SELECT * FROM lyrics WHERE track_id = ?').get(trackId);
          }
        }
        return sendJson(res, 200, {
          lyrics: row
            ? { content: row.content, synced: Boolean(row.synced), source: row.source, updated_at: row.updated_at }
            : null
        });
      }

      if (lyricsMatch && method === 'POST') {
        const trackId = Number(lyricsMatch[1]);
        const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
        if (!track) return sendJson(res, 404, { error: 'Трек не найден' });
        const body = await readJson(req, 512 * 1024);
        const raw = String(body.content || '').trim();
        if (!raw) {
          db.prepare('DELETE FROM lyrics WHERE track_id = ?').run(trackId);
          return sendJson(res, 200, { lyrics: null });
        }
        const conv = subtitlesToLrc(raw);
        const source = /-->/.test(raw) ? 'subtitles' : String(body.source || 'manual').slice(0, 32);
        db.prepare(
          'INSERT OR REPLACE INTO lyrics (track_id, content, synced, source, updated_at) VALUES (?, ?, ?, ?, ?)'
        ).run(trackId, conv.lrc, conv.synced ? 1 : 0, source, Date.now());
        return sendJson(res, 200, {
          lyrics: { content: conv.lrc, synced: conv.synced, source, updated_at: Date.now() }
        });
      }

      const lyricsGenMatch = /^\/api\/tracks\/(\d+)\/lyrics\/generate$/.exec(pathname);
      if (lyricsGenMatch && method === 'POST') {
        const trackId = Number(lyricsGenMatch[1]);
        const track = db.prepare('SELECT * FROM tracks WHERE id = ?').get(trackId);
        if (!track) return sendJson(res, 404, { error: 'Трек не найден' });
        const localFile = track.source === 'community' ? safeAudioPath(track.file_path) : null;
        const result = await generateLyricsFromSubtitles(track, localFile, geniusToken);
        if (!result.ok) {
          return sendJson(res, 200, result);
        }
        db.prepare(
          'INSERT OR REPLACE INTO lyrics (track_id, content, synced, source, updated_at) VALUES (?, ?, ?, ?, ?)'
        ).run(trackId, result.content, result.synced ? 1 : 0, result.source, Date.now());
        return sendJson(res, 200, {
          ok: true,
          engine: result.engine,
          lyrics: { content: result.content, synced: result.synced, source: result.source, updated_at: Date.now() }
        });
      }

      return sendJson(res, 404, { error: 'Неизвестный маршрут API' });
    }

    // Static web app serving
    if (method === 'GET' || method === 'HEAD') {
      const cleanPath = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
      const target = path.resolve(WEB_DIR, '.' + cleanPath);
      if (!target.startsWith(WEB_DIR + path.sep) && target !== path.join(WEB_DIR, 'index.html')) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      const fileToServe = fs.existsSync(target) && fs.statSync(target).isFile()
        ? target
        : path.join(WEB_DIR, 'index.html');
      const ext = path.extname(fileToServe).toLowerCase();
      const stat = fs.statSync(fileToServe);
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': ext === '.svg' || ext === '.png' || ext === '.ico'
          ? 'public, max-age=3600'
          : 'no-store, no-cache, must-revalidate'
      });
      if (method === 'HEAD') return res.end();
      return fs.createReadStream(fileToServe).pipe(res);
    }

    sendJson(res, 405, { error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[tact]', err?.message || err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || 'Внутренняя ошибка сервера' });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.on('upgrade', (req, socket, head) => {
  hub.handleUpgrade(req, socket, head);
});

server.listen(PORT, HOST, () => {
  const lan = getLanUrls();
  console.log(`tact server listening on http://127.0.0.1:${PORT}`);
  if (lan.length) console.log(`LAN: ${lan.join(', ')}`);
  // Non-blocking startup warmup: detect tools, charts, and cache top recent/liked external tracks
  setTimeout(async () => {
    try {
      await detectTools(true);
      if (process.env.TACT_NO_WARMUP === '1') return;
      await getTrendingCharts().catch(() => {});
      const top = db.prepare(
        `SELECT DISTINCT t.* FROM tracks t
         LEFT JOIN likes l ON l.track_id = t.id
         LEFT JOIN history h ON h.track_id = t.id
         WHERE t.source != 'community' AND (l.track_id IS NOT NULL OR h.track_id IS NOT NULL)
         ORDER BY COALESCE(l.created_at, h.played_at, t.created_at) DESC
         LIMIT 6`
      ).all();
      for (const row of top) {
        if (!findCachedTrackFile(CACHE_DIR, row.id)) {
          await ensureCachedTrack(row);
        }
      }
    } catch {}
  }, 400).unref();
});

function shutdown() {
  discordRpc.close();
  hub.close();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
