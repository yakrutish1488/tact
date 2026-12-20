const $ = (id) => document.getElementById(id);
const audio = $('audio');

const EQ_FREQS = [60, 230, 910, 3600, 14000];
const EQ_LABELS = ['60 Гц', '230 Гц', '910 Гц', '3.6 кГц', '14 кГц'];
const EQ_PRESETS = {
  flat: { name: 'Ровный', gains: [0, 0, 0, 0, 0] },
  bass: { name: 'Бас', gains: [3.5, 2, -0.5, 0, 0.5] },
  vocal: { name: 'Вокал', gains: [-1.5, -0.5, 2.5, 2, 0.5] },
  rock: { name: 'Рок', gains: [2.5, 1, -1, 2, 3] },
  electronic: { name: 'Электроника', gains: [3, 1.5, -1, 1.5, 2.5] },
  night: { name: 'Ночной', gains: [-2.5, 0.5, 1.5, -0.5, -2] }
};

function loadEqBands() {
  try {
    const raw = JSON.parse(localStorage.getItem('tact_eq_bands') || 'null');
    if (Array.isArray(raw) && raw.length === 5) {
      return raw.map((v) => Math.max(-9, Math.min(9, Number(v) || 0)));
    }
  } catch {}
  return [0, 0, 0, 0, 0];
}

function uiVolToGain(v) {
  const c = Math.max(0, Math.min(1, Number(v) || 0));
  return Math.pow(c, 1.35);
}

function loadInitialUiScale() {
  const saved = localStorage.getItem('tact_ui_scale');
  if (!localStorage.getItem('tact_ui_scale_v2')) {
    localStorage.setItem('tact_ui_scale_v2', '1');
    if (!saved || saved === '100') return 110;
  }
  return Math.max(80, Math.min(135, Number(saved || 110)));
}

const isNativeShell = Boolean(
  window.Capacitor?.isNativePlatform?.() ||
  location.protocol === 'capacitor:' ||
  location.protocol === 'ionic:'
);
const isStaticHost = /\.github\.io$/i.test(location.hostname);

const store = {
  serverUrl: (localStorage.getItem('tact_server_url') || '').replace(/\/+$/, ''),
  standalone: false,
  token: localStorage.getItem('tact_token') || '',
  user: null,
  deviceId: localStorage.getItem('tact_device_id') || '',
  deviceName: localStorage.getItem('tact_device_name') || '',
  sinkId: localStorage.getItem('tact_sink_id') || '',
  sinkLabel: localStorage.getItem('tact_sink_label') || '',
  theme: localStorage.getItem('tact_theme') || 'dark',
  uiScale: loadInitialUiScale(),
  crossfadeSec: Math.max(0, Math.min(12, Number(localStorage.getItem('tact_crossfade_sec') || 0))),
  rightOpen: localStorage.getItem('tact_right_open') !== '0',
  volume: Number(localStorage.getItem('tact_volume') ?? 0.85),
  muted: false,
  shuffle: false,
  repeat: 'off',
  eqEnabled: localStorage.getItem('tact_eq_enabled') === '1',
  eqPreset: localStorage.getItem('tact_eq_preset') || 'flat',
  eqBands: loadEqBands(),
  view: 'home',
  playlistId: null,
  playlistData: null,
  tracks: [],
  playlists: [],
  likes: [],
  history: [],
  friends: { friends: [], incoming: [], outgoing: [] },
  userSearchResults: [],
  userSearchQuery: '',
  jam: null,
  queue: [],
  queueIndex: -1,
  currentTrack: null,
  playing: false,
  position: 0,
  duration: 0,
  ws: null,
  devices: [],
  activeDeviceId: null,
  remoteState: null,
  lyrics: null,
  lyricsParsed: [],
  expandedOpen: false,
  lyricsTrackId: null,
  searchQuery: '',
  searchSources: { audius: true, hearthis: true, archive: true, youtube: true, soundcloud: true },
  searchResults: { community: [], external: [], suggestions: [], users: [], errors: {}, tools: {} },
  searchSlowPending: false,
  searchOffsetFast: 0,
  searchOffsetSlow: 0,
  searchHasMoreFast: false,
  searchHasMoreSlow: false,
  searchLoadingMore: false,
  searchMoreExhausted: false,
  charts: null,
  status: null,
  appSettings: { ytdlp_cookies_path: '', has_genius_token: false },
  nativeAudio: { native: false, devices: [] },
  pairInfo: null,
  lastStatePush: 0,
  serverClockOffset: 0,
  activeLyricIdx: -1,
  seeking: false
};

const enrichedAttempted = new Set();
const resolvedUrlCache = new Map();
let eqCtx = null;
let eqPreamp = null;
let eqFilters = [];
let eqLimiter = null;
let eqSourceReady = false;
let applyingJamSync = false;
let uploadPlaylistCoverId = null;

if (!store.deviceId) {
  store.deviceId = crypto.randomUUID ? crypto.randomUUID() : 'dev-' + Math.random().toString(36).slice(2, 12);
  localStorage.setItem('tact_device_id', store.deviceId);
}

function detectDeviceKind() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  if (/Windows|Macintosh|Linux/i.test(ua)) return 'desktop';
  return 'web';
}

if (!store.deviceName) {
  const kind = detectDeviceKind();
  store.deviceName = kind === 'ios' ? 'iPhone' : kind === 'android' ? 'Android' : 'Windows PC';
  localStorage.setItem('tact_device_name', store.deviceName);
}

