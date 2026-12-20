import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectTools } from './sources.js';

const execFileAsync = promisify(execFile);

function formatLrcTime(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.round((rem - whole) * 100);
  const adjSec = hundredths === 100 ? whole + 1 : whole;
  const adjH = hundredths === 100 ? 0 : hundredths;
  const adjMin = adjSec === 60 ? mins + 1 : mins;
  const finalSec = adjSec === 60 ? 0 : adjSec;
  return `[${String(adjMin).padStart(2, '0')}:${String(finalSec).padStart(2, '0')}.${String(adjH).padStart(2, '0')}]`;
}

function parseTimestamp(raw) {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : '';
    });
}

function cleanCaptionText(text) {
  return decodeHtmlEntities(
    text.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '')
  ).replace(/\s+/g, ' ').trim();
}

export function cleanTrackMeta(artist, title) {
  let a = String(artist || '').trim();
  let t = String(title || '').trim();
  if (a === 'Основной' || a === 'local' || a === 'SoundCloud' || a === 'YouTube') a = '';

  t = t
    .replace(/\((?:cover|remix|remaster|official|audio|video|lyrics?|prod\.?|feat\.?|ft\.?|full\s*version|sped\s*up|slowed)[^)]*\)/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Split "Artist - Title" when SoundCloud/Audius packs both into the title
  const sep = /\s+[-–—]\s+/.exec(t);
  if (sep) {
    const left = t.slice(0, sep.index).trim();
    const right = t.slice(sep.index + sep[0].length).trim();
    if (left && right) {
      a = left;
      t = right;
    }
  }
  return { artist: a, title: t || String(title || '').trim() };
}

export function subtitlesToLrc(raw) {
  if (!raw || typeof raw !== 'string') return { lrc: '', synced: false };
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (!text) return { lrc: '', synced: false };

  if (/^\[\d{1,3}:\d{2}([.:]\d{1,3})?\]/m.test(text)) {
    return { lrc: text, synced: true };
  }

  if (/-->/.test(text)) {
    const blocks = text.split(/\r?\n\r?\n+/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const startPart = lines[timeIdx].split('-->')[0].trim().split(/\s+/)[0];
      const sec = parseTimestamp(startPart);
      const body = lines.slice(timeIdx + 1).map(cleanCaptionText).filter(Boolean).join(' ');
      if (!body) continue;
      if (/^\[?(music|applause|музыка|аплодисменты)\]?$/i.test(body)) continue;
      cues.push({ sec, text: body });
    }

    const merged = [];
    for (const cue of cues) {
      const prev = merged[merged.length - 1];
      if (!prev) {
        merged.push(cue);
        continue;
      }
      if (cue.text === prev.text) continue;
      if (cue.text.startsWith(prev.text) && cue.sec - prev.sec < 4) {
        if (cue.text.slice(prev.text.length).trim()) prev.text = cue.text;
        continue;
      }
      if (prev.text.endsWith(cue.text) && cue.sec - prev.sec < 2.5) continue;
      merged.push(cue);
    }

    if (merged.length > 0) {
      const lrc = merged.map((c) => `${formatLrcTime(c.sec)} ${c.text}`).join('\n');
      return { lrc, synced: true };
    }
  }

  return { lrc: text, synced: false };
}

export function extractGeniusLyricsFromHtml(html) {
  if (!html || typeof html !== 'string') return '';
  const chunks = [];
  const re = /<div[^>]*data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let part = m[1]
      .replace(/<div[^>]*data-exclude-from-selection="true"[^>]*>[\s\S]*?<\/div>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '');
    part = decodeHtmlEntities(part).replace(/\r/g, '').trim();
    if (part) chunks.push(part);
  }
  return chunks.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

export async function fetchGeniusLyrics(track, apiToken = '') {
  const { artist, title } = cleanTrackMeta(track?.artist, track?.title);
  const q = `${artist} ${title}`.trim();
  if (!q) return null;

  try {
    let songUrl = '';
    if (apiToken) {
      const res = await fetch(`https://api.genius.com/search?q=${encodeURIComponent(q)}`, {
        signal: AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${apiToken}`, 'User-Agent': 'TactMusicPlayer/1.0' }
      });
      if (res.ok) {
        const data = await res.json();
        const hit = data?.response?.hits?.find((h) => h.type === 'song' && h.result?.url);
        if (hit) songUrl = hit.result.url;
      }
    }

    if (!songUrl) {
      const res = await fetch(`https://genius.com/api/search/multi?per_page=5&q=${encodeURIComponent(q)}`, {
        signal: AbortSignal.timeout(5000),
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TactMusicPlayer/1.0' }
      });
      if (!res.ok) return null;
      const data = await res.json();
      const sections = Array.isArray(data?.response?.sections) ? data.response.sections : [];
      const songSec = sections.find((s) => s.type === 'song');
      const topSec = sections.find((s) => s.type === 'top_hit');
      const hits = [...(songSec?.hits || []), ...(topSec?.hits || [])];
      const best = hits.find((h) => (h.type === 'song' || h.result?.url?.includes('genius.com/')) && h.result?.url?.endsWith('-lyrics'));
      if (best) songUrl = best.result.url;
    }

    if (!songUrl) return null;
    const pageRes = await fetch(songUrl, {
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36' }
    });
    if (!pageRes.ok) return null;
    const html = await pageRes.text();
    const text = extractGeniusLyricsFromHtml(html);
    if (text && text.length > 20) {
      return { content: text, synced: false, source: 'genius', url: songUrl };
    }
    return null;
  } catch {
    return null;
  }
}

