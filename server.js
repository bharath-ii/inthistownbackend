'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_DIR = path.join(__dirname, 'data');
const LEADERBOARD_FILE = path.join(DATA_DIR, 'leaderboard.json');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_HP = 520;
const RESPAWN_SECONDS = 3;

function ensureDataFile(dataFilePath) {
  const dir = path.dirname(dataFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(dataFilePath)) {
    fs.writeFileSync(dataFilePath, JSON.stringify({ players: [] }, null, 2), 'utf8');
  }
}

function loadLeaderboard(dataFilePath = LEADERBOARD_FILE) {
  ensureDataFile(dataFilePath);
  try {
    const raw = fs.readFileSync(dataFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.players) ? parsed.players : [];
  } catch {
    return [];
  }
}

function saveLeaderboard(players, dataFilePath = LEADERBOARD_FILE) {
  ensureDataFile(dataFilePath);
  const sorted = [...players].sort((a, b) => {
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (b.xp !== a.xp) return b.xp - a.xp;
    return b.damage - a.damage;
  });
  fs.writeFileSync(dataFilePath, JSON.stringify({ players: sorted }, null, 2), 'utf8');
  return sorted;
}

function upsertLeaderboardEntries(results, dataFilePath = LEADERBOARD_FILE) {
  const players = loadLeaderboard(dataFilePath);
  for (const res of results) {
    const callsign = String(res.callsign || 'PLAYER').trim().toUpperCase().slice(0, 18);
    if (!callsign) continue;
    let entry = players.find((p) => p.callsign === callsign);
    if (!entry) {
      entry = {
        callsign,
        wins: 0,
        matches: 0,
        kills: 0,
        deaths: 0,
        damage: 0,
        shotsFired: 0,
        shotsHit: 0,
        xp: 0,
        level: 1,
        favoriteWeapon: res.weaponId || 'LOCUST',
        updatedAt: new Date().toISOString()
      };
      players.push(entry);
    }
    entry.matches += 1;
    if (res.won) entry.wins += 1;
    entry.kills += Number(res.kills || 0);
    entry.deaths += Number(res.deaths || 0);
    entry.damage += Number(res.damage || 0);
    entry.shotsFired += Number(res.shotsFired || 0);
    entry.shotsHit += Number(res.shotsHit || 0);
    entry.xp += Number(res.xpEarned || 0);
    entry.level = Math.max(1, Math.floor(entry.xp / 250) + 1);
    if (res.weaponId) entry.favoriteWeapon = res.weaponId;
    entry.updatedAt = new Date().toISOString();
  }
  return saveLeaderboard(players, dataFilePath);
}

function generateRoomCode(existingRooms) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 20; attempt++) {
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    if (!existingRooms.has(code)) return code;
  }
  return 'TOWN' + Math.floor(10 + Math.random() * 89);
}

function createAmmoDrops(count = 4) {
  const drops = [];
  for (let i = 0; i < count; i++) {
    const angle = (Math.PI * 2 * i) / count + (Math.random() * 0.4 - 0.2);
    const radius = 3.2 + Math.random() * 6.5;
    drops.push({
      id: `ammo_${Date.now()}_${i}_${Math.floor(Math.random() * 999)}`,
      x: Number((Math.cos(angle) * radius).toFixed(2)),
      z: Number((Math.sin(angle) * radius).toFixed(2)),
      active: true
    });
  }
  return drops;
}

function encodeWsFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(String(payloadBuffer), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWsText(client, obj) {
  if (!client || client.closed || !client.socket || client.socket.destroyed) return;
  try {
    const data = JSON.stringify(obj);
    client.socket.write(encodeWsFrame(0x1, Buffer.from(data, 'utf8')));
  } catch {
    // Socket closed mid-write
  }
}

function createLeaderboardHtml(players, rooms) {
  const rows = players
    .map((p, idx) => {
      const acc = p.shotsFired > 0 ? Math.round((p.shotsHit / p.shotsFired) * 100) : 0;
      return `<tr>
        <td>#${idx + 1}</td>
        <td class="callsign">${escapeHtml(p.callsign)}</td>
        <td>LVL ${p.level}</td>
        <td>${p.wins}</td>
        <td>${p.kills}</td>
        <td>${p.damage}</td>
        <td>${acc}%</td>
        <td>${escapeHtml(p.favoriteWeapon || 'LOCUST')}</td>
      </tr>`;
    })
    .join('');

  const roomRows = Array.from(rooms.values())
    .map(
      (r) => `<div class="room-pill">
        <span class="code">${escapeHtml(r.code)}</span>
        <span>${escapeHtml(r.mode)}</span>
        <span>${r.players.size}/${r.maxPlayers} players</span>
        <span class="status">${escapeHtml(r.state)}</span>
      </div>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>In This Town — Standings & Live Rooms</title>
  <style>
    :root {
      --bg: #0b1629;
      --panel: #13233d;
      --accent: #2563eb;
      --cyan: #22d3ee;
      --text: #f8fafc;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; font-family: 'Segoe UI', system-ui, sans-serif; }
    body { margin: 0; background: radial-gradient(circle at top, #172d52 0%, var(--bg) 65%); color: var(--text); padding: 24px; min-height: 100vh; }
    .container { max-width: 960px; margin: 0 auto; }
    .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 12px; }
    h1 { margin: 0; letter-spacing: 2px; font-size: 28px; text-transform: uppercase; }
    .badge { background: var(--accent); padding: 6px 14px; border-radius: 6px; font-weight: 700; font-size: 13px; letter-spacing: 1px; }
    .card { background: rgba(19, 35, 61, 0.92); border: 1px solid rgba(34, 211, 238, 0.22); border-radius: 12px; padding: 18px; margin-bottom: 20px; }
    h2 { margin: 0 0 12px; font-size: 15px; letter-spacing: 1.5px; color: var(--cyan); text-transform: uppercase; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid rgba(148, 163, 184, 0.14); font-size: 14px; }
    th { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 1px; }
    .callsign { font-weight: 700; color: #fff; }
    .rooms { display: flex; flex-wrap: wrap; gap: 10px; }
    .room-pill { background: #0f1c33; border: 1px solid rgba(37, 99, 235, 0.5); border-radius: 8px; padding: 10px 14px; display: flex; gap: 12px; align-items: center; font-size: 13px; }
    .code { font-weight: 800; color: var(--cyan); letter-spacing: 1px; }
    .status { text-transform: uppercase; font-size: 11px; background: rgba(34, 211, 238, 0.15); color: var(--cyan); padding: 2px 8px; border-radius: 99px; }
    .empty { color: var(--muted); font-size: 14px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>In This Town</h1>
      <span class="badge">AR LASER TAG · STANDINGS</span>
    </div>
    <div class="card">
      <h2>Active Rooms (${rooms.size})</h2>
      <div class="rooms">${roomRows || '<span class="empty">No active rooms right now. Host a match from the app!</span>'}</div>
    </div>
    <div class="card">
      <h2>Global Standings</h2>
      ${
        players.length > 0
          ? `<table>
              <thead><tr><th>Rank</th><th>Player</th><th>Level</th><th>Wins</th><th>Tags</th><th>Damage</th><th>Accuracy</th><th>Weapon</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>`
          : '<p class="empty">No completed matches recorded yet.</p>'
      }
    </div>
  </div>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function createGameServer(options = {}) {
  const port = options.port !== undefined ? options.port : DEFAULT_PORT;
  const leaderboardPath = options.leaderboardPath || LEADERBOARD_FILE;
  const startedAt = Date.now();

  const clients = new Map();
  const rooms = new Map();
  let nextClientId = 1;

  function broadcastToRoom(room, payload, exceptClientId = null) {
    for (const [cid] of room.players) {
      if (exceptClientId && cid === exceptClientId) continue;
      const client = clients.get(cid);
      if (client) sendWsText(client, payload);
    }
  }

  function serializeRoomState(room) {
    const players = [];
    for (const [, p] of room.players) {
      const accuracy = p.shotsFired > 0 ? Math.round((p.shotsHit / p.shotsFired) * 100) : 0;
      players.push({
        id: p.id,
        callsign: p.callsign,
        team: p.team,
        weaponId: p.weaponId,
        hp: p.hp,
        maxHp: MAX_HP,
        shield: p.shield,
        kills: p.kills,
        deaths: p.deaths,
        damage: p.damage,
        shotsFired: p.shotsFired,
        shotsHit: p.shotsHit,
        accuracy,
        alive: p.alive,
        isHost: p.id === room.hostId
      });
    }
    return {
      type: 'room_state',
      roomCode: room.code,
      mode: room.mode,
      state: room.state,
      maxPlayers: room.maxPlayers,
      matchDurationSec: room.matchDurationSec,
      remainingSec: room.remainingSec,
      hostId: room.hostId,
      players,
      ammoDrops: room.ammoDrops
    };
  }

  function finishMatch(room, reason = 'time_up') {
    if (!room || room.state !== 'playing') return;
    room.state = 'finished';
    room.matchGeneration = (room.matchGeneration || 0) + 1;
    if (room.timerInterval) {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
    }

    const playerList = Array.from(room.players.values());
    playerList.sort((a, b) => {
      if (b.kills !== a.kills) return b.kills - a.kills;
      return b.damage - a.damage;
    });

    let winningTeam = null;
    if (room.mode === 'TEAMS') {
      const redScore = playerList.filter((p) => p.team === 'RED').reduce((s, p) => s + p.kills, 0);
      const blueScore = playerList.filter((p) => p.team === 'BLUE').reduce((s, p) => s + p.kills, 0);
      winningTeam = redScore >= blueScore ? 'RED' : 'BLUE';
    }

    const topWinnerId = playerList[0] ? playerList[0].id : null;
    const matchResults = playerList.map((p, index) => {
      const won = room.mode === 'TEAMS' ? p.team === winningTeam : p.id === topWinnerId;
      const accuracy = p.shotsFired > 0 ? Math.round((p.shotsHit / p.shotsFired) * 100) : 0;
      const xpEarned = (won ? 120 : 40) + p.kills * 25 + Math.floor(p.damage / 50);
      const coinsEarned = (won ? 80 : 25) + p.kills * 15;
      return {
        id: p.id,
        callsign: p.callsign,
        team: p.team,
        weaponId: p.weaponId,
        rank: index + 1,
        won,
        kills: p.kills,
        deaths: p.deaths,
        damage: p.damage,
        shotsFired: p.shotsFired,
        shotsHit: p.shotsHit,
        accuracy,
        xpEarned,
        coinsEarned,
        dropsEarned: won ? 1 : 0
      };
    });

    upsertLeaderboardEntries(matchResults, leaderboardPath);

    broadcastToRoom(room, {
      type: 'match_ended',
      roomCode: room.code,
      mode: room.mode,
      reason,
      playerCount: matchResults.length,
      results: matchResults
    });
    broadcastToRoom(room, serializeRoomState(room));
  }

  function startRoomMatch(room) {
    if (room.timerInterval) {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
    }
    room.state = 'playing';
    room.matchGeneration = (room.matchGeneration || 0) + 1;
    room.remainingSec = room.matchDurationSec;
    room.ammoDrops = createAmmoDrops(4);

    for (const [, p] of room.players) {
      p.hp = MAX_HP;
      p.shield = 0;
      p.kills = 0;
      p.deaths = 0;
      p.damage = 0;
      p.shotsFired = 0;
      p.shotsHit = 0;
      p.alive = true;
    }

    broadcastToRoom(room, {
      type: 'match_started',
      roomCode: room.code,
      mode: room.mode,
      durationSec: room.matchDurationSec,
      ammoDrops: room.ammoDrops
    });
    broadcastToRoom(room, serializeRoomState(room));

    room.timerInterval = setInterval(() => {
      if (room.state !== 'playing') {
        clearInterval(room.timerInterval);
        room.timerInterval = null;
        return;
      }
      room.remainingSec -= 1;
      if (room.remainingSec <= 0) {
        room.remainingSec = 0;
        finishMatch(room, 'time_up');
      } else if (room.remainingSec % 5 === 0 || room.remainingSec <= 10) {
        broadcastToRoom(room, {
          type: 'match_timer',
          remainingSec: room.remainingSec
        });
      }
    }, 1000);
  }

  function removeClientFromRoom(client) {
    if (!client.roomCode) return;
    const room = rooms.get(client.roomCode);
    client.roomCode = null;
    if (!room) return;

    room.players.delete(client.id);
    if (room.players.size === 0) {
      if (room.timerInterval) clearInterval(room.timerInterval);
      rooms.delete(room.code);
      return;
    }
    if (room.hostId === client.id) {
      room.hostId = room.players.keys().next().value;
    }
    broadcastToRoom(room, serializeRoomState(room));
  }

  function handleWsMessage(client, rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      sendWsText(client, { type: 'error', message: 'Invalid JSON payload' });
      return;
    }

    switch (msg.type) {
      case 'ping': {
        sendWsText(client, { type: 'pong', time: Date.now() });
        break;
      }

      case 'host_room': {
        removeClientFromRoom(client);
        const mode = ['FREE FOR ALL', 'TEAMS', 'SOLO'].includes(msg.mode) ? msg.mode : 'FREE FOR ALL';
        const code = generateRoomCode(rooms);
        const callsign = String(msg.callsign || `PLAYER_${client.id}`).trim().toUpperCase().slice(0, 18);
        const matchDurationSec = Math.max(20, Math.min(600, parseInt(msg.matchDurationSec || '90', 10) || 90));
        const maxPlayers = mode === 'SOLO' ? 1 : Math.max(2, Math.min(8, parseInt(msg.maxPlayers || '6', 10) || 6));

        const room = {
          code,
          mode,
          state: 'lobby',
          matchGeneration: 0,
          hostId: client.id,
          maxPlayers,
          matchDurationSec,
          remainingSec: matchDurationSec,
          players: new Map(),
          ammoDrops: [],
          lastPoseBroadcastAt: 0,
          timerInterval: null
        };

        room.players.set(client.id, {
          id: client.id,
          callsign,
          team: mode === 'TEAMS' ? 'RED' : 'FFA',
          weaponId: msg.weaponId || 'LOCUST',
          hp: MAX_HP,
          shield: 0,
          kills: 0,
          deaths: 0,
          damage: 0,
          shotsFired: 0,
          shotsHit: 0,
          alive: true,
          pose: null
        });

        rooms.set(code, room);
        client.roomCode = code;
        client.callsign = callsign;

        sendWsText(client, {
          type: 'room_joined',
          roomCode: code,
          playerId: client.id,
          isHost: true
        });
        broadcastToRoom(room, serializeRoomState(room));
        break;
      }

      case 'join_room': {
        const code = String(msg.roomCode || '').trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          sendWsText(client, { type: 'error', message: `Room ${code} not found` });
          return;
        }
        if (room.state !== 'lobby') {
          sendWsText(client, { type: 'error', message: `Room ${code} already in progress — wait for next lobby` });
          return;
        }
        if (room.players.size >= room.maxPlayers) {
          sendWsText(client, { type: 'error', message: `Room ${code} is full` });
          return;
        }
        removeClientFromRoom(client);
        const baseCallsign = String(msg.callsign || `PLAYER_${client.id}`).trim().toUpperCase().slice(0, 18) || `PLAYER_${client.id}`;
        let callsign = baseCallsign;
        const existingNames = new Set(Array.from(room.players.values()).map((p) => p.callsign));
        let suffix = 2;
        while (existingNames.has(callsign)) {
          const tail = `_${suffix++}`;
          callsign = baseCallsign.slice(0, Math.max(1, 18 - tail.length)) + tail;
        }
        const redCount = Array.from(room.players.values()).filter((p) => p.team === 'RED').length;
        const blueCount = Array.from(room.players.values()).filter((p) => p.team === 'BLUE').length;
        const team = room.mode === 'TEAMS' ? (redCount <= blueCount ? 'RED' : 'BLUE') : 'FFA';

        room.players.set(client.id, {
          id: client.id,
          callsign,
          team,
          weaponId: msg.weaponId || 'LOCUST',
          hp: MAX_HP,
          shield: 0,
          kills: 0,
          deaths: 0,
          damage: 0,
          shotsFired: 0,
          shotsHit: 0,
          alive: true,
          pose: null
        });

        client.roomCode = code;
        client.callsign = callsign;

        sendWsText(client, {
          type: 'room_joined',
          roomCode: code,
          playerId: client.id,
          isHost: room.hostId === client.id
        });
        broadcastToRoom(room, serializeRoomState(room));
        break;
      }

      case 'select_weapon': {
        const room = rooms.get(client.roomCode);
        if (!room) return;
        const player = room.players.get(client.id);
        if (!player) return;
        player.weaponId = String(msg.weaponId || 'LOCUST');
        broadcastToRoom(room, serializeRoomState(room));
        break;
      }

      case 'start_match': {
        const room = rooms.get(client.roomCode);
        if (!room || room.hostId !== client.id) return;
        startRoomMatch(room);
        break;
      }

      case 'run_it_back': {
        const room = rooms.get(client.roomCode);
        if (!room) return;
        startRoomMatch(room);
        break;
      }

      case 'player_miss': {
        const room = rooms.get(client.roomCode);
        if (!room || room.state !== 'playing') return;
        const shooter = room.players.get(client.id);
        if (shooter && shooter.alive) {
          shooter.shotsFired += 1;
        }
        break;
      }

      case 'player_pose': {
        const room = rooms.get(client.roomCode);
        if (!room) return;
        const player = room.players.get(client.id);
        if (!player) return;

        const hasGps = Boolean(msg.hasGps) && Number.isFinite(Number(msg.lat)) && Number.isFinite(Number(msg.lon));
        const lat = hasGps ? Math.max(-90, Math.min(90, Number(msg.lat))) : 0;
        const lon = hasGps ? Math.max(-180, Math.min(180, Number(msg.lon))) : 0;
        const accuracyMeters = Number.isFinite(Number(msg.accuracyMeters)) ? Math.max(0, Math.min(500, Number(msg.accuracyMeters))) : 999;
        const hasHeading = Boolean(msg.hasHeading) && Number.isFinite(Number(msg.headingDeg));
        const headingDeg = hasHeading ? (((Number(msg.headingDeg) % 360) + 360) % 360) : 0;
        const hasOutfitColor = Boolean(msg.hasOutfitColor);
        const outfitR = hasOutfitColor ? Math.max(0, Math.min(255, Math.round(Number(msg.outfitR) || 0))) : 0;
        const outfitG = hasOutfitColor ? Math.max(0, Math.min(255, Math.round(Number(msg.outfitG) || 0))) : 0;
        const outfitB = hasOutfitColor ? Math.max(0, Math.min(255, Math.round(Number(msg.outfitB) || 0))) : 0;

        player.pose = {
          hasGps,
          lat,
          lon,
          accuracyMeters,
          hasHeading,
          headingDeg,
          hasOutfitColor,
          outfitR,
          outfitG,
          outfitB
        };

        const now = Date.now();
        if (now - (room.lastPoseBroadcastAt || 0) >= 180) {
          room.lastPoseBroadcastAt = now;
          const poses = [];
          for (const [, p] of room.players) {
            const ps = p.pose || {};
            poses.push({
              id: p.id,
              callsign: p.callsign,
              team: p.team,
              alive: p.alive,
              hasGps: Boolean(ps.hasGps),
              lat: ps.lat || 0,
              lon: ps.lon || 0,
              accuracyMeters: ps.accuracyMeters ?? 999,
              hasHeading: Boolean(ps.hasHeading),
              headingDeg: ps.headingDeg || 0,
              hasOutfitColor: Boolean(ps.hasOutfitColor),
              outfitR: ps.outfitR || 0,
              outfitG: ps.outfitG || 0,
              outfitB: ps.outfitB || 0
            });
          }
          broadcastToRoom(room, { type: 'room_poses', poses });
        }
        break;
      }

      case 'player_shoot_hit': {
        const room = rooms.get(client.roomCode);
        if (!room || room.state !== 'playing') return;
        const shooter = room.players.get(client.id);
        if (!shooter || !shooter.alive) return;

        shooter.shotsFired += 1;

        const hasExplicitTarget = (Number(msg.targetId) > 0) || Boolean(msg.targetCallsign);
        let target = null;
        if (Number(msg.targetId) > 0) {
          target = room.players.get(Number(msg.targetId));
          if (target && target.id === shooter.id) target = null;
        }
        if (!target && msg.targetCallsign) {
          const wanted = String(msg.targetCallsign).trim().toUpperCase();
          target = Array.from(room.players.values()).find((p) => p.id !== shooter.id && p.callsign === wanted);
        }
        if (!target && !hasExplicitTarget) {
          const candidates = Array.from(room.players.values()).filter(
            (p) => p.id !== shooter.id && p.alive && (room.mode !== 'TEAMS' || p.team !== shooter.team)
          );
          target = candidates[0] || null;
        }

        if (!target || !target.alive) return;
        if (room.mode === 'TEAMS' && shooter.team === target.team) return;

        shooter.shotsHit += 1;
        const baseDamage = Math.max(1, Math.min(350, parseInt(msg.damage || '36', 10) || 36));
        shooter.damage += baseDamage;

        let remainingDmg = baseDamage;
        if (target.shield > 0) {
          const absorbed = Math.min(target.shield, remainingDmg);
          target.shield -= absorbed;
          remainingDmg -= absorbed;
        }
        target.hp = Math.max(0, target.hp - remainingDmg);

        broadcastToRoom(room, {
          type: 'player_damaged',
          attackerId: shooter.id,
          attackerCallsign: shooter.callsign,
          targetId: target.id,
          targetCallsign: target.callsign,
          damage: baseDamage,
          isHeadshot: Boolean(msg.isHeadshot),
          targetHp: target.hp,
          targetShield: target.shield
        });

        if (target.hp <= 0) {
          target.alive = false;
          target.deaths += 1;
          shooter.kills += 1;

          broadcastToRoom(room, {
            type: 'player_tagged',
            attackerId: shooter.id,
            attackerCallsign: shooter.callsign,
            attackerWeapon: shooter.weaponId,
            targetId: target.id,
            targetCallsign: target.callsign,
            respawnSec: RESPAWN_SECONDS
          });

          const matchGen = room.matchGeneration;
          setTimeout(() => {
            if (!rooms.has(room.code) || room.state !== 'playing' || room.matchGeneration !== matchGen) return;
            const currentTarget = room.players.get(target.id);
            if (!currentTarget) return;
            currentTarget.hp = MAX_HP;
            currentTarget.shield = 0;
            currentTarget.alive = true;
            broadcastToRoom(room, serializeRoomState(room));
          }, RESPAWN_SECONDS * 1000);
        }

        broadcastToRoom(room, serializeRoomState(room));
        break;
      }

      case 'use_tactical': {
        const room = rooms.get(client.roomCode);
        if (!room || room.state !== 'playing') return;
        const player = room.players.get(client.id);
        if (!player || !player.alive) return;

        const tacticalId = String(msg.tacticalId || '').toLowerCase();
        if (tacticalId === 'medkit') {
          player.hp = Math.min(MAX_HP, player.hp + 160);
        } else if (tacticalId === 'shield') {
          player.shield = Math.min(200, player.shield + 120);
        } else if (tacticalId === 'flash') {
          broadcastToRoom(
            room,
            {
              type: 'tactical_flash',
              attackerId: player.id,
              attackerCallsign: player.callsign
            },
            player.id
          );
        }
        broadcastToRoom(room, serializeRoomState(room));
        break;
      }

      case 'pickup_ammo': {
        const room = rooms.get(client.roomCode);
        if (!room || room.state !== 'playing') return;
        const drop = room.ammoDrops.find((d) => d.id === msg.dropId && d.active);
        if (!drop) return;
        drop.active = false;

        broadcastToRoom(room, {
          type: 'ammo_picked_up',
          dropId: drop.id,
          playerId: client.id,
          playerCallsign: client.callsign
        });

        const matchGen = room.matchGeneration;
        setTimeout(() => {
          if (!rooms.has(room.code) || room.state !== 'playing' || room.matchGeneration !== matchGen) return;
          const fresh = createAmmoDrops(1)[0];
          room.ammoDrops = room.ammoDrops.filter((d) => d.active).concat(fresh);
          broadcastToRoom(room, serializeRoomState(room));
        }, 5000);

        broadcastToRoom(room, serializeRoomState(room));
        break;
      }

      case 'end_match': {
        const room = rooms.get(client.roomCode);
        if (!room) return;
        finishMatch(room, 'manual');
        break;
      }

      default:
        sendWsText(client, { type: 'error', message: `Unknown message type: ${msg.type}` });
    }
  }

  function attachWsParser(client) {
    let buffer = Buffer.alloc(0);
    let fragChunks = [];
    let fragActive = false;

    client.socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const firstByte = buffer[0];
        const secondByte = buffer[1];
        const fin = (firstByte & 0x80) !== 0;
        const opcode = firstByte & 0x0f;
        const masked = (secondByte & 0x80) !== 0;
        let payloadLen = secondByte & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }

        if (payloadLen > 1000000) {
          client.closed = true;
          client.socket.destroy();
          return;
        }

        const maskSize = masked ? 4 : 0;
        if (buffer.length < offset + maskSize + payloadLen) return;

        let maskKey = null;
        if (masked) {
          maskKey = buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        buffer = buffer.subarray(offset + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i % 4];
          }
        }

        if (opcode === 0x8) {
          client.closed = true;
          try {
            client.socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          } catch {}
          client.socket.end();
          return;
        }
        if (opcode === 0x9) {
          try {
            client.socket.write(encodeWsFrame(0xA, payload));
          } catch {}
          continue;
        }
        if (opcode === 0x1) {
          if (fin) {
            fragChunks = [];
            fragActive = false;
            handleWsMessage(client, payload.toString('utf8'));
          } else {
            fragChunks = [payload];
            fragActive = true;
          }
        } else if (opcode === 0x0 && fragActive) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            fragChunks = [];
            fragActive = false;
            handleWsMessage(client, full.toString('utf8'));
          }
        }
      }
    });

    const cleanup = () => {
      if (client.closed) {
        clients.delete(client.id);
        removeClientFromRoom(client);
        return;
      }
      client.closed = true;
      clients.delete(client.id);
      removeClientFromRoom(client);
    };

    client.socket.on('close', cleanup);
    client.socket.on('error', cleanup);
  }

  const httpServer = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/health' || urlPath === '/api/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(
        JSON.stringify({
          ok: true,
          game: 'In This Town',
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          activeRooms: rooms.size,
          connectedPlayers: clients.size
        })
      );
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/leaderboard') {
      const players = loadLeaderboard(leaderboardPath);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ players }));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/leaderboard') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
        if (body.length > 100000) req.destroy();
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          const entries = Array.isArray(parsed.results) ? parsed.results : [parsed];
          const updated = upsertLeaderboardEntries(entries, leaderboardPath);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, players: updated }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        }
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/rooms') {
      const roomList = Array.from(rooms.values()).map((r) => ({
        code: r.code,
        mode: r.mode,
        state: r.state,
        players: r.players.size,
        maxPlayers: r.maxPlayers
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ rooms: roomList }));
      return;
    }

    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/leaderboard')) {
      const players = loadLeaderboard(leaderboardPath);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(createLeaderboardHtml(players, rooms));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  httpServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const acceptKey = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
        '\r\n'
      ].join('\r\n')
    );

    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    const clientId = nextClientId++;
    const client = {
      id: clientId,
      socket,
      roomCode: null,
      callsign: `PLAYER_${clientId}`,
      closed: false
    };
    clients.set(clientId, client);
    attachWsParser(client);
    sendWsText(client, { type: 'welcome', clientId, game: 'In This Town' });
  });

  return {
    start(listenPort = port) {
      return new Promise((resolve) => {
        httpServer.listen(listenPort, '0.0.0.0', () => {
          resolve(httpServer.address().port);
        });
      });
    },
    stop() {
      for (const room of rooms.values()) {
        if (room.timerInterval) clearInterval(room.timerInterval);
      }
      for (const client of clients.values()) {
        try {
          client.socket.destroy();
        } catch {}
      }
      return new Promise((resolve) => httpServer.close(() => resolve()));
    }
  };
}

if (require.main === module) {
  const srv = createGameServer();
  srv.start().then((actualPort) => {
    console.log(`[In This Town] Multiplayer & Leaderboard server listening on http://0.0.0.0:${actualPort}`);
    console.log(`[In This Town] WebSocket endpoint: ws://localhost:${actualPort}/ws`);
    console.log(`[In This Town] Health endpoint: http://localhost:${actualPort}/health`);
    console.log(`[In This Town] Standings dashboard: http://localhost:${actualPort}/leaderboard`);
  });
}

module.exports = { createGameServer, upsertLeaderboardEntries, loadLeaderboard };
