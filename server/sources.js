import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let audiusHostCache = { host: null, expiresAt: 0 };
const streamUrlCache = new Map();
const searchCache = new Map();
let toolCache = { checkedAt: 0, ytdlp: null, ffmpeg: null, whisper: null, python: null };
let chartCache = { at: 0, data: null };
let ytdlpCookiesPath = '';

const JAMENDO_CLIENT_ID = process.env.JAMENDO_CLIENT_ID || '';

export function setYtdlpCookiesPath(p) {
  ytdlpCookiesPath = typeof p === 'string' ? p.trim() : '';
}

function cookieArgs() {
  if (ytdlpCookiesPath && fs.existsSync(ytdlpCookiesPath)) {
    return ['--cookies', ytdlpCookiesPath];
  }
  return [];
}

function friendlyYtdlpError(err) {
  const msg = String(err?.stderr || err?.message || err || '');
  if (/sign in to confirm|not a bot|cookies/i.test(msg)) {
    return 'YouTube требует вход в аккаунт для этого видео. Выберите версию из SoundCloud / Audius или укажите cookies.txt в Настройках.';
  }
  if (/video unavailable|private video|removed|copyright/i.test(msg)) {
    return 'Видео недоступно на площадке.';
  }
  if (/timed? ?out|ETIMEDOUT/i.test(msg)) {
    return 'Превышено время ожидания ответа площадки.';
  }
  return 'Не удалось получить аудиопоток с площадки.';
}

function searchFileRecursive(dir, targets, maxDepth) {
  if (maxDepth < 0) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (e.isFile() && targets.has(e.name.toLowerCase())) {
      return path.join(dir, e.name);
    }
  }
  if (maxDepth === 0) return null;
  for (const e of entries) {
    if (e.isDirectory()) {
      const hit = searchFileRecursive(path.join(dir, e.name), targets, maxDepth - 1);
      if (hit) return hit;
    }
  }
  return null;
}

function findExecutable(candidates) {
  const names = process.platform === 'win32'
    ? candidates.map((c) => (c.endsWith('.exe') ? c : c + '.exe'))
    : candidates;
  const targets = new Set(names.map((n) => n.toLowerCase()));

  // 1. Scan PATH directly (instant, no PyInstaller cold-start timeout)
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }

  // 2. Scan common Windows package manager dirs (WinGet Links + Packages, Scoop, Chocolatey, C:\ffmpeg\bin)
  if (process.platform === 'win32') {
    const flatDirs = [];
    if (process.env.LOCALAPPDATA) {
      flatDirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    }
    if (process.env.USERPROFILE) {
      flatDirs.push(path.join(process.env.USERPROFILE, 'scoop', 'shims'));
    }
    flatDirs.push('C:\\ProgramData\\chocolatey\\bin', 'C:\\ffmpeg\\bin');
    for (const dir of flatDirs) {
      for (const name of names) {
        const full = path.join(dir, name);
        if (fs.existsSync(full)) return full;
      }
    }
    if (process.env.LOCALAPPDATA) {
      const pkgsDir = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
      const pkgHit = searchFileRecursive(pkgsDir, targets, 3);
      if (pkgHit) return pkgHit;
    }
  }

  return null;
}

function ffmpegArgs() {
  if (toolCache.ffmpeg && path.isAbsolute(toolCache.ffmpeg)) {
    return ['--ffmpeg-location', path.dirname(toolCache.ffmpeg)];
  }
  return [];
}

function findAllPythonExecutables() {
  const found = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const norm = path.normalize(p);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key) || !fs.existsSync(norm)) return;
    seen.add(key);
    found.push(norm);
  };

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    // Prefer standard CPython installs (e.g. Python311/312) where faster-whisper wheels live
    const pyRoot = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    try {
      const dirs = fs.readdirSync(pyRoot).filter((d) => /^Python3\d+/i.test(d)).sort().reverse();
      for (const d of dirs) add(path.join(pyRoot, d, 'python.exe'));
    } catch {}
    add(path.join(process.env.LOCALAPPDATA, 'Python', 'bin', 'python.exe'));
  }

  const names = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    if (process.platform === 'win32' && /windowsapps/i.test(dir)) continue;
    for (const name of names) add(path.join(dir, name));
  }
  return found;
}