function applyTheme(t) {
  store.theme = t === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = store.theme;
  localStorage.setItem('tact_theme', store.theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', store.theme === 'light' ? '#ecece9' : '#070809');
}

function applyUiScale(pct, persist = true) {
  const safe = Math.max(80, Math.min(135, Math.round(Number(pct) || 110)));
  store.uiScale = safe;
  // Disable CSS zoom on phones so iOS/Android viewport units and fixed sheets stay aligned
  const isPhone = window.innerWidth <= 760;
  document.documentElement.style.zoom = isPhone ? '' : `${safe}%`;
  document.documentElement.style.setProperty('--ui-zoom', isPhone ? '1' : String(safe / 100));
  if (persist) localStorage.setItem('tact_ui_scale', String(safe));
}
window.addEventListener('resize', () => applyUiScale(store.uiScale, false));

function applyRightPane() {
  document.querySelector('.workspace')?.classList.toggle('no-right', !store.rightOpen);
  $('btnToggleRight')?.classList.toggle('active', store.rightOpen);
  localStorage.setItem('tact_right_open', store.rightOpen ? '1' : '0');
}

applyTheme(store.theme);
applyUiScale(store.uiScale, false);
applyRightPane();
audio.volume = uiVolToGain(Number.isFinite(store.volume) ? store.volume : 0.85);

function setSliderFill(el, pct) {
  if (!el) return;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  el.style.setProperty('--pct', `${clamped}%`);
}

function ensureEqGraph() {
  if (eqSourceReady) return true;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return false;
  try {
    eqCtx = new Ctx();
    const src = eqCtx.createMediaElementSource(audio);
    eqPreamp = eqCtx.createGain();
    eqPreamp.gain.value = 1;
    eqFilters = EQ_FREQS.map((freq, idx) => {
      const f = eqCtx.createBiquadFilter();
      f.type = idx === 0 ? 'lowshelf' : idx === EQ_FREQS.length - 1 ? 'highshelf' : 'peaking';
      f.frequency.value = freq;
      if (f.type === 'peaking') f.Q.value = 1.0;
      f.gain.value = 0;
      return f;
    });
    eqLimiter = eqCtx.createDynamicsCompressor();
    eqLimiter.threshold.value = -3;
    eqLimiter.knee.value = 8;
    eqLimiter.ratio.value = 12;
    eqLimiter.attack.value = 0.004;
    eqLimiter.release.value = 0.16;

    let node = src;
    node.connect(eqPreamp);
    node = eqPreamp;
    for (const f of eqFilters) {
      node.connect(f);
      node = f;
    }
    node.connect(eqLimiter);
    eqLimiter.connect(eqCtx.destination);
    eqSourceReady = true;
    return true;
  } catch {
    return false;
  }
}

function syncEqFilters() {
  if (store.eqEnabled) ensureEqGraph();
  if (eqCtx && eqCtx.state === 'suspended' && store.eqEnabled) eqCtx.resume().catch(() => {});
  const t = eqCtx ? eqCtx.currentTime : 0;
  if (eqPreamp && eqCtx) {
    const maxBoost = store.eqEnabled ? Math.max(0, ...store.eqBands) : 0;
    const headroomDb = maxBoost > 0 ? -(maxBoost + 1.0) : 0;
    eqPreamp.gain.setTargetAtTime(Math.pow(10, headroomDb / 20), t, 0.015);
  }
  for (let i = 0; i < eqFilters.length; i++) {
    const target = store.eqEnabled ? store.eqBands[i] : 0;
    if (eqCtx) eqFilters[i].gain.setTargetAtTime(target, t, 0.015);
    else eqFilters[i].gain.value = target;
  }
  localStorage.setItem('tact_eq_enabled', store.eqEnabled ? '1' : '0');
  localStorage.setItem('tact_eq_preset', store.eqPreset);
  localStorage.setItem('tact_eq_bands', JSON.stringify(store.eqBands));
  const pill = $('btnExpEq');
  if (pill) {
    const label = store.eqEnabled ? (EQ_PRESETS[store.eqPreset]?.name || 'Свой') : 'выкл';
    pill.textContent = `EQ · ${label}`;
    pill.classList.toggle('active', store.eqEnabled);
  }
}

function applyEqToCurrentLocal() {
  if (!store.currentTrack || store.currentTrack.source !== 'community' || isControllingRemote()) return;
  if (audio.crossOrigin === 'anonymous') return;
  const pos = audio.currentTime || 0;
  const wasPlaying = !audio.paused;
  audio.crossOrigin = 'anonymous';
  const curSrc = audio.src;
  audio.src = curSrc;
  audio.addEventListener('loadedmetadata', () => {
    if (pos > 0 && pos < audio.duration) audio.currentTime = pos;
    if (wasPlaying) audio.play().catch(() => {});
  }, { once: true });
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function apiUrl(p) {
  const s = String(p || '');
  if (/^https?:\/\//i.test(s)) return s;
  return store.serverUrl ? store.serverUrl + s : s;
}

function safeUrl(url) {
  if (!url) return '';
  const s = String(url).trim();
  if (s.startsWith('/api/')) return apiUrl(s);
  if (s.startsWith('/') || /^https?:\/\//i.test(s)) return s;
  return '';
}

function coverImgHtml(url, alt = '') {
  const safe = safeUrl(url);
  if (!safe) return '';
  return `<img src="${esc(safe)}" alt="${esc(alt)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">`;
}

function playlistCoverHtml(pl, extraClass = '') {
  if (pl.cover_url) {
    return `<div class="cover ${extraClass}">${coverImgHtml(pl.cover_url, pl.name)}</div>`;
  }
  const mosaic = Array.isArray(pl.mosaic_covers) ? pl.mosaic_covers.filter(Boolean) : [];
  if (mosaic.length >= 4) {
    return `<div class="cover ${extraClass}"><div class="mosaic">${mosaic.slice(0, 4).map((u) => `<img src="${esc(safeUrl(u))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`).join('')}</div></div>`;
  }
  if (mosaic.length > 0) {
    return `<div class="cover ${extraClass}">${coverImgHtml(mosaic[0], pl.name)}</div>`;
  }
  return `<div class="cover ${extraClass}"></div>`;
}

function avatarHtml(user, cls = 'user-avatar-sm') {
  const letter = esc(((user?.display_name || user?.username || 'U')[0] || 'U').toUpperCase());
  const img = user?.avatar_url ? `<img src="${esc(safeUrl(user.avatar_url))}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : '';
  return `<div class="${cls}">${img || letter}</div>`;
}

function setCoverEl(el, url, alt = '') {
  if (!el) return;
  el.innerHTML = coverImgHtml(url, alt);
}

function setBackdropEl(el, url) {
  if (!el) return;
  const safe = safeUrl(url);
  el.style.backgroundImage = safe ? `url("${safe.replace(/["\\\r\n]/g, '')}")` : '';
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function fmtTotalDuration(items) {
  const sum = (items || []).reduce((acc, t) => acc + (Number(t.duration) || 0), 0);
  if (sum <= 0) return '';
  const mins = Math.round(sum / 60);
  if (mins >= 60) return `, ~${Math.round(mins / 60)} ч.`;
  return `, ~${mins} мин.`;
}

function sourceLabel(t) {
  if (!t) return '';
  if (t.source === 'community') return t.uploader_name ? `общий · ${t.uploader_name}` : 'общий';
  return t.source || 'audio';
}

function encodeMeta(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let toastTimer = 0;
function toast(msg) {
  const el = $('toast');
  const clean = String(msg || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  el.textContent = clean;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
}
$('toast').onclick = () => $('toast').classList.add('hidden');

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (store.token) headers.Authorization = 'Bearer ' + store.token;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
  }
  const res = await fetch(apiUrl(path), { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// Standalone direct APIs so Android APK / iOS IPA / GitHub Pages play music immediately without a PC server
let standaloneAudiusHost = '';

function loadLocalList(key) {
  try {
    const arr = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function saveLocalList(key, arr) {
  try { localStorage.setItem(key, JSON.stringify(arr.slice(0, 150))); } catch {}
}

function trackKey(t) {
  return t ? `${t.source || 'local'}:${t.external_id || t.id || t.title}` : '';
}

function recordLocalPlay(track) {
  if (!track) return;
  const k = trackKey(track);
  const hist = loadLocalList('tact_local_history').filter((x) => trackKey(x) !== k);
  hist.unshift({ ...track, last_played: Date.now() });
  saveLocalList('tact_local_history', hist);
  store.history = hist;
}

function parseServerInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return { baseUrl: '', pairCode: '' };
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  const u = new URL(s);
  return { baseUrl: u.origin, pairCode: u.searchParams.get('pair') || '' };
}

async function connectToServer(raw) {
  const { baseUrl, pairCode } = parseServerInput(raw);
  if (!baseUrl) throw new Error('Введите адрес сервера');
  // HTTPS pages (GitHub Pages) block HTTP LAN fetches via Mixed Content ("Load failed" in iOS Safari)
  if (!isNativeShell && location.protocol === 'https:' && baseUrl.startsWith('http://')) {
    location.href = pairCode ? `${baseUrl}/?pair=${encodeURIComponent(pairCode)}` : baseUrl;
    return;
  }
  const r = await fetch(`${baseUrl}/api/health`);
  if (!r.ok) throw new Error('Сервер не ответил');
  localStorage.setItem('tact_server_url', baseUrl);
  store.serverUrl = baseUrl;
  store.standalone = false;
  if (pairCode) {
    const claim = await api('/api/auth/claim-pair', { method: 'POST', json: { code: pairCode } });
    store.token = claim.token;
    store.user = claim.user;
    localStorage.setItem('tact_token', claim.token);
  }
  toast('Подключено к ' + baseUrl);
  location.reload();
}

async function getStandaloneAudiusHost() {
  if (standaloneAudiusHost) return standaloneAudiusHost;
  try {
    const r = await fetch('https://api.audius.co');
    const j = await r.json();
    if (Array.isArray(j?.data) && j.data[0]) {
      standaloneAudiusHost = String(j.data[0]).replace(/\/+$/, '');
      return standaloneAudiusHost;
    }
  } catch {}
  standaloneAudiusHost = 'https://discoveryprovider.audius.co';
  return standaloneAudiusHost;
}

function mapStandaloneAudius(t, host) {
  const art = t.artwork || {};
  const likes = new Set(loadLocalList('tact_local_likes').map(trackKey));
  const item = {
    source: 'audius',
    external_id: String(t.id),
    title: t.title || 'Untitled',
    artist: t.user?.name || t.user?.handle || 'Unknown',
    album: '',
    genre: t.genre || '',
    duration: Number.isFinite(Number(t.duration)) ? Math.round(Number(t.duration)) : 0,
    cover_url: art['480x480'] || art['150x150'] || art['1000x1000'] || '',
    stream_url: `${host}/v1/tracks/${encodeURIComponent(t.id)}/stream?app_name=TactPlayer`,
    source_url: t.permalink ? `https://audius.co${t.permalink}` : '',
    is_preview: false,
    popularity: Number(t.play_count || t.favorite_count) || 0,
    is_hit: (Number(t.play_count) || 0) >= 100000
  };
  item.liked = likes.has(trackKey(item));
  return item;
}

function isDirectSource(src) {
  return src === 'audius' || src === 'hearthis' || src === 'archive' || src === 'jamendo' || src === 'direct';
}

function mapStandaloneHearthis(t) {
  const likes = new Set(loadLocalList('tact_local_likes').map(trackKey));
  const item = {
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
    popularity: Number(t.playback_count || t.favoritings_count) || 0,
    is_hit: (Number(t.playback_count) || 0) >= 50000
  };
  item.liked = likes.has(trackKey(item));
  return item;
}

async function loadStandaloneCharts() {
  const [audiusRes, hearthisRes] = await Promise.allSettled([
    (async () => {
      const host = await getStandaloneAudiusHost();
      const r = await fetch(`${host}/v1/tracks/trending?app_name=TactPlayer&limit=20`);
      const j = await r.json();
      return (Array.isArray(j?.data) ? j.data : [])
        .filter((t) => t && t.is_streamable !== false && !t.is_stream_gated)
        .map((t) => mapStandaloneAudius(t, host));
    })(),
    (async () => {
      const r = await fetch('https://api-v2.hearthis.at/feed/?type=popular&count=15&page=1');
      const j = await r.json();
      return (Array.isArray(j) ? j : []).filter((t) => t && t.stream_url).map(mapStandaloneHearthis);
    })()
  ]);
  const a = audiusRes.status === 'fulfilled' ? audiusRes.value : [];
  const h = hearthisRes.status === 'fulfilled' ? hearthisRes.value : [];
  // Interleave both platforms so trending feels varied right away
  const playable = [];
  const maxLen = Math.max(a.length, h.length);
  for (let i = 0; i < maxLen; i++) {
    if (a[i]) playable.push(a[i]);
    if (h[i]) playable.push(h[i]);
  }
  return { playable, chartHits: [] };
}

async function searchStandalone(q, limit = 20, offset = 0, sources = ['audius', 'hearthis', 'archive']) {
  const likes = new Set(loadLocalList('tact_local_likes').map(trackKey));
  const tasks = [];
  if (sources.includes('audius')) {
    tasks.push((async () => {
      const host = await getStandaloneAudiusHost();
      const r = await fetch(`${host}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=TactPlayer&limit=${limit}&offset=${offset}&sort_method=popular`);
      const j = await r.json();
      const raw = Array.isArray(j?.data) ? j.data : [];
      return {
        more: raw.length >= limit,
        items: raw
          .filter((t) => t && t.is_streamable !== false && !t.is_stream_gated)
          .slice(0, limit)
          .map((t) => mapStandaloneAudius(t, host))
      };
    })());
  }
  if (sources.includes('hearthis')) {
    tasks.push((async () => {
      const count = Math.min(20, limit);
      const page = Math.floor(offset / count) + 1;
      const r = await fetch(`https://api-v2.hearthis.at/search?t=${encodeURIComponent(q)}&count=${count}&page=${page}`);
      const j = await r.json();
      const raw = Array.isArray(j) ? j : [];
      return {
        more: raw.length >= count,
        items: raw.filter((t) => t && t.stream_url).slice(0, count).map(mapStandaloneHearthis)
      };
    })());
  }
  if (sources.includes('archive')) {
    tasks.push((async () => {
      const rows = Math.min(6, limit);
      const page = Math.floor(offset / rows) + 1;
      const qEsc = q.replace(/[()"]/g, ' ').trim();
      const aq = `mediatype:audio AND format:"VBR MP3" AND (${qEsc})`;
      const r = await fetch(`https://archive.org/advancedsearch.php?q=${encodeURIComponent(aq)}&fl[]=identifier,title,creator,downloads&rows=${rows}&page=${page}&sort[]=downloads+desc&output=json`);
      const j = await r.json();
      const docs = Array.isArray(j?.response?.docs) ? j.response.docs : [];
      const resolved = await Promise.allSettled(
        docs.map(async (d) => {
          if (!d?.identifier) return null;
          const mr = await fetch(`https://archive.org/metadata/${encodeURIComponent(d.identifier)}/files`);
          const mj = await mr.json();
          const mp3 = (Array.isArray(mj?.result) ? mj.result : []).find(
            (f) => f && f.name && f.name.toLowerCase().endsWith('.mp3')
          );
          if (!mp3) return null;
          const creator = Array.isArray(d.creator) ? d.creator.join(', ') : (d.creator || 'Archive.org');
          const item = {
            source: 'archive',
            external_id: String(d.identifier),
            title: String(d.title || d.identifier),
            artist: String(creator),
            album: '',
            genre: '',
            duration: Number.isFinite(Number(mp3.length)) ? Math.round(Number(mp3.length)) : 0,
            cover_url: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
            stream_url: `https://archive.org/download/${encodeURIComponent(d.identifier)}/${encodeURIComponent(mp3.name)}`,
            source_url: `https://archive.org/details/${encodeURIComponent(d.identifier)}`,
            is_preview: false,
            popularity: Number(d.downloads) || 0
          };
          item.liked = likes.has(trackKey(item));
          return item;
        })
      );
      const items = resolved.filter((x) => x.status === 'fulfilled' && x.value).map((x) => x.value);
      return { more: docs.length >= rows, items };
    })());
  }
  if (sources.includes('youtube')) {
    tasks.push(searchStandaloneYoutube(q, Math.min(10, limit), offset));
  }
  const settled = await Promise.allSettled(tasks);
  const items = [];
  let hasMore = false;
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      if (res.value.more) hasMore = true;
      items.push(...res.value.items);
    }
  }
  const ql = q.toLowerCase();
  items.sort((a, b) => {
    const am = `${a.artist} ${a.title}`.toLowerCase().includes(ql) ? 1 : 0;
    const bm = `${b.artist} ${b.title}`.toLowerCase().includes(ql) ? 1 : 0;
    if (am !== bm) return bm - am;
    return (b.popularity || 0) - (a.popularity || 0);
  });
  return { items, hasMore };
}

let standaloneInvidiousHost = '';

function hideEmbedPlayer() {
  const host = $('embedHost');
  if (!host) return;
  host.classList.add('hidden');
  host.innerHTML = '';
}

function showEmbedPlayer(title, iframeSrc, height = 180) {
  const host = $('embedHost');
  if (!host) return;
  if (!/^https:\/\/(www\.youtube-nocookie\.com|w\.soundcloud\.com)\//i.test(iframeSrc)) return;
  clearAudioSource();
  store.playing = false;
  updatePlayerUI();
  host.innerHTML = `
    <div class="embed-head">
      <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(title)}</span>
      <button class="icon-btn sm" id="btnCloseEmbed" title="Закрыть">&times;</button>
    </div>
    <iframe src="${esc(iframeSrc)}" height="${height}" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen loading="lazy"></iframe>
  `;
  host.classList.remove('hidden');
  host.querySelector('#btnCloseEmbed').onclick = hideEmbedPlayer;
}

function extractYoutubeId(raw) {
  try {
    const u = new URL(raw);
    if (u.hostname.includes('youtu.be')) return u.pathname.replace(/^\/+/, '').split('/')[0];
    if (u.hostname.includes('youtube.com')) {
      return u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed)\/([a-zA-Z0-9_-]{6,})/)?.[1] || '');
    }
  } catch {}
  return '';
}

async function getStandaloneInvidiousHost() {
  if (standaloneInvidiousHost) return standaloneInvidiousHost;
  try {
    const r = await fetch('https://api.invidious.io/instances.json?sort_by=health');
    const list = await r.json();
    const pick = (Array.isArray(list) ? list : []).find(([, info]) => info && info.api && info.type === 'https');
    if (pick && pick[0]) {
      standaloneInvidiousHost = `https://${pick[0]}`;
      return standaloneInvidiousHost;
    }
  } catch {}
  return '';
}

async function searchStandaloneYoutube(q, limit = 10, offset = 0) {
  const host = await getStandaloneInvidiousHost();
  if (!host) return { more: false, items: [] };
  const page = Math.floor(offset / 20) + 1;
  const r = await fetch(`${host}/api/v1/search?q=${encodeURIComponent(q)}&type=video&page=${page}`);
  if (!r.ok) return { more: false, items: [] };
  const arr = await r.json();
  const likes = new Set(loadLocalList('tact_local_likes').map(trackKey));
  const raw = (Array.isArray(arr) ? arr : []).filter((v) => v && v.videoId && !v.liveNow);
  const items = raw.slice(0, limit).map((v) => {
    const thumbs = Array.isArray(v.videoThumbnails) ? v.videoThumbnails : [];
    const cover = thumbs.find((x) => x.quality === 'medium')?.url || thumbs[0]?.url || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;
    const item = {
      source: 'youtube',
      external_id: String(v.videoId),
      title: String(v.title || 'YouTube'),
      artist: String(v.author || 'YouTube'),
      album: '',
      genre: '',
      duration: Number.isFinite(Number(v.lengthSeconds)) ? Math.round(Number(v.lengthSeconds)) : 0,
      cover_url: cover,
      stream_url: '',
      source_url: `https://www.youtube.com/watch?v=${encodeURIComponent(v.videoId)}`,
      is_preview: false,
      popularity: Number(v.viewCount) || 0
    };
    item.liked = likes.has(trackKey(item));
    return item;
  });
  return { more: raw.length >= 15, items };
}

async function openStandaloneSoundcloudUrl(url) {
  const r = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`);
  if (!r.ok) throw new Error('SoundCloud не ответил на ссылку');
  const data = await r.json();
  const m = String(data?.html || '').match(/src="([^"]+)"/);
  const src = m ? m[1].replace(/&amp;/g, '&') : '';
  if (!src) throw new Error('Не удалось загрузить плеер SoundCloud');
  const withAuto = src.includes('auto_play=') ? src : `${src}&auto_play=true`;
  showEmbedPlayer(data.title || 'SoundCloud', withAuto, 166);
}

async function fetchStandaloneLyrics(track) {
  const params = new URLSearchParams({
    artist_name: String(track.artist || '').trim(),
    track_name: String(track.title || '').trim()
  });
  const r = await fetch(`https://lrclib.net/api/get?${params.toString()}`);
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  if (!d) return null;
  if (d.syncedLyrics) return { content: d.syncedLyrics, synced: true, source: 'lrclib' };
  if (d.plainLyrics) return { content: d.plainLyrics, synced: false, source: 'lrclib' };
  return null;
}

function enrichMissingCovers(items) {
  if (!Array.isArray(items)) return;
  for (const t of items) {
    if (!t || t.cover_url || !t.id || enrichedAttempted.has(t.id)) continue;
    enrichedAttempted.add(t.id);
    api(`/api/tracks/${t.id}/enrich-cover`, { method: 'POST' })
      .then((res) => {
        if (!res.cover_url) return;
        t.cover_url = res.cover_url;
        if (store.currentTrack?.id === t.id) {
          store.currentTrack.cover_url = res.cover_url;
          updatePlayerUI();
        }
        document.querySelectorAll(`.track-row[data-id="${t.id}"] .cover`).forEach((box) => {
          setCoverEl(box, res.cover_url, t.title);
        });
      })
      .catch(() => {});
  }
}

function isControllingRemote() {
  return Boolean(store.activeDeviceId && store.activeDeviceId !== store.deviceId &&
    store.devices.some((d) => d.id === store.activeDeviceId));
}

function activeDeviceObj() {
  return store.devices.find((d) => d.id === store.activeDeviceId) || null;
}

function sendWs(msg) {
  if (store.ws && store.ws.readyState === WebSocket.OPEN) {
    store.ws.send(JSON.stringify(msg));
  }
}

function localStateSnapshot() {
  return {
    track: store.currentTrack,
    queue: store.queue.slice(0, 100),
    queueIndex: store.queueIndex,
    position: Number.isFinite(audio.currentTime) ? audio.currentTime : store.position,
    duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (store.currentTrack?.duration || store.duration || 0),
    playing: !audio.paused && Boolean(audio.src),
    volume: store.volume,
    muted: audio.muted,
    shuffle: store.shuffle,
    repeat: store.repeat
  };
}

function pushLocalState(force = false) {
  if (isControllingRemote() && !force) return;
  const now = Date.now();
  if (!force && now - store.lastStatePush < 2800) return;
  store.lastStatePush = now;
  const snap = localStateSnapshot();
  sendWs({ type: 'state', state: snap });
  if (store.jam && !applyingJamSync && force) {
    sendWs({ type: 'jam_sync', state: snap });
  }
}

function sendRemote(action, payload = null) {
  sendWs({ type: 'command', targetDeviceId: store.activeDeviceId, action, payload });
}

let wsRetry = 0;
function connectWs() {
  if (store.standalone || !store.token) return;
  if (store.ws) {
    try { store.ws.close(); } catch {}
  }
  const baseObj = store.serverUrl ? new URL(store.serverUrl) : location;
  const proto = baseObj.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({
    token: store.token,
    deviceId: store.deviceId,
    name: store.deviceName,
    kind: detectDeviceKind()
  });
  const ws = new WebSocket(`${proto}//${baseObj.host}/ws?${params.toString()}`);
  store.ws = ws;

  ws.onopen = () => {
    wsRetry = 0;
    if (store.currentTrack && !audio.paused) pushLocalState(true);
  };

  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'hello') {
      store.activeDeviceId = msg.activeDeviceId;
      updatePlayerUI();
    } else if (msg.type === 'presence') {
      store.devices = Array.isArray(msg.devices) ? msg.devices : [];
      store.activeDeviceId = msg.activeDeviceId;
      store.remoteState = msg.state || null;
      const badge = $('deviceCount');
      badge.textContent = String(store.devices.length);
      badge.classList.toggle('hidden', store.devices.length <= 1);
      if (isControllingRemote() && msg.state) applyRemoteState(msg.state);
      else updatePlayerUI();
      if (store.view === 'devices') renderView();
    } else if (msg.type === 'command') {
      await handleIncomingCommand(msg.action, msg.payload);
    } else if (msg.type === 'media_key') {
      if (msg.action === 'toggle') togglePlay();
      else if (msg.action === 'next') stepTrack(1);
      else if (msg.action === 'prev') stepTrack(-1);
      else if (msg.action === 'pause') {
        if (isControllingRemote()) {
          if (store.playing) sendRemote('toggle');
        } else if (!audio.paused) {
          audio.pause();
        }
      }
    } else if (msg.type === 'jam') {
      if (Number.isFinite(msg.serverNow)) store.serverClockOffset = msg.serverNow - Date.now();
      store.jam = msg.jam || null;
      updateJamBanner();
      const st = store.jam?.state;
      const fromMe = st && st.updatedByDeviceId
        ? st.updatedByDeviceId === store.deviceId
        : st?.updatedBy === store.user?.id;
      if (st?.track && !fromMe && !isControllingRemote()) {
        await applyJamState(st);
      }
      if (store.view === 'friends') renderView();
    } else if (msg.type === 'jam_state' && msg.state) {
      if (Number.isFinite(msg.serverNow)) store.serverClockOffset = msg.serverNow - Date.now();
      if (store.jam && msg.code === store.jam.code && msg.state.updatedByDeviceId !== store.deviceId) {
        store.jam.state = msg.state;
        await applyJamState(msg.state);
      }
    } else if (msg.type === 'friends_update') {
      await loadFriends();
      if (store.view === 'friends') renderView();
    } else if (msg.type === 'library') {
      if (msg.event === 'track_updated' && msg.payload?.id && msg.payload?.cover_url) {
        store.tracks.forEach((t) => { if (t.id === msg.payload.id) t.cover_url = msg.payload.cover_url; });
        store.likes.forEach((t) => { if (t.id === msg.payload.id) t.cover_url = msg.payload.cover_url; });
        if (store.currentTrack?.id === msg.payload.id) {
          store.currentTrack.cover_url = msg.payload.cover_url;
          updatePlayerUI();
        }
        document.querySelectorAll(`.track-row[data-id="${msg.payload.id}"] .cover`).forEach((box) => {
          setCoverEl(box, msg.payload.cover_url);
        });
      } else if (store.view === 'home' || store.view === 'likes') {
        await loadTracks();
        renderView();
      }
    } else if (msg.type === 'error' && msg.message) {
      toast(msg.message);
    }
  };

  ws.onclose = () => {
    if (store.ws !== ws) return;
    const delay = Math.min(15000, 1000 * Math.pow(1.6, wsRetry++));
    setTimeout(connectWs, delay);
  };
}

let jamSyncTimer = 0;

async function applyJamState(s) {
  if (!s || !s.track) return;
  clearTimeout(jamSyncTimer);
  applyingJamSync = true;
  try {
    const elapsed = s.playing && s.updatedAt ? Math.max(0, (Date.now() + (store.serverClockOffset || 0) - s.updatedAt) / 1000) : 0;
    const targetPos = (Number(s.position) || 0) + elapsed;
    const sameTrack = store.currentTrack && (
      (s.track.id && store.currentTrack.id === s.track.id) ||
      (s.track.source === store.currentTrack.source && s.track.external_id === s.track.external_id)
    );
    if (!sameTrack) {
      const saved = await ensureTrackSaved(s.track);
      store.queue = Array.isArray(s.queue) && s.queue.length ? s.queue : [saved];
      store.queueIndex = Number.isFinite(s.queueIndex) ? s.queueIndex : 0;
      await playTrackLocal(saved, targetPos, Boolean(s.playing));
    } else {
      const canSeek = audio.readyState >= 1 && audio.seekable && audio.seekable.length > 0 &&
        targetPos <= audio.seekable.end(audio.seekable.length - 1);
      if (canSeek && Math.abs((audio.currentTime || 0) - targetPos) > 1.8 && audio.src) {
        try { audio.currentTime = targetPos; } catch {}
      }
      if (s.playing && audio.paused && audio.src) await audio.play().catch(() => {});
      else if (!s.playing && !audio.paused) audio.pause();
    }
  } finally {
    // Hold cooldown longer than slow stream buffering so play/pause events do not echo back as jam_sync
    jamSyncTimer = setTimeout(() => { applyingJamSync = false; }, 900);
  }
}

function updateJamBanner() {
  const banner = $('jamBanner');
  if (!store.jam) {
    banner.classList.add('hidden');
    return;
  }
  const names = (store.jam.members || []).map((m) => m.display_name).join(', ');
  $('jamBannerText').textContent = `Слушаете вместе (${store.jam.members.length}): ${names} · код ${store.jam.code}`;
  banner.classList.remove('hidden');
}

function applyRemoteState(s) {
  store.currentTrack = s.track || null;
  store.playing = Boolean(s.playing);
  store.position = Number(s.position) || 0;
  store.duration = Number(s.duration) || (s.track?.duration || 0);
  if (typeof s.volume === 'number') store.volume = s.volume;
  store.muted = Boolean(s.muted);
  store.shuffle = Boolean(s.shuffle);
  store.repeat = s.repeat || 'off';
  if (Array.isArray(s.queue) && s.queue.length) {
    store.queue = s.queue;
    store.queueIndex = Number.isFinite(s.queueIndex) ? s.queueIndex : 0;
  }
  updatePlayerUI();
  if (store.currentTrack?.id && store.lyricsTrackId !== store.currentTrack.id) {
    loadLyrics(store.currentTrack);
  }
}

async function handleIncomingCommand(action, payload) {
  if (action === 'play') {
    if (audio.src) await audio.play().catch(() => {});
  } else if (action === 'pause') {
    audio.pause();
  } else if (action === 'toggle') {
    if (audio.paused && audio.src) await audio.play().catch(() => {});
    else audio.pause();
  } else if (action === 'next') {
    await playStepLocal(1);
  } else if (action === 'prev') {
    await playStepLocal(-1);
  } else if (action === 'seek' && payload && Number.isFinite(Number(payload.position))) {
    if (audio.src) audio.currentTime = Math.max(0, Number(payload.position));
  } else if (action === 'volume' && payload && Number.isFinite(Number(payload.volume))) {
    const v = Math.max(0, Math.min(1, Number(payload.volume)));
    store.volume = v;
    store.muted = false;
    audio.volume = uiVolToGain(v);
    audio.muted = false;
    localStorage.setItem('tact_volume', String(v));
  } else if (action === 'mute') {
    audio.muted = !audio.muted;
    store.muted = audio.muted;
  } else if (action === 'shuffle') {
    store.shuffle = !store.shuffle;
  } else if (action === 'repeat') {
    store.repeat = store.repeat === 'off' ? 'all' : store.repeat === 'all' ? 'one' : 'off';
  } else if (action === 'loadTrack' && payload?.track) {
    if (Array.isArray(payload.queue)) {
      store.queue = payload.queue;
      store.queueIndex = Number.isFinite(payload.queueIndex) ? payload.queueIndex : 0;
    }
    await playTrackLocal(payload.track, Number(payload.position) || 0, payload.autoplay !== false);
  } else if (action === 'takeover' && payload?.track) {
    if (Array.isArray(payload.queue)) {
      store.queue = payload.queue;
      store.queueIndex = Number.isFinite(payload.queueIndex) ? payload.queueIndex : 0;
    }
    if (typeof payload.volume === 'number') {
      store.volume = Math.max(0, Math.min(1, payload.volume));
      audio.volume = uiVolToGain(store.volume);
    }
    await playTrackLocal(payload.track, Number(payload.position) || 0, Boolean(payload.playing));
  }
  updatePlayerUI();
  pushLocalState(true);
}

async function applySink(sinkId, label = '') {
  if (!('setSinkId' in audio)) return false;
  try {
    await audio.setSinkId(sinkId || '');
    store.sinkId = sinkId || '';
    store.sinkLabel = label || '';
    localStorage.setItem('tact_sink_id', store.sinkId);
    localStorage.setItem('tact_sink_label', store.sinkLabel);
    return true;
  } catch (err) {
    toast('Не удалось выбрать устройство вывода: ' + err.message);
    return false;
  }
}

let playSeq = 0;
let playAbort = null;
let metaAbort = null;
let stallTimer = 0;
let postStartTimer = 0;

async function resolveStreamCached(track, signal = null) {
  if (track.source === 'community' && track.id) return apiUrl(`/api/tracks/${track.id}/stream`);
  const needProxy = !store.standalone && (store.eqEnabled || eqSourceReady) && track.id;
  if (isDirectSource(track.source)) {
    if (needProxy) return apiUrl(`/api/tracks/${track.id}/proxy`);
    if (track.stream_url) return track.stream_url;
  }
  const key = track.source_url || String(track.id || '');
  if (key) {
    const hit = resolvedUrlCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.url;
  }
  const saved = track.id ? track : await ensureTrackSaved(track);
  const headers = store.token ? { Authorization: 'Bearer ' + store.token } : {};
  const res = await fetch(apiUrl(`/api/tracks/${saved.id}/resolve`), { headers, signal: signal || undefined });
  const resolved = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(resolved.error || `HTTP ${res.status}`);
  if (resolved.url && key) {
    if (resolvedUrlCache.size > 50) resolvedUrlCache.delete(resolvedUrlCache.keys().next().value);
    resolvedUrlCache.set(key, { url: resolved.url, expiresAt: Date.now() + 25 * 60 * 1000 });
  }
  return apiUrl(resolved.url);
}

const hoverPrefetchTried = new Set();
let hoverTimer = 0;
function scheduleHoverPrefetch(track) {
  clearTimeout(hoverTimer);
  if (!track || track.source === 'community' || isDirectSource(track.source)) return;
  const key = track.source_url || String(track.id || '');
  if (!key || hoverPrefetchTried.has(key)) return;
  hoverTimer = setTimeout(async () => {
    if (hoverPrefetchTried.has(key)) return;
    hoverPrefetchTried.add(key);
    try {
      const saved = track.id ? track : await ensureTrackSaved(track);
      api(`/api/tracks/${saved.id}/warm`, { method: 'POST' }).catch(() => {});
      await resolveStreamCached(saved);
    } catch {}
  }, 160);
}

let prefetchTimer = 0;
function prefetchNextInQueue() {
  clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(async () => {
    if (!store.queue.length || store.shuffle) return;
    for (let offset = 1; offset <= 2; offset++) {
      const nextIdx = store.queueIndex + offset;
      if (nextIdx >= store.queue.length) break;
      const next = store.queue[nextIdx];
      if (!next || next.source === 'community') continue;
      try {
        const saved = next.id ? next : await ensureTrackSaved(next);
        api(`/api/tracks/${saved.id}/warm`, { method: 'POST' }).catch(() => {});
        const key = saved.source_url || String(saved.id || '');
        if (!isDirectSource(next.source) && !(key && resolvedUrlCache.has(key))) {
          await resolveStreamCached(saved);
        }
      } catch {}
    }
  }, 800);
}

// Equal-power crossfade using lazy secondary <audio id="audioFade">
let fadeTimer = 0;
let fadeActive = false;
async function triggerCrossfade() {
  if (fadeActive || store.crossfadeSec <= 0 || store.repeat === 'one' || isControllingRemote()) return;
  if (!store.queue.length) return;
  let nextIdx = store.queueIndex + 1;
  if (store.shuffle && store.queue.length > 1) {
    do { nextIdx = Math.floor(Math.random() * store.queue.length); } while (nextIdx === store.queueIndex);
  } else if (nextIdx >= store.queue.length) {
    if (store.repeat === 'all') nextIdx = 0;
    else return;
  }
  const nextTrack = store.queue[nextIdx];
  if (!nextTrack) return;
  const fadeEl = $('audioFade');
  if (!fadeEl) return;

  fadeActive = true;
  try {
    const saved = await ensureTrackSaved(nextTrack);
    const url = await resolveStreamCached(saved);
    if (!url || audio.paused) { fadeActive = false; return; }
    const durMs = store.crossfadeSec * 1000;
    const baseGain = uiVolToGain(store.volume);
    fadeEl.src = url;
    fadeEl.currentTime = 0;
    fadeEl.muted = store.muted;
    fadeEl.volume = 0;
    await fadeEl.play();

    const started = performance.now();
    clearInterval(fadeTimer);
    fadeTimer = setInterval(() => {
      const p = Math.min(1, (performance.now() - started) / durMs);
      audio.volume = store.muted ? 0 : Math.cos(p * Math.PI * 0.5) * baseGain;
      fadeEl.volume = store.muted ? 0 : Math.sin(p * Math.PI * 0.5) * baseGain;
      if (p >= 1) {
        clearInterval(fadeTimer);
        const pos = fadeEl.currentTime || 0;
        fadeEl.pause();
        fadeEl.removeAttribute('src');
        try { fadeEl.load(); } catch {}
        audio.volume = baseGain;
        fadeActive = false;
        store.queueIndex = nextIdx;
        store.queue[nextIdx] = saved;
        playTrackLocal(saved, pos, true);
      }
    }, 50);
  } catch {
    fadeActive = false;
    audio.volume = uiVolToGain(store.volume);
  }
}

async function ensureTrackSaved(track) {
  if (store.standalone || (track.id && Number.isFinite(Number(track.id)))) return track;
  const res = await api('/api/tracks/ensure', { method: 'POST', json: track });
  return res.track;
}

function clearAudioSource() {
  audio.pause();
  audio.removeAttribute('src');
  try { audio.load(); } catch {}
}

async function playTrack(rawTrack, queueList = null, idx = -1) {
  if (store.standalone && rawTrack?.source === 'youtube' && rawTrack.external_id) {
    recordLocalPlay(rawTrack);
    showEmbedPlayer(
      `${rawTrack.artist ? rawTrack.artist + ' — ' : ''}${rawTrack.title}`,
      `https://www.youtube-nocookie.com/embed/${encodeURIComponent(rawTrack.external_id)}?autoplay=1&rel=0`,
      210
    );
    return;
  }
  hideEmbedPlayer();
  try {
    const q = Array.isArray(queueList) && queueList.length ? queueList : [rawTrack];
    const qi = idx >= 0 ? idx : q.findIndex((t) => (t.id && t.id === rawTrack.id) || (t.external_id === rawTrack.external_id && t.source === rawTrack.source));
    const hasFastStream = Boolean(
      (rawTrack.source === 'community' && rawTrack.id) ||
      (isDirectSource(rawTrack.source) && rawTrack.stream_url)
    );
    if (isControllingRemote()) {
      const track = await ensureTrackSaved(rawTrack);
      sendRemote('loadTrack', { track, queue: q.slice(0, 100), queueIndex: Math.max(0, qi), position: 0, autoplay: true });
      store.currentTrack = track;
      store.playing = true;
      updatePlayerUI();
      return;
    }
    store.queue = q;
    store.queueIndex = Math.max(0, qi);

    if (hasFastStream) {
      const startPromise = playTrackLocal(rawTrack, 0, true);
      if (store.standalone) {
        recordLocalPlay(rawTrack);
        loadLyrics(rawTrack);
      } else if (!rawTrack.id) {
        ensureTrackSaved(rawTrack).then((saved) => {
          rawTrack.id = saved.id;
          rawTrack.liked = saved.liked;
          if (store.currentTrack === rawTrack || (store.currentTrack?.external_id === saved.external_id && store.currentTrack?.source === saved.source)) {
            store.currentTrack = { ...store.currentTrack, ...saved };
            updatePlayerUI();
            highlightPlayingRows();
            api(`/api/tracks/${saved.id}/played`, { method: 'POST' }).catch(() => {});
            loadLyrics(store.currentTrack);
          }
        }).catch(() => {});
      }
      await startPromise;
    } else {
      // Cancel any previous in-flight resolve immediately so UI reacts right away
      if (playAbort) playAbort.abort();
      const mySeq = ++playSeq;
      const ctrl = new AbortController();
      playAbort = ctrl;
      clearTimeout(stallTimer);
      clearTimeout(postStartTimer);
      if (metaAbort) metaAbort.abort();
      clearAudioSource();
      store.currentTrack = rawTrack;
      store.position = 0;
      store.duration = rawTrack.duration || 0;
      store.playing = false;
      updatePlayerUI();
      highlightPlayingRows();

      const track = await ensureTrackSaved(rawTrack);
      if (mySeq !== playSeq || ctrl.signal.aborted) return;
      if (qi >= 0) store.queue[qi] = track;
      await playTrackLocal(track, 0, true, mySeq, ctrl);
    }
  } catch (err) {
    if (err?.name === 'AbortError' || err?.message === 'Отменено') return;
    toast(err.message);
  }
}

async function playTrackLocal(track, startPos = 0, autoplay = true, existingSeq = null, existingCtrl = null) {
  const mySeq = existingSeq !== null ? existingSeq : ++playSeq;
  if (!existingCtrl) {
    if (playAbort) playAbort.abort();
    playAbort = new AbortController();
  }
  const ctrl = existingCtrl || playAbort;

  clearTimeout(stallTimer);
  clearTimeout(postStartTimer);
  if (metaAbort) metaAbort.abort();
  metaAbort = new AbortController();
  const mSig = metaAbort.signal;

  // Resolve direct streams synchronously so iOS Safari keeps the user gesture token for audio.play()
  const isDirectFast = (track.source === 'community' && track.id) ||
    (isDirectSource(track.source) && track.stream_url);
  const needProxy = !store.standalone && (store.eqEnabled || eqSourceReady) && track.id && track.source !== 'community';

  let streamUrl = '';
  if (isDirectFast && !needProxy) {
    streamUrl = track.source === 'community' ? apiUrl(`/api/tracks/${track.id}/stream`) : track.stream_url;
    audio.pause();
  } else {
    clearAudioSource();
  }
  store.currentTrack = track;
  store.position = startPos;
  store.duration = track.duration || 0;
  updatePlayerUI();
  highlightPlayingRows();

  if (!streamUrl) {
    try {
      streamUrl = await resolveStreamCached(track, ctrl.signal);
    } catch (err) {
      if (mySeq !== playSeq || ctrl.signal.aborted) return;
      store.playing = false;
      updatePlayerUI();
      throw err;
    }
  }
  if (mySeq !== playSeq || ctrl.signal.aborted) return;
  if (!streamUrl) throw new Error('Аудиопоток недоступен');

  // Only set CORS anonymous on our own /api/ endpoints; direct Audius Range 206 omits ACAO and fails in iOS Safari otherwise
  const isLocalApi = streamUrl.startsWith('/api/') || (store.serverUrl && streamUrl.startsWith(store.serverUrl + '/api/'));
  if ((store.eqEnabled || eqSourceReady) && isLocalApi) {
    audio.crossOrigin = 'anonymous';
    syncEqFilters();
  } else {
    audio.removeAttribute('crossorigin');
  }

  audio.src = streamUrl;
  if (startPos > 0) {
    try { audio.currentTime = startPos; } catch {}
  }
  if (!isDirectFast) audio.load();
  if (store.sinkId && 'setSinkId' in audio) audio.setSinkId(store.sinkId).catch(() => {});

  // Always enforce explicit startPos (including 0) once metadata arrives so browser never resumes old offset
  audio.addEventListener('loadedmetadata', () => {
    if (mySeq !== playSeq) return;
    try {
      if (startPos > 0 && Number.isFinite(audio.duration) && startPos < audio.duration) {
        audio.currentTime = startPos;
      } else {
        audio.currentTime = 0;
      }
    } catch {}
  }, { once: true, signal: mSig });

  let postDone = false;
  const runPostStart = () => {
    if (postDone || mySeq !== playSeq) return;
    postDone = true;
    clearTimeout(stallTimer);
    if (track.id) {
      api(`/api/tracks/${track.id}/played`, { method: 'POST' }).catch(() => {});
      enrichMissingCovers([track]);
      loadLyrics(track);
    }
    prefetchNextInQueue();
  };
  audio.addEventListener('playing', runPostStart, { once: true, signal: mSig });
  audio.addEventListener('canplay', () => clearTimeout(stallTimer), { once: true, signal: mSig });
  postStartTimer = setTimeout(runPostStart, 1400);

  if (autoplay && track.source !== 'community') {
    stallTimer = setTimeout(() => {
      if (mySeq === playSeq && audio.paused && audio.readyState < 3) {
        toast('Трек долго не загружается — попробуйте другую версию (SoundCloud / Audius).');
      }
    }, 12000);
  }

  updateMediaSession();
  updatePlayerUI();
  highlightPlayingRows();
  pushLocalState(true);

  if (autoplay) {
    await audio.play().catch((err) => {
      clearTimeout(stallTimer);
      if (mySeq !== playSeq || err.name === 'AbortError') return;
      if (err.name === 'NotAllowedError') toast('Нажмите Play для запуска звука');
      else if (eqSourceReady && !streamUrl.startsWith('/api/')) toast('Поток не поддерживает CORS для эквалайзера');
      else toast('Не удалось воспроизвести трек. Попробуйте другую версию.');
    });
  }
}

async function playStepLocal(dir) {
  if (!store.queue.length) return;
  let nextIdx;
  if (store.shuffle && store.queue.length > 1) {
    do { nextIdx = Math.floor(Math.random() * store.queue.length); } while (nextIdx === store.queueIndex);
  } else {
    nextIdx = store.queueIndex + dir;
    if (nextIdx >= store.queue.length) {
      if (store.repeat === 'all') nextIdx = 0;
      else return;
    }
    if (nextIdx < 0) nextIdx = store.queue.length - 1;
  }
  store.queueIndex = nextIdx;
  const t = await ensureTrackSaved(store.queue[nextIdx]);
  store.queue[nextIdx] = t;
  await playTrackLocal(t, 0, true);
}

function togglePlay() {
  if (isControllingRemote()) return sendRemote('toggle');
  if (!store.currentTrack) {
    if (store.tracks.length) playTrack(store.tracks[0], store.tracks, 0);
    return;
  }
  if (audio.paused) {
    if (eqCtx && eqCtx.state === 'suspended' && store.eqEnabled) eqCtx.resume().catch(() => {});
    if (!audio.getAttribute('src')) playTrackLocal(store.currentTrack, store.position, true);
    else audio.play().catch(() => {});
  } else {
    audio.pause();
  }
}

function stepTrack(dir) {
  if (isControllingRemote()) return sendRemote(dir > 0 ? 'next' : 'prev');
  if (dir < 0 && audio.currentTime > 3) {
    audio.currentTime = 0;
    pushLocalState(true);
    return;
  }
  playStepLocal(dir);
}

function seekTo(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  if (isControllingRemote()) {
    store.position = safe;
    sendRemote('seek', { position: safe });
    updateSeekUI();
    return;
  }
  if (!audio.getAttribute('src')) return;
  // Guard against non-seekable live streams snapping silently back to 0:00
  const canSeek = audio.seekable && audio.seekable.length > 0 && audio.seekable.end(audio.seekable.length - 1) > 1;
  if (!canSeek) {
    toast('Трек ещё загружается — подождите секунду и повторите перемотку.');
    return;
  }
  const maxSeek = audio.seekable.end(audio.seekable.length - 1);
  if (safe > maxSeek) {
    toast('Эта часть трека ещё не буферизована.');
    return;
  }
  audio.currentTime = safe;
  store.position = safe;
  updateSeekUI();
  pushLocalState(true);
}

function setVolume(val01) {
  const v = Math.max(0, Math.min(1, val01));
  if (isControllingRemote()) {
    store.volume = v;
    store.muted = false;
    sendRemote('volume', { volume: v });
    updatePlayerUI();
    return;
  }
  store.volume = v;
  store.muted = false;
  audio.volume = uiVolToGain(v);
  audio.muted = false;
  localStorage.setItem('tact_volume', String(v));
  updatePlayerUI();
  pushLocalState(false);
}

function toggleMute() {
  if (isControllingRemote()) return sendRemote('mute');
  audio.muted = !audio.muted;
  store.muted = audio.muted;
  updatePlayerUI();
  pushLocalState(true);
}

let lastMsPosSync = 0;

function registerMediaSessionHandlers() {
  if (!('mediaSession' in navigator)) return;
  const setHandler = (name, fn) => {
    try { navigator.mediaSession.setActionHandler(name, fn); } catch {}
  };
  setHandler('play', () => {
    if (isControllingRemote()) {
      if (!store.playing) sendRemote('toggle');
    } else if (audio.paused) {
      togglePlay();
    }
  });
  setHandler('pause', () => {
    if (isControllingRemote()) {
      if (store.playing) sendRemote('toggle');
    } else if (!audio.paused) {
      audio.pause();
    }
  });
  setHandler('stop', () => {
    if (isControllingRemote()) {
      if (store.playing) sendRemote('toggle');
    } else {
      audio.pause();
    }
  });
  setHandler('previoustrack', () => stepTrack(-1));
  setHandler('nexttrack', () => stepTrack(1));
  setHandler('seekbackward', (d) => {
    const cur = isControllingRemote() ? store.position : (audio.currentTime || 0);
    seekTo(Math.max(0, cur - (d?.seekOffset || 10)));
  });
  setHandler('seekforward', (d) => {
    const cur = isControllingRemote() ? store.position : (audio.currentTime || 0);
    seekTo(cur + (d?.seekOffset || 10));
  });
  setHandler('seekto', (d) => {
    if (Number.isFinite(d?.seekTime)) seekTo(d.seekTime);
  });
}

function syncMediaSessionPlayback(forcePos = false) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.playbackState = store.playing ? 'playing' : (store.currentTrack ? 'paused' : 'none');
    const now = Date.now();
    if (!forcePos && now - lastMsPosSync < 900) return;
    lastMsPosSync = now;
    const dur = isControllingRemote()
      ? (Number(store.duration) || 0)
      : (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (Number(store.currentTrack?.duration) || 0));
    const cur = isControllingRemote() ? (Number(store.position) || 0) : (Number(audio.currentTime) || 0);
    if (dur > 0 && Number.isFinite(dur) && Number.isFinite(cur) && navigator.mediaSession.setPositionState) {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: 1,
        position: Math.max(0, Math.min(dur, cur))
      });
    }
  } catch {}
}

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !store.currentTrack) return;
  const t = store.currentTrack;
  const rawCover = safeUrl(t.cover_url);
  let artwork = [];
  if (rawCover) {
    try {
      artwork = [{ src: new URL(rawCover, location.origin).href, sizes: '512x512' }];
    } catch {}
  }
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title || '',
      artist: t.artist || '',
      album: t.album || '',
      artwork
    });
  } catch {}
  syncMediaSessionPlayback(true);
}

