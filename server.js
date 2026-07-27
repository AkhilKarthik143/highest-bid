const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// The ratings roster and the season box-score file are deliberately separate.
// Expose only this single source file rather than the rest of the archive.
// All app-owned data lives under public/archive so a cloned or moved project
// remains self-contained. Legacy notebooks and old prototypes stay there too,
// but only this explicitly named CSV is served to the game.
const seasonStatsFile = path.join(__dirname, 'public', 'archive', 'nba_player_stats_2026.csv');
app.get('/data/nba_player_stats_2026.csv', (req, res, next) => {
  res.sendFile(seasonStatsFile, err => {
    if (err && !res.headersSent) next(err);
  });
});

function normalizePlayerName(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

let espnHeadshotCache = null;
let espnHeadshotRequest = null;
async function loadEspnHeadshots() {
  if (espnHeadshotCache) return espnHeadshotCache;
  if (espnHeadshotRequest) return espnHeadshotRequest;

  espnHeadshotRequest = (async () => {
    const teamsResponse = await fetch('https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams');
    if (!teamsResponse.ok) throw new Error(`ESPN teams request failed (${teamsResponse.status})`);
    const teamsPayload = await teamsResponse.json();
    const teams = teamsPayload?.sports?.[0]?.leagues?.[0]?.teams || [];
    const rosters = await Promise.all(teams.map(async ({ team }) => {
      const response = await fetch(`https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams/${team.id}/roster`);
      if (!response.ok) return [];
      const payload = await response.json();
      return payload.athletes || [];
    }));
    const headshots = {};
    rosters.flat().forEach(athlete => {
      const key = normalizePlayerName(athlete.fullName || athlete.displayName);
      const href = athlete.headshot?.href;
      if (key && href) headshots[key] = href;
    });
    espnHeadshotCache = headshots;
    return headshots;
  })().finally(() => {
    espnHeadshotRequest = null;
  });

  return espnHeadshotRequest;
}

app.get('/api/espn-headshots', async (req, res) => {
  try {
    const headshots = await loadEspnHeadshots();
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(headshots);
  } catch (err) {
    console.error('Could not load ESPN headshots', err);
    res.status(502).json({ error: 'ESPN headshots are temporarily unavailable.' });
  }
});

// Serve the game files (index.html + current_nba_players.csv) from /public
app.use(express.static(path.join(__dirname, 'public')));

// ---- In-memory room storage ----
// rooms: { [code]: { code, hostId, maxPlayers, gameMode, started, players: [{id, name, isHost, ready}] } }
const rooms = {};

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generateCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms[code]);
  return code;
}

function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    maxPlayers: room.maxPlayers,
    gameMode: room.gameMode,
    started: room.started,
    players: room.players.map(p => ({ id: p.id, name: p.name, isHost: p.id === room.hostId, ready: p.ready }))
  };
}

function broadcastRoom(code) {
  const room = rooms[code];
  if (!room) return;
  io.to(code).emit('room:update', publicRoom(room));
}

function findRoomBySocket(socketId) {
  return Object.values(rooms).find(room => room.players.some(p => p.id === socketId));
}

io.on('connection', socket => {
  socket.on('room:create', (payload, callback) => {
    const { name, maxPlayers, gameMode } = payload || {};
    if (!name || !maxPlayers) {
      return callback?.({ ok: false, error: 'Missing name or maxPlayers' });
    }
    const code = generateCode();
    const room = {
      code,
      hostId: socket.id,
      maxPlayers: Number(maxPlayers),
      gameMode: gameMode || 'starters5',
      started: false,
      players: [{ id: socket.id, name, ready: true }]
    };
    rooms[code] = room;
    socket.join(code);
    callback?.({ ok: true, room: publicRoom(room) });
  });

  socket.on('room:join', (payload, callback) => {
    const { code, name } = payload || {};
    const room = rooms[(code || '').toUpperCase()];
    if (!room) return callback?.({ ok: false, error: 'Room not found' });
    if (room.started) return callback?.({ ok: false, error: 'Draft already started' });
    if (room.players.length >= room.maxPlayers) return callback?.({ ok: false, error: 'Room is full' });

    room.players.push({ id: socket.id, name: name || `Player ${room.players.length + 1}`, ready: false });
    socket.join(room.code);
    callback?.({ ok: true, room: publicRoom(room) });
    broadcastRoom(room.code);
  });

  socket.on('room:set_ready', (payload, callback) => {
    const { code, ready } = payload || {};
    const room = rooms[(code || '').toUpperCase()];
    if (!room) return callback?.({ ok: false, error: 'Room not found' });
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return callback?.({ ok: false, error: 'Not in this room' });
    player.ready = !!ready;
    callback?.({ ok: true });
    broadcastRoom(room.code);
  });

  socket.on('room:start', (payload, callback) => {
    const { code } = payload || {};
    const room = rooms[(code || '').toUpperCase()];
    if (!room) return callback?.({ ok: false, error: 'Room not found' });
    if (room.hostId !== socket.id) return callback?.({ ok: false, error: 'Only the host can start' });
    if (room.players.length < 2) return callback?.({ ok: false, error: 'Need at least 2 players' });
    if (!room.players.every(player => player.id === room.hostId || player.ready)) {
      return callback?.({ ok: false, error: 'Waiting for every player to mark ready' });
    }

    room.started = true;
    callback?.({ ok: true });
    io.to(room.code).emit('room:started', publicRoom(room));
  });

  socket.on('disconnect', () => {
    const room = findRoomBySocket(socket.id);
    if (!room) return;

    room.players = room.players.filter(p => p.id !== socket.id);

    if (room.players.length === 0) {
      delete rooms[room.code];
      return;
    }

    if (room.hostId === socket.id) {
      room.hostId = room.players[0].id;
    }

    broadcastRoom(room.code);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`NBA Auction Draft server running at http://localhost:${PORT}`);
});