export async function detectTools(force = false) {
  if (!force && Date.now() - toolCache.checkedAt < 60000) {
    return toolCache;
  }
  const ytdlp = findExecutable(['yt-dlp']);
  const ffmpeg = findExecutable(['ffmpeg']);
  const whisperCmd = findExecutable(['whisper', 'whisper-cli']);
  const pythons = findAllPythonExecutables();
  let python = pythons[0] || null;
  let fasterWhisper = false;
  if (!whisperCmd) {
    for (const py of pythons) {
      try {
        await execFileAsync(py, ['-c', 'import faster_whisper'], { timeout: 5000, windowsHide: true });
        python = py;
        fasterWhisper = true;
        break;
      } catch {}
    }
  }
  toolCache = {
    checkedAt: Date.now(),
    ytdlp,
    ffmpeg,
    whisper: whisperCmd || (fasterWhisper ? 'python:faster_whisper' : null),
    python
  };
  return toolCache;
}

export function isValidMediaUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function normKey(artist, title) {
  return `${artist || ''} ${title || ''}`
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchJson(url, timeoutMs = 3000, extSignal = null) {
  const signal = extSignal
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), extSignal])
    : AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, {
    signal,
    headers: { 'User-Agent': 'TactMusicPlayer/1.0' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function getAudiusHost() {
  if (audiusHostCache.host && audiusHostCache.expiresAt > Date.now()) {
    return audiusHostCache.host;
  }
  try {
    const data = await fetchJson('https://api.audius.co', 2500);
    const hosts = Array.isArray(data?.data) ? data.data : [];
    const pick = hosts.find((h) => typeof h === 'string' && h.startsWith('https://')) || 'https://discoveryprovider.audius.co';
    audiusHostCache = { host: pick.replace(/\/+$/, ''), expiresAt: Date.now() + 30 * 60 * 1000 };
    return audiusHostCache.host;
  } catch {
    return 'https://discoveryprovider.audius.co';
  }
}

async function fetchDeezerMeta(query, limit = 15, extSignal = null) {
  try {
    const url = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&order=RATING_DESC&limit=${limit}`;
    const data = await fetchJson(url, 1800, extSignal);
    const rows = Array.isArray(data?.data) ? data.data : [];
    return rows.map((d) => ({
      title: d.title || '',
      artist: d.artist?.name || '',
      album: d.album?.title || '',
      cover_url: d.album?.cover_big || d.album?.cover_medium || d.album?.cover || '',
      rank: Number(d.rank) || 0,
      duration: Number(d.duration) || 0
    }));
  } catch {
    return [];
  }
}

export async function lookupCoverArt(artist, title) {
  const cleanArtist = !artist || artist === 'Основной' || artist === 'local' ? '' : artist;
  const cleanTitle = String(title || '').replace(/\s{2,}/g, ' ').trim();
  const q = `${cleanArtist} ${cleanTitle}`.trim();
  if (!q) return '';
  const hits = await fetchDeezerMeta(q, 5);
  const wantTitle = normTitle(cleanTitle);
  const best = hits.find((h) => h.cover_url && wantTitle && normTitle(h.title).includes(wantTitle))
    || hits.find((h) => h.cover_url);
  if (best && best.cover_url) return best.cover_url;

  try {
    const host = await getAudiusHost();
    const res = await fetchJson(`${host}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=TactPlayer&limit=4`, 3500);
    const items = Array.isArray(res?.data) ? res.data : [];
    const pick = items.find((t) => t.artwork?.['480x480'] || t.artwork?.['150x150']);
    return pick?.artwork?.['480x480'] || pick?.artwork?.['150x150'] || '';
  } catch {
    return '';
  }
}

function mapAudiusTrack(t, host) {
  return {
    source: 'audius',
    external_id: String(t.id),
    title: t.title || 'Untitled',
    artist: t.user?.name || t.user?.handle || 'Unknown',
    album: '',
    genre: t.genre || '',
    duration: Number.isFinite(t.duration) ? Math.round(t.duration) : 0,
    cover_url: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '',
    stream_url: `${host}/v1/tracks/${encodeURIComponent(t.id)}/stream?app_name=TactPlayer`,
    source_url: t.permalink ? `https://audius.co${t.permalink}` : '',
    is_preview: false,
    play_count: Number(t.play_count) || 0,
    popularity: Number(t.play_count) || 0
  };
}

async function searchAudius(query, limit, offset, signal) {
  const host = await getAudiusHost();
  const url = `${host}/v1/tracks/search?query=${encodeURIComponent(query)}&app_name=TactPlayer&limit=${limit}&offset=${offset}&sort_method=popular`;
  const data = await fetchJson(url, 2800, signal);
  const items = Array.isArray(data?.data) ? data.data : [];
  return items
    .filter((t) => t && t.is_streamable !== false && !t.is_stream_gated)
    .slice(0, limit)
    .map((t) => mapAudiusTrack(t, host));
}

function mapHearthisTrack(t) {
  return {
    source: 'hearthis',
    external_id: String(t.id),
    title: t.title || 'Untitled',
    artist: t.user?.username || 'Unknown',
    album: '',
    genre: t.genre || '',
    duration: Number.isFinite(Number(t.duration)) ? Math.round(Number(t.duration)) : 0,
    cover_url: t.artwork_url || t.thumb || '',
    stream_url: t.stream_url || '',
    source_url: t.permalink_url || '',
    is_preview: false,
    popularity: Number(t.playback_count || t.favoritings_count) || 0
  };
}

async function searchHearthis(query, limit, offset, signal) {
  const count = Math.min(20, Math.max(1, limit));
  const page = Math.floor(offset / count) + 1;
  const url = `https://api-v2.hearthis.at/search?t=${encodeURIComponent(query)}&count=${count}&page=${page}`;
  const data = await fetchJson(url, 3200, signal);
  const items = Array.isArray(data) ? data : [];
  return items.filter((t) => t && t.stream_url).slice(0, count).map(mapHearthisTrack);
}

async function searchArchive(query, limit, offset, signal) {
  const rows = Math.min(8, Math.max(1, limit));
  const page = Math.floor(offset / rows) + 1;
  const qEsc = query.replace(/[()"]/g, ' ').trim();
  const aq = `mediatype:audio AND format:"VBR MP3" AND (${qEsc})`;
  const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(aq)}&fl[]=identifier,title,creator,downloads&rows=${rows}&page=${page}&sort[]=downloads+desc&output=json`;
  const data = await fetchJson(url, 3500, signal);
  const docs = Array.isArray(data?.response?.docs) ? data.response.docs : [];
  const resolved = await Promise.allSettled(
    docs.map(async (d) => {
      if (!d?.identifier) return null;
      const meta = await fetchJson(`https://archive.org/metadata/${encodeURIComponent(d.identifier)}/files`, 2600, signal);
      const mp3 = (Array.isArray(meta?.result) ? meta.result : []).find(
        (f) => f && f.name && f.name.toLowerCase().endsWith('.mp3')
      );
      if (!mp3) return null;
      const creator = Array.isArray(d.creator) ? d.creator.join(', ') : (d.creator || 'Archive.org');
      const dur = Number.isFinite(Number(mp3.length)) ? Math.round(Number(mp3.length)) : 0;
      return {
        source: 'archive',
        external_id: String(d.identifier),
        title: String(d.title || d.identifier),
        artist: String(creator),
        album: '',
        genre: '',
        duration: dur,
        cover_url: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
        stream_url: `https://archive.org/download/${encodeURIComponent(d.identifier)}/${encodeURIComponent(mp3.name)}`,
        source_url: `https://archive.org/details/${encodeURIComponent(d.identifier)}`,
        is_preview: false,
        popularity: Number(d.downloads) || 0
      };
    })
  );
  return resolved.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
}