function updateSeekUI() {
  const metaDur = Number(store.currentTrack?.duration) || 0;
  const mediaDur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  // Prefer full known track duration if a progressive stream only reports buffered seconds so far
  const dur = isControllingRemote()
    ? store.duration
    : (mediaDur > 0 ? Math.max(mediaDur, metaDur) : metaDur);
  const cur = isControllingRemote() ? store.position : (audio.currentTime || 0);
  const ratio = dur > 0 ? Math.min(1000, Math.round((cur / dur) * 1000)) : 0;
  const pct = ratio / 10;
  if (!store.seeking) {
    $('seekBar').value = String(ratio);
    $('expSeek').value = String(ratio);
    setSliderFill($('seekBar'), pct);
    setSliderFill($('expSeek'), pct);
  }
  $('timeCur').textContent = fmtTime(cur);
  $('timeDur').textContent = fmtTime(dur);
  $('expCur').textContent = fmtTime(cur);
  $('expDur').textContent = fmtTime(dur);
  if (store.lyricsParsed.length) updateActiveLyricLine(cur);
}

let lastPlayerCoverUrl = null;
function updatePlayerUI() {
  const t = store.currentTrack;
  const playPath = store.playing
    ? '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>'
    : '<path d="M7 5l12 7-12 7V5z"/>';
  $('iconPlay').innerHTML = playPath;
  $('iconExpPlay').innerHTML = playPath;

  const title = t ? t.title : 'Ничего не выбрано';
  const artist = t ? t.artist : 'tact';
  $('playerTitle').textContent = title;
  $('playerArtist').textContent = artist;
  $('rightTitle').textContent = title;
  $('rightArtist').textContent = artist;
  $('rightSource').textContent = t ? sourceLabel(t) : 'Сейчас играет';
  $('expTitle').textContent = title;
  $('expArtist').textContent = t ? (t.album ? `${t.artist} · ${t.album}` : t.artist) : '';
  $('expSource').textContent = t ? sourceLabel(t) : 'tact';

  const curCover = t ? (t.cover_url || '') : '';
  if (curCover !== lastPlayerCoverUrl) {
    lastPlayerCoverUrl = curCover;
    setCoverEl($('playerCover'), curCover, title);
    setCoverEl($('rightCover'), curCover, title);
    setCoverEl($('expCover'), curCover, title);
    setBackdropEl($('expandedBackdrop'), curCover);
  }

  const liked = Boolean(t && t.liked);
  $('btnLikeCurrent').classList.toggle('liked', liked);
  $('btnRightLike').classList.toggle('liked', liked);
  $('btnExpLike').classList.toggle('liked', liked);
  $('btnShuffle').classList.toggle('active', store.shuffle);
  $('btnExpShuffle').classList.toggle('active', store.shuffle);
  $('btnRepeat').classList.toggle('active', store.repeat !== 'off');
  $('btnExpRepeat').classList.toggle('active', store.repeat !== 'off');
  $('btnDevicesQuick').classList.toggle('active', isControllingRemote());
  $('btnExpDevices').classList.toggle('active', isControllingRemote());

  const dev = activeDeviceObj();
  $('expDeviceLabel').textContent = isControllingRemote() && dev ? `Играет на: ${dev.name}` : store.deviceName;
  const remoteBanner = $('remoteBanner');
  if (isControllingRemote()) {
    $('remoteBannerText').textContent = `Управление устройством: ${dev ? dev.name : 'удалённо'}`;
    remoteBanner.classList.remove('hidden');
  } else {
    remoteBanner.classList.add('hidden');
  }

  const volPct = Math.round((store.muted ? 0 : store.volume) * 100);
  $('volBar').value = String(volPct);
  $('expVol').value = String(volPct);
  $('volPct').textContent = `${volPct}%`;
  setSliderFill($('volBar'), volPct);
  setSliderFill($('expVol'), volPct);
  const volPath = store.muted || store.volume === 0
    ? '<path d="M11 5L6 9H2v6h4l5 4V5zM22 9l-6 6M16 9l6 6"/>'
    : '<path d="M11 5L6 9H2v6h4l5 4V5zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>';
  $('iconVol').innerHTML = volPath;
  $('iconExpVol').innerHTML = volPath;

  const eqPill = $('btnExpEq');
  if (eqPill) {
    const label = store.eqEnabled ? (EQ_PRESETS[store.eqPreset]?.name || 'Свой') : 'выкл';
    eqPill.textContent = `EQ · ${label}`;
    eqPill.classList.toggle('active', store.eqEnabled);
  }

  updateAccountButton();
  updateSeekUI();
}

function updateAccountButton() {
  const btn = $('btnAccountMenu');
  if (!btn) return;
  if (store.user?.avatar_url) {
    btn.innerHTML = `<img src="${esc(safeUrl(store.user.avatar_url))}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">`;
  } else {
    const letter = ((store.user?.display_name || store.user?.username || 'U')[0] || 'U').toUpperCase();
    btn.textContent = letter;
  }
}

function highlightPlayingRows() {
  const curId = store.currentTrack?.id;
  document.querySelectorAll('.track-row').forEach((row) => {
    row.classList.toggle('playing', Boolean(curId && Number(row.dataset.id) === curId));
  });
}

audio.addEventListener('play', () => {
  if (!isControllingRemote()) {
    store.playing = true;
    syncMediaSessionPlayback(true);
    updatePlayerUI();
    pushLocalState(true);
  }
});
audio.addEventListener('playing', () => {
  if (!isControllingRemote()) {
    store.playing = true;
    syncMediaSessionPlayback(true);
  }
});
audio.addEventListener('pause', () => {
  if (!isControllingRemote()) {
    store.playing = false;
    syncMediaSessionPlayback(true);
    updatePlayerUI();
    pushLocalState(true);
  }
});
audio.addEventListener('seeked', () => {
  if (!isControllingRemote()) syncMediaSessionPlayback(true);
});
audio.addEventListener('loadedmetadata', () => {
  if (!isControllingRemote()) syncMediaSessionPlayback(true);
});
audio.addEventListener('timeupdate', () => {
  if (!isControllingRemote()) {
    store.position = audio.currentTime;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      store.duration = audio.duration;
      const rem = audio.duration - audio.currentTime;
      if (store.crossfadeSec > 0 && !fadeActive && !audio.paused && rem > 0.4 && rem <= store.crossfadeSec) {
        triggerCrossfade();
      }
    }
    syncMediaSessionPlayback(false);
    updateSeekUI();
    if (!audio.paused) pushLocalState(false);
  }
});
audio.addEventListener('error', () => {
  const t = store.currentTrack;
  if (t && (t.source_url || t.id)) resolvedUrlCache.delete(t.source_url || String(t.id));
});