export async function fetchLrclib(track) {
  if (!track || !track.title) return null;
  const cleaned = cleanTrackMeta(track.artist, track.title);
  const params = new URLSearchParams({
    track_name: cleaned.title,
    artist_name: cleaned.artist
  });
  if (track.album) params.set('album_name', track.album);
  if (track.duration && track.duration > 0) params.set('duration', String(Math.round(track.duration)));

  try {
    const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
      signal: AbortSignal.timeout(4500),
      headers: { 'User-Agent': 'TactMusicPlayer/1.0' }
    });
    if (res.ok) {
      const data = await res.json();
      if (data.syncedLyrics) return { content: data.syncedLyrics, synced: true, source: 'lrclib' };
      if (data.plainLyrics) return { content: data.plainLyrics, synced: false, source: 'lrclib' };
    }
    const q = `${cleaned.artist} ${cleaned.title}`.trim();
    const sRes = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
      signal: AbortSignal.timeout(4500),
      headers: { 'User-Agent': 'TactMusicPlayer/1.0' }
    });
    if (!sRes.ok) return null;
    const list = await sRes.json();
    if (!Array.isArray(list) || !list.length) return null;
    const best = list.find((x) => x.syncedLyrics) || list.find((x) => x.plainLyrics);
    if (!best) return null;
    return {
      content: best.syncedLyrics || best.plainLyrics,
      synced: Boolean(best.syncedLyrics),
      source: 'lrclib'
    };
  } catch {
    return null;
  }
}

export async function findOnlineLyrics(track, geniusToken = '') {
  const lrclib = await fetchLrclib(track);
  if (lrclib && lrclib.synced) return lrclib;
  const genius = await fetchGeniusLyrics(track, geniusToken);
  if (genius) return genius;
  return lrclib || null;
}

export async function generateLyricsFromSubtitles(track, localFilePath, geniusToken = '') {
  const tools = await detectTools();
  const tmpDir = path.join(os.tmpdir(), 'tact-subs-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    if (tools.ytdlp && track.source_url && /^https?:\/\//i.test(track.source_url)) {
      try {
        await execFileAsync(
          tools.ytdlp,
          [
            '--skip-download',
            '--write-sub',
            '--write-auto-sub',
            '--sub-langs', 'ru,en,uk,orig,all',
            '--sub-format', 'vtt/srt/best',
            '--no-playlist',
            '--no-warnings',
            '-o', path.join(tmpDir, 'sub.%(ext)s'),
            '--',
            track.source_url
          ],
          { timeout: 20000, windowsHide: true }
        );
        const files = fs.readdirSync(tmpDir).filter((f) => /\.(vtt|srt)$/i.test(f));
        const pick = files.find((f) => /\.ru\./i.test(f)) || files.find((f) => /\.en\./i.test(f)) || files[0];
        if (pick) {
          const raw = fs.readFileSync(path.join(tmpDir, pick), 'utf8');
          const conv = subtitlesToLrc(raw);
          if (conv.lrc) {
            return { ok: true, content: conv.lrc, synced: conv.synced, source: 'subtitles', engine: 'yt-dlp' };
          }
        }
      } catch {}
    }

    if (tools.whisper && localFilePath && fs.existsSync(localFilePath)) {
      if (tools.whisper === 'python:faster_whisper' && tools.python) {
        const script = [
          'import sys, json',
          'from faster_whisper import WhisperModel',
          'm = WhisperModel("small", compute_type="int8")',
          'segs, _ = m.transcribe(sys.argv[1], vad_filter=True)',
          'out = [{"s": float(s.start), "t": s.text.strip()} for s in segs if s.text.strip()]',
          'print(json.dumps(out, ensure_ascii=False))'
        ].join(';');
        const { stdout } = await execFileAsync(tools.python, ['-c', script, localFilePath], {
          timeout: 180000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true
        });
        const segs = JSON.parse(stdout.trim());
        const lrc = segs.map((s) => `${formatLrcTime(s.s)} ${s.t}`).join('\n');
        if (lrc) {
          return { ok: true, content: lrc, synced: true, source: 'whisper', engine: 'faster-whisper' };
        }
      } else {
        await execFileAsync(
          tools.whisper,
          [localFilePath, '--model', 'small', '--output_format', 'vtt', '--output_dir', tmpDir],
          { timeout: 180000, windowsHide: true }
        );
        const vtt = fs.readdirSync(tmpDir).find((f) => /\.vtt$/i.test(f));
        if (vtt) {
          const raw = fs.readFileSync(path.join(tmpDir, vtt), 'utf8');
          const conv = subtitlesToLrc(raw);
          if (conv.lrc) {
            return { ok: true, content: conv.lrc, synced: conv.synced, source: 'whisper', engine: 'whisper' };
          }
        }
      }
    }

    // Fallback to online lyrics (LRCLIB + Genius) when subtitles/whisper aren't available
    const online = await findOnlineLyrics(track, geniusToken);
    if (online) {
      return {
        ok: true,
        content: online.content,
        synced: online.synced,
        source: online.source,
        engine: online.source
      };
    }

    return {
      ok: false,
      needsEngine: !tools.whisper,
      tools: { ytdlp: Boolean(tools.ytdlp), whisper: Boolean(tools.whisper), ffmpeg: Boolean(tools.ffmpeg) },
      message: !tools.whisper
        ? 'Субтитры и текст на LRCLIB/Genius не найдены. Установите faster-whisper (в Настройках) для распознавания речи или импортируйте .srt / .vtt / .lrc.'
        : 'Текст не найден ни в субтитрах, ни на LRCLIB/Genius. Импортируйте .srt / .vtt или вставьте текст вручную.'
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