async function searchJamendo(query, limit, offset, signal) {
  const params = new URLSearchParams({
    client_id: JAMENDO_CLIENT_ID,
    format: 'json',
    limit: String(limit),
    offset: String(offset),
    search: query,
    order: 'popularity_total',
    audioformat: 'mp32'
  });
  const data = await fetchJson(`https://api.jamendo.com/v3.0/tracks/?${params.toString()}`, 2800, signal);
  const items = Array.isArray(data?.results) ? data.results : [];
  return items
    .filter((t) => t.audio)
    .slice(0, limit)
    .map((t, idx) => ({
      source: 'jamendo',
      external_id: String(t.id),
      title: t.name || 'Untitled',
      artist: t.artist_name || 'Unknown',
      album: t.album_name || '',
      genre: '',
      duration: Number.isFinite(Number(t.duration)) ? Math.round(Number(t.duration)) : 0,
      cover_url: t.image || t.album_image || '',
      stream_url: t.audio,
      source_url: t.shareurl || '',
      is_preview: false,
      popularity: Math.max(0, 10000 - (offset + idx) * 200)
    }));
}

async function searchYtdlp(source, query, limit, offset, signal) {
  const tools = await detectTools();
  if (!tools.ytdlp) return [];
  const cap = Math.min(limit, 15);
  const start = offset + 1;
  const end = Math.min(offset + cap, 100);
  if (start > 100) return [];
  const prefix = source === 'soundcloud' ? `scsearch${end}:` : `ytsearch${end}:`;
  const { stdout } = await execFileAsync(
    tools.ytdlp,
    [
      '--dump-json',
      '--flat-playlist',
      '--playlist-start', String(start),
      '--playlist-end', String(end),
      '--no-warnings',
      '--skip-download',
      '--socket-timeout', '6',
      '--retries', '1',
      '--extractor-retries', '1',
      ...ffmpegArgs(),
      ...cookieArgs(),
      '--',
      prefix + query
    ],
    { timeout: offset > 0 ? 18000 : 12500, maxBuffer: 6 * 1024 * 1024, windowsHide: true, signal: signal || undefined }
  );
  const results = [];
  const lines = stdout.split(/\r?\n/);
  let i = 0;
  while (i < lines.length && results.length < cap) {
    const line = lines[i].trim();
    i++;
    if (!line) continue;
    try {
      const item = JSON.parse(line);
      const url = item.webpage_url || item.url || '';
      if (!url) continue;
      const thumb = Array.isArray(item.thumbnails) && item.thumbnails.length
        ? item.thumbnails[item.thumbnails.length - 1].url || ''
        : (item.thumbnail || '');
      results.push({
        source: source === 'soundcloud' ? 'soundcloud' : 'youtube',
        external_id: String(item.id || url),
        title: item.title || 'Untitled',
        artist: item.uploader || item.channel || item.artist || (source === 'soundcloud' ? 'SoundCloud' : 'YouTube'),
        album: '',
        genre: '',
        duration: Number.isFinite(item.duration) ? Math.round(item.duration) : 0,
        cover_url: thumb,
        stream_url: '',
        source_url: url,
        is_preview: false,
        popularity: Number(item.view_count || item.like_count) || 0
      });
    } catch {
      continue;
    }
  }
  return results;
}

