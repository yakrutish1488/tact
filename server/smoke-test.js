import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanTrackMeta, extractGeniusLyricsFromHtml, subtitlesToLrc } from './lyrics.js';
import { isSafePublicUrl, scoreAndSortHits } from './sources.js';
import { buildDiscordActivity, encodeIpcFrame } from './discord.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_PORT = 4399;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tact-test-'));

function makeTinyWav() {
  const sampleRate = 8000;
  const numSamples = 4000; // 0.5s
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 6000), 44 + i * 2);
  }
  return buf;
}

async function req(p, opts = {}) {
  const res = await fetch(BASE + p, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}

async function waitHealth() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Server did not start in time');
}

function connectClient(token, deviceId, name, kind) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws?token=${token}&deviceId=${deviceId}&name=${encodeURIComponent(name)}&kind=${kind}`);
    const inbox = [];
    ws.onmessage = (ev) => {
      try { inbox.push(JSON.parse(ev.data)); } catch {}
    };
    ws.onopen = () => resolve({
      ws,
      inbox,
      send(obj) { ws.send(JSON.stringify(obj)); },
      async waitFor(pred, timeout = 3000) {
        const start = Date.now();
        while (Date.now() - start < timeout) {
          const hit = inbox.find(pred);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error('Timed out waiting for WS message');
      }
    });
    ws.onerror = reject;
  });
}

// 1. Unit check subtitle -> LRC converter
const sampleVtt = `WEBVTT

00:00:01.000 --> 00:00:03.000
Hello world

00:00:02.000 --> 00:00:04.000
Hello world again

