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
      sendRawFrame(opcode, fin, payloadBuf) {
        const mask = crypto.randomBytes(4);
        const firstByte = (fin ? 0x80 : 0x00) | opcode;
        const header =
          payloadBuf.length < 126
            ? Buffer.from([firstByte, 0x80 | payloadBuf.length])
            : Buffer.from([firstByte, 0x80 | 126, (payloadBuf.length >> 8) & 0xff, payloadBuf.length & 0xff]);
        const masked = Buffer.alloc(payloadBuf.length);
        for (let i = 0; i < payloadBuf.length; i++) masked[i] = payloadBuf[i] ^ mask[i % 4];
        socket.write(Buffer.concat([header, mask, masked]));
      },
      send(obj) {
        this.sendRawFrame(0x1, true, Buffer.from(JSON.stringify(obj), 'utf8'));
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

    // Shooting a dead target must NOT inflate shotsHit (2 hits / 3 shots fired = 67% acc)
    host.send({ type: 'player_shoot_hit', targetCallsign: 'ABBY', damage: 100, isHeadshot: false });
    await new Promise((r) => setTimeout(r, 80));

    // Late join during active match must be rejected cleanly
    const lateJoiner = await connectTestWs(port);
    await lateJoiner.nextMessage((m) => m.type === 'welcome');
    lateJoiner.send({ type: 'join_room', roomCode: joinedHost.roomCode, callsign: 'ALLIF', weaponId: 'LOCUST' });
    const lateErr = await lateJoiner.nextMessage((m) => m.type === 'error');
    assert.ok(lateErr.message.includes('already in progress'));
    lateJoiner.close();

    // Fragmented WebSocket frame (FIN=false + continuation 0x0 FIN=true)
    const fragJson = Buffer.from(JSON.stringify({ type: 'ping' }), 'utf8');
    const mid = Math.floor(fragJson.length / 2);
    host.sendRawFrame(0x1, false, fragJson.subarray(0, mid));
    host.sendRawFrame(0x0, true, fragJson.subarray(mid));
    await host.nextMessage((m) => m.type === 'pong');

    // Player pose / GPS + compass + outfit color sync
    host.send({
      type: 'player_pose',
      hasGps: true,
      lat: 12.9716,
      lon: 77.5946,
      accuracyMeters: 5.5,
      hasHeading: true,
      headingDeg: 90,
      hasOutfitColor: true,
      outfitR: 25,
      outfitG: 25,
      outfitB: 30
    });
    const posesMsg = await guest.nextMessage((m) => m.type === 'room_poses');
    const hostPose = posesMsg.poses.find((p) => p.callsign === 'ALLIF');
    assert.ok(hostPose && hostPose.hasGps && hostPose.hasOutfitColor);
    assert.strictEqual(hostPose.headingDeg, 90);

    // Explicit invalid targetId must NOT fall back to damaging another player
    host.send({ type: 'player_shoot_hit', targetId: 99999, damage: 100, isHeadshot: false });
    await new Promise((r) => setTimeout(r, 80));

    host.send({ type: 'end_match' });
    const ended = await host.nextMessage((m) => m.type === 'match_ended');
    assert.strictEqual(ended.results[0].callsign, 'ALLIF');
    assert.strictEqual(ended.results[0].won, true);
    assert.strictEqual(ended.results[0].damage, 520);
    assert.strictEqual(ended.results[0].shotsHit, 2);
    assert.strictEqual(ended.results[0].shotsFired, 4);

    // Duplicate callsigns in a new lobby must be deduplicated cleanly
    const h2 = await connectTestWs(port);
    const g2 = await connectTestWs(port);
    await h2.nextMessage((m) => m.type === 'welcome');
    await g2.nextMessage((m) => m.type === 'welcome');
    h2.send({ type: 'host_room', callsign: 'PLAYER', mode: 'FREE FOR ALL', weaponId: 'LOCUST', matchDurationSec: 60 });
    const r2 = await h2.nextMessage((m) => m.type === 'room_joined');
    g2.send({ type: 'join_room', roomCode: r2.roomCode, callsign: 'PLAYER', weaponId: 'LOCUST' });
    const st2 = await g2.nextMessage((m) => m.type === 'room_state' && m.players.length === 2);
    assert.notStrictEqual(st2.players[0].callsign, st2.players[1].callsign);
    h2.close();
    g2.close();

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