export function scoreAndSortHits(items, deezerMeta, query, dropNoise = true) {
  const qRaw = String(query || '').toLowerCase().trim();
  const qNorm = normKey('', query);
  const qTokens = qNorm.split(' ').filter((w) => w.length >= 2);
  const rankMap = new Map();
  const coverMap = new Map();
  for (const d of deezerMeta) {
    const full = normKey(d.artist, d.title);
    const tOnly = normTitle(d.title);
    if (full && (!rankMap.has(full) || d.rank > rankMap.get(full))) rankMap.set(full, d.rank);
    if (tOnly && (!rankMap.has(tOnly) || d.rank > rankMap.get(tOnly))) rankMap.set(tOnly, d.rank);
    if (d.cover_url) {
      if (full && !coverMap.has(full)) coverMap.set(full, d.cover_url);
      if (tOnly && !coverMap.has(tOnly)) coverMap.set(tOnly, d.cover_url);
    }
  }

  for (const item of items) {
    const full = normKey(item.artist, item.title);
    const tOnly = normTitle(item.title);
    const aOnly = normTitle(item.artist);
    const chartRank = rankMap.get(full) || rankMap.get(tOnly) || 0;
    if (!item.cover_url) {
      item.cover_url = coverMap.get(full) || coverMap.get(tOnly) || '';
    }

    // Strict relevance tiers so popular irrelevant tracks never outrank exact artist/title matches
    const hasExactPhrase = qNorm && (full.includes(qNorm) || aOnly.includes(qNorm) || tOnly.includes(qNorm));
    const hasRawSub = qRaw && (`${item.artist} ${item.title}`.toLowerCase().includes(qRaw));
    const matchedTokens = qTokens.filter((tok) => full.includes(tok)).length;
    const allTokens = qTokens.length > 0 && matchedTokens === qTokens.length;

    let relTier = 0;
    if (hasExactPhrase || hasRawSub) relTier = 3;
    else if (allTokens) relTier = 2;
    else if (matchedTokens > 0) relTier = 1;

    const nativePop = Math.min(100, Math.log10((Number(item.popularity) || 0) + 1) * 14);
    const chartPop = chartRank > 0 ? Math.min(100, (chartRank / 1000000) * 100) : 0;
    item.rel_tier = relTier;
    item.hit_score = relTier * 1000 + Math.round(chartPop * 1.6 + nativePop);
    item.is_hit = chartRank >= 400000 || (Number(item.popularity) || 0) >= 100000;
  }

  // Drop completely unrelated fuzzy noise on page 1 when we have strong matches
  const strongCount = items.filter((x) => x.rel_tier >= 2).length;
  if (dropNoise && strongCount >= 3) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].rel_tier === 0) items.splice(i, 1);
    }
  }

  items.sort((a, b) => (b.hit_score || 0) - (a.hit_score || 0));
  return items;
}

