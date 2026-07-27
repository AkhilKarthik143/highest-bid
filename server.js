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
// The server is authoritative once a room starts. Browsers may render the game,
// but only these command handlers can change bids, rosters, or the active turn.
// A free Render instance intentionally keeps this in memory: a service restart
// clears active rooms instead of silently restoring stale drafts.
// rooms: { code, hostId, maxPlayers, gameMode, started, players, draft }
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

function publicDraft(room) {
  const draft = room.draft;
  if (!draft) return null;
  return {
    phase: draft.phase,
    rosterSize: draft.rosterSize,
    teams: draft.teams,
    availablePlayers: draft.availablePlayers,
    currentAuctionPlayer: draft.currentAuctionPlayer,
    highestBid: draft.highestBid,
    highestBidderId: draft.highestBidderId,
    activeAuctionPlayers: draft.activeAuctionPlayers,
    currentPlayerId: draft.currentPlayerId,
    nominationIndex: draft.nominationIndex,
    round: draft.round,
    pendingPlacement: draft.pendingPlacement,
    auctionHistory: draft.auctionHistory
  };
}

function broadcastRoom(code) {
  const room = rooms[code];
  if (!room) return;
  io.to(code).emit('room:update', publicRoom(room));
}

function broadcastDraft(room) {
  if (room?.draft) io.to(room.code).emit('draft:state', publicDraft(room));
}

function getRoom(code) {
  return rooms[String(code || '').toUpperCase()];
}

function reserveNeeded(team, rosterSize) {
  return Math.max(0, rosterSize - team.drafted.length - 1);
}

function maxBid(team, rosterSize) {
  return Math.max(0, team.budget - reserveNeeded(team, rosterSize));
}

function nextEligibleNominator(draft, startIndex) {
  for (let offset = 0; offset < draft.teams.length; offset++) {
    const index = (startIndex + offset) % draft.teams.length;
    const team = draft.teams[index];
    if (team.drafted.length < draft.rosterSize && team.budget >= 1) return index;
  }
  return -1;
}

function startNextAuction(room) {
  const draft = room.draft;
  if (draft.nominationIndex === -1 || !draft.availablePlayers.length) {
    draft.phase = 'complete';
    return;
  }
  draft.highestBid = 0;
  draft.highestBidderId = null;
  draft.currentAuctionPlayer = draft.availablePlayers.shift() || null;
  if (!draft.currentAuctionPlayer) {
    draft.phase = 'complete';
    return;
  }
  draft.activeAuctionPlayers = draft.teams
    .filter(team => team.drafted.length < draft.rosterSize && team.budget >= 1)
    .map(team => team.id);
  if (!draft.activeAuctionPlayers.length) {
    draft.phase = 'complete';
    return;
  }
  const nominator = draft.teams[draft.nominationIndex];
  draft.currentPlayerId = draft.activeAuctionPlayers.includes(nominator?.id)
    ? nominator.id
    : draft.activeAuctionPlayers[0];
  draft.phase = 'auction';
}