audio.addEventListener('ended', () => {
  if (isControllingRemote()) return;
  if (store.repeat === 'one') {
    audio.currentTime = 0;
    audio.play().catch(() => {});
  } else {
    playStepLocal(1);
  }
});

// Lyrics (synced preview in right card + fullscreen Spotify-style view)
function parseLrc(text) {
  if (!text) return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const matches = [...line.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!matches.length) continue;
    const body = line.replace(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g, '').trim();
    if (!body) continue;
    for (const m of matches) {
      const frac = m[3] ? Number(m[3]) / (m[3].length === 3 ? 1000 : 100) : 0;
      out.push({ time: Number(m[1]) * 60 + Number(m[2]) + frac, text: body });
    }
  }
  return out.sort((a, b) => a.time - b.time);
}

function updateActiveLyricLine(sec) {
  let idx = -1;
  for (let i = 0; i < store.lyricsParsed.length; i++) {
    if (store.lyricsParsed[i].time <= sec + 0.15) idx = i;
    else break;
  }
  if (idx === store.activeLyricIdx) return;
  store.activeLyricIdx = idx;

  const container = $('expLyricsBody');
  if (container) {
    const lines = container.querySelectorAll('.lyric-line');
    lines.forEach((el, i) => el.classList.toggle('active', i === idx));
    if (idx >= 0 && lines[idx] && store.expandedOpen) {
      lines[idx].scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // Update right-pane compact lyrics preview
  const prev = $('lyricsPreviewBody');
  if (prev && store.lyrics?.synced && store.lyricsParsed.length) {
    const start = Math.max(0, idx);
    const slice = store.lyricsParsed.slice(start, start + 4);
    prev.innerHTML = slice.map((l, k) =>
      `<div class="preview-line ${k === 0 && idx >= 0 ? 'active' : ''}">${esc(l.text)}</div>`
    ).join('');
  }
}

function renderLyrics() {
  const expBody = $('expLyricsBody');
  const expMeta = $('expLyricsMeta');
  const prev = $('lyricsPreviewBody');

  if (!store.currentTrack) {
    expMeta.textContent = '';
    expBody.innerHTML = '<div class="empty">Выберите трек</div>';
    prev.innerHTML = '<span class="muted small-text">Выберите трек для отображения текста</span>';
    return;
  }
  if (!store.lyrics || !store.lyrics.content) {
    expMeta.textContent = 'нет текста';
    expBody.innerHTML = '<div class="empty">Текст не найден.<br>Попробуйте «Из субтитров» (также ищет на LRCLIB/Genius) или импортируйте .srt / .vtt / .lrc.</div>';
    prev.innerHTML = '<span class="muted small-text">Текст не найден. Нажмите «Из субтитров» или «Правка».</span>';
    return;
  }
  const srcName = store.lyrics.source === 'subtitles' ? 'субтитры'
    : store.lyrics.source === 'whisper' ? 'распознавание'
    : store.lyrics.source === 'genius' ? 'Genius'
    : store.lyrics.source;
  expMeta.textContent = `${srcName}${store.lyrics.synced ? ' · синхрон.' : ''}`;

  if (store.lyrics.synced && store.lyricsParsed.length) {
    expBody.innerHTML = store.lyricsParsed
      .map((l, i) => `<button class="lyric-line" data-idx="${i}" data-time="${l.time}">${esc(l.text)}</button>`)
      .join('');
    expBody.querySelectorAll('.lyric-line').forEach((btn) => {
      btn.onclick = () => seekTo(Number(btn.dataset.time));
    });
    store.activeLyricIdx = -1;
    updateActiveLyricLine(isControllingRemote() ? store.position : audio.currentTime);
  } else {
    expBody.innerHTML = `<div class="lyrics-plain">${esc(store.lyrics.content)}</div>`;
    const sample = store.lyrics.content.split(/\r?\n/).filter((l) => l.trim()).slice(0, 4);
    prev.innerHTML = sample.map((l) => `<div class="preview-line">${esc(l)}</div>`).join('');
  }
}

async function loadLyrics(track) {
  if (!track) return renderLyrics();
  if (store.standalone) {
    try {
      store.lyricsTrackId = trackKey(track);
      $('lyricsPreviewBody').innerHTML = '<span class="muted small-text">Поиск текста...</span>';
      if (store.expandedOpen) $('expLyricsBody').innerHTML = '<div class="empty">Поиск текста...</div>';
      const lyr = await fetchStandaloneLyrics(track);
      if (trackKey(store.currentTrack) !== trackKey(track)) return;
      store.lyrics = lyr;
      store.lyricsParsed = lyr?.synced ? parseLrc(lyr.content) : [];
      renderLyrics();
    } catch {
      store.lyrics = null;
      store.lyricsParsed = [];
      renderLyrics();
    }
    return;
  }
  try {
    const saved = await ensureTrackSaved(track);
    store.lyricsTrackId = saved.id;
    $('lyricsPreviewBody').innerHTML = '<span class="muted small-text">Поиск текста...</span>';
    if (store.expandedOpen) $('expLyricsBody').innerHTML = '<div class="empty">Поиск текста...</div>';
    const data = await api(`/api/tracks/${saved.id}/lyrics`);
    if (store.currentTrack?.id && store.currentTrack.id !== saved.id) return;
    store.lyrics = data.lyrics;
    store.lyricsParsed = data.lyrics?.synced ? parseLrc(data.lyrics.content) : [];
    renderLyrics();
  } catch (err) {
    $('lyricsPreviewBody').innerHTML = `<span class="muted small-text">${esc(err.message)}</span>`;
  }
}

function toggleExpanded(forceOpen) {
  store.expandedOpen = forceOpen !== undefined ? forceOpen : !store.expandedOpen;
  $('expandedPlayer').classList.toggle('hidden', !store.expandedOpen);
  if (store.expandedOpen) {
    $('expLyricsEditor').classList.add('hidden');
    $('expLyricsBody').classList.remove('hidden');
    updatePlayerUI();
    if (store.currentTrack) {
      if (store.lyricsTrackId !== store.currentTrack.id) loadLyrics(store.currentTrack);
      else renderLyrics();
    } else renderLyrics();
  }
}

// Data loaders
async function loadTracks() {
  if (store.standalone) {
    if (!store.charts) store.charts = await loadStandaloneCharts().catch(() => ({ playable: [], chartHits: [] }));
    store.tracks = store.charts.playable || [];
    return;
  }
  const data = await api('/api/tracks?limit=120');
  store.tracks = data.items || [];
  enrichMissingCovers(store.tracks);
}
async function loadPlaylists() {
  if (store.standalone) {
    store.playlists = [];
    renderSidebarLibrary();
    return;
  }
  const data = await api('/api/playlists');
  store.playlists = data.items || [];
  renderSidebarLibrary();
}
async function loadLikes() {
  if (store.standalone) {
    store.likes = loadLocalList('tact_local_likes').map((t) => ({ ...t, liked: true }));
    return;
  }
  const data = await api('/api/likes');
  store.likes = data.items || [];
  enrichMissingCovers(store.likes);
}
async function loadHistory() {
  if (store.standalone) {
    store.history = loadLocalList('tact_local_history');
    return;
  }
  const data = await api('/api/tracks?filter=recent&limit=100');
  store.history = data.items || [];
  enrichMissingCovers(store.history);
}
async function loadFriends() {
  if (store.standalone) {
    store.friends = { friends: [], incoming: [], outgoing: [] };
    return;
  }
  const data = await api('/api/friends').catch(() => ({ friends: [], incoming: [], outgoing: [] }));
  store.friends = data;
  const badge = $('friendBadge');
  const count = (data.incoming || []).length;
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count === 0);
}
async function clearHistory() {
  if (!confirm('Очистить историю прослушиваний?')) return;
  if (store.standalone) {
    saveLocalList('tact_local_history', []);
    store.history = [];
    toast('История очищена');
    if (store.view === 'history' || store.view === 'library') renderView();
    return;
  }
  try {
    await api('/api/history', { method: 'DELETE' });
    store.history = [];
    toast('История очищена');
    if (store.view === 'history' || store.view === 'library') renderView();
  } catch (err) {
    toast(err.message);
  }
}

function renderSidebarLibrary() {
  const el = $('sidebarLibrary');
  if (!el) return;
  const likesRow = `
    <button class="lib-row ${store.view === 'likes' ? 'active' : ''}" data-nav="likes">
      <div class="cover likes-mini"><svg viewBox="0 0 24 24"><path d="M12 20.3l-1.4-1.3C5.4 14.4 2 11.3 2 7.5 2 4.4 4.4 2 7.5 2c1.7 0 3.4.8 4.5 2.1C13.1 2.8 14.8 2 16.5 2 19.6 2 22 4.4 22 7.5c0 3.8-3.4 6.9-8.6 11.5L12 20.3z"/></svg></div>
      <div class="lib-row-meta">
        <div class="lib-row-title">Любимые треки</div>
        <div class="lib-row-sub">Плейлист · ${store.likes.length}</div>
      </div>
    </button>
  `;
  const plRows = store.playlists.map((p) => `
    <button class="lib-row ${store.view === 'playlist' && store.playlistId === p.id ? 'active' : ''}" data-pl="${p.id}">
      ${playlistCoverHtml(p)}
      <div class="lib-row-meta">
        <div class="lib-row-title">${esc(p.name)}</div>
        <div class="lib-row-sub">Плейлист · ${p.owner_name || ''} · ${p.track_count || 0}</div>
      </div>
    </button>
  `).join('');
  el.innerHTML = likesRow + plRows;
  el.querySelector('[data-nav="likes"]').onclick = () => setView('likes');
  el.querySelectorAll('[data-pl]').forEach((btn) => {
    btn.onclick = () => openPlaylist(Number(btn.dataset.pl));
  });
}

async function toggleLike(track, rowBtn) {
  if (store.standalone) {
    const k = trackKey(track);
    const list = loadLocalList('tact_local_likes');
    const idx = list.findIndex((x) => trackKey(x) === k);
    let liked;
    if (idx >= 0) { list.splice(idx, 1); liked = false; }
    else { list.unshift({ ...track, liked: true }); liked = true; }
    saveLocalList('tact_local_likes', list);
    track.liked = liked;
    if (trackKey(store.currentTrack) === k) store.currentTrack.liked = liked;
    store.tracks.forEach((t) => { if (trackKey(t) === k) t.liked = liked; });
    if (rowBtn) rowBtn.classList.toggle('liked', liked);
    store.likes = list;
    renderSidebarLibrary();
    updatePlayerUI();
    if (store.view === 'likes') renderView();
    return;
  }
  try {
    const saved = await ensureTrackSaved(track);
    const res = await api(`/api/likes/${saved.id}`, { method: 'POST' });
    track.id = saved.id;
    track.liked = res.liked;
    if (store.currentTrack?.id === saved.id) store.currentTrack.liked = res.liked;
    store.tracks.forEach((t) => { if (t.id === saved.id) t.liked = res.liked; });
    if (rowBtn) rowBtn.classList.toggle('liked', res.liked);
    await loadLikes();
    renderSidebarLibrary();
    updatePlayerUI();
    if (store.view === 'likes') renderView();
  } catch (err) {
    toast(err.message);
  }
}

function openModal(html, bind) {
  $('modalBox').innerHTML = html;
  $('modalBackdrop').classList.remove('hidden');
  if (bind) bind($('modalBox'));
}
function closeModal() {
  $('modalBackdrop').classList.add('hidden');
  $('modalBox').innerHTML = '';
}
$('modalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('modalBackdrop')) closeModal();
});

function openNewPlaylistModal() {
  openModal(`
    <h3>Новый плейлист</h3>
    <div class="field"><label>Название</label><input class="input" id="mPlName" maxlength="80" placeholder="Вечерний микс"></div>
    <div class="field" style="margin-top:10px"><label class="checkbox-row"><input type="checkbox" id="mPlPublic"> Доступен всем</label></div>
    <div class="modal-foot">
      <button class="btn ghost" id="mCancel">Отмена</button>
      <button class="btn" id="mSave">Создать</button>
    </div>
  `, (box) => {
    box.querySelector('#mCancel').onclick = closeModal;
    box.querySelector('#mSave').onclick = async () => {
      const name = box.querySelector('#mPlName').value.trim();
      if (!name) return;
      try {
        const res = await api('/api/playlists', { method: 'POST', json: { name, isPublic: box.querySelector('#mPlPublic').checked } });
        closeModal();
        await loadPlaylists();
        toast('Плейлист создан');
        openPlaylist(res.playlist.id);
      } catch (err) {
        toast(err.message);
      }
    };
    box.querySelector('#mPlName').focus();
  });
}

function openAddToPlaylistModal(track) {
  const listHtml = store.playlists.length
    ? store.playlists.map((p) => `<button class="lib-row" data-pl="${p.id}">${playlistCoverHtml(p)}<div class="lib-row-meta"><div class="lib-row-title">${esc(p.name)}</div><div class="lib-row-sub">${p.track_count || 0} трек.</div></div></button>`).join('')
    : '<div class="muted small-text">Пока нет плейлистов</div>';
  openModal(`
    <h3>Добавить в плейлист</h3>
    <div class="modal-list">${listHtml}</div>
    <div class="modal-foot">
      <button class="btn ghost" id="mCreate">Новый плейлист</button>
      <button class="btn" id="mClose">Готово</button>
    </div>
  `, (box) => {
    box.querySelector('#mClose').onclick = closeModal;
    box.querySelector('#mCreate').onclick = () => { closeModal(); openNewPlaylistModal(); };
    box.querySelectorAll('[data-pl]').forEach((btn) => {
      btn.onclick = async () => {
        try {
          const saved = await ensureTrackSaved(track);
          await api(`/api/playlists/${btn.dataset.pl}/tracks`, { method: 'POST', json: { trackId: saved.id } });
          await loadPlaylists();
          closeModal();
          toast('Добавлено в плейлист');
        } catch (err) {
          toast(err.message);
        }
      };
    });
  });
}

const rowCtxMap = new WeakMap();

function renderTrackList(container, items, opts = {}) {
  if (!items.length) {
    container.innerHTML = `<div class="empty">${esc(opts.empty || 'Здесь пока пусто')}</div>`;
    return;
  }
  const curId = store.currentTrack?.id;
  container.innerHTML = `
    <div class="track-table-head">
      <span style="text-align:center">#</span>
      <span>Название</span>
      <span>Источник</span>
      <span style="text-align:right">Время</span>
      <span></span>
    </div>
    <div class="track-list">${items.map((t, i) => `
      <div class="track-row ${curId && t.id === curId ? 'playing' : ''}" data-idx="${i}" data-id="${t.id || ''}">
        <span class="track-num">${i + 1}</span>
        <div class="track-cell-main">
          <div class="cover">${coverImgHtml(t.cover_url, t.title)}</div>
          <div class="track-main">
            <div class="track-title">${esc(t.title)}${t.is_hit ? '<span class="hit-badge">хит</span>' : ''}</div>
            <div class="track-artist">${esc(t.artist)}</div>
          </div>
        </div>
        <div class="track-source">${esc(sourceLabel(t))}</div>
        <div class="track-dur">${t.duration ? fmtTime(t.duration) : ''}</div>
        <div class="track-actions">
          <button class="icon-btn sm btn-like ${t.liked ? 'liked' : ''}" title="В любимые">
            <svg viewBox="0 0 24 24"><path d="M12 20.3l-1.4-1.3C5.4 14.4 2 11.3 2 7.5 2 4.4 4.4 2 7.5 2c1.7 0 3.4.8 4.5 2.1C13.1 2.8 14.8 2 16.5 2 19.6 2 22 4.4 22 7.5c0 3.8-3.4 6.9-8.6 11.5L12 20.3z"/></svg>
          </button>
          <button class="icon-btn sm btn-add-pl" title="В плейлист">+</button>
          ${opts.onRemove ? '<button class="icon-btn sm btn-rm" title="Убрать">&times;</button>' : ''}
          ${opts.allowDelete && t.source === 'community' && t.uploaded_by === store.user?.id ? '<button class="icon-btn sm btn-del" title="Удалить">&times;</button>' : ''}
        </div>
      </div>
    `).join('')}</div>`;

  container.querySelectorAll('.track-row').forEach((row) => {
    const idx = Number(row.dataset.idx);
    const track = items[idx];
    rowCtxMap.set(row, { track, items, idx, onRemove: opts.onRemove || null, allowDelete: Boolean(opts.allowDelete) });
    row.onpointerenter = () => scheduleHoverPrefetch(track);
    row.onpointerleave = () => clearTimeout(hoverTimer);
    row.querySelector('.track-cell-main').onclick = () => playTrack(track, items, idx);
    row.querySelector('.btn-like').onclick = (e) => { e.stopPropagation(); toggleLike(track, e.currentTarget); };
    row.querySelector('.btn-add-pl').onclick = (e) => { e.stopPropagation(); openAddToPlaylistModal(track); };
    const rm = row.querySelector('.btn-rm');
    if (rm) rm.onclick = (e) => { e.stopPropagation(); opts.onRemove(track); };
    const del = row.querySelector('.btn-del');
    if (del) {
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`Удалить «${track.title}»?`)) return;
        try {
          await api(`/api/tracks/${track.id}`, { method: 'DELETE' });
          await loadTracks();
          renderView();
          toast('Трек удалён');
        } catch (err) {
          toast(err.message);
        }
      };
    }
  });
}