export async function getTrendingCharts() {
  if (chartCache.data && Date.now() - chartCache.at < 10 * 60 * 1000) {
    return chartCache.data;
  }
  const [audiusRes, hearthisRes, deezerRes] = await Promise.allSettled([
    (async () => {
      const host = await getAudiusHost();
      const data = await fetchJson(`${host}/v1/tracks/trending?app_name=TactPlayer&limit=12`, 4500);
      const list = Array.isArray(data?.data) ? data.data : [];
      return list.filter((t) => t && t.is_streamable !== false && !t.is_stream_gated).map((t) => ({ ...mapAudiusTrack(t, host), is_hit: true }));
    })(),
    (async () => {
      const data = await fetchJson('https://api-v2.hearthis.at/feed/?type=popular&count=12&page=1', 4000);
      const list = Array.isArray(data) ? data : [];
      return list.filter((t) => t && t.stream_url).map((t) => ({ ...mapHearthisTrack(t), is_hit: true }));
    })(),
    fetchJson('https://api.deezer.com/chart/0/tracks?limit=15', 4000)
  ]);

  const playable = [
    ...(audiusRes.status === 'fulfilled' ? audiusRes.value : []),
    ...(hearthisRes.status === 'fulfilled' ? hearthisRes.value : [])
  ];
  const rawHits = deezerRes.status === 'fulfilled' && Array.isArray(deezerRes.value?.data)
    ? deezerRes.value.data
    : [];
  const chartHits = rawHits.map((d) => ({
    title: d.title || '',
    artist: d.artist?.name || '',
    album: d.album?.title || '',
    duration: Number(d.duration) || 0,
    rank: Number(d.rank) || 0,
    cover_url: d.album?.cover_big || d.album?.cover_medium || d.album?.cover || ''
  }));

  const data = { playable, chartHits };
  chartCache = { at: Date.now(), data };
  return data;
}