function resolveAuction(room) {
  const draft = room.draft;
  const player = draft.currentAuctionPlayer;
  const winner = draft.teams.find(team => team.id === draft.highestBidderId);
  if (player && winner && draft.highestBid > 0) {
    const wonPlayer = { ...player, price: draft.highestBid };
    winner.budget -= draft.highestBid;
    winner.drafted.push(wonPlayer);
    draft.auctionHistory.push({ player: wonPlayer, winnerId: winner.id, price: draft.highestBid });
    draft.pendingPlacement = { teamId: winner.id, playerId: wonPlayer.id };
    draft.phase = 'placement';
    return;
  }
  if (player) draft.availablePlayers.push(player);
  draft.nominationIndex = nextEligibleNominator(draft, draft.nominationIndex + 1);
  draft.round += 1;
  startNextAuction(room);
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
    // Private rooms begin as soon as every invited seat is occupied. This
    // avoids the old host-only Ready/Start dead end.
    if (room.players.length === room.maxPlayers) {
      room.started = true;
      io.to(room.code).emit('room:started', publicRoom(room));
    }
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

  socket.on('draft:initialize', (payload, callback) => {
    const room = getRoom(payload?.code);
    if (!room) return callback?.({ ok: false, error: 'Room not found' });
    if (room.hostId !== socket.id) return callback?.({ ok: false, error: 'Only the host can initialize this draft' });
    if (!room.started) return callback?.({ ok: false, error: 'Room has not started' });
    if (room.draft) return callback?.({ ok: true, state: publicDraft(room) });
    const rosterSize = room.gameMode === 'fullRoster10' ? 10 : 5;
    const pool = Array.isArray(payload?.pool) ? payload.pool : [];
    if (pool.length !== room.maxPlayers * rosterSize) return callback?.({ ok: false, error: 'Draft pool size is invalid' });
    const ids = new Set(pool.map(player => player?.id));
    if (ids.size !== pool.length || [...ids].some(id => !id)) return callback?.({ ok: false, error: 'Draft pool contains duplicate or invalid players' });
    const teams = room.players.map(player => ({
      id: player.id, name: player.name, budget: 20, startBudget: 20, roster: [], drafted: [],
      lineup: { PG: null, SG: null, SF: null, PF: null, C: null }, bench: [], benchLimit: rosterSize === 10 ? 5 : 0
    }));
    room.draft = {
      phase: 'auction', rosterSize, teams, availablePlayers: [...pool], currentAuctionPlayer: null,
      highestBid: 0, highestBidderId: null, activeAuctionPlayers: [], currentPlayerId: null,
      nominationIndex: 0, round: 1, pendingPlacement: null, auctionHistory: []
    };
    startNextAuction(room);
    callback?.({ ok: true, state: publicDraft(room) });
    broadcastDraft(room);
  });

  socket.on('draft:bid', (payload, callback) => {
    const room = getRoom(payload?.code);
    const draft = room?.draft;
    if (!draft || draft.phase !== 'auction') return callback?.({ ok: false, error: 'No live auction' });
    if (draft.currentPlayerId !== socket.id) return callback?.({ ok: false, error: 'It is not your turn' });
    const team = draft.teams.find(item => item.id === socket.id);
    const bid = Number(payload?.bid);
    const minimum = draft.highestBid + 1;
    const cap = maxBid(team, draft.rosterSize);
    if (!Number.isInteger(bid) || bid < minimum || bid > cap) return callback?.({ ok: false, error: `Bid must be $${minimum}–$${cap}` });
    draft.highestBid = bid;
    draft.highestBidderId = socket.id;
    const active = draft.activeAuctionPlayers;
    const at = active.indexOf(socket.id);
    draft.currentPlayerId = active[(at + 1) % active.length];
    callback?.({ ok: true });
    broadcastDraft(room);
  });

  socket.on('draft:fold', (payload, callback) => {
    const room = getRoom(payload?.code);
    const draft = room?.draft;
    if (!draft || draft.phase !== 'auction') return callback?.({ ok: false, error: 'No live auction' });
    if (draft.currentPlayerId !== socket.id) return callback?.({ ok: false, error: 'It is not your turn' });
    const currentIndex = draft.activeAuctionPlayers.indexOf(socket.id);
    draft.activeAuctionPlayers = draft.activeAuctionPlayers.filter(id => id !== socket.id);
    if (draft.activeAuctionPlayers.length <= 1) {
      if (!draft.highestBidderId && draft.activeAuctionPlayers.length === 1) draft.highestBidderId = null;
      resolveAuction(room);
    } else {
      draft.currentPlayerId = draft.activeAuctionPlayers[currentIndex % draft.activeAuctionPlayers.length];
    }
    callback?.({ ok: true });
    broadcastDraft(room);
  });

  socket.on('draft:place', (payload, callback) => {
    const room = getRoom(payload?.code);
    const draft = room?.draft;
    if (!draft || draft.phase !== 'placement') return callback?.({ ok: false, error: 'No player is waiting for placement' });
    const pending = draft.pendingPlacement;
    if (pending?.teamId !== socket.id) return callback?.({ ok: false, error: 'Only the winning bidder can place this player' });
    const team = draft.teams.find(item => item.id === socket.id);
    const player = team?.drafted.find(item => item.id === pending.playerId);
    const slot = String(payload?.slot || '').toUpperCase();
    if (!player || !['PG', 'SG', 'SF', 'PF', 'C', 'BN'].includes(slot)) return callback?.({ ok: false, error: 'Invalid roster slot' });
    if (slot === 'BN') {
      if (team.bench.length >= team.benchLimit) return callback?.({ ok: false, error: 'Bench is full' });
      team.bench.push({ ...player, slot: 'BN' });
    } else {
      const displaced = team.lineup[slot];
      if (displaced) {
        if (team.bench.length >= team.benchLimit) return callback?.({ ok: false, error: 'That slot is occupied and your bench is full' });
        team.bench.push({ ...displaced, slot: 'BN' });
      }
      team.lineup[slot] = { ...player, slot };
    }
    draft.pendingPlacement = null;
    draft.nominationIndex = nextEligibleNominator(draft, draft.nominationIndex + 1);
    draft.round += 1;
    if (draft.teams.every(item => item.drafted.length >= draft.rosterSize)) draft.phase = 'complete';
    else startNextAuction(room);
    callback?.({ ok: true });
    broadcastDraft(room);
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