function renderUserRows(container, users, onRefresh) {
  if (!users || !users.length) {
    container.innerHTML = '<div class="empty">Пользователи не найдены</div>';
    return;
  }
  container.innerHTML = users.map((u) => {
    let btns = '';
    if (u.relation === 'none') btns += `<button class="btn sm" data-add="${u.id}">В друзья</button>`;
    else if (u.relation === 'sent') btns += '<span class="muted small-text">Заявка отправлена</span>';
    else if (u.relation === 'incoming') btns += `<button class="btn sm" data-accept="${u.id}">Принять</button>`;
    else if (u.relation === 'friends') {
      if (u.jamCode) btns += `<button class="btn sm" data-jam-join="${esc(u.jamCode)}">Присоединиться</button>`;
      btns += `<button class="btn ghost sm" data-unfriend="${u.id}">Убрать</button>`;
    }
    const statusText = u.currentTrack
      ? `${u.playing ? 'слушает' : 'на паузе'}: ${u.currentTrack.title} — ${u.currentTrack.artist}`
      : (u.online ? 'в сети' : '@' + u.username);
    return `
      <div class="user-row">
        ${avatarHtml(u)}
        <div class="device-info">
          <div class="device-name">${u.online ? '<span class="online-dot"></span>' : ''}${esc(u.display_name)} <span class="muted small-text">@${esc(u.username)}</span></div>
          <div class="device-sub">${esc(statusText)}</div>
        </div>
        <div class="device-btns">${btns}</div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-add]').forEach((b) => {
    b.onclick = async () => {
      try { await api('/api/friends/request', { method: 'POST', json: { targetUserId: Number(b.dataset.add) } }); toast('Заявка отправлена'); onRefresh(); }
      catch (err) { toast(err.message); }
    };
  });
  container.querySelectorAll('[data-accept]').forEach((b) => {
    b.onclick = async () => {
      try { await api('/api/friends/accept', { method: 'POST', json: { fromUserId: Number(b.dataset.accept) } }); toast('Теперь вы друзья'); onRefresh(); }
      catch (err) { toast(err.message); }
    };
  });
  container.querySelectorAll('[data-unfriend]').forEach((b) => {
    b.onclick = async () => {
      try { await api(`/api/friends/${b.dataset.unfriend}`, { method: 'DELETE' }); onRefresh(); }
      catch (err) { toast(err.message); }
    };
  });
  container.querySelectorAll('[data-jam-join]').forEach((b) => {
    b.onclick = () => { sendWs({ type: 'jam_join', code: b.dataset.jamJoin }); toast('Подключение к комнате...'); };
  });
}

let searchTimerFast = 0;
let searchTimerSlow = 0;
let searchSeq = 0;
let searchAbortFast = null;
let searchAbortSlow = null;

async function runSearch(query, immediate = false, setInput = false) {
  const q = query.trim();
  const prevQ = store.searchQuery;
  store.searchQuery = q;
  if (setInput) $('topSearchInput').value = query;
  $('btnTopClear').classList.toggle('hidden', !query.length);
  clearTimeout(searchTimerFast);
  clearTimeout(searchTimerSlow);

  if (store.view !== 'search') {
    store.view = 'search';
    updateLibChips('search');
    if (!store.standalone && !store.status) api('/api/status').then((s) => { store.status = s; }).catch(() => {});
    if (!store.charts) {
      const p = store.standalone ? loadStandaloneCharts() : api('/api/charts');
      p.then((c) => { store.charts = c; if (!store.searchQuery && store.view === 'search') renderSearchResults(); }).catch(() => {});
    }
    renderView();
  }

  // Trailing/leading space only: keep current results without re-querying
  if (!immediate && q === prevQ && q.length > 0) return;

  const titleEl = document.querySelector('#content .page-title');
  if (titleEl && store.view === 'search') {
    titleEl.textContent = q ? `Поиск: ${q}` : 'Поиск и хиты';
  }

  if (!q) {
    if (searchAbortFast) searchAbortFast.abort();
    if (searchAbortSlow) searchAbortSlow.abort();
    store.searchSlowPending = false;
    store.searchOffsetFast = 0;
    store.searchOffsetSlow = 0;
    store.searchHasMoreFast = false;
    store.searchHasMoreSlow = false;
    store.searchLoadingMore = false;
    store.searchMoreExhausted = false;
    store.searchResults = { community: [], external: [], suggestions: [], users: [], errors: {}, tools: store.searchResults.tools };
    renderSearchResults();
    return;
  }

  const seq = ++searchSeq;
  if (searchAbortFast) searchAbortFast.abort();
  if (searchAbortSlow) searchAbortSlow.abort();

  const fastSources = ['audius', 'hearthis', 'archive'].filter((k) => store.searchSources[k]);
  const slowSources = ['youtube', 'soundcloud'].filter((k) => store.searchSources[k]);
  const standaloneSources = ['audius', 'hearthis', 'archive', 'youtube'].filter((k) => store.searchSources[k]);
  const hasYtdlp = store.status?.tools?.ytdlp !== false;
  store.searchSlowPending = !store.standalone && slowSources.length > 0 && hasYtdlp;
  store.searchOffsetFast = 0;
  store.searchOffsetSlow = 0;
  store.searchHasMoreFast = false;
  store.searchHasMoreSlow = false;
  store.searchLoadingMore = false;
  store.searchMoreExhausted = false;

  const headers = store.token ? { Authorization: 'Bearer ' + store.token } : {};
  let gotAnyForSeq = false;

  const mergeBatch = (incoming) => {
    const existing = gotAnyForSeq ? (store.searchResults.external || []) : [];
    gotAnyForSeq = true;
    const seen = new Set(existing.map((x) => `${x.source}:${x.external_id}`));
    const merged = [...existing];
    for (const item of incoming || []) {
      const k = `${item.source}:${item.external_id}`;
      if (!seen.has(k)) { seen.add(k); merged.push(item); }
    }
    merged.sort((a, b) => (b.hit_score || 0) - (a.hit_score || 0));
    store.searchResults.external = merged;
  };

  const execFast = () => {
    const fastCtrl = new AbortController();
    searchAbortFast = fastCtrl;
    const out = $('searchOut');
    if (out && !store.searchResults.community.length && !store.searchResults.external.length && !store.searchResults.users.length) {
      out.innerHTML = '<div class="empty">Поиск...</div>';
    }
    if (store.standalone) {
      store.searchSlowPending = false;
      searchStandalone(q, 20, 0, standaloneSources.length ? standaloneSources : ['audius', 'hearthis', 'archive', 'youtube'])
        .then(({ items, hasMore }) => {
          if (seq !== searchSeq || fastCtrl.signal.aborted) return;
          store.searchResults = { community: [], external: items, suggestions: [], users: [], errors: {}, tools: {} };
          store.searchOffsetFast = 20;
          store.searchHasMoreFast = Boolean(hasMore);
          store.searchHasMoreSlow = false;
          renderSearchResults();
        })
        .catch(() => {
          if (seq === searchSeq) renderSearchResults();
        });
      return;
    }
    const fastUrl = apiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=20&offset=0&sources=${encodeURIComponent(fastSources.join(','))}${fastSources.length ? '' : '&external=0'}`);
    fetch(fastUrl, { headers, signal: fastCtrl.signal })
      .then((r) => r.json())
      .then((data) => {
        if (seq !== searchSeq || fastCtrl.signal.aborted) return;
        const hadPrior = gotAnyForSeq;
        mergeBatch(data.external);
        store.searchResults.community = data.community || [];
        store.searchResults.suggestions = data.suggestions || [];
        store.searchResults.users = data.users || [];
        store.searchResults.errors = hadPrior ? { ...(store.searchResults.errors || {}), ...(data.errors || {}) } : (data.errors || {});
        store.searchResults.tools = data.tools || {};
        store.searchOffsetFast = 20;
        store.searchHasMoreFast = Boolean(fastSources.length && data.hasMore);
        if (!data.tools?.ytdlp) store.searchSlowPending = false;
        enrichMissingCovers(store.searchResults.community);
        renderSearchResults();
      })
      .catch((err) => {
        if (err.name !== 'AbortError' && seq === searchSeq) {
          store.searchSlowPending = false;
          renderSearchResults();
        }
      });
  };

  const execSlow = () => {
    if (store.standalone || !slowSources.length || !hasYtdlp || seq !== searchSeq) return;
    const slowCtrl = new AbortController();
    searchAbortSlow = slowCtrl;
    const slowUrl = apiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=15&offset=0&sources=${encodeURIComponent(slowSources.join(','))}`);
    fetch(slowUrl, { headers, signal: slowCtrl.signal })
      .then((r) => r.json())
      .then((data) => {
        if (seq !== searchSeq || slowCtrl.signal.aborted) return;
        const hadPrior = gotAnyForSeq;
        store.searchSlowPending = false;
        mergeBatch(data.external);
        if (data.errors) {
          store.searchResults.errors = hadPrior ? { ...(store.searchResults.errors || {}), ...data.errors } : data.errors;
        }
        store.searchResults.tools = data.tools || store.searchResults.tools;
        store.searchOffsetSlow = 15;
        store.searchHasMoreSlow = Boolean(data.hasMore);
        renderSearchResults();
      })
      .catch(() => {
        if (seq === searchSeq) {
          store.searchSlowPending = false;
          renderSearchResults();
        }
      });
  };

  if (immediate) {
    execFast();
    execSlow();
  } else {
    searchTimerFast = setTimeout(execFast, 200);
    searchTimerSlow = setTimeout(execSlow, 520);
  }
}

async function loadMoreSearch() {
  const q = store.searchQuery;
  if (!q || store.searchLoadingMore) return;
  const seq = searchSeq;
  const fastSources = ['audius', 'hearthis', 'archive'].filter((k) => store.searchSources[k]);
  const slowSources = ['youtube', 'soundcloud'].filter((k) => store.searchSources[k]);
  const hasYtdlp = store.status?.tools?.ytdlp !== false;
  const doFast = fastSources.length > 0 && store.searchHasMoreFast;
  const doSlow = !store.standalone && slowSources.length > 0 && hasYtdlp && store.searchHasMoreSlow;
  if (!doFast && !doSlow) {
    store.searchMoreExhausted = true;
    renderSearchResults();
    return;
  }

  store.searchLoadingMore = true;
  renderSearchResults();

  const standaloneSources = ['audius', 'hearthis', 'archive', 'youtube'].filter((k) => store.searchSources[k]);
  if (store.standalone) {
    try {
      const { items, hasMore } = await searchStandalone(q, 20, store.searchOffsetFast, standaloneSources);
      if (seq !== searchSeq) return;
      const existing = store.searchResults.external || [];
      const seen = new Set(existing.map((x) => `${x.source}:${x.external_id}`));
      const added = items.filter((it) => {
        const k = `${it.source}:${it.external_id}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      store.searchOffsetFast += 20;
      store.searchHasMoreFast = Boolean(hasMore && added.length > 0);
      if (added.length) store.searchResults.external = [...existing, ...added];
      else store.searchMoreExhausted = true;
    } catch {}
    store.searchLoadingMore = false;
    renderSearchResults();
    return;
  }

  const headers = store.token ? { Authorization: 'Bearer ' + store.token } : {};
  const tasks = [];
  if (doFast) {
    const url = apiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=20&offset=${store.searchOffsetFast}&sources=${encodeURIComponent(fastSources.join(','))}`);
    tasks.push(fetch(url, { headers }).then((r) => r.json()).then((data) => ({ kind: 'fast', data })));
  }
  if (doSlow) {
    const url = apiUrl(`/api/search?q=${encodeURIComponent(q)}&limit=15&offset=${store.searchOffsetSlow}&sources=${encodeURIComponent(slowSources.join(','))}`);
    tasks.push(fetch(url, { headers }).then((r) => r.json()).then((data) => ({ kind: 'slow', data })));
  }

  const settled = await Promise.allSettled(tasks);
  if (seq !== searchSeq) return;

  const existing = store.searchResults.external || [];
  const seen = new Set(existing.map((x) => `${x.source}:${x.external_id}`));
  const added = [];
  for (const res of settled) {
    if (res.status !== 'fulfilled') continue;
    const { kind, data } = res.value;
    let addedHere = 0;
    for (const item of data.external || []) {
      const k = `${item.source}:${item.external_id}`;
      if (!seen.has(k)) { seen.add(k); added.push(item); addedHere++; }
    }
    if (kind === 'fast') {
      store.searchOffsetFast += 20;
      store.searchHasMoreFast = Boolean(data.hasMore && addedHere > 0);
    } else {
      store.searchOffsetSlow += 15;
      store.searchHasMoreSlow = Boolean(data.hasMore && addedHere > 0);
    }
    if (data.errors) store.searchResults.errors = { ...(store.searchResults.errors || {}), ...data.errors };
  }

  if (added.length) {
    added.sort((a, b) => (b.hit_score || 0) - (a.hit_score || 0));
    store.searchResults.external = [...existing, ...added];
  } else if (!store.searchHasMoreFast && !store.searchHasMoreSlow) {
    store.searchMoreExhausted = true;
  }

  store.searchLoadingMore = false;
  renderSearchResults();
}

function updateLibChips(view) {
  const plChip = $('chipLibPlaylists');
  if (plChip) plChip.classList.toggle('active', view === 'playlist' || view === 'likes');
  document.querySelectorAll('.tab-btn[data-view], .circle-btn[data-view], .chip-btn[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
}

async function setView(view) {
  store.view = view;
  $('accountMenu').classList.add('hidden');
  updateLibChips(view);
  renderSidebarLibrary();
  renderView();

  try {
    if (view === 'home') {
      await loadTracks();
    } else if (view === 'likes') {
      await loadLikes();
    } else if (view === 'history') {
      await loadHistory();
    } else if (view === 'friends') {
      await loadFriends();
    } else if (view === 'library') {
      await Promise.all([loadLikes(), loadHistory(), loadPlaylists()]);
    } else if (view === 'search') {
      if (!store.standalone && !store.status) store.status = await api('/api/status').catch(() => null);
      if (!store.charts) {
        store.charts = store.standalone
          ? await loadStandaloneCharts().catch(() => ({ playable: [], chartHits: [] }))
          : await api('/api/charts').catch(() => ({ playable: [], chartHits: [] }));
      }
    } else if (view === 'settings') {
      if (store.standalone) return;
      const [st, nat, cfg, cache] = await Promise.all([
        api('/api/status').catch(() => null),
        api('/api/audio-devices').catch(() => ({ native: false, devices: [] })),
        api('/api/settings').catch(() => ({ ytdlp_cookies_path: '', has_genius_token: false })),
        api('/api/cache').catch(() => ({ files: 0, mb: 0 }))
      ]);
      store.status = st;
      store.nativeAudio = nat;
      store.appSettings = cfg;
      store.cacheInfo = cache;
    } else if (view === 'devices') {
      if (store.standalone) return;
      const snap = await api('/api/connect/devices').catch(() => null);
      if (snap) {
        store.devices = snap.devices || [];
        store.activeDeviceId = snap.activeDeviceId;
      }
    } else {
      return;
    }
    if (store.view === view) {
      renderSidebarLibrary();
      renderView();
    }
  } catch {}
}

async function openPlaylist(id) {
  store.view = 'playlist';
  store.playlistId = id;
  updateLibChips('playlist');
  store.playlistData = await api(`/api/playlists/${id}`);
  enrichMissingCovers(store.playlistData.tracks || []);
  renderSidebarLibrary();
  renderView();
}

function renderView() {
  const el = $('content');
  if (store.view === 'home') {
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">${store.standalone ? 'В тренде' : 'Главная'}</h1>
          <div class="page-sub">${store.standalone ? 'Автономный режим (Audius, Hearthis, Archive.org) · подключите ПК в разделе «Устройства» для SoundCloud и YouTube' : 'Общая лента сообщества и сохранённые треки'}</div>
        </div>
        <button class="btn ghost sm" id="btnHomeUpload">${store.standalone ? 'Подключить ПК' : 'Загрузить трек'}</button>
      </div>
      <div id="homeList"></div>
    `;
    el.querySelector('#btnHomeUpload').onclick = () => setView(store.standalone ? 'devices' : 'upload');
    renderTrackList(el.querySelector('#homeList'), store.tracks, {
      allowDelete: true,
      empty: 'Пока нет треков. Загрузите свой файл или введите запрос в поиске сверху.'
    });
  } else if (store.view === 'likes') {
    el.innerHTML = `
      <div class="hero likes-hero">
        <div class="hero-cover likes-box"><svg viewBox="0 0 24 24"><path d="M12 20.3l-1.4-1.3C5.4 14.4 2 11.3 2 7.5 2 4.4 4.4 2 7.5 2c1.7 0 3.4.8 4.5 2.1C13.1 2.8 14.8 2 16.5 2 19.6 2 22 4.4 22 7.5c0 3.8-3.4 6.9-8.6 11.5L12 20.3z"/></svg></div>
        <div class="hero-info">
          <div class="hero-kicker">Плейлист</div>
          <h1 class="hero-title">Любимые треки</h1>
          <div class="hero-sub">${esc(store.user?.display_name || '')} · ${store.likes.length} трек.${fmtTotalDuration(store.likes)}</div>
        </div>
      </div>
      <div class="hero-actions">
        ${store.likes.length ? '<button class="btn" id="btnPlayLikes">Слушать</button>' : ''}
        ${store.likes.length ? '<button class="btn ghost sm" id="btnShuffleLikes">Перемешать</button>' : ''}
      </div>
      <div id="likesList"></div>
    `;
    const playAll = el.querySelector('#btnPlayLikes');
    if (playAll) playAll.onclick = () => { store.shuffle = false; playTrack(store.likes[0], store.likes, 0); };
    const shuf = el.querySelector('#btnShuffleLikes');
    if (shuf) shuf.onclick = () => { store.shuffle = true; const i = Math.floor(Math.random() * store.likes.length); playTrack(store.likes[i], store.likes, i); };
    renderTrackList(el.querySelector('#likesList'), store.likes, { empty: 'Отмечайте треки сердцем — они появятся здесь.' });
  } else if (store.view === 'playlist' && store.playlistData) {
    const { playlist, tracks } = store.playlistData;
    const isOwner = playlist.user_id === store.user?.id;
    el.innerHTML = `
      <div class="hero">
        <div class="hero-cover ${isOwner ? 'editable' : ''}" id="plHeroCover" title="${isOwner ? 'Нажмите, чтобы загрузить обложку' : ''}">
          ${playlistCoverHtml(playlist, 'hero-cover-inner').replace('class="cover hero-cover-inner"', 'class="cover" style="width:100%;height:100%;border:none"')}
        </div>
        <div class="hero-info">
          <div class="hero-kicker">Плейлист${playlist.is_public ? ' · общий' : ''}</div>
          <h1 class="hero-title">${esc(playlist.name)}</h1>
          <div class="hero-sub">${esc(playlist.owner_name || '')} · ${tracks.length} трек.${fmtTotalDuration(tracks)}</div>
        </div>
      </div>
      <div class="hero-actions">
        ${tracks.length ? '<button class="btn" id="btnPlPlay">Слушать</button>' : ''}
        ${isOwner ? '<button class="btn ghost sm" id="btnPlCover">Обложка</button>' : ''}
        ${isOwner && playlist.cover_url ? '<button class="btn ghost sm" id="btnPlCoverReset">Сбросить обложку</button>' : ''}
        ${isOwner ? '<button class="btn danger sm" id="btnPlDel">Удалить</button>' : ''}
      </div>
      <div id="plTracks"></div>
    `;
    const playBtn = el.querySelector('#btnPlPlay');
    if (playBtn) playBtn.onclick = () => playTrack(tracks[0], tracks, 0);
    const triggerCover = () => { uploadPlaylistCoverId = playlist.id; $('playlistCoverInput').click(); };
    if (isOwner) {
      el.querySelector('#plHeroCover').onclick = triggerCover;
      el.querySelector('#btnPlCover').onclick = triggerCover;
    }
    const rstCover = el.querySelector('#btnPlCoverReset');
    if (rstCover) rstCover.onclick = async () => {
      await api(`/api/playlists/${playlist.id}/cover`, { method: 'DELETE' });
      await loadPlaylists();
      openPlaylist(playlist.id);
    };
    const delBtn = el.querySelector('#btnPlDel');
    if (delBtn) delBtn.onclick = async () => {
      if (!confirm(`Удалить плейлист «${playlist.name}»?`)) return;
      await api(`/api/playlists/${playlist.id}`, { method: 'DELETE' });
      await loadPlaylists();
      setView('home');
    };
    renderTrackList(el.querySelector('#plTracks'), tracks, {
      empty: 'Плейлист пуст. Добавляйте треки кнопкой «+».',
      onRemove: isOwner ? async (track) => {
        await api(`/api/playlists/${playlist.id}/tracks/${track.id}`, { method: 'DELETE' });
        openPlaylist(playlist.id);
        loadPlaylists();
      } : null
    });
  } else if (store.view === 'history') {
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">История</h1>
          <div class="page-sub">${store.history.length} трек.</div>
        </div>
        ${store.history.length ? '<button class="btn danger sm" id="btnClearHistory">Очистить историю</button>' : ''}
      </div>
      <div id="historyList"></div>
    `;
    const clr = el.querySelector('#btnClearHistory');
    if (clr) clr.onclick = clearHistory;
    renderTrackList(el.querySelector('#historyList'), store.history, { empty: 'История прослушиваний пуста.' });
  } else if (store.view === 'library') {
    el.innerHTML = `
      <div class="page-head">
        <h1 class="page-title">Медиатека</h1>
        <button class="btn ghost sm" id="btnLibNewPl">+ Создать</button>
      </div>
      <div id="mobileLibList"></div>
    `;
    el.querySelector('#btnLibNewPl').onclick = openNewPlaylistModal;
    const ml = el.querySelector('#mobileLibList');
    ml.innerHTML = `
      <button class="lib-row" id="mLikes"><div class="cover likes-mini"><svg viewBox="0 0 24 24"><path d="M12 20.3l-1.4-1.3C5.4 14.4 2 11.3 2 7.5 2 4.4 4.4 2 7.5 2c1.7 0 3.4.8 4.5 2.1C13.1 2.8 14.8 2 16.5 2 19.6 2 22 4.4 22 7.5c0 3.8-3.4 6.9-8.6 11.5L12 20.3z"/></svg></div><div class="lib-row-meta"><div class="lib-row-title">Любимые треки</div><div class="lib-row-sub">${store.likes.length} трек.</div></div></button>
      <button class="lib-row" id="mHist"><div class="cover"></div><div class="lib-row-meta"><div class="lib-row-title">История</div><div class="lib-row-sub">${store.history.length} трек.</div></div></button>
      <button class="lib-row" id="mUpload"><div class="cover"></div><div class="lib-row-meta"><div class="lib-row-title">Загрузить трек</div><div class="lib-row-sub">Общая библиотека</div></div></button>
      <div class="section-label">Плейлисты</div>
      ${store.playlists.map((p) => `<button class="lib-row" data-pl="${p.id}">${playlistCoverHtml(p)}<div class="lib-row-meta"><div class="lib-row-title">${esc(p.name)}</div><div class="lib-row-sub">${p.track_count || 0} трек.</div></div></button>`).join('') || '<div class="empty">Нет плейлистов</div>'}
    `;
    ml.querySelector('#mLikes').onclick = () => setView('likes');
    ml.querySelector('#mHist').onclick = () => setView('history');
    ml.querySelector('#mUpload').onclick = () => setView('upload');
    ml.querySelectorAll('[data-pl]').forEach((b) => { b.onclick = () => openPlaylist(Number(b.dataset.pl)); });
  } else if (store.view === 'search') {
    const s = store.searchSources;
    const hasYtdlp = store.status?.tools?.ytdlp !== false;
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">${store.searchQuery ? `Поиск: ${esc(store.searchQuery)}` : 'Поиск и хиты'}</h1>
          <div class="page-sub">${store.standalone ? 'Поиск полных треков: Audius, Hearthis.at, Archive.org' : 'Быстрая выдача Audius / Hearthis / Archive + догрузка SoundCloud / YouTube'}</div>
        </div>
      </div>
      <div class="toolbar" style="margin-top:-6px">
        ${(store.standalone ? ['audius', 'hearthis', 'archive', 'youtube'] : ['audius', 'hearthis', 'archive', 'soundcloud', 'youtube']).map((key) =>
          `<button class="chip-btn ${s[key] ? 'active' : ''}" data-src="${key}">${key}</button>`
        ).join('')}
      </div>
      ${store.standalone ? `
      <div class="panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 14px">
        <span class="small-text muted">Автономно: Audius, Hearthis, Archive, YouTube и ссылки SoundCloud ниже. Для полного поиска SoundCloud и фонового YouTube подключите ПК.</span>
        <button class="btn ghost sm" id="btnGoDevices">Подключить ПК</button>
      </div>` : (!hasYtdlp ? `
      <div class="panel" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:11px 14px">
        <span class="small-text muted">Для SoundCloud и YouTube установите <code>yt-dlp</code> и <code>FFmpeg</code>.</span>
        <button class="btn sm" id="btnInstallYtdlp">Установить в PowerShell</button>
      </div>` : '')}
      <div class="panel">
        <form class="toolbar" style="margin-bottom:0" id="urlForm">
          <input class="input grow" id="urlInput" placeholder="Добавить по ссылке (.mp3/.m4a/.flac, SoundCloud, Bandcamp)">
          <button class="btn ghost sm" type="submit">Добавить</button>
        </form>
      </div>
      <div id="searchOut"></div>
    `;
    const goDevBtn = el.querySelector('#btnGoDevices');
    if (goDevBtn) goDevBtn.onclick = () => setView('devices');
    const instBtn = el.querySelector('#btnInstallYtdlp');
    if (instBtn) instBtn.onclick = () => installDepsPowerShell({ ytdlp: true, ffmpeg: true, whisper: false });
    el.querySelectorAll('[data-src]').forEach((btn) => {
      btn.onclick = () => {
        const k = btn.dataset.src;
        store.searchSources[k] = !store.searchSources[k];
        btn.classList.toggle('active', store.searchSources[k]);
        if (store.searchQuery) runSearch(store.searchQuery, true);
      };
    });
    el.querySelector('#urlForm').onsubmit = async (e) => {
      e.preventDefault();
      const url = el.querySelector('#urlInput').value.trim();
      if (!url) return;
      if (store.standalone) {
        try {
          if (/soundcloud\.com\//i.test(url)) {
            await openStandaloneSoundcloudUrl(url);
            el.querySelector('#urlInput').value = '';
          } else {
            const vid = extractYoutubeId(url);
            if (vid) {
              showEmbedPlayer('YouTube', `https://www.youtube-nocookie.com/embed/${encodeURIComponent(vid)}?autoplay=1&rel=0`, 210);
              el.querySelector('#urlInput').value = '';
            } else if (/^https?:\/\/.+\.(mp3|m4a|ogg|wav|flac)(\?.*)?$/i.test(url)) {
              const t = { source: 'direct', external_id: url, title: url.split('/').pop().split('?')[0] || 'Audio', artist: 'Direct', duration: 0, cover_url: '', stream_url: url, source_url: url };
              el.querySelector('#urlInput').value = '';
              playTrack(t, [t], 0);
            } else {
              toast('В автономном режиме поддерживаются прямые ссылки, SoundCloud и YouTube.');
            }
          }
        } catch (err) { toast(err.message); }
        return;
      }
      try {
        const res = await api('/api/tracks/from-url', { method: 'POST', json: { url, isPublic: true } });
        el.querySelector('#urlInput').value = '';
        toast('Добавлено: ' + res.track.title);
        playTrack(res.track, [res.track], 0);
      } catch (err) { toast(err.message); }
    };
    renderSearchResults();
  } else if (store.view === 'friends') {
    if (store.standalone) {
      el.innerHTML = `
        <div class="page-head">
          <div>
            <h1 class="page-title">Друзья и Jam</h1>
            <div class="page-sub">Аккаунты, заявки в друзья и совместное прослушивание работают через сервер tact</div>
          </div>
        </div>
        <div class="panel">
          <h3>Подключите сервер</h3>
          <div class="muted small-text" style="margin-bottom:12px">Вставьте HTTPS-ссылку вашего сервера (например, облачный Render или ссылку из <code>share-online.bat</code> на ПК) — тогда на телефоне без одного Wi-Fi заработают аккаунты, друзья, Jam, SoundCloud и YouTube.</div>
          <button class="btn sm" id="btnFriendsConnect">Подключить сервер</button>
        </div>
      `;
      el.querySelector('#btnFriendsConnect').onclick = openAuthModal;
      return;
    }
    const f = store.friends || { friends: [], incoming: [], outgoing: [] };
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">Друзья и совместное прослушивание</h1>
          <div class="page-sub">Ищите аккаунты, добавляйте друзей и слушайте музыку одновременно</div>
        </div>
      </div>
      <div class="panel">
        <h3>Совместная комната (Jam)</h3>
        <div class="toolbar" style="margin-bottom:0">
          ${store.jam
            ? `<span class="small-text">Активна комната <b>${esc(store.jam.code)}</b> (${store.jam.members.length} чел.)</span><button class="btn danger sm" id="btnJamLeave2">Выйти</button>`
            : '<button class="btn sm" id="btnJamCreate">Создать комнату</button>'}
          <input class="input" id="jamCodeInput" placeholder="Код комнаты" style="width:140px;text-transform:uppercase">
          <button class="btn ghost sm" id="btnJamJoin">Войти</button>
        </div>
      </div>
      <div class="panel">
        <h3>Найти аккаунт</h3>
        <form class="toolbar" style="margin-bottom:10px" id="userSearchForm">
          <input class="input grow" id="userSearchInput" value="${esc(store.userSearchQuery)}" placeholder="Логин или имя пользователя">
          <button class="btn ghost sm" type="submit">Искать</button>
        </form>
        <div id="userSearchOut"></div>
      </div>
      ${f.incoming.length ? '<div class="section-label">Входящие заявки</div><div id="friendsIn"></div>' : ''}
      <div class="section-label">Друзья (${f.friends.length})</div>
      <div id="friendsList"></div>
      ${f.outgoing.length ? '<div class="section-label">Исходящие заявки</div><div id="friendsOut"></div>' : ''}
    `;
    const refreshFriends = async () => { await loadFriends(); if (store.userSearchQuery) await doUserSearch(store.userSearchQuery); renderView(); };
    const doUserSearch = async (q) => {
      store.userSearchQuery = q.trim();
      const res = await api(`/api/users/search?q=${encodeURIComponent(store.userSearchQuery)}`);
      store.userSearchResults = res.items || [];
      const out = el.querySelector('#userSearchOut');
      if (out) renderUserRows(out, store.userSearchResults, refreshFriends);
    };
    const uInp = el.querySelector('#userSearchInput');
    let uTimer = 0;
    uInp.oninput = () => { clearTimeout(uTimer); uTimer = setTimeout(() => doUserSearch(uInp.value), 250); };
    el.querySelector('#userSearchForm').onsubmit = (e) => { e.preventDefault(); doUserSearch(uInp.value); };
    if (store.userSearchResults.length || store.userSearchQuery) {
      renderUserRows(el.querySelector('#userSearchOut'), store.userSearchResults, refreshFriends);
    } else {
      doUserSearch('');
    }

    const ensureWsReady = () => {
      if (!store.ws || store.ws.readyState !== WebSocket.OPEN) {
        toast('Нет связи с сервером — переподключение...');
        connectWs();
        return false;
      }
      return true;
    };
    const jc = el.querySelector('#btnJamCreate');
    if (jc) jc.onclick = () => { if (ensureWsReady()) sendWs({ type: 'jam_create', state: localStateSnapshot() }); };
    const jl = el.querySelector('#btnJamLeave2');
    if (jl) jl.onclick = () => { if (ensureWsReady()) sendWs({ type: 'jam_leave' }); };
    el.querySelector('#btnJamJoin').onclick = () => {
      const code = el.querySelector('#jamCodeInput').value.trim().toUpperCase();
      if (!code) return toast('Введите код комнаты');
      if (ensureWsReady()) sendWs({ type: 'jam_join', code });
    };
    if (f.incoming.length) renderUserRows(el.querySelector('#friendsIn'), f.incoming.map((x) => ({ ...x, relation: 'incoming' })), refreshFriends);
    renderUserRows(el.querySelector('#friendsList'), f.friends.map((x) => ({ ...x, relation: 'friends' })), refreshFriends);
    if (f.outgoing.length) renderUserRows(el.querySelector('#friendsOut'), f.outgoing.map((x) => ({ ...x, relation: 'sent' })), refreshFriends);
  } else if (store.view === 'upload') {
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">Загрузить музыку</h1>
          <div class="page-sub">Файлы доступны для прослушивания всем пользователям</div>
        </div>
      </div>
      <div class="panel">
        <div class="dropzone" id="dropzone">Выберите или перетащите аудиофайл (MP3, WAV, FLAC, OGG, Opus, M4A, до 150 МБ)</div>
        <input type="file" id="audioFile" accept="audio/*,.flac,.ogg,.opus,.m4a,.mp3,.wav" hidden>
        <div class="form-grid">
          <div class="field"><label>Название</label><input class="input" id="upTitle" placeholder="Как в файле"></div>
          <div class="field"><label>Исполнитель</label><input class="input" id="upArtist" value="${esc(store.user?.display_name || '')}"></div>
          <div class="field"><label>Альбом</label><input class="input" id="upAlbum"></div>
          <div class="field"><label>Жанр</label><input class="input" id="upGenre"></div>
          <div class="field full"><label>Обложка (необязательно — иначе подберётся автоматически)</label><input class="input" type="file" id="upCover" accept="image/png,image/jpeg,image/webp"></div>
          <div class="field full"><label class="checkbox-row"><input type="checkbox" id="upPublic" checked> Доступно для всех</label></div>
        </div>
        <div class="progress-bar hidden" id="upProg"><div class="progress-fill" id="upFill"></div></div>
        <div style="margin-top:14px;display:flex;justify-content:flex-end">
          <button class="btn" id="btnDoUpload">Загрузить</button>
        </div>
      </div>
    `;
    let selectedFile = null;
    const dz = el.querySelector('#dropzone');
    const fi = el.querySelector('#audioFile');
    const setFile = (f) => {
      if (!f) return;
      selectedFile = f;
      dz.textContent = `${f.name} (${(f.size / 1024 / 1024).toFixed(1)} МБ)`;
      if (!el.querySelector('#upTitle').value.trim()) {
        el.querySelector('#upTitle').value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      }
    };
    dz.onclick = () => fi.click();
    fi.onchange = () => setFile(fi.files[0]);
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('drag'); };
    dz.ondragleave = () => dz.classList.remove('drag');
    dz.ondrop = (e) => { e.preventDefault(); dz.classList.remove('drag'); setFile(e.dataTransfer.files[0]); };

    el.querySelector('#btnDoUpload').onclick = () => {
      if (!selectedFile) return toast('Выберите аудиофайл');
      const meta = {
        filename: selectedFile.name,
        title: el.querySelector('#upTitle').value.trim(),
        artist: el.querySelector('#upArtist').value.trim(),
        album: el.querySelector('#upAlbum').value.trim(),
        genre: el.querySelector('#upGenre').value.trim(),
        isPublic: el.querySelector('#upPublic').checked
      };
      const prog = el.querySelector('#upProg');
      const fill = el.querySelector('#upFill');
      prog.classList.remove('hidden');
      const xhr = new XMLHttpRequest();
      xhr.open('POST', apiUrl('/api/tracks/upload'));
      xhr.setRequestHeader('Authorization', 'Bearer ' + store.token);
      xhr.setRequestHeader('Content-Type', selectedFile.type || 'application/octet-stream');
      xhr.setRequestHeader('X-Track-Meta', encodeMeta(meta));
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) fill.style.width = `${Math.round((ev.loaded / ev.total) * 100)}%`;
      };
      xhr.onload = async () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status >= 300) { prog.classList.add('hidden'); return toast(data.error || 'Ошибка загрузки'); }
        const coverFile = el.querySelector('#upCover').files[0];
        if (coverFile && data.track?.id) {
          await fetch(apiUrl(`/api/tracks/${data.track.id}/cover`), {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + store.token, 'Content-Type': coverFile.type || 'image/jpeg' },
            body: coverFile
          }).catch(() => {});
        }
        toast('Трек загружен');
        await loadTracks();
        setView('home');
      };
      xhr.onerror = () => { prog.classList.add('hidden'); toast('Сбой сети'); };
      xhr.send(selectedFile);
    };
  } else if (store.view === 'devices') {
    const devRows = store.devices.map((d) => {
      const isMe = d.id === store.deviceId;
      return `
        <div class="device-row ${d.isActive ? 'active' : ''}">
          <div class="device-info">
            <div class="device-name">${esc(d.name)} ${isMe ? '<span class="muted small-text">(это)</span>' : ''}</div>
            <div class="device-sub">${esc(d.kind)} · ${d.isActive ? 'активно' : 'в сети'}${d.playing ? ' · играет' : ''}</div>
          </div>
          <div class="device-btns">
            ${!d.isActive ? `<button class="btn ghost sm" data-control="${esc(d.id)}">Управлять</button>` : ''}
            ${!d.isActive ? `<button class="btn sm" data-transfer="${esc(d.id)}">Перенести</button>` : ''}
          </div>
        </div>
      `;
    }).join('');
    el.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">Устройства (Connect)</h1>
          <div class="page-sub">Переключайте музыку между ПК и телефоном</div>
        </div>
      </div>
      <div class="panel">
        <h3>Имя этого устройства</h3>
        <form class="toolbar" style="margin-bottom:0" id="renameForm">
          <input class="input grow" id="devNameInput" value="${esc(store.deviceName)}" maxlength="48">
          <button class="btn ghost sm" type="submit">Сохранить</button>
        </form>
      </div>
      <div class="panel" style="margin-top:14px">
        <h3>Сервер (ПК / VPS)</h3>
        <div class="muted small-text" style="margin-bottom:8px">${store.standalone ? 'Сейчас включён автономный режим (Audius, Hearthis.at, Archive.org без ПК). Вставьте адрес ПК или ссылку с кодом подключения для SoundCloud и YouTube.' : (store.serverUrl ? `Подключено к ${esc(store.serverUrl)}` : 'Подключено к текущему серверу.')}</div>
        <form class="toolbar" style="margin-bottom:0;flex-wrap:wrap" id="serverConnectForm">
          <input class="input grow" id="serverUrlInput" value="${esc(store.serverUrl)}" placeholder="http://192.168.1.10:4321 или ссылка ?pair=КОД">
          <button class="btn sm" type="submit">Подключиться</button>
          ${store.serverUrl ? '<button class="btn ghost sm" type="button" id="btnUseStandalone">Автономно</button>' : ''}
        </form>
      </div>
      <div class="section-label">Подключённые сейчас</div>
      ${devRows || '<div class="empty">Нет активных устройств</div>'}
      ${store.standalone ? '' : `
      <div class="panel" style="margin-top:14px">
        <h3>Подключить iPhone / Android</h3>
        <div class="muted small-text">Откройте ссылку на телефоне в той же Wi-Fi сети.</div>
        <div style="margin-top:10px"><button class="btn ghost sm" id="btnGenPair">Создать код подключения</button></div>
        <div id="pairArea"></div>
      </div>`}
    `;
    el.querySelector('#serverConnectForm').onsubmit = async (e) => {
      e.preventDefault();
      const raw = el.querySelector('#serverUrlInput').value.trim();
      if (!raw) return;
      try {
        await connectToServer(raw);
      } catch (err) {
        toast('Не удалось подключиться: ' + err.message);
      }
    };
    const standaloneBtn = el.querySelector('#btnUseStandalone');
    if (standaloneBtn) {
      standaloneBtn.onclick = () => {
        localStorage.removeItem('tact_server_url');
        store.serverUrl = '';
        location.reload();
      };
    }
    el.querySelector('#renameForm').onsubmit = (e) => {
      e.preventDefault();
      const val = el.querySelector('#devNameInput').value.trim();
      if (!val) return;
      store.deviceName = val;
      localStorage.setItem('tact_device_name', val);
      sendWs({ type: 'rename', name: val });
      toast('Имя обновлено');
    };
    el.querySelectorAll('[data-control]').forEach((b) => { b.onclick = () => sendWs({ type: 'activate', targetDeviceId: b.dataset.control }); });
    el.querySelectorAll('[data-transfer]').forEach((b) => {
      b.onclick = () => { sendWs({ type: 'transfer', targetDeviceId: b.dataset.transfer, state: localStateSnapshot() }); toast('Воспроизведение перенесено'); };
    });
    const renderPair = () => {
      const area = el.querySelector('#pairArea');
      if (!area) return;
      if (!store.pairInfo) { area.innerHTML = ''; return; }
      const urls = (store.pairInfo.lanUrls || []).map((u) => `<div class="small-text" style="word-break:break-all;margin-top:4px">${esc(u)}</div>`).join('');
      area.innerHTML = `<div class="pair-box"><span class="pair-code">${esc(store.pairInfo.code)}</span><span class="muted small-text">действует 3 мин</span></div>${urls}`;
    };
    renderPair();
    const genPairBtn = el.querySelector('#btnGenPair');
    if (genPairBtn) {
      genPairBtn.onclick = async () => {
        try { store.pairInfo = await api('/api/auth/pair', { method: 'POST' }); renderPair(); }
        catch (err) { toast(err.message); }
      };
    }
  } else if (store.view === 'settings') {
    const canSink = 'setSinkId' in audio;
    const tools = store.status?.tools || {};
    const presetButtons = Object.entries(EQ_PRESETS).map(([key, p]) =>
      `<button class="chip-btn ${store.eqEnabled && store.eqPreset === key ? 'active' : ''}" data-eq="${key}">${esc(p.name)}</button>`
    ).join('');
    const eqSliders = EQ_LABELS.map((label, idx) => {
      const val = store.eqBands[idx] || 0;
      const sign = val > 0 ? `+${val}` : `${val}`;
      return `
        <div class="eq-band">
          <div class="eq-db" id="eqDb${idx}">${sign} дБ</div>
          <div class="eq-slider-wrap">
            <input type="range" class="eq-slider" min="-9" max="9" step="0.5" value="${val}" data-band="${idx}" aria-label="${label}">
          </div>
          <div class="eq-freq">${label}</div>
        </div>
      `;
    }).join('');

    el.innerHTML = `
      <div class="page-head"><h1 class="page-title">Настройки</h1></div>
      <div class="panel">
        <h3>Звук и динамики</h3>
        <div class="field">
          <label>Устройство вывода</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <select class="select" id="sinkSelect" style="flex:1;min-width:200px" ${canSink ? '' : 'disabled'}>
              <option value="">По умолчанию системы</option>
            </select>
            ${canSink ? '<button class="btn ghost sm" id="btnPickSpeaker" type="button">Выбрать / показать все</button>' : ''}
          </div>
        </div>
        <div class="muted small-text" id="sinkStatus" style="margin-top:8px"></div>
        <div id="nativeAudioList" style="margin-top:8px"></div>
        <div class="field" style="margin-top:12px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <label>Плавный переход между треками (Crossfade)</label>
            <span class="small-text muted" id="fadeLabel">${store.crossfadeSec ? store.crossfadeSec + ' с' : 'выкл'}</span>
          </div>
          <input type="range" class="slider" id="fadeRange" min="0" max="12" step="1" value="${store.crossfadeSec}" style="--pct:${(store.crossfadeSec / 12) * 100}%">
        </div>
      </div>
      <div class="panel">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px">
          <h3 style="margin:0">Эквалайзер</h3>
          <label class="checkbox-row"><input type="checkbox" id="eqToggle" ${store.eqEnabled ? 'checked' : ''}> Включён</label>
        </div>
        <div class="pill-list">${presetButtons}</div>
        <div class="eq-grid">${eqSliders}</div>
        <div class="muted small-text" style="margin-top:8px">Авто-преамп и лимитер предотвращают перегруз баса.</div>
      </div>
      <div class="panel">
        <h3>Оформление и данные</h3>
        <div class="pill-list" style="margin-bottom:12px">
          <button class="chip-btn ${store.theme === 'dark' ? 'active' : ''}" id="thDark">Тёмная</button>
          <button class="chip-btn ${store.theme === 'light' ? 'active' : ''}" id="thLight">Светлая</button>
        </div>
        <div class="field" style="margin-bottom:12px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <label>Масштаб интерфейса (по умолчанию 110%)</label>
            <span class="small-text muted" id="scaleLabel">${store.uiScale}%</span>
          </div>
          <input type="range" class="slider" id="scaleRange" min="80" max="135" step="5" value="${store.uiScale}" style="--pct:${((store.uiScale - 80) / 55) * 100}%">
          <div class="pill-list" style="margin-top:4px">
            ${[85, 90, 100, 110, 125].map((p) => `<button class="chip-btn ${store.uiScale === p ? 'active' : ''}" data-scale="${p}">${p}%</button>`).join('')}
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn danger sm" id="btnSettingsClearHistory">Очистить историю</button>
          <button class="btn ghost sm" id="btnSettingsClearCache">Очистить кэш (${store.cacheInfo ? `${store.cacheInfo.mb} МБ · ${store.cacheInfo.files} ф.` : '0 МБ'})</button>
        </div>
      </div>
      <div class="panel">
        <h3>Источники и тексты (опционально)</h3>
        <div class="field">
          <label>Путь к cookies.txt для yt-dlp (если YouTube просит вход)</label>
          <input class="input" id="cfgCookies" value="${esc(store.appSettings?.ytdlp_cookies_path || '')}" placeholder="C:\\path\\to\\cookies.txt">
        </div>
        <div class="field" style="margin-top:8px">
          <label>Genius API token (необязательно, если Genius требует ключ)</label>
          <input class="input" id="cfgGenius" type="password" placeholder="${store.appSettings?.has_genius_token ? 'Сохранён (оставьте пустым, чтобы не менять)' : 'Вставьте токен Genius'}">
        </div>
        <div style="margin-top:10px">
          <button class="btn ghost sm" id="btnSaveCfg">Сохранить параметры</button>
        </div>
      </div>
      <div class="panel">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px">
          <h3 style="margin:0">Discord Rich Presence (все устройства)</h3>
          <span class="small-text ${store.appSettings?.discord_status?.connected ? 'status-ok' : 'muted'}" id="discordStatusLabel">${
            store.appSettings?.discord_status?.state === 'connected' ? 'подключено'
              : store.appSettings?.discord_status?.state === 'waiting_discord' ? 'ожидание Discord'
              : store.appSettings?.discord_status?.state === 'needs_client_id' ? 'нужен Client ID'
              : 'выключено'
          }</span>
        </div>
        <label class="checkbox-row" style="margin-bottom:10px">
          <input type="checkbox" id="cfgDiscordEnabled" ${store.appSettings?.discord_enabled ? 'checked' : ''}>
          Показывать «Слушает» в Discord с ПК, iPhone и Android
        </label>
        <div class="field">
          <label>Discord Application ID (Client ID)</label>
          <input class="input" id="cfgDiscordId" value="${esc(store.appSettings?.discord_client_id || '')}" placeholder="1583956530020098181">
        </div>
        <div class="muted small-text" style="margin-top:6px">Создайте приложение в Discord Developer Portal (Applications -> New) и вставьте Application ID.</div>
        <div style="margin-top:10px">
          <button class="btn ghost sm" id="btnSaveDiscord">Сохранить Discord</button>
        </div>
      </div>
      <div class="panel">
        <h3>Система и автоустановка (PowerShell)</h3>
        <div class="kv"><span>Память сервера (RSS)</span><span>${store.status ? store.status.rssMB + ' МБ' : '—'}</span></div>
        <div class="kv"><span>Треков в базе</span><span>${store.status ? store.status.trackCount : '—'}</span></div>
        <div class="kv"><span>yt-dlp (SoundCloud / YouTube / субтитры)</span><span class="${tools.ytdlp ? 'status-ok' : 'status-off'}">${tools.ytdlp ? 'готов' : 'не установлен'}</span></div>
        <div class="kv"><span>ffmpeg</span><span class="${tools.ffmpeg ? 'status-ok' : 'status-off'}">${tools.ffmpeg ? 'готов' : 'не установлен'}</span></div>
        <div class="kv"><span>whisper (генерация текста)</span><span class="${tools.whisper ? 'status-ok' : 'status-off'}">${tools.whisper ? 'готов' : 'не установлен'}</span></div>
        <div class="toolbar" style="margin-top:10px;margin-bottom:0">
          <button class="btn ghost sm" id="btnInstMedia">Установить yt-dlp + FFmpeg</button>
          <button class="btn ghost sm" id="btnInstWhisper">Установить Whisper (текст)</button>
        </div>
        <div class="muted small-text" style="margin-top:10px">Горячие клавиши: Space — пауза, Ctrl+←/→ — треки, M — звук, L — текст/полный плеер, Esc — свернуть.</div>
      </div>
    `;
    el.querySelector('#thDark').onclick = () => { applyTheme('dark'); renderView(); };
    el.querySelector('#thLight').onclick = () => { applyTheme('light'); renderView(); };
    el.querySelector('#fadeRange').oninput = (e) => {
      const s = Number(e.target.value);
      store.crossfadeSec = s;
      localStorage.setItem('tact_crossfade_sec', String(s));
      el.querySelector('#fadeLabel').textContent = s ? `${s} с` : 'выкл';
      setSliderFill(e.target, (s / 12) * 100);
    };
    el.querySelector('#scaleRange').oninput = (e) => {
      const p = Number(e.target.value);
      el.querySelector('#scaleLabel').textContent = `${p}%`;
      setSliderFill(e.target, ((p - 80) / 55) * 100);
      applyUiScale(p);
    };
    el.querySelectorAll('[data-scale]').forEach((b) => {
      b.onclick = () => { applyUiScale(Number(b.dataset.scale)); renderView(); };
    });
    el.querySelector('#btnSettingsClearHistory').onclick = clearHistory;
    el.querySelector('#btnSettingsClearCache').onclick = async () => {
      try {
        const res = await api('/api/cache', { method: 'DELETE' });
        store.cacheInfo = res;
        resolvedUrlCache.clear();
        toast(`Кэш очищен (${res.removed || 0} файлов)`);
        renderView();
      } catch (err) { toast(err.message); }
    };
    el.querySelector('#btnInstMedia').onclick = () => installDepsPowerShell({ ytdlp: true, ffmpeg: true, whisper: false });
    el.querySelector('#btnInstWhisper').onclick = () => installDepsPowerShell({ ytdlp: false, ffmpeg: false, whisper: true });
    el.querySelector('#btnSaveCfg').onclick = async () => {
      const payload = { ytdlp_cookies_path: el.querySelector('#cfgCookies').value.trim() };
      const g = el.querySelector('#cfgGenius').value.trim();
      if (g) payload.genius_token = g;
      try {
        await api('/api/settings', { method: 'POST', json: payload });
        toast('Параметры сохранены');
      } catch (err) { toast(err.message); }
    };
    el.querySelector('#btnSaveDiscord').onclick = async () => {
      try {
        const res = await api('/api/settings', {
          method: 'POST',
          json: {
            discord_enabled: el.querySelector('#cfgDiscordEnabled').checked,
            discord_client_id: el.querySelector('#cfgDiscordId').value.trim()
          }
        });
        store.appSettings = res;
        toast('Discord обновлён');
        renderView();
      } catch (err) { toast(err.message); }
    };
    el.querySelector('#eqToggle').onchange = (e) => {
      store.eqEnabled = e.target.checked;
      if (store.eqEnabled) applyEqToCurrentLocal();
      syncEqFilters();
      renderView();
    };
    el.querySelectorAll('[data-eq]').forEach((btn) => {
      btn.onclick = () => {
        const key = btn.dataset.eq;
        store.eqPreset = key;
        store.eqBands = [...EQ_PRESETS[key].gains];
        store.eqEnabled = true;
        applyEqToCurrentLocal();
        syncEqFilters();
        renderView();
      };
    });
    el.querySelectorAll('[data-band]').forEach((slider) => {
      slider.oninput = (e) => {
        const idx = Number(e.target.dataset.band);
        const val = Number(e.target.value);
        store.eqBands[idx] = val;
        store.eqPreset = 'custom';
        if (!store.eqEnabled) { store.eqEnabled = true; el.querySelector('#eqToggle').checked = true; }
        el.querySelector(`#eqDb${idx}`).textContent = `${val > 0 ? '+' : ''}${val} дБ`;
        syncEqFilters();
      };
    });
    const sel = el.querySelector('#sinkSelect');
    const sinkStatus = el.querySelector('#sinkStatus');
    const populateSinks = async () => {
      if (!canSink || !navigator.mediaDevices?.enumerateDevices) {
        sinkStatus.textContent = 'На этом браузере/iOS вывод переключается через AirPlay или системный центр управления.';
        return;
      }
      const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const outs = list.filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
      const curLabel = store.sinkLabel;
      sel.innerHTML = '<option value="">По умолчанию системы</option>';
      outs.forEach((d, i) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Динамики ${i + 1}`;
        if (d.deviceId === store.sinkId || (curLabel && d.label === curLabel)) opt.selected = true;
        sel.appendChild(opt);
      });
      if (store.sinkId && !outs.some((d) => d.deviceId === store.sinkId) && store.sinkLabel) {
        const opt = document.createElement('option');
        opt.value = store.sinkId;
        opt.textContent = store.sinkLabel;
        opt.selected = true;
        sel.appendChild(opt);
      }
      const hasLabels = outs.some((d) => d.label);
      if (!outs.length || !hasLabels) {
        sinkStatus.textContent = 'Браузер скрыл названия динамиков — нажмите «Выбрать / показать все», чтобы открыть все устройства.';
      } else {
        sinkStatus.textContent = store.sinkLabel ? `Выбрано: ${store.sinkLabel}` : `Найдено устройств: ${outs.length}`;
      }
    };
    populateSinks();
    sel.onchange = () => {
      const opt = sel.options[sel.selectedIndex];
      applySink(sel.value, sel.value ? opt.textContent : '').then((ok) => {
        if (ok) {
          sinkStatus.textContent = sel.value ? `Выбрано: ${opt.textContent}` : 'Выбрано: по умолчанию системы';
          toast('Вывод звука обновлён');
        }
      });
    };
    const pickBtn = el.querySelector('#btnPickSpeaker');
    if (pickBtn) {
      pickBtn.onclick = async () => {
        try {
          if (navigator.mediaDevices?.selectAudioOutput) {
            const dev = await navigator.mediaDevices.selectAudioOutput();
            if (dev?.deviceId) {
              await applySink(dev.deviceId, dev.label || 'Выбранные динамики');
              await populateSinks();
              toast(`Динамики: ${dev.label || 'выбрано'}`);
              return;
            }
          }
          if (navigator.mediaDevices?.getUserMedia) {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            stream.getTracks().forEach((tr) => tr.stop());
            await populateSinks();
            toast('Список динамиков открыт');
          }
        } catch (err) {
          if (err?.name !== 'NotAllowedError' && err?.name !== 'AbortError') {
            toast('Не удалось открыть список динамиков: ' + err.message);
          }
        }
      };
    }
    if (store.nativeAudio?.native && store.nativeAudio.devices?.length) {
      el.querySelector('#nativeAudioList').innerHTML =
        '<div class="muted small-text" style="margin-bottom:4px">Системные устройства Windows:</div>' +
        store.nativeAudio.devices.map((d) => `<div class="small-text muted">· ${esc(d.name)}${d.isDefault ? ' (по умолчанию)' : ''}</div>`).join('');
    }
  }
}

async function installDepsPowerShell(opts) {
  try {
    const res = await api('/api/system/install-deps', { method: 'POST', json: opts });
    toast(res.message || 'Открыт PowerShell');
  } catch (err) { toast(err.message); }
}

function renderSearchResults() {
  const out = $('searchOut');
  if (!out) return;
  if (!store.searchQuery) {
    const hits = store.charts?.chartHits || [];
    const playable = store.charts?.playable || [];
    let html = '';
    if (hits.length) {
      html += '<div class="section-label">Хиты сейчас</div><div class="chart-grid">' +
        hits.slice(0, 10).map((h, i) => `
          <button class="chart-card" data-hit="${i}">
            <div class="cover">${coverImgHtml(h.cover_url, h.title)}</div>
            <div class="chart-card-title">${esc(h.title)}</div>
            <div class="chart-card-artist">${esc(h.artist)}</div>
          </button>
        `).join('') + '</div>';
    }
    if (playable.length) {
      html += '<div class="section-label">В тренде</div><div id="srTrending"></div>';
    }
    out.innerHTML = html || '<div class="empty">Введите запрос в поиске сверху</div>';
    out.querySelectorAll('[data-hit]').forEach((card) => {
      card.onclick = () => {
        const h = hits[Number(card.dataset.hit)];
        runSearch(`${h.artist} ${h.title}`.trim(), true, true);
      };
    });
    const trEl = out.querySelector('#srTrending');
    if (trEl) renderTrackList(trEl, playable, { empty: '' });
    return;
  }

  const r = store.searchResults;
  const users = r.users || [];
  const suggestions = r.suggestions || [];
  const errEntries = Object.entries(r.errors || {});
  const errHtml = errEntries.length
    ? `<div class="muted small-text" style="margin-top:6px">${errEntries.map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(' · ')}</div>`
    : '';
  const suggHtml = suggestions.length
    ? '<div class="section-label">Популярные треки по запросу (нажмите для поиска)</div><div class="chart-grid">' +
      suggestions.map((s, i) => `
        <button class="chart-card" data-sugg="${i}">
          <div class="cover">${coverImgHtml(s.cover_url, s.title)}</div>
          <div class="chart-card-title">${esc(s.title)}</div>
          <div class="chart-card-artist">${esc(s.artist)}</div>
        </button>
      `).join('') + '</div>'
    : '';
  const canLoadMore = (store.searchHasMoreFast || store.searchHasMoreSlow) && !store.searchMoreExhausted;
  const moreHtml = canLoadMore
    ? `<div style="display:flex;justify-content:center;margin:14px 0 6px"><button class="btn ghost sm" id="btnSearchMore" ${store.searchLoadingMore ? 'disabled' : ''}>${store.searchLoadingMore ? 'Загрузка...' : 'Загрузить ещё'}</button></div>`
    : (store.searchMoreExhausted && (r.external || []).length
      ? '<div class="muted small-text" style="text-align:center;margin:12px 0 6px">Показаны все найденные треки</div>'
      : '');
  out.innerHTML = `
    ${users.length ? '<div class="section-label">Аккаунты</div><div id="srUsers"></div>' : ''}
    ${(r.community || []).length ? `<div class="section-label">В общей библиотеке (${r.community.length})</div><div id="srCommunity"></div>` : ''}
    <div class="section-label">На площадках (${(r.external || []).length})${store.searchSlowPending ? ' · догрузка SoundCloud/YouTube...' : ''}</div>
    ${errHtml}
    <div id="srExternal"></div>
    ${moreHtml}
    ${suggHtml}
  `;
  if (users.length) renderUserRows(out.querySelector('#srUsers'), users, () => runSearch(store.searchQuery, true));
  if ((r.community || []).length) renderTrackList(out.querySelector('#srCommunity'), r.community, { empty: '' });
  renderTrackList(out.querySelector('#srExternal'), r.external || [], {
    empty: store.searchSlowPending ? 'Поиск на площадках...' : 'Ничего не найдено'
  });
  const moreBtn = out.querySelector('#btnSearchMore');
  if (moreBtn) moreBtn.onclick = loadMoreSearch;
  out.querySelectorAll('[data-sugg]').forEach((card) => {
    card.onclick = () => {
      const s = suggestions[Number(card.dataset.sugg)];
      runSearch(`${s.artist} ${s.title}`.trim(), true, true);
    };
  });
}

function toggleAccountMenu() {
  const menu = $('accountMenu');
  if (!menu.classList.contains('hidden')) {
    menu.classList.add('hidden');
    return;
  }
  menu.innerHTML = `
    <div class="account-menu-head">
      <div class="account-menu-name">${esc(store.user?.display_name || '')}</div>
      <div class="account-menu-user">@${esc(store.user?.username || '')}</div>
    </div>
    <button id="amProfile">Профиль и аватар</button>
    <button id="amFriends">Друзья и Jam</button>
    <button id="amDevices">Устройства</button>
    <button id="amSettings">Настройки</button>
    <button id="amAuth">Войти / Сменить аккаунт</button>
  `;
  menu.classList.remove('hidden');
  menu.querySelector('#amProfile').onclick = () => { menu.classList.add('hidden'); openProfileModal(); };
  menu.querySelector('#amFriends').onclick = () => setView('friends');
  menu.querySelector('#amDevices').onclick = () => setView('devices');
  menu.querySelector('#amSettings').onclick = () => setView('settings');
  menu.querySelector('#amAuth').onclick = () => { menu.classList.add('hidden'); openAuthModal(); };
}

function openProfileModal() {
  if (store.standalone) {
    openModal(`
      <h3>Локальный профиль</h3>
      <div class="muted small-text" style="margin-bottom:10px">В автономном режиме лайки и история хранятся на этом устройстве. Для общего аккаунта подключите ПК-сервер.</div>
      <div class="field"><label>Имя</label><input class="input" id="pName" value="${esc(store.user?.display_name || '')}" maxlength="40"></div>
      <div class="modal-foot">
        <button class="btn ghost" id="pConnectSrv">Подключить сервер</button>
        <button class="btn" id="pSave">Сохранить</button>
      </div>
    `, (box) => {
      box.querySelector('#pConnectSrv').onclick = openAuthModal;
      box.querySelector('#pSave').onclick = () => {
        const name = box.querySelector('#pName').value.trim() || 'Автономно';
        localStorage.setItem('tact_local_name', name);
        store.user = { ...store.user, display_name: name };
        updateAccountButton();
        closeModal();
        toast('Имя сохранено');
      };
    });
    return;
  }
  openModal(`
    <h3>Профиль</h3>
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:14px">
      ${avatarHtml(store.user)}
      <button class="btn ghost sm" id="pUploadAvatar">Загрузить аватар</button>
    </div>
    <div class="field"><label>Отображаемое имя</label><input class="input" id="pName" value="${esc(store.user?.display_name || '')}" maxlength="40"></div>
    <div class="field" style="margin-top:8px"><label>О себе</label><input class="input" id="pBio" value="${esc(store.user?.bio || '')}" maxlength="160"></div>
    <div class="modal-foot">
      <button class="btn ghost" id="pCancel">Отмена</button>
      <button class="btn" id="pSave">Сохранить</button>
    </div>
  `, (box) => {
    box.querySelector('#pUploadAvatar').onclick = () => $('avatarFileInput').click();
    box.querySelector('#pCancel').onclick = closeModal;
    box.querySelector('#pSave').onclick = async () => {
      try {
        const res = await api('/api/me/profile', {
          method: 'PATCH',
          json: { displayName: box.querySelector('#pName').value.trim(), bio: box.querySelector('#pBio').value.trim() }
        });
        store.user = res.user;
        updateAccountButton();
        closeModal();
        toast('Профиль обновлён');
      } catch (err) { toast(err.message); }
    };
  });
}

function openAuthModal() {
  if (store.standalone) {
    openModal(`
      <h3>Аккаунт и вход</h3>
      <div class="muted small-text" style="margin-bottom:12px">Сейчас включён автономный режим — для входа, регистрации, друзей и синхронизации с ПК подключите сервер (например, ваш ПК в одной Wi-Fi сети или ссылку с кодом <code>?pair=КОД</code>).</div>
      <div class="field">
        <label>Адрес сервера или ссылка ?pair=КОД</label>
        <input class="input" id="mSrvUrl" value="${esc(store.serverUrl)}" placeholder="http://192.168.1.10:4321">
      </div>
      <div class="modal-foot">
        <button class="btn ghost" id="mSrvCancel">Отмена</button>
        <button class="btn" id="mSrvGo">Подключиться</button>
      </div>
    `, (box) => {
      box.querySelector('#mSrvCancel').onclick = closeModal;
      box.querySelector('#mSrvGo').onclick = async () => {
        const raw = box.querySelector('#mSrvUrl').value.trim();
        if (!raw) return toast('Введите адрес сервера');
        try {
          await connectToServer(raw);
        } catch (err) {
          toast('Не удалось подключиться: ' + err.message);
        }
      };
    });
    return;
  }
  openModal(`
    <h3>Аккаунт</h3>
    <div class="field"><label>Логин</label><input class="input" id="aUser" autocomplete="username"></div>
    <div class="field" style="margin-top:8px"><label>Имя (для регистрации)</label><input class="input" id="aName"></div>
    <div class="field" style="margin-top:8px"><label>Пароль</label><input class="input" type="password" id="aPass" autocomplete="current-password"></div>
    <div class="modal-foot">
      <button class="btn ghost" id="aReg">Регистрация</button>
      <button class="btn" id="aLogin">Войти</button>
    </div>
  `, (box) => {
    const finish = async (res) => {
      store.token = res.token;
      store.user = res.user;
      localStorage.setItem('tact_token', res.token);
      closeModal();
      connectWs();
      await Promise.all([loadTracks(), loadPlaylists(), loadLikes(), loadFriends()]);
      setView('home');
      toast('Вход выполнен: ' + res.user.display_name);
    };
    box.querySelector('#aLogin').onclick = async () => {
      try {
        finish(await api('/api/auth/login', {
          method: 'POST',
          json: { username: box.querySelector('#aUser').value.trim(), password: box.querySelector('#aPass').value }
        }));
      } catch (err) { toast(err.message); }
    };
    box.querySelector('#aReg').onclick = async () => {
      try {
        finish(await api('/api/auth/register', {
          method: 'POST',
          json: {
            username: box.querySelector('#aUser').value.trim(),
            displayName: box.querySelector('#aName').value.trim(),
            password: box.querySelector('#aPass').value
          }
        }));
      } catch (err) { toast(err.message); }
    };
  });
}

async function generateLyricsAction() {
  if (!store.currentTrack) return toast('Сначала выберите трек');
  try {
    const saved = await ensureTrackSaved(store.currentTrack);
    $('lyricsPreviewBody').innerHTML = '<span class="muted small-text">Генерация текста...</span>';
    if (store.expandedOpen) $('expLyricsBody').innerHTML = '<div class="empty">Генерация текста...</div>';
    const res = await api(`/api/tracks/${saved.id}/lyrics/generate`, { method: 'POST' });
    if (res.ok && res.lyrics) {
      store.lyrics = res.lyrics;
      store.lyricsParsed = res.lyrics.synced ? parseLrc(res.lyrics.content) : [];
      renderLyrics();
      toast(`Текст готов (${res.engine || 'subtitles'})`);
    } else {
      renderLyrics();
      toast(res.message || 'Не удалось сгенерировать текст');
    }
  } catch (err) {
    renderLyrics();
    toast(err.message);
  }
}

// File inputs (lyrics, playlist cover, avatar)
$('lyricsFileInput').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !store.currentTrack) return;
  try {
    const saved = await ensureTrackSaved(store.currentTrack);
    const res = await api(`/api/tracks/${saved.id}/lyrics`, { method: 'POST', json: { content: await file.text() } });
    store.lyrics = res.lyrics;
    store.lyricsParsed = res.lyrics?.synced ? parseLrc(res.lyrics.content) : [];
    renderLyrics();
    toast('Субтитры импортированы');
  } catch (err) { toast(err.message); }
};

$('playlistCoverInput').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  const plId = uploadPlaylistCoverId;
  uploadPlaylistCoverId = null;
  if (!file || !plId) return;
  try {
    const res = await fetch(apiUrl(`/api/playlists/${plId}/cover`), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + store.token, 'Content-Type': file.type || 'image/jpeg' },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Ошибка загрузки обложки');
    await loadPlaylists();
    if (store.view === 'playlist' && store.playlistId === plId) openPlaylist(plId);
    toast('Обложка плейлиста обновлена');
  } catch (err) { toast(err.message); }
};

$('avatarFileInput').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const res = await fetch(apiUrl('/api/me/avatar'), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + store.token, 'Content-Type': file.type || 'image/jpeg' },
      body: file
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Ошибка загрузки аватара');
    store.user = data.user;
    updateAccountButton();
    if (!$('modalBackdrop').classList.contains('hidden')) openProfileModal();
    toast('Аватар обновлён');
  } catch (err) { toast(err.message); }
};

// Wire topbar & static controls
$('btnBrandHome').onclick = () => setView('home');
$('btnTopHome').onclick = () => setView('home');
$('btnTopUpload').onclick = () => setView('upload');
$('btnTopDevices').onclick = () => setView('devices');
$('btnTopFriends').onclick = () => setView('friends');
$('btnAccountMenu').onclick = (e) => { e.stopPropagation(); toggleAccountMenu(); };
document.addEventListener('click', (e) => {
  if (!e.target.closest('.account-wrap')) $('accountMenu').classList.add('hidden');
});

$('topSearchInput').oninput = (e) => runSearch(e.target.value, false);
$('topSearchForm').onsubmit = (e) => { e.preventDefault(); runSearch($('topSearchInput').value, true); };
$('btnTopClear').onclick = () => { $('topSearchInput').focus(); runSearch('', true, true); };

document.querySelectorAll('.tab-btn[data-view], .chip-btn[data-view]').forEach((btn) => {
  btn.onclick = () => setView(btn.dataset.view);
});
$('chipLibPlaylists').onclick = () => setView(store.playlists.length ? 'home' : 'likes');
$('btnNewPlaylist').onclick = openNewPlaylistModal;
$('btnToggleRight').onclick = () => { store.rightOpen = !store.rightOpen; applyRightPane(); };
$('btnCloseRight').onclick = () => { store.rightOpen = false; applyRightPane(); };
$('btnDevicesQuick').onclick = () => setView('devices');
$('btnLyrics').onclick = () => toggleExpanded(true);
$('btnExpandLyrics').onclick = () => toggleExpanded(true);
$('btnExpandIcon').onclick = () => toggleExpanded(true);
$('btnPlay').onclick = togglePlay;
$('btnPrev').onclick = () => stepTrack(-1);
$('btnNext').onclick = () => stepTrack(1);
$('btnMute').onclick = toggleMute;
$('btnLikeCurrent').onclick = () => { if (store.currentTrack) toggleLike(store.currentTrack); };
$('btnRightLike').onclick = () => { if (store.currentTrack) toggleLike(store.currentTrack); };
$('btnShuffle').onclick = () => {
  if (isControllingRemote()) return sendRemote('shuffle');
  store.shuffle = !store.shuffle; updatePlayerUI(); pushLocalState(true);
};
$('btnRepeat').onclick = () => {
  if (isControllingRemote()) return sendRemote('repeat');
  store.repeat = store.repeat === 'off' ? 'all' : store.repeat === 'all' ? 'one' : 'off';
  updatePlayerUI(); pushLocalState(true);
};
$('btnTakeHere').onclick = () => sendWs({ type: 'transfer', targetDeviceId: store.deviceId, state: store.remoteState });
$('btnLeaveJam').onclick = () => sendWs({ type: 'jam_leave' });
$('btnCopyJam').onclick = () => {
  if (store.jam?.code) navigator.clipboard?.writeText(store.jam.code).then(() => toast('Код скопирован: ' + store.jam.code)).catch(() => toast(store.jam.code));
};

// Sliders with live fill & wheel volume control
const bindSeek = (el) => {
  el.oninput = () => { store.seeking = true; setSliderFill(el, Number(el.value) / 10); };
  el.onchange = () => {
    store.seeking = false;
    const dur = isControllingRemote() ? store.duration : (audio.duration || store.currentTrack?.duration || 0);
    if (dur > 0) seekTo((Number(el.value) / 1000) * dur);
  };
};
bindSeek($('seekBar'));
bindSeek($('expSeek'));

const bindVol = (el) => {
  el.oninput = (e) => {
    const pct = Number(e.target.value);
    setSliderFill(el, pct);
    setVolume(pct / 100);
  };
  el.onchange = () => pushLocalState(true);
};
bindVol($('volBar'));
bindVol($('expVol'));

const bindWheelVol = (wrap) => {
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.05 : -0.05;
    setVolume(store.volume + step);
  }, { passive: false });
};
bindWheelVol($('volWrap'));
bindWheelVol($('expVolWrap'));

// Fullscreen Spotify-style player triggers
$('playerCover').onclick = (e) => { e.stopPropagation(); toggleExpanded(); };
$('rightCover').onclick = () => toggleExpanded(true);
$('playerTrackTap').onclick = (e) => { if (!e.target.closest('.player-like')) toggleExpanded(true); };
$('btnCloseExpanded').onclick = () => toggleExpanded(false);
$('btnExpPlay').onclick = togglePlay;
$('btnExpPrev').onclick = () => stepTrack(-1);
$('btnExpNext').onclick = () => stepTrack(1);
$('btnExpLike').onclick = () => { if (store.currentTrack) toggleLike(store.currentTrack); };
$('btnExpShuffle').onclick = () => $('btnShuffle').click();
$('btnExpRepeat').onclick = () => $('btnRepeat').click();
$('btnExpMute').onclick = toggleMute;
$('btnExpDevices').onclick = () => { toggleExpanded(false); setView('devices'); };
$('btnExpAddPl').onclick = () => { if (store.currentTrack) openAddToPlaylistModal(store.currentTrack); };
$('btnExpEq').onclick = () => { toggleExpanded(false); setView('settings'); };

// Lyrics actions
$('btnGenLyrics').onclick = generateLyricsAction;
$('btnExpGenLyrics').onclick = generateLyricsAction;
$('btnImportLyrics').onclick = () => $('lyricsFileInput').click();
$('btnExpImportLyrics').onclick = () => $('lyricsFileInput').click();
$('btnEditLyrics').onclick = () => {
  toggleExpanded(true);
  $('expLyricsTextarea').value = store.lyrics?.content || '';
  $('expLyricsBody').classList.add('hidden');
  $('expLyricsEditor').classList.remove('hidden');
};
$('btnExpEditLyrics').onclick = () => {
  if (!store.currentTrack) return;
  $('expLyricsTextarea').value = store.lyrics?.content || '';
  $('expLyricsBody').classList.add('hidden');
  $('expLyricsEditor').classList.remove('hidden');
};
$('btnExpCancelLyrics').onclick = () => {
  $('expLyricsEditor').classList.add('hidden');
  $('expLyricsBody').classList.remove('hidden');
};
$('btnExpSaveLyrics').onclick = async () => {
  if (!store.currentTrack) return;
  try {
    const saved = await ensureTrackSaved(store.currentTrack);
    const res = await api(`/api/tracks/${saved.id}/lyrics`, { method: 'POST', json: { content: $('expLyricsTextarea').value } });
    store.lyrics = res.lyrics;
    store.lyricsParsed = res.lyrics?.synced ? parseLrc(res.lyrics.content) : [];
    $('expLyricsEditor').classList.add('hidden');
    $('expLyricsBody').classList.remove('hidden');
    renderLyrics();
    toast('Текст сохранён');
  } catch (err) { toast(err.message); }
};

// Custom app right-click context menu (tracks, playlists, player, app background)
function hideCtxMenu() {
  const m = $('ctxMenu');
  if (m) { m.classList.add('hidden'); m.innerHTML = ''; }
}

function showCtxMenu(x, y, entries) {
  const menu = $('ctxMenu');
  if (!menu || !entries.length) return;
  menu.innerHTML = entries.map((item, i) => {
    if (item.sep) return '<div class="ctx-sep"></div>';
    return `<button class="ctx-item ${item.danger ? 'danger' : ''}" data-ci="${i}" role="menuitem">${esc(item.label)}</button>`;
  }).join('');
  menu.classList.remove('hidden');
  menu.style.left = '0px';
  menu.style.top = '0px';
  const rect = menu.getBoundingClientRect();
  const maxX = Math.max(8, window.innerWidth - rect.width - 8);
  const maxY = Math.max(8, window.innerHeight - rect.height - 8);
  menu.style.left = `${Math.min(Math.max(8, x), maxX)}px`;
  menu.style.top = `${Math.min(Math.max(8, y), maxY)}px`;
  menu.querySelectorAll('[data-ci]').forEach((btn) => {
    btn.onclick = () => {
      const entry = entries[Number(btn.dataset.ci)];
      hideCtxMenu();
      if (entry?.action) entry.action();
    };
  });
}

function buildTrackMenu(track, items, idx, opts = {}) {
  const entries = [
    { label: 'Воспроизвести', action: () => playTrack(track, items || [track], Number.isInteger(idx) ? idx : 0) },
    {
      label: 'Добавить следующим',
      action: () => {
        if (!store.queue.length) store.queue = [track];
        else store.queue.splice(Math.min(store.queue.length, store.queueIndex + 1), 0, track);
        toast('Добавлено следующим в очередь');
      }
    },
    {
      label: 'Добавить в очередь',
      action: () => { store.queue.push(track); toast('Добавлено в очередь'); }
    },
    { sep: true },
    {
      label: track.liked ? 'Убрать из любимых' : 'В любимые',
      action: () => toggleLike(track)
    },
    {
      label: 'Добавить в плейлист...',
      action: () => openAddToPlaylistModal(track)
    },
    {
      label: 'Текст песни',
      action: async () => {
        if (store.currentTrack !== track) {
          store.currentTrack = track;
          updatePlayerUI();
        }
        toggleExpanded(true);
        await loadLyrics(track);
      }
    }
  ];
  if (track.source_url) {
    entries.push({
      label: 'Скопировать ссылку',
      action: () => navigator.clipboard?.writeText(track.source_url).then(() => toast('Ссылка скопирована')).catch(() => toast(track.source_url))
    });
  }
  if (opts.onRemove) {
    entries.push({ sep: true });
    entries.push({ label: 'Убрать из плейлиста', danger: true, action: () => opts.onRemove(track) });
  }
  if (opts.allowDelete && track.source === 'community' && track.uploaded_by === store.user?.id) {
    entries.push({ sep: true });
    entries.push({
      label: 'Удалить трек',
      danger: true,
      action: async () => {
        if (!confirm(`Удалить «${track.title}»?`)) return;
        try {
          await api(`/api/tracks/${track.id}`, { method: 'DELETE' });
          await loadTracks();
          renderView();
          toast('Трек удалён');
        } catch (err) { toast(err.message); }
      }
    });
  }
  return entries;
}

document.addEventListener('contextmenu', (e) => {
  // Keep native menu inside editable inputs/textareas for copy/paste
  if (e.target.closest('input, textarea, [contenteditable="true"]')) return;
  e.preventDefault();

  const row = e.target.closest('.track-row');
  if (row && rowCtxMap.has(row)) {
    const info = rowCtxMap.get(row);
    showCtxMenu(e.clientX, e.clientY, buildTrackMenu(info.track, info.items, info.idx, info));
    return;
  }
  if (e.target.closest('.player-bar, #rightCover, #rightPane .right-meta-row, #expCover') && store.currentTrack) {
    showCtxMenu(e.clientX, e.clientY, buildTrackMenu(store.currentTrack, store.queue, store.queueIndex, {}));
    return;
  }
  const plBtn = e.target.closest('[data-pl]');
  if (plBtn) {
    const plId = Number(plBtn.dataset.pl);
    const pl = store.playlists.find((p) => p.id === plId);
    if (pl) {
      const isOwner = pl.user_id === store.user?.id;
      const entries = [
        { label: 'Открыть плейлист', action: () => openPlaylist(pl.id) },
        {
          label: 'Слушать',
          action: async () => {
            const d = await api(`/api/playlists/${pl.id}`);
            if (d.tracks?.length) playTrack(d.tracks[0], d.tracks, 0);
            else toast('Плейлист пуст');
          }
        }
      ];
      if (isOwner) {
        entries.push({ sep: true });
        entries.push({ label: 'Сменить обложку', action: () => { uploadPlaylistCoverId = pl.id; $('playlistCoverInput').click(); } });
        entries.push({
          label: 'Удалить плейлист',
          danger: true,
          action: async () => {
            if (!confirm(`Удалить плейлист «${pl.name}»?`)) return;
            await api(`/api/playlists/${pl.id}`, { method: 'DELETE' });
            await loadPlaylists();
            if (store.view === 'playlist' && store.playlistId === pl.id) setView('home');
          }
        });
      }
      showCtxMenu(e.clientX, e.clientY, entries);
      return;
    }
  }

  showCtxMenu(e.clientX, e.clientY, [
    { label: 'Главная', action: () => setView('home') },
    { label: 'Поиск', action: () => setView('search') },
    { label: 'Любимые треки', action: () => setView('likes') },
    { label: 'История', action: () => setView('history') },
    { label: 'Загрузить трек', action: () => setView('upload') },
    { sep: true },
    { label: 'Друзья и Jam', action: () => setView('friends') },
    { label: 'Устройства (Connect)', action: () => setView('devices') },
    { label: 'Настройки', action: () => setView('settings') },
    { sep: true },
    { label: 'Новый плейлист', action: openNewPlaylistModal },
    { label: 'Перезагрузить', action: () => location.reload() }
  ]);
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#ctxMenu')) hideCtxMenu();
});
window.addEventListener('resize', hideCtxMenu);
window.addEventListener('scroll', hideCtxMenu, true);

document.addEventListener('keydown', (e) => {
  if (e.code === 'MediaTrackNext' || e.key === 'MediaTrackNext') { e.preventDefault(); stepTrack(1); return; }
  if (e.code === 'MediaTrackPrevious' || e.key === 'MediaTrackPrevious') { e.preventDefault(); stepTrack(-1); return; }
  if (e.code === 'MediaPlayPause' || e.key === 'MediaPlayPause') { e.preventDefault(); togglePlay(); return; }
  if (e.code === 'MediaPlay' || e.key === 'MediaPlay') {
    e.preventDefault();
    if (isControllingRemote()) { if (!store.playing) sendRemote('toggle'); }
    else if (audio.paused) togglePlay();
    return;
  }
  if (e.code === 'MediaPause' || e.key === 'MediaPause' || e.code === 'MediaStop' || e.key === 'MediaStop') {
    e.preventDefault();
    if (isControllingRemote()) { if (store.playing) sendRemote('toggle'); }
    else if (!audio.paused) audio.pause();
    return;
  }
  if (e.code === 'Escape') {
    if (!$('ctxMenu').classList.contains('hidden')) { hideCtxMenu(); return; }
    if (store.expandedOpen) { toggleExpanded(false); return; }
  }
  if (e.target.matches('input, textarea, select')) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight' && e.ctrlKey) stepTrack(1);
  else if (e.code === 'ArrowLeft' && e.ctrlKey) stepTrack(-1);
  else if (e.code === 'KeyM') toggleMute();
  else if (e.code === 'KeyL') toggleExpanded();
});

function setBootProgress(pct, text) {
  const fill = $('bootFill');
  const label = $('bootText');
  if (fill) fill.style.width = `${Math.max(5, Math.min(100, pct))}%`;
  if (label && text) label.textContent = text;
}

function hideBootSplash() {
  const el = $('bootSplash');
  if (!el) return;
  el.classList.add('fade-out');
  setTimeout(() => el.classList.add('hidden'), 260);
}

async function probeServerHealth(baseUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2200);
  try {
    const r = await fetch(`${baseUrl}/api/health`, { signal: ctrl.signal });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function init() {
  setBootProgress(15, 'Запуск...');
  const params = new URLSearchParams(location.search);
  const pairCode = params.get('pair');

  if (isNativeShell || isStaticHost) {
    if (store.serverUrl) {
      const ok = await probeServerHealth(store.serverUrl);
      if (!ok) store.standalone = true;
    } else {
      store.standalone = true;
    }
  }

  if (store.standalone) {
    store.user = { id: 0, username: 'local', display_name: localStorage.getItem('tact_local_name') || 'Автономно', bio: '' };
    setBootProgress(50, 'Загрузка хитов...');
    await Promise.race([
      Promise.allSettled([loadTracks(), loadLikes(), loadHistory()]),
      new Promise((r) => setTimeout(r, 2500))
    ]);
    renderSidebarLibrary();
    registerMediaSessionHandlers();
    updatePlayerUI();
    renderView();
    setBootProgress(100, 'Готово');
    hideBootSplash();
    if (!isNativeShell && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    return;
  }

  setBootProgress(20, 'Подключение к серверу...');
  if (pairCode) {
    try {
      const res = await api('/api/auth/claim-pair', { method: 'POST', json: { code: pairCode } });
      store.token = res.token;
      store.user = res.user;
      localStorage.setItem('tact_token', res.token);
      history.replaceState({}, '', location.pathname);
      toast('Устройство связано: ' + res.user.display_name);
    } catch (err) { toast(err.message); }
  }

  if (store.token && !store.user) {
    try {
      const me = await api('/api/me');
      store.user = me.user;
    } catch {
      store.token = '';
      localStorage.removeItem('tact_token');
    }
  }
  if (!store.token) {
    const boot = await api('/api/auth/bootstrap', { method: 'POST' });
    store.token = boot.token;
    store.user = boot.user;
    localStorage.setItem('tact_token', boot.token);
  }

  setBootProgress(40, 'Загрузка медиатеки и плейлистов...');
  connectWs();
  await Promise.all([loadTracks(), loadPlaylists(), loadLikes(), loadHistory(), loadFriends()]);

  setBootProgress(72, 'Прогрев площадок и чартов...');
  // Hard cap splash wait at 1.8s so slow internet never blocks entering the player
  await Promise.race([
    Promise.allSettled([
      api('/api/status').then((s) => { store.status = s; }),
      api('/api/charts').then((c) => { store.charts = c; })
    ]),
    new Promise((r) => setTimeout(r, 1800))
  ]);

  renderSidebarLibrary();
  registerMediaSessionHandlers();
  updatePlayerUI();
  renderView();
  setBootProgress(100, 'Готово');
  hideBootSplash();

  // Quietly warm up top 3 recent/liked external tracks into disk cache for instant playback
  const warmCandidates = [...store.likes, ...store.history]
    .filter((t) => t && t.id && t.source !== 'community')
    .slice(0, 3);
  for (const t of warmCandidates) {
    api(`/api/tracks/${t.id}/warm`, { method: 'POST' }).catch(() => {});
  }

  if (!isNativeShell && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init().catch((err) => {
  hideBootSplash();
  toast('Ошибка запуска: ' + err.message);
});