export async function searchExternal(query, sources = ['audius', 'hearthis', 'archive', 'youtube', 'soundcloud'], limit = 20, signal = null, offset = 0) {
  const q = query.trim();
  const tools = await detectTools();
  const safeOffset = Math.max(0, Math.min(200, Math.floor(Number(offset) || 0)));
  const safeLimit = Math.max(1, Math.min(30, Math.floor(Number(limit) || 20)));
  if (!q || signal?.aborted) return { items: [], errors: {}, suggestions: [], hasMore: false, sourceCounts: {}, tools };

  const sortedSources = [...new Set(sources)].sort();
  const cacheKey = `${sortedSources.join(',')}|${safeLimit}|${safeOffset}|${q.toLowerCase()}`;
  const hit = searchCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return { ...hit.data, tools };
  }

  const tasks = [];
  const labels = [];

  if (sortedSources.includes('audius')) {
    labels.push('audius');
    tasks.push(searchAudius(q, safeLimit, safeOffset, signal));
  }
  if (sortedSources.includes('hearthis')) {
    labels.push('hearthis');
    tasks.push(searchHearthis(q, safeLimit, safeOffset, signal));
  }
  if (sortedSources.includes('archive')) {
    labels.push('archive');
    tasks.push(searchArchive(q, safeLimit, safeOffset, signal));
  }
  if (JAMENDO_CLIENT_ID && sortedSources.includes('jamendo')) {
    labels.push('jamendo');
    tasks.push(searchJamendo(q, safeLimit, safeOffset, signal));
  }
  if (tools.ytdlp && sortedSources.includes('youtube')) {
    labels.push('youtube');
    tasks.push(searchYtdlp('youtube', q, safeLimit, safeOffset, signal));
  }
  if (tools.ytdlp && sortedSources.includes('soundcloud')) {
    labels.push('soundcloud');
    tasks.push(searchYtdlp('soundcloud', q, safeLimit, safeOffset, signal));
  }

  const deezerTask = safeOffset === 0 ? fetchDeezerMeta(q, 15, signal) : Promise.resolve([]);
  const settled = await Promise.allSettled(tasks);
  if (signal?.aborted) return { items: [], errors: {}, suggestions: [], hasMore: false, sourceCounts: {}, tools };
  const deezerMeta = await deezerTask;

  const items = [];
  const errors = {};
  const sourceCounts = {};
  let hasMore = false;
  const ytCap = Math.min(safeLimit, 15);
  for (let i = 0; i < settled.length; i++) {
    const res = settled[i];
    const src = labels[i];
    if (res.status === 'fulfilled') {
      sourceCounts[src] = res.value.length;
      if (src === 'youtube' || src === 'soundcloud') {
        if (res.value.length >= ytCap && safeOffset + ytCap < 100) hasMore = true;
      } else if (src === 'archive') {
        if (res.value.length >= Math.min(safeLimit, 6)) hasMore = true;
      } else if (res.value.length >= Math.min(safeLimit, 20)) {
        hasMore = true;
      }
      items.push(...res.value);
    } else {
      sourceCounts[src] = 0;
      errors[src] = friendlyYtdlpError(res.reason);
    }
  }

  scoreAndSortHits(items, deezerMeta, q, safeOffset === 0);
  // Provide top Deezer metadata suggestions (covers + exact titles) on page 1 so artist searches surface real songs
  const suggestions = safeOffset === 0
    ? deezerMeta.slice(0, 8).map((d) => ({
      title: d.title,
      artist: d.artist,
      cover_url: d.cover_url,
      rank: d.rank
    }))
    : [];
  const data = { items, errors, suggestions, hasMore, sourceCounts };
  if (searchCache.size > 100) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(cacheKey, { data, expiresAt: Date.now() + 5 * 60 * 1000 });
  return { ...data, tools };
}

export async function resolveTrackFromUrl(rawUrl) {
  if (!isValidMediaUrl(rawUrl)) {
    throw new Error('Поддерживаются только http/https ссылки');
  }
  await assertPublicUrl(rawUrl);
  const u = new URL(rawUrl);
  if (/\.(mp3|m4a|ogg|oga|wav|flac|aac|webm|opus)$/i.test(u.pathname)) {
    const base = decodeURIComponent(u.pathname.split('/').pop() || 'audio').replace(/\.[^.]+$/, '');
    return {
      source: 'direct',
      external_id: rawUrl,
      title: base.replace(/[_-]+/g, ' ').trim() || 'Аудиопоток',
      artist: u.hostname.replace(/^www\./, ''),
      album: '',
      genre: '',
      duration: 0,
      cover_url: '',
      stream_url: rawUrl,
      source_url: rawUrl,
      is_preview: false
    };
  }

  const tools = await detectTools();
  if (!tools.ytdlp) {
    throw new Error('Для ссылок с YouTube/SoundCloud/Bandcamp установите yt-dlp (в Настройках)');
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      tools.ytdlp,
      ['-f', 'bestaudio/best', '--dump-json', '--no-playlist', '--max-filesize', '120M', '--no-warnings', ...cookieArgs(), '--', rawUrl],
      { timeout: 18000, maxBuffer: 6 * 1024 * 1024, windowsHide: true }
    ));
  } catch (err) {
    throw new Error(friendlyYtdlpError(err));
  }
  const line = stdout.trim().split(/\r?\n/).find((l) => l.trim().startsWith('{'));
  if (!line) throw new Error('Не удалось получить метаданные по ссылке');
  const item = JSON.parse(line);
  const extractor = String(item.extractor_key || item.extractor || 'external').toLowerCase();
  const source = extractor.includes('soundcloud')
    ? 'soundcloud'
    : extractor.includes('youtube')
      ? 'youtube'
      : extractor.includes('bandcamp')
        ? 'bandcamp'
        : 'external';
  if (item.url) {
    streamUrlCache.set(rawUrl, { url: item.url, headers: item.http_headers || {}, expiresAt: Date.now() + 30 * 60 * 1000 });
  }
  return {
    source,
    external_id: String(item.id || rawUrl),
    title: item.title || 'Без названия',
    artist: item.artist || item.uploader || item.channel || source,
    album: item.album || '',
    genre: item.genre || '',
    duration: Number.isFinite(item.duration) ? Math.round(item.duration) : 0,
    cover_url: item.thumbnail || '',
    stream_url: item.url || '',
    source_url: item.webpage_url || rawUrl,
    is_preview: false
  };
}