00:00:05.500 --> 00:00:08.000
<i>Second line</i>
`;
const conv = subtitlesToLrc(sampleVtt);
assert.equal(conv.synced, true);
assert.match(conv.lrc, /\[00:01\.00\] Hello world again/);
assert.match(conv.lrc, /\[00:05\.50\] Second line/);

// 1b. Unit check popularity/hit ranking & cover backfill
const ranked = scoreAndSortHits(
  [
    { title: 'Random Song', artist: 'Unknown', popularity: 50, cover_url: '' },
    { title: 'Big Hit', artist: 'Top Artist', popularity: 5000, cover_url: '' }
  ],
  [{ title: 'Big Hit', artist: 'Top Artist', rank: 920000, cover_url: 'https://cdn.example/hit.jpg' }],
  'hit'
);
assert.equal(ranked[0].title, 'Big Hit');
assert.equal(ranked[0].is_hit, true);
assert.equal(ranked[0].cover_url, 'https://cdn.example/hit.jpg');

// 1b2. Unit check strict artist relevance (exact match outranks noisy popular fuzzy matches)
const relRanked = scoreAndSortHits(
  [
    { title: 'LOVE FEAT. DJ MADD OD', artist: 'Sencillo', popularity: 900000, cover_url: '' },
    { title: 'Masked Man - cameo', artist: 'Chillhop Music', popularity: 500000, cover_url: '' },
    { title: 'Madk1d & Тёмный принц - Ты че обиделась', artist: 'ponj', popularity: 1200, cover_url: '' }
  ],
  [],
  'madk1d'
);
assert.match(relRanked[0].title, /Madk1d/i);

// 1c. Unit check Genius HTML extractor & metadata cleaner
const cm = cleanTrackMeta('Основной', 'Дора - Дорадура (cover on test)');
assert.equal(cm.artist, 'Дора');
assert.equal(cm.title, 'Дорадура');
const gText = extractGeniusLyricsFromHtml('<div data-lyrics-container="true">First line<br/>Second &amp; line</div>');
assert.equal(gText, 'First line\nSecond & line');

// 1d. Unit check SSRF guard for audio proxy
assert.equal(isSafePublicUrl('http://127.0.0.1:4321/api/health'), false);
assert.equal(isSafePublicUrl('http://192.168.1.5/audio.mp3'), false);
assert.equal(isSafePublicUrl('https://cdn.example.com/track.m4a'), true);

// 1e. Unit check Discord IPC frame encoding & Listening activity builder
const frame = encodeIpcFrame(1, { cmd: 'PING' });
assert.equal(frame.readUInt32LE(0), 1);
assert.equal(frame.readUInt32LE(4), frame.length - 8);
assert.equal(buildDiscordActivity({ playing: false, track: { title: 'A' } }, 'iPhone'), null);
const act = buildDiscordActivity({
  playing: true,
  position: 30,
  duration: 180,
  track: { title: 'Тон 440', artist: 'Алиса', source: 'audius', cover_url: 'https://cdn.example/c.jpg' }
}, 'iPhone');
assert.equal(act.type, 2);
assert.equal(act.details, 'Тон 440');
assert.equal(act.state, 'Алиса');
assert.equal(act.assets.large_image, 'https://cdn.example/c.jpg');
assert.match(act.assets.small_text, /iPhone/);

const child = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
  env: { ...process.env, PORT: String(TEST_PORT), HOST: '127.0.0.1', TACT_DATA_DIR: TMP_DATA, TACT_NO_WARMUP: '1' },
  stdio: ['ignore', 'pipe', 'pipe']
});

let pc = null;
let phone = null;

try {
  await waitHealth();

  // 2. Auth bootstrap & secondary user registration
  const boot = await req('/api/auth/bootstrap', { method: 'POST' });
  assert.equal(boot.status, 200);
  const tokenA = boot.json.token;

  const reg = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', displayName: 'Алиса', password: 'secret' })
  });
  assert.equal(reg.status, 201);
  const tokenB = reg.json.token;

  // 3. Static shell served
  const indexRes = await fetch(BASE + '/');
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /<title>tact<\/title>/);

  // 4. Streaming audio upload (Alice uploads a public track)
  const wav = makeTinyWav();
  const metaB64 = Buffer.from(JSON.stringify({
    filename: 'demo_tone.wav',
    title: 'Тон 440',
    artist: 'Алиса',
    duration: 0.5,
    isPublic: true
  })).toString('base64url');

  const up = await req('/api/tracks/upload', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + tokenB,
      'Content-Type': 'audio/wav',
      'X-Track-Meta': metaB64
    },
    body: wav
  });
  assert.equal(up.status, 201);
  const trackId = up.json.track.id;

  // 5. Public community visibility for user A
  const feedA = await req('/api/tracks', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(feedA.status, 200);
  assert.ok(feedA.json.items.some((t) => t.id === trackId && t.title === 'Тон 440'));

  // 6. HTTP Range 206 streaming + CORS check (for Web Audio EQ)
  const rangeRes = await fetch(`${BASE}/api/tracks/${trackId}/stream`, {
    headers: { Range: 'bytes=0-127' }
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-127/${wav.length}`);
  assert.equal(rangeRes.headers.get('access-control-allow-origin'), '*');
  const chunk = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(chunk.length, 128);

  const proxyRes = await fetch(`${BASE}/api/tracks/${trackId}/proxy`, {
    headers: { Range: 'bytes=0-63' }
  });
  assert.equal(proxyRes.status, 206);
  assert.equal(proxyRes.headers.get('access-control-allow-origin'), '*');
  const proxyChunk = Buffer.from(await proxyRes.arrayBuffer());
  assert.equal(proxyChunk.length, 64);

  // 7. Likes & playlists CRUD
  const like = await req(`/api/likes/${trackId}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(like.json.liked, true);

  const pl = await req('/api/playlists', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Вечер', isPublic: false })
  });
  assert.equal(pl.status, 201);
  const plId = pl.json.playlist.id;

  const addPl = await req(`/api/playlists/${plId}/tracks`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ trackId })
  });
  assert.equal(addPl.status, 200);

  const plGet = await req(`/api/playlists/${plId}`, { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(plGet.json.tracks.length, 1);

  // 7b. Playlist custom cover upload & GET & reset (1x1 PNG)
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');
  const plCov = await req(`/api/playlists/${plId}/cover`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'image/png' },
    body: tinyPng
  });
  assert.equal(plCov.status, 200);
  assert.ok(plCov.json.playlist.cover_url.includes(`/api/playlists/${plId}/cover`));
  const covGet = await fetch(`${BASE}/api/playlists/${plId}/cover`);
  assert.equal(covGet.status, 200);
  const plCovDel = await req(`/api/playlists/${plId}/cover`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(plCovDel.status, 200);
  assert.equal(plCovDel.json.playlist.cover_url, '');

  // 7c. Profile update, account search & friend request/accept flow
  const prof = await req('/api/me/profile', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + tokenB, 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: 'Алиса К.', bio: 'indie' })
  });
  assert.equal(prof.status, 200);
  assert.equal(prof.json.user.display_name, 'Алиса К.');

  const uSearch = await req('/api/users/search?q=alice', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(uSearch.status, 200);
  assert.equal(uSearch.json.items.length, 1);
  const aliceId = uSearch.json.items[0].id;

  const freq = await req('/api/friends/request', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetUserId: aliceId })
  });
  assert.equal(freq.json.status, 'pending');
  const facc = await req('/api/friends/accept', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenB, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fromUserId: boot.json.user.id })
  });
  assert.equal(facc.json.status, 'accepted');
  const flist = await req('/api/friends', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(flist.json.friends.length, 1);

  // 8. Community search & iTunes removed & charts/enrich-cover routes present
  const search = await req('/api/search?q=' + encodeURIComponent('Тон') + '&sources=itunes&external=0', {
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(search.status, 200);
  assert.equal(search.json.community.length, 1);
  assert.equal(search.json.external.length, 0);

  const charts = await req('/api/charts', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(charts.status, 200);
  assert.ok(Array.isArray(charts.json.playable));
  assert.ok(Array.isArray(charts.json.chartHits));

  const enrich = await req(`/api/tracks/${trackId}/enrich-cover`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(enrich.status, 200);

  // 9. Lyrics import from SRT subtitles
  const srt = `1\n00:00:00,000 --> 00:00:02,000\nПервая строка\n\n2\n00:00:02,500 --> 00:00:04,000\nВторая строка\n`;
  const lyrPost = await req(`/api/tracks/${trackId}/lyrics`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: srt })
  });
  assert.equal(lyrPost.status, 200);
  assert.equal(lyrPost.json.lyrics.synced, true);
  assert.equal(lyrPost.json.lyrics.source, 'subtitles');
  assert.match(lyrPost.json.lyrics.content, /\[00:02\.50\] Вторая строка/);

  // 10. Pair code flow + Connect remote control over WebSocket (phone -> PC)
  const pair = await req('/api/auth/pair', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(pair.status, 200);
  const claim = await req('/api/auth/claim-pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pair.json.code })
  });
  assert.equal(claim.status, 200);

  pc = await connectClient(tokenA, 'pc-1', 'Windows PC', 'desktop');
  phone = await connectClient(claim.json.token, 'ios-1', 'iPhone', 'ios');

  await pc.waitFor((m) => m.type === 'presence' && m.devices.length === 2);
  phone.send({ type: 'command', targetDeviceId: 'pc-1', action: 'next' });
  const cmd = await pc.waitFor((m) => m.type === 'command' && m.action === 'next');
  assert.equal(cmd.fromDeviceId, 'ios-1');

  phone.send({ type: 'command', targetDeviceId: 'pc-1', action: 'volume', payload: { volume: 0.42 } });
  const volCmd = await pc.waitFor((m) => m.type === 'command' && m.action === 'volume');
  assert.equal(volCmd.payload.volume, 0.42);

  // 10a. Simultaneous listen-together Jam room between two different users (local + alice)
  const aliceWs = await connectClient(tokenB, 'alice-pc', 'Alice PC', 'desktop');
  pc.send({ type: 'jam_create', state: { track: { id: trackId, title: 'Тон 440' }, position: 12, playing: true } });
  const jamCreated = await pc.waitFor((m) => m.type === 'jam' && m.jam && m.jam.code);
  const jamCode = jamCreated.jam.code;
  aliceWs.send({ type: 'jam_join', code: jamCode });
  const aliceJoined = await aliceWs.waitFor((m) => m.type === 'jam' && m.jam && m.jam.members.length === 2);
  assert.equal(aliceJoined.jam.code, jamCode);
  pc.send({ type: 'jam_sync', state: { track: { id: trackId, title: 'Тон 440' }, position: 42, playing: true } });
  const synced = await aliceWs.waitFor((m) => m.type === 'jam_state' && m.state.position === 42);
  assert.equal(synced.code, jamCode);
  aliceWs.ws.close();

  // 10a2. App settings & cache stats/clear
  const cfgPost = await req('/api/settings', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ytdlp_cookies_path: '', genius_token: '' })
  });
  assert.equal(cfgPost.status, 200);

  const cacheDir = path.join(TMP_DATA, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, '999.mp3'), Buffer.alloc(8192));
  const cGet = await req('/api/cache', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(cGet.status, 200);
  assert.equal(cGet.json.files, 1);
  const cDel = await req('/api/cache', { method: 'DELETE', headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(cDel.status, 200);
  assert.equal(cDel.json.files, 0);

  // 10b. Playback history add + clear
  const played = await req(`/api/tracks/${trackId}/played`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(played.status, 200);
  const hist1 = await req('/api/tracks?filter=recent', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(hist1.json.items.length, 1);
  const clr = await req('/api/history', { method: 'DELETE', headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(clr.status, 200);
  const hist2 = await req('/api/tracks?filter=recent', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(hist2.json.items.length, 0);

  // 10c. Loopback media-key endpoint (used by Windows tray global hotkeys)
  const mkBadOrigin = await req('/api/media-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ action: 'toggle' })
  });
  assert.equal(mkBadOrigin.status, 403);
  const mkBadAct = await req('/api/media-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'explode' })
  });
  assert.equal(mkBadAct.status, 400);
  const mkOk = await req('/api/media-key', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'toggle' })
  });
  assert.equal(mkOk.status, 200);
  assert.equal(mkOk.json.sent, true);
  const mkMsg = await pc.waitFor((m) => m.type === 'media_key' && m.action === 'toggle');
  assert.equal(mkMsg.action, 'toggle');

  // 10d. Search pagination fields present
  const srPage = await req('/api/search?q=%D0%A2%D0%BE%D0%BD&limit=20&offset=0&external=0', {
    headers: { Authorization: 'Bearer ' + tokenA }
  });
  assert.equal(srPage.status, 200);
  assert.equal(typeof srPage.json.hasMore, 'boolean');
  assert.equal(typeof srPage.json.communityHasMore, 'boolean');

  // 10e. Security hardening checks (SSRF literals, fake audio magic bytes, proxied admin lock)
  assert.equal(isSafePublicUrl('http://2130706433/'), false);
  assert.equal(isSafePublicUrl('http://0x7f000001/'), false);
  assert.equal(isSafePublicUrl('http://[::ffff:127.0.0.1]/'), false);
  assert.equal(isSafePublicUrl('http://100.64.0.1/'), false);
  assert.equal(isSafePublicUrl('http://[fc00::1]/'), false);
  assert.equal(isSafePublicUrl('http://169.254.169.254/latest/meta-data/'), false);

  const badUpload = await req('/api/tracks/upload', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + tokenA,
      'Content-Type': 'audio/mpeg',
      'X-Track-Meta': Buffer.from(JSON.stringify({ filename: 'fake.mp3', title: 'Fake' })).toString('base64url')
    },
    body: Buffer.from('<html>not an audio file</html>')
  });
  assert.equal(badUpload.status, 400);

  const remoteCfg = await req('/api/settings', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + tokenA,
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.10'
    },
    body: JSON.stringify({ ytdlp_cookies_path: 'C:\\evil.txt' })
  });
  assert.equal(remoteCfg.status, 403);

  const remoteDeps = await req('/api/system/install-deps', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + tokenA,
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.10'
    },
    body: JSON.stringify({ ytdlp: true })
  });
  assert.equal(remoteDeps.status, 403);

  const ssrfUrl = await req('/api/tracks/from-url', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokenA, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:4321/api/health' })
  });
  assert.equal(ssrfUrl.status, 400);

  // 11. Status, native audio devices & memory check
  const st = await req('/api/status', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(st.status, 200);
  const aud = await req('/api/audio-devices', { headers: { Authorization: 'Bearer ' + tokenA } });
  assert.equal(aud.status, 200);
  console.log(`SMOKE TEST OK | server RSS: ${st.json.rssMB} MB | heap: ${st.json.heapMB} MB | tracks: ${st.json.trackCount} | native audio devices: ${aud.json.devices.length}`);
} finally {
  if (pc) pc.ws.close();
  if (phone) phone.ws.close();
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(TMP_DATA, { recursive: true, force: true });
}
