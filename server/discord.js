import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';

const OP_HANDSHAKE = 0;
const OP_FRAME = 1;
const OP_CLOSE = 2;
const OP_PING = 3;
const OP_PONG = 4;

export function encodeIpcFrame(opcode, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(opcode, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function clampRpcText(raw, fallback) {
  const s = String(raw || fallback || '').replace(/\s+/g, ' ').trim();
  if (!s) return fallback || 'tact';
  if (s.length < 2) return s + ' ';
  return s.slice(0, 128);
}

export function buildDiscordActivity(state, deviceName = '') {
  if (!state || !state.track || !state.playing) return null;
  const track = state.track;
  const title = clampRpcText(track.title, 'Без названия');
  const artist = clampRpcText(track.artist, 'tact');
  const srcLabel = track.source === 'community' ? 'общая библиотека' : (track.source || 'tact');
  const smallText = clampRpcText(deviceName ? `tact · ${deviceName}` : 'tact', 'tact');

  const activity = {
    type: 2, // Listening
    details: title,
    state: artist
  };

  const pos = Number(state.position) || 0;
  const dur = Number(state.duration) || Number(track.duration) || 0;
  const now = Date.now();
  if (dur > 0 && pos >= 0 && pos <= dur) {
    activity.timestamps = {
      start: Math.round(now - pos * 1000),
      end: Math.round(now + (dur - pos) * 1000)
    };
  } else {
    activity.timestamps = { start: Math.round(now - Math.max(0, pos) * 1000) };
  }

  const assets = {
    large_text: clampRpcText(track.album || srcLabel, 'tact'),
    small_text: smallText
  };
  if (typeof track.cover_url === 'string' && track.cover_url.startsWith('https://')) {
    assets.large_image = track.cover_url;
  }
  activity.assets = assets;

  return activity;
}

function pipePaths() {
  if (process.platform === 'win32') {
    const out = [];
    for (let i = 0; i < 10; i++) out.push(`\\\\.\\pipe\\discord-ipc-${i}`);
    return out;
  }
  const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || '/tmp';
  const out = [];
  for (let i = 0; i < 10; i++) out.push(path.join(base, `discord-ipc-${i}`));
  return out;
}

export function createDiscordRpc() {
  let enabled = false;
  let clientId = '';
  let socket = null;
  let ready = false;
  let connecting = false;
  let retryTimer = null;
  let lastPayloadSig = '';
  let lastSentAt = 0;
  let pendingState = null;
  let pendingDevice = '';
  let activeOwnerId = null;

  function status() {
    if (!enabled) return { enabled: false, connected: false, state: 'off', hasClientId: Boolean(clientId) };
    if (!clientId) return { enabled: true, connected: false, state: 'needs_client_id', hasClientId: false };
    if (ready) return { enabled: true, connected: true, state: 'connected', hasClientId: true };
    return { enabled: true, connected: false, state: connecting ? 'connecting' : 'waiting_discord', hasClientId: true };
  }

  function clearSocket() {
    ready = false;
    connecting = false;
    if (socket) {
      socket.removeAllListeners();
      if (!socket.destroyed) socket.destroy();
      socket = null;
    }
  }

  function scheduleReconnect() {
    if (retryTimer || !enabled || !clientId) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (enabled && clientId && !socket) connect();
    }, 15000);
    retryTimer.unref();
  }

  function sendActivity(force = false) {
    if (!ready || !socket || socket.destroyed) return;
    const activity = buildDiscordActivity(pendingState, pendingDevice);
    const trackKey = pendingState?.track ? `${pendingState.track.source}:${pendingState.track.external_id || pendingState.track.id}` : 'none';
    const posBucket = pendingState?.duration > 0 ? Math.floor((Number(pendingState.position) || 0) / 10) : 0;
    const sig = activity ? `${trackKey}|${pendingDevice}|${pendingState.playing}|${posBucket}` : 'clear';
    const now = Date.now();
    if (!force && sig === lastPayloadSig) return;
    if (!force && activity && sig.startsWith(`${trackKey}|${pendingDevice}|true|`) && now - lastSentAt < 12000) return;
    lastPayloadSig = sig;
    lastSentAt = now;

    const payload = {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity },
      nonce: crypto.randomUUID()
    };
    try {
      socket.write(encodeIpcFrame(OP_FRAME, payload));
    } catch {
      clearSocket();
      scheduleReconnect();
    }
  }

  function tryPipe(paths, idx) {
    if (!enabled || !clientId || idx >= paths.length) {
      connecting = false;
      scheduleReconnect();
      return;
    }
    const s = net.createConnection(paths[idx]);
    let settled = false;
    let buf = Buffer.alloc(0);

    s.on('connect', () => {
      settled = true;
      socket = s;
      connecting = false;
      try {
        s.write(encodeIpcFrame(OP_HANDSHAKE, { v: 1, client_id: clientId }));
      } catch {
        clearSocket();
        scheduleReconnect();
      }
    });

    s.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 8) {
        const op = buf.readUInt32LE(0);
        const len = buf.readUInt32LE(4);
        if (len > 1024 * 1024) {
          clearSocket();
          scheduleReconnect();
          return;
        }
        if (buf.length < 8 + len) return;
        const jsonBuf = buf.subarray(8, 8 + len);
        buf = buf.subarray(8 + len);
        if (op === OP_PING) {
          try { s.write(encodeIpcFrame(OP_PONG, JSON.parse(jsonBuf.toString('utf8')))); } catch {}
        } else if (op === OP_CLOSE) {
          clearSocket();
          scheduleReconnect();
          return;
        } else if (op === OP_FRAME) {
          try {
            const msg = JSON.parse(jsonBuf.toString('utf8'));
            if (msg.cmd === 'DISPATCH' && msg.evt === 'READY') {
              ready = true;
              lastPayloadSig = '';
              sendActivity(true);
            }
          } catch {}
        }
      }
    });

    s.on('error', () => {
      if (!settled) {
        settled = true;
        s.destroy();
        tryPipe(paths, idx + 1);
      } else {
        clearSocket();
        scheduleReconnect();
      }
    });

    s.on('close', () => {
      if (settled && socket === s) {
        clearSocket();
        scheduleReconnect();
      }
    });
  }

  function connect() {
    if (connecting || socket || !enabled || !clientId) return;
    connecting = true;
    tryPipe(pipePaths(), 0);
  }

  function configure(cfg = {}) {
    const nextEnabled = Boolean(cfg.enabled);
    const nextClientId = String(cfg.clientId || '').replace(/[^0-9]/g, '').slice(0, 32);
    const changed = nextEnabled !== enabled || nextClientId !== clientId;
    enabled = nextEnabled;
    clientId = nextClientId;

    if (!enabled || !clientId) {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (ready && socket && !socket.destroyed) {
        try {
          socket.write(encodeIpcFrame(OP_FRAME, {
            cmd: 'SET_ACTIVITY',
            args: { pid: process.pid, activity: null },
            nonce: crypto.randomUUID()
          }));
        } catch {}
      }
      clearSocket();
      return status();
    }

    if (changed) {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      clearSocket();
      lastPayloadSig = '';
      connect();
    } else if (!socket && !connecting) {
      connect();
    }
    return status();
  }

  function updatePlayback(userId, deviceName, state) {
    if (state && state.playing && state.track) {
      activeOwnerId = userId;
      pendingState = state;
      pendingDevice = deviceName || '';
      sendActivity(false);
    } else if (activeOwnerId === null || activeOwnerId === userId) {
      pendingState = state || null;
      pendingDevice = deviceName || '';
      if (!state || !state.playing) {
        activeOwnerId = null;
        sendActivity(true);
      }
    }
  }

  function close() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (ready && socket && !socket.destroyed) {
      try {
        socket.write(encodeIpcFrame(OP_FRAME, {
          cmd: 'SET_ACTIVITY',
          args: { pid: process.pid, activity: null },
          nonce: crypto.randomUUID()
        }));
      } catch {}
    }
    clearSocket();
  }

  return { configure, updatePlayback, status, close };
}