function isPrivateIp(addr) {
  const clean = String(addr || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean.startsWith('::ffff:')) {
    const rest = clean.slice(7);
    if (net.isIPv4(rest)) return isPrivateIp(rest);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isPrivateIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    return true;
  }
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(clean)) return true;
    return false;
  }
  return false;
}

export function isSafePublicUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h === '0.0.0.0' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) return false;
    if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return false;
    if (net.isIP(h) && isPrivateIp(h)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function assertPublicUrl(raw) {
  if (!isSafePublicUrl(raw)) {
    throw new Error('Запрещённый или локальный URL');
  }
  const u = new URL(raw);
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('Запрещённый или локальный IP');
    return;
  }
  const addrs = await dns.lookup(h, { all: true });
  if (!addrs.length) throw new Error('Не удалось разрешить адрес хоста');
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new Error('URL указывает на внутренний IP-адрес');
    }
  }
}

export function getYtdlpArgsForStream(sourceUrl) {
  return [
    '-f', 'ba[protocol=https][ext=m4a]/ba[protocol=https][ext=mp3]/ba[protocol=https][vcodec=none]/ba[protocol^=http][ext=m4a]/ba[protocol^=http][ext=mp3]/ba[protocol^=http]/bestaudio/best',
    '--max-filesize', '120M',
    '-N', '4',
    '--no-playlist',
    '--no-warnings',
    '--no-check-formats',
    '--retries', '1',
    '--extractor-retries', '1',
    '--fragment-retries', '1',
    '--socket-timeout', '4',
    ...ffmpegArgs(),
    ...cookieArgs(),
    '-o', '-',
    sourceUrl
  ];
}

