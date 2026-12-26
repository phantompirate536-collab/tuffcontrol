'use strict';

// The PC side of the control channel. One WebSocket per connected TuffClient,
// a four-state-free map of pc name -> enabled | disabled | locked, and a small
// JSON file so a restart inside the same instance keeps the states.
//
// Protocol (text frames, compact JSON, no spaces):
//   PC -> server  {"type":"hello","pc":"<name>","key":"<CLIENT_KEY>"}   first frame
//   PC -> server  {"type":"pong"}                                       answer to server ping
//   PC -> server  {"type":"ping"}                                       optional; server answers pong
//   server -> PC  {"type":"state","state":"enabled|disabled|locked"}    on hello and on change
//   server -> PC  {"type":"ping"}                                       every 20 s

const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const STATES = new Set(['enabled', 'disabled', 'locked']);
const HELLO_TIMEOUT_MS = 10000;
const STALE_AFTER_MS = 70000; // client pings every 25 s, server pings every 20 s
const PING_EVERY_MS = 20000;

// PC names are what an admin types in Discord and what the client sends, so
// keep them to plain printable ASCII. The client's own name is not trusted.
function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/[^\w .\-()]/g, '').slice(0, 32);
}

function sameKey(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class Relay {
  constructor({ clientKey, stateFile }) {
    this.clientKey = String(clientKey || '');
    this.stateFile = stateFile || '';
    this.states = new Map(); // pc -> 'enabled' | 'disabled' | 'locked'
    this.sockets = new Map(); // pc -> WebSocket
    this.lastSeen = new Map(); // pc -> epoch ms
    this.timers = [];
    this.wss = null;
    this.load();
  }

  load() {
    if (!this.stateFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      for (const [name, state] of Object.entries(raw || {})) {
        const pc = cleanName(name);
        if (pc && STATES.has(state)) this.states.set(pc, state);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[relay] could not read state file:', err.message);
    }
  }

  save() {
    if (!this.stateFile) return;
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify(Object.fromEntries(this.states)));
    } catch (err) {
      // A full or read-only disk must not take the relay down; the client
      // caches the locked/disabled state on its own side too.
      console.error('[relay] could not write state file:', err.message);
    }
  }

  stateOf(pc) {
    return this.states.get(pc) || 'enabled';
  }

  online(pc) {
    const ws = this.sockets.get(pc);
    return !!ws && ws.readyState === WebSocket.OPEN;
  }

  names() {
    const all = new Set([...this.states.keys(), ...this.sockets.keys()]);
    return [...all].sort((a, b) => a.localeCompare(b));
  }

  list() {
    return this.names().map((name) => ({
      name,
      state: this.stateOf(name),
      online: this.online(name),
    }));
  }

  send(pc, obj) {
    const ws = this.sockets.get(pc);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  setState(pc, state) {
    if (!STATES.has(state)) return false;
    this.states.set(pc, state);
    this.save();
    this.send(pc, { type: 'state', state });
    return true;
  }

  attach(server, { path: wsPath = '/ws' } = {}) {
    const wss = new WebSocketServer({ server, path: wsPath, maxPayload: 4096 });
    this.wss = wss;

    wss.on('connection', (ws, req) => {
      let pc = null;
      const helloTimer = setTimeout(() => ws.close(1008, 'hello timeout'), HELLO_TIMEOUT_MS);

      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          ws.close(1003, 'text only');
          return;
        }
        let msg;
        try {
          msg = JSON.parse(data.toString('utf8'));
        } catch {
          ws.close(1007, 'bad json');
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (!pc) {
          if (msg.type !== 'hello' || !this.clientKey || !sameKey(msg.key, this.clientKey)) {
            ws.close(1008, 'bad hello');
            return;
          }
          const name = cleanName(msg.pc);
          if (!name) {
            ws.close(1008, 'bad pc name');
            return;
          }
          clearTimeout(helloTimer);
          pc = name;
          const old = this.sockets.get(pc);
          if (old && old !== ws) old.close(4000, 'replaced');
          this.sockets.set(pc, ws);
          this.lastSeen.set(pc, Date.now());
          ws.send(JSON.stringify({ type: 'state', state: this.stateOf(pc) }));
          const from = req && req.socket ? req.socket.remoteAddress : 'unknown';
          console.log(`[relay] ${pc} connected from ${from} (state ${this.stateOf(pc)})`);
          return;
        }

        this.lastSeen.set(pc, Date.now());
        if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      });

      ws.on('close', () => {
        clearTimeout(helloTimer);
        if (pc && this.sockets.get(pc) === ws) {
          this.sockets.delete(pc);
          this.lastSeen.set(pc, Date.now());
          console.log(`[relay] ${pc} disconnected`);
        }
      });

      ws.on('error', (err) => {
        console.error('[relay] socket error:', err.message);
      });
    });

    // Server pings keep traffic flowing both ways: the client's pong is the
    // inbound WebSocket message Render counts as activity, so a connected PC
    // also keeps the free service awake.
    this.timers.push(
      setInterval(() => {
        for (const ws of this.sockets.values()) {
          if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
        }
      }, PING_EVERY_MS)
    );

    this.timers.push(
      setInterval(() => {
        const cutoff = Date.now() - STALE_AFTER_MS;
        for (const [name, ws] of this.sockets) {
          if ((this.lastSeen.get(name) || 0) < cutoff) {
            try {
              ws.terminate();
            } catch {
              /* already gone */
            }
          }
        }
      }, PING_EVERY_MS)
    );

    return wss;
  }

  close() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    for (const ws of this.sockets.values()) {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    }
    this.sockets.clear();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        /* already closed */
      }
      this.wss = null;
    }
  }
}

module.exports = { Relay, cleanName };
