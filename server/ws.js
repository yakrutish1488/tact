import crypto from 'node:crypto';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 1024 * 1024;

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function sendJson(client, obj) {
  if (!client || client.closed || client.socket.destroyed) return;
  try {
    client.socket.write(encodeFrame(0x1, JSON.stringify(obj)));
  } catch {
    client.closed = true;
  }
}

export function createConnectHub(authFromToken, getUserPublic, onStateChange) {
  // userId -> Map<deviceId, client>
  const users = new Map();
  // userId -> { activeDeviceId, state }
  const rooms = new Map();
  // jamCode -> { code, hostUserId, members: Set<userId>, state, updatedAt }
  const jams = new Map();
  // userId -> jamCode
  const userJam = new Map();

  function getRoom(userId) {
    let room = rooms.get(userId);
    if (!room) {
      room = { activeDeviceId: null, state: null };
      rooms.set(userId, room);
    }
    return room;
  }

  function snapshot(userId) {
    const map = users.get(userId);
    const room = getRoom(userId);
    const devices = [];
    if (map) {
      for (const c of map.values()) {
        devices.push({
          id: c.deviceId,
          name: c.name,
          kind: c.kind,
          connectedAt: c.connectedAt,
          isActive: room.activeDeviceId === c.deviceId,
          volume: c.volume,
          muted: c.muted,
          playing: c.playing
        });
      }
    }
    return {
      type: 'presence',
      activeDeviceId: room.activeDeviceId,
      devices,
      state: room.state
    };
  }

  function broadcast(userId, msg) {
    const map = users.get(userId);
    if (!map) return;
    for (const c of map.values()) {
      sendJson(c, msg);
    }
  }

  function broadcastPresence(userId) {
    broadcast(userId, snapshot(userId));
  }

  function jamPayload(jam) {
    if (!jam) return null;
    const members = [];
    for (const uid of jam.members) {
      const info = getUserPublic ? getUserPublic(uid) : { id: uid, display_name: `User ${uid}`, username: '' };
      if (info) members.push({ ...info, isHost: uid === jam.hostUserId, online: users.has(uid) });
    }
    const st = jam.state ? { ...jam.state } : null;
    if (st && st.playing && st.updatedAt) {
      const elapsed = Math.max(0, (Date.now() - st.updatedAt) / 1000);
      st.position = (Number(st.position) || 0) + elapsed;
      if (st.duration > 0 && st.position > st.duration) st.position = st.duration;
      st.updatedAt = Date.now();
    }
    return {
      code: jam.code,
      hostUserId: jam.hostUserId,
      members,
      state: st
    };
  }

  function broadcastJam(jam) {
    const msg = { type: 'jam', jam: jamPayload(jam), serverNow: Date.now() };
    for (const uid of jam.members) {
      broadcast(uid, msg);
    }
  }

  function leaveJam(userId) {
    const code = userJam.get(userId);
    if (!code) return;
    userJam.delete(userId);
    const jam = jams.get(code);
    if (!jam) {
      broadcast(userId, { type: 'jam', jam: null });
      return;
    }
    jam.members.delete(userId);
    broadcast(userId, { type: 'jam', jam: null });
    if (jam.members.size === 0) {
      jams.delete(code);
    } else {
      if (jam.hostUserId === userId) {
        jam.hostUserId = jam.members.values().next().value;
      }
      broadcastJam(jam);
    }
  }

  function joinOrCreateJam(client, initialState, targetCode) {
    const userId = client.userId;
    const curCode = userJam.get(userId);
    if (curCode && targetCode && curCode === targetCode) {
      const existing = jams.get(curCode);
      if (existing) {
        sendJamToUser(userId, existing);
        return existing;
      }
    }
    if (curCode) leaveJam(userId);

    let jam = targetCode ? jams.get(targetCode.toUpperCase()) : null;
    if (targetCode && !jam) return null;
    if (!jam) {
      const code = crypto.randomBytes(3).toString('hex').toUpperCase();
      const baseState = initialState || getRoom(userId).state;
      jam = {
        code,
        hostUserId: userId,
        members: new Set([userId]),
        state: baseState ? {
          ...baseState,
          updatedBy: userId,
          updatedByDeviceId: client.deviceId,
          updatedAt: Date.now()
        } : null,
        updatedAt: Date.now()
      };
      jams.set(code, jam);
    } else {
      jam.members.add(userId);
    }
    userJam.set(userId, jam.code);
    broadcastJam(jam);
    return jam;
  }

  function sendJamToUser(userId, jam) {
    broadcast(userId, { type: 'jam', jam: jamPayload(jam) });
  }

  function removeClient(client) {
    if (client.closed) return;
    client.closed = true;
    const map = users.get(client.userId);
    if (map && map.get(client.deviceId) === client) {
      map.delete(client.deviceId);
      const room = getRoom(client.userId);
      if (room.activeDeviceId === client.deviceId) {
        const next = map.values().next();
        room.activeDeviceId = next.done ? null : next.value.deviceId;
        if (room.state) {
          room.state = { ...room.state, playing: false, updatedAt: Date.now() };
          if (onStateChange) onStateChange(client.userId, client.name, room.state);
        }
      }
      if (map.size === 0) {
        users.delete(client.userId);
      } else {
        broadcastPresence(client.userId);
      }
    }
    if (!client.socket.destroyed) client.socket.destroy();
  }

  function handleMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;
    const map = users.get(client.userId);
    if (!map) return;
    const room = getRoom(client.userId);

    if (msg.type === 'rename' && typeof msg.name === 'string') {
      const clean = msg.name.trim().slice(0, 48);
      if (clean) {
        client.name = clean;
        broadcastPresence(client.userId);
        if (onStateChange) onStateChange(client.userId, client.name, room.state);
      }
    } else if (msg.type === 'state' && msg.state && typeof msg.state === 'object') {
      const s = msg.state;
      client.volume = typeof s.volume === 'number' ? Math.max(0, Math.min(1, s.volume)) : client.volume;
      client.muted = Boolean(s.muted);
      client.playing = Boolean(s.playing);
      if (!room.activeDeviceId || room.activeDeviceId === client.deviceId || client.playing) {
        room.activeDeviceId = client.deviceId;
        room.state = {
          track: s.track || null,
          queue: Array.isArray(s.queue) ? s.queue.slice(0, 200) : [],
          queueIndex: Number.isFinite(s.queueIndex) ? s.queueIndex : 0,
          position: Number.isFinite(s.position) ? Math.max(0, s.position) : 0,
          duration: Number.isFinite(s.duration) ? Math.max(0, s.duration) : 0,
          playing: client.playing,
          volume: client.volume,
          muted: client.muted,
          shuffle: Boolean(s.shuffle),
          repeat: s.repeat === 'one' || s.repeat === 'all' ? s.repeat : 'off',
          sourceDeviceId: client.deviceId,
          updatedAt: Date.now()
        };
        broadcastPresence(client.userId);
        if (onStateChange) onStateChange(client.userId, client.name, room.state);
      }
    } else if (msg.type === 'activate') {
      const targetId = typeof msg.targetDeviceId === 'string' ? msg.targetDeviceId : client.deviceId;
      if (map.has(targetId)) {
        room.activeDeviceId = targetId;
        broadcastPresence(client.userId);
        if (onStateChange) onStateChange(client.userId, client.name, room.state);
      }
    } else if (msg.type === 'transfer') {
      const targetId = typeof msg.targetDeviceId === 'string' ? msg.targetDeviceId : null;
      const target = targetId ? map.get(targetId) : null;
      if (!target) return;
      const prevId = room.activeDeviceId;
      const transferState = msg.state && typeof msg.state === 'object' ? msg.state : room.state;
      if (prevId && prevId !== targetId) {
        const prev = map.get(prevId);
        if (prev) {
          prev.playing = false;
          sendJson(prev, { type: 'command', action: 'pause', fromDeviceId: client.deviceId });
        }
      }
      room.activeDeviceId = targetId;
      if (transferState) {
        room.state = {
          ...transferState,
          sourceDeviceId: targetId,
          updatedAt: Date.now()
        };
      }
      sendJson(target, {
        type: 'command',
        action: 'takeover',
        payload: transferState || null,
        fromDeviceId: client.deviceId
      });
      broadcastPresence(client.userId);
    } else if (msg.type === 'command' && typeof msg.action === 'string') {
      const targetId = typeof msg.targetDeviceId === 'string' && msg.targetDeviceId
        ? msg.targetDeviceId
        : (room.activeDeviceId || client.deviceId);
      const target = map.get(targetId);
      if (!target) {
        sendJson(client, { type: 'error', message: 'Целевое устройство не в сети' });
        return;
      }
      sendJson(target, {
        type: 'command',
        action: msg.action.slice(0, 32),
        payload: msg.payload ?? null,
        fromDeviceId: client.deviceId,
        fromName: client.name
      });
    } else if (msg.type === 'jam_create') {
      joinOrCreateJam(client, msg.state || null, null);
    } else if (msg.type === 'jam_join') {
      let code = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
      if (!code && Number.isFinite(Number(msg.friendUserId))) {
        code = userJam.get(Number(msg.friendUserId)) || '';
      }
      if (!code) {
        sendJson(client, { type: 'error', message: 'Комната совместного прослушивания не найдена' });
        return;
      }
      const jam = joinOrCreateJam(client, null, code);
      if (!jam) {
        sendJson(client, { type: 'error', message: 'Код комнаты истёк или не найден' });
      }
    } else if (msg.type === 'jam_leave') {
      leaveJam(client.userId);
    } else if (msg.type === 'jam_sync' && msg.state && typeof msg.state === 'object') {
      const code = userJam.get(client.userId);
      const jam = code ? jams.get(code) : null;
      if (!jam) return;
      jam.state = {
        track: msg.state.track || null,
        queue: Array.isArray(msg.state.queue) ? msg.state.queue.slice(0, 100) : [],
        queueIndex: Number.isFinite(msg.state.queueIndex) ? msg.state.queueIndex : 0,
        position: Number.isFinite(msg.state.position) ? Math.max(0, msg.state.position) : 0,
        duration: Number.isFinite(msg.state.duration) ? Math.max(0, msg.state.duration) : 0,
        playing: Boolean(msg.state.playing),
        updatedBy: client.userId,
        updatedByDeviceId: client.deviceId,
        updatedAt: Date.now()
      };
      jam.updatedAt = Date.now();
      const packet = { type: 'jam_state', code: jam.code, state: jam.state, fromUserId: client.userId, serverNow: Date.now() };
      for (const uid of jam.members) {
        const umap = users.get(uid);
        if (!umap) continue;
        for (const c of umap.values()) {
          if (c !== client) sendJson(c, packet);
        }
      }
    } else if (msg.type === 'ping') {
      sendJson(client, { type: 'pong', ts: Date.now() });
    }
  }

  function handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/ws' || typeof key !== 'string') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = url.searchParams.get('token') || '';
    const user = authFromToken(token);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawDeviceId = (url.searchParams.get('deviceId') || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const deviceId = rawDeviceId || crypto.randomUUID();
    const name = (url.searchParams.get('name') || 'Устройство').trim().slice(0, 48) || 'Устройство';
    const rawKind = url.searchParams.get('kind') || 'desktop';
    const kind = rawKind === 'ios' || rawKind === 'android' || rawKind === 'web' ? rawKind : 'desktop';

    const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);

    const client = {
      socket,
      userId: user.id,
      deviceId,
      name,
      kind,
      connectedAt: Date.now(),
      volume: 0.85,
      muted: false,
      playing: false,
      alive: true,
      closed: false
    };

    let map = users.get(user.id);
    if (!map) {
      map = new Map();
      users.set(user.id, map);
    }
    const old = map.get(deviceId);
    if (old && old !== client) {
      old.closed = true;
      if (!old.socket.destroyed) old.socket.destroy();
    }
    map.set(deviceId, client);

    const room = getRoom(user.id);
    if (!room.activeDeviceId || !map.has(room.activeDeviceId)) {
      room.activeDeviceId = deviceId;
    }

    sendJson(client, {
      type: 'hello',
      deviceId,
      userId: user.id,
      activeDeviceId: room.activeDeviceId
    });
    broadcastPresence(user.id);
    const existingJamCode = userJam.get(user.id);
    if (existingJamCode && jams.has(existingJamCode)) {
      sendJson(client, { type: 'jam', jam: jamPayload(jams.get(existingJamCode)) });
    }

    let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];
    let fragSize = 0;

    socket.on('data', (chunk) => {
      client.alive = true;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;

      while (buf.length >= 2 && !client.closed) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;

        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          const bigLen = buf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            removeClient(client);
            return;
          }
          len = Number(bigLen);
          offset = 10;
        }
        if (len > MAX_FRAME_BYTES) {
          removeClient(client);
          return;
        }

        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;

        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i & 3];
          }
        }
        buf = buf.subarray(offset + maskLen + len);

        if (opcode === 0x8) {
          try { socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch {}
          removeClient(client);
          return;
        } else if (opcode === 0x9) {
          try { socket.write(encodeFrame(0xA, payload)); } catch {}
        } else if (opcode === 0xA) {
          client.alive = true;
        } else if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
          if (opcode !== 0x0) {
            fragOpcode = opcode;
            fragChunks = [payload];
            fragSize = payload.length;
          } else {
            fragChunks.push(payload);
            fragSize += payload.length;
          }
          if (fragSize > MAX_FRAME_BYTES) {
            removeClient(client);
            return;
          }
          if (fin) {
            const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
            const finalOp = fragOpcode;
            fragOpcode = 0;
            fragChunks = [];
            fragSize = 0;
            if (finalOp === 0x1) {
              handleMessage(client, full.toString('utf8'));
            }
          }
        }
      }
    });

    socket.on('close', () => removeClient(client));
    socket.on('end', () => removeClient(client));
    socket.on('error', () => removeClient(client));
  }

  const heartbeat = setInterval(() => {
    for (const map of users.values()) {
      for (const c of Array.from(map.values())) {
        if (!c.alive) {
          removeClient(c);
          continue;
        }
        c.alive = false;
        try {
          c.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
        } catch {
          removeClient(c);
        }
      }
    }
  }, 25000);
  heartbeat.unref();

  return {
    handleUpgrade,
    snapshot,
    getUserStatus(userId) {
      const online = users.has(userId);
      const room = rooms.get(userId);
      const jamCode = userJam.get(userId) || null;
      return {
        online,
        currentTrack: room?.state?.playing ? room.state.track : (room?.state?.track || null),
        playing: Boolean(room?.state?.playing),
        jamCode
      };
    },
    notifyUser(userId, msg) {
      broadcast(userId, msg);
    },
    broadcastLibraryEvent(event, payload) {
      const msg = { type: 'library', event, payload: payload || null };
      for (const map of users.values()) {
        for (const c of map.values()) sendJson(c, msg);
      }
    },
    sendMediaKey(action) {
      let target = null;
      let fallback = null;
      for (const [uid, map] of users.entries()) {
        const room = rooms.get(uid);
        for (const c of map.values()) {
          if (c.closed || c.socket.destroyed) continue;
          if (!fallback) fallback = c;
          if (c.kind === 'desktop') {
            if (room?.activeDeviceId === c.deviceId || c.playing) {
              target = c;
              break;
            }
            if (!target) target = c;
          }
        }
        if (target && target.playing) break;
      }
      const chosen = target || fallback;
      if (!chosen) return false;
      sendJson(chosen, { type: 'media_key', action });
      return true;
    },
    close() {
      clearInterval(heartbeat);
      for (const map of users.values()) {
        for (const c of map.values()) removeClient(c);
      }
    }
  };
}
