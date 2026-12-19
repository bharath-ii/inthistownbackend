'use strict';

const assert = require('assert');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createGameServer } = require('./server');

function httpRequest(port, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {}
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function connectTestWs(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const key = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buffer = Buffer.alloc(0);
    const messages = [];
    const waiters = [];

    function dispatch(msg) {
      if (waiters.length > 0) {
        const next = waiters.shift();
        next(msg);
      } else {
        messages.push(msg);
      }
    }

    socket.on('connect', () => {
      socket.write(
        [
          'GET /ws HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n'
        ].join('\r\n')
      );
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const idx = buffer.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upgraded = true;
        buffer = buffer.subarray(idx + 4);
        resolve(client);
      }

      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        let len = buffer[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + len) return;
        const payload = buffer.subarray(offset, offset + len);
        buffer = buffer.subarray(offset + len);
        if (opcode === 0x1) {
          dispatch(JSON.parse(payload.toString('utf8')));
        }
      }
    });

    socket.on('error', reject);

    const client = {
      send(obj) {
        const payload = Buffer.from(JSON.stringify(obj), 'utf8');
        const mask = crypto.randomBytes(4);
        const header =
          payload.length < 126
            ? Buffer.from([0x81, 0x80 | payload.length])
            : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
        const masked = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
        socket.write(Buffer.concat([header, mask, masked]));
      },
      nextMessage(predicate = () => true, timeoutMs = 3000) {
        for (let i = 0; i < messages.length; i++) {
          if (predicate(messages[i])) {
            return Promise.resolve(messages.splice(i, 1)[0]);
          }
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
          function check(msg) {
            if (predicate(msg)) {
              clearTimeout(timer);
              res(msg);
            } else {
              messages.push(msg);
              waiters.push(check);
            }
          }
          waiters.push(check);
        });
      },
      close() {
        socket.destroy();
      }
    };
  });
}

async function runTests() {
  const tmpFile = path.join(os.tmpdir(), `in_this_town_lb_${Date.now()}.json`);
  const server = createGameServer({ port: 0, leaderboardPath: tmpFile });
  const port = await server.start(0);

  try {
    const health = await httpRequest(port, 'GET', '/api/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(JSON.parse(health.body).game, 'In This Town');

    const rootHealth = await httpRequest(port, 'GET', '/health');
    assert.strictEqual(rootHealth.status, 200);
    assert.strictEqual(JSON.parse(rootHealth.body).ok, true);

    const headHealth = await httpRequest(port, 'HEAD', '/health');
    assert.strictEqual(headHealth.status, 200);

    const host = await connectTestWs(port);
    const guest = await connectTestWs(port);

    await host.nextMessage((m) => m.type === 'welcome');
    await guest.nextMessage((m) => m.type === 'welcome');

    host.send({ type: 'host_room', callsign: 'ALLIF', mode: 'FREE FOR ALL', weaponId: 'LOCUST', matchDurationSec: 60 });
    const joinedHost = await host.nextMessage((m) => m.type === 'room_joined');
    assert.ok(joinedHost.roomCode && joinedHost.roomCode.length >= 4);

    guest.send({ type: 'join_room', roomCode: joinedHost.roomCode, callsign: 'ABBY', weaponId: 'VIPER' });
    const joinedGuest = await guest.nextMessage((m) => m.type === 'room_joined');
    assert.strictEqual(joinedGuest.roomCode, joinedHost.roomCode);

    host.send({ type: 'start_match' });
    const started = await guest.nextMessage((m) => m.type === 'match_started');
    assert.strictEqual(started.ammoDrops.length, 4);

    host.send({ type: 'player_shoot_hit', targetCallsign: 'ABBY', damage: 260, isHeadshot: true });
    const dmg1 = await guest.nextMessage((m) => m.type === 'player_damaged');
    assert.strictEqual(dmg1.targetHp, 260);

    host.send({ type: 'player_shoot_hit', targetCallsign: 'ABBY', damage: 260, isHeadshot: true });
    const tagged = await guest.nextMessage((m) => m.type === 'player_tagged');
    assert.strictEqual(tagged.attackerCallsign, 'ALLIF');
    assert.strictEqual(tagged.targetCallsign, 'ABBY');

    host.send({ type: 'end_match' });
    const ended = await host.nextMessage((m) => m.type === 'match_ended');
    assert.strictEqual(ended.results[0].callsign, 'ALLIF');
    assert.strictEqual(ended.results[0].won, true);
    assert.strictEqual(ended.results[0].damage, 520);

    const lbRes = await httpRequest(port, 'GET', '/api/leaderboard');
    const lb = JSON.parse(lbRes.body);
    assert.strictEqual(lb.players.length, 2);
    assert.strictEqual(lb.players[0].callsign, 'ALLIF');

    const htmlRes = await httpRequest(port, 'GET', '/leaderboard');
    assert.strictEqual(htmlRes.status, 200);
    assert.ok(htmlRes.body.includes('In This Town'));

    host.close();
    guest.close();
    console.log('ALL SERVER TESTS PASSED');
  } finally {
    await server.stop();
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