export async function downloadToCache(track, cacheDir, extHint = '') {
  if (!track || !track.id || track.source === 'community') return null;
  fs.mkdirSync(cacheDir, { recursive: true });
  const existing = findCachedTrackFile(cacheDir, track.id);
  if (existing) return existing;

  // For direct HTTP sources (audius/hearthis/archive/jamendo/direct), download directly via fetch
  if (track.source === 'audius' || track.source === 'hearthis' || track.source === 'archive' || track.source === 'jamendo' || track.source === 'direct') {
    if (!track.stream_url || !isSafePublicUrl(track.stream_url)) return null;
    const ext = /\.(m4a|mp3|ogg|opus|wav|flac|webm)$/i.test(track.stream_url)
      ? path.extname(new URL(track.stream_url).pathname).toLowerCase()
      : (extHint || '.mp3');
    const tmp = path.join(cacheDir, `${track.id}.part`);
    const dest = path.join(cacheDir, `${track.id}${ext}`);
    const res = await fetch(track.stream_url, {
      signal: AbortSignal.timeout(25000),
      headers: { 'User-Agent': 'TactMusicPlayer/1.0' }
    });
    if (!res.ok || !res.body) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const realExt = ct.includes('mp4') || ct.includes('m4a') ? '.m4a'
      : ct.includes('ogg') ? '.ogg'
        : ct.includes('webm') ? '.webm'
          : ct.includes('flac') ? '.flac'
            : ext;
    const finalDest = path.join(cacheDir, `${track.id}${realExt}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4096) return null;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, finalDest);
    return finalDest === dest ? dest : finalDest;
  }

  // External yt-dlp platforms (SoundCloud / YouTube / Bandcamp): download fast with -N 4
  const tools = await detectTools();
  if (!tools.ytdlp || !track.source_url) return null;
  const outTpl = path.join(cacheDir, `${track.id}.%(ext)s`);
  await execFileAsync(
    tools.ytdlp,
    [
      '-f', 'ba[ext=m4a]/ba[ext=mp3]/ba[ext=webm]/bestaudio/best',
      '-N', '4',
      '--no-playlist',
      '--no-warnings',
      '--no-check-formats',
      '--retries', '1',
      '--extractor-retries', '1',
      '--fragment-retries', '1',
      '--socket-timeout', '5',
      ...ffmpegArgs(),
      ...cookieArgs(),
      '-o', outTpl,
      '--max-filesize', '120M',
      '--',
      track.source_url
    ],
    { timeout: 35000, maxBuffer: 1024 * 1024, windowsHide: true }
  );
  return findCachedTrackFile(cacheDir, track.id);
}

export function findCachedTrackFile(cacheDir, trackId) {
  if (!fs.existsSync(cacheDir)) return null;
  const prefix = `${trackId}.`;
  const files = fs.readdirSync(cacheDir);
  for (const f of files) {
    if (f.startsWith(prefix) && !f.endsWith('.part') && !f.endsWith('.ytdl')) {
      const full = path.join(cacheDir, f);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 4096) return full;
      } catch {}
    }
  }
  return null;
}

export async function getYtdlpPath() {
  const tools = await detectTools();
  return tools.ytdlp || null;
}

export async function resolveStreamInfo(track, signal = null) {
  if (!track) return null;
  if (track.source === 'community') return { url: `/api/tracks/${track.id}/stream`, headers: {}, local: true, isHls: false };
  if (track.source === 'audius' || track.source === 'hearthis' || track.source === 'archive' || track.source === 'jamendo' || track.source === 'direct') {
    return { url: track.stream_url, headers: {}, local: false, isHls: false };
  }
  const key = track.source_url || track.stream_url;
  if (!key) return null;
  const cached = streamUrlCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return typeof cached === 'string'
      ? { url: cached, headers: {}, local: false, isHls: cached.includes('.m3u8') }
      : { url: cached.url, headers: cached.headers || {}, local: false, isHls: Boolean(cached.isHls) };
  }

  const tools = await detectTools();
  if (!tools.ytdlp) {
    throw new Error('Для воспроизведения с этой площадки требуется yt-dlp (установите в Настройках)');
  }

  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      tools.ytdlp,
      [
        '-f', 'ba[protocol=https][ext=m4a]/ba[protocol=https][ext=mp3]/ba[protocol=https][vcodec=none]/ba[protocol^=http][ext=m4a]/ba[protocol^=http][ext=mp3]/ba[protocol^=http]/bestaudio/best',
        '--print', '%(protocol)s\t%(ext)s\t%(url)s',
        '--no-playlist',
        '--no-warnings',
        '--no-check-formats',
        '--retries', '1',
        '--extractor-retries', '1',
        '--socket-timeout', '3',
        ...ffmpegArgs(),
        ...cookieArgs(),
        '--',
        key
      ],
      { timeout: 14000, maxBuffer: 512 * 1024, windowsHide: true, signal: signal || undefined }
    ));
  } catch (err) {
    if (signal?.aborted) throw new Error('Отменено');
    throw new Error(friendlyYtdlpError(err));
  }

  const line = stdout.trim().split(/\r?\n/).find((l) => l.includes('http://') || l.includes('https://'));
  if (!line) {
    throw new Error('Площадка не отдала аудиопоток. Попробуйте другую версию.');
  }
  const parts = line.split('\t');
  const proto = (parts[0] || '').trim();
  const ext = (parts[1] || '').trim();
  const direct = (parts[2] || parts[0] || '').trim();
  if (!isValidMediaUrl(direct)) {
    throw new Error('Не удалось получить ссылку на аудиопоток.');
  }
  const isHls = proto.includes('m3u8') || direct.includes('.m3u8');
  streamUrlCache.set(key, { url: direct, ext, isHls, headers: {}, expiresAt: Date.now() + 25 * 60 * 1000 });
  return { url: direct, ext, isHls, headers: {}, local: false };
}

export async function resolveStreamUrl(track, signal = null) {
  const info = await resolveStreamInfo(track, signal);
  return info ? info.url : null;
}

export function clearStreamCache(track) {
  if (!track) return;
  const key = track.source_url || track.stream_url;
  if (key) streamUrlCache.delete(key);
}
