const path = require('path');
const fs = require('fs/promises');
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
const ratingsFile = path.join(__dirname, 'public', 'current_nba_players.csv');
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

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { field += '"'; index++; }
      else quoted = !quoted;
    } else if (char === ',' && !quoted) {
      row.push(field); field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[index + 1] === '\n') index++;
      row.push(field); field = '';
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [headers = [], ...values] = rows;
  return values.map(valuesRow => Object.fromEntries(headers.map((header, index) => [header.trim().toLowerCase(), (valuesRow[index] || '').trim()])));
}

const number = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const round = value => Math.round(value);
const slots = ['PG', 'SG', 'SF', 'PF', 'C'];
let serverPlayerCatalogPromise = null;

function slotRatingsFor(player) {
  const base = player.rating;
  const position = player.position;
  const secondary = player.secondaryPosition;
  return Object.fromEntries(slots.map(slot => {
    const distance = slot === position ? 0 : slot === secondary ? 2 :
      Math.min(12, Math.abs(slots.indexOf(slot) - slots.indexOf(position)) * 4 + 2);
    return [slot, clamp(base - distance, 40, 99)];
  }));
}

function buildServerPlayer(row, seasonStats) {
  const name = row.name;
  const position = (row.position_1 || 'SF').toUpperCase();
  if (!name || !slots.includes(position)) return null;
  const gp = number(seasonStats?.gp);
  const minutesPerGame = gp ? number(seasonStats.min) / gp : 0;
  const ppg = gp ? number(seasonStats.pts) / gp : null;
  const rpg = gp ? number(seasonStats.reb) / gp : null;
  const apg = gp ? number(seasonStats.ast) / gp : null;
  const stl = gp ? number(seasonStats.stl) / gp : null;
  const blk = gp ? number(seasonStats.blk) / gp : null;
  const rating = round(clamp(
    number(row.overall, 70) * 0.55 + number(row.group_outside_scoring, 70) * 0.12 +
    number(row.group_inside_scoring, 70) * 0.11 + number(row.group_playmaking, 70) * 0.10 +
    number(row.group_defense, 70) * 0.09 + number(row.group_rebounding, 70) * 0.02 +
    number(row.group_athleticism, 70) * 0.01, 70, 99));
  const positionGroup = ['PG', 'SG'].includes(position) ? 'guard' : position === 'C' ? 'big' : 'wing';
  const off = round((number(row.group_outside_scoring, rating) + number(row.group_inside_scoring, rating) + number(row.group_playmaking, rating)) / 3);
  const def = round((number(row.group_defense, rating) + number(row.interior_defense, rating) + number(row.perimeter_defense, rating)) / 3);
  const styles = [];
  if (ppg >= 18) styles.push('Scorer');
  if (apg >= 6) styles.push('Playmaker');
  if ((stl || 0) >= 1.3 || (blk || 0) >= 1.3) styles.push('Defender');
  if (!styles.length) styles.push('Role Player');
  const player = {
    id: `${name.toLowerCase().replace(/\s+/g, '-')}-${(row.team || 'team').toLowerCase().replace(/\s+/g, '-')}`,
    name, team: row.team || '—', position, secondaryPosition: (row.position_2 || '').toUpperCase(), positionGroup,
    rating, base_ovr: rating, source_ovr: number(row.overall, rating), off_rating: off, def_rating: def,
    net_rating: off - def, ppg, rpg, apg, stl, blk, fgPct: gp ? number(seasonStats.fg_pct) : null,
    gamesPlayed: gp, minutesPerGame: round(minutesPerGame * 10) / 10, hasSeasonStats: gp > 0,
    archetype: row.archetype || '', tier: rating >= 94 ? 'superstar' : rating >= 88 ? 'star' : rating >= 80 ? 'starter' : 'role',
    styles, starting_price: Math.max(1, round(rating / 25)), league: 'nba'
  };
  player.slotRatings = slotRatingsFor(player);
  player.slotPenalties = Object.fromEntries(slots.map(slot => [slot, Math.max(0, rating - player.slotRatings[slot])]));
  player.eligibleSlots = slots.filter(slot => player.slotRatings[slot] >= rating - 8);
  player.eligible_positions = player.eligibleSlots;
  return player;
}

async function loadServerPlayerCatalog() {
  if (serverPlayerCatalogPromise) return serverPlayerCatalogPromise;
  serverPlayerCatalogPromise = Promise.all([fs.readFile(ratingsFile, 'utf8'), fs.readFile(seasonStatsFile, 'utf8')])
    .then(([ratingsText, statsText]) => {
      const statsByName = new Map(parseCsv(statsText).map(row => [normalizePlayerName(row.player), row]));
      return parseCsv(ratingsText)
        .map(row => buildServerPlayer(row, statsByName.get(normalizePlayerName(row.name))))
        .filter(player => player && player.rating >= 70 && player.gamesPlayed >= 25 && player.minutesPerGame >= 12 &&
          ((player.ppg || 0) >= 5 || ((player.stl || 0) + (player.blk || 0)) >= 2));
    })
    .catch(error => { serverPlayerCatalogPromise = null; throw error; });
  return serverPlayerCatalogPromise;
}

function shuffle(items) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const next = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[next]] = [copy[next], copy[index]];
  }
  return copy;
}

async function createServerDraft(room) {
  if (room.draft) return room.draft;
  const rosterSize = room.gameMode === 'fullRoster10' ? 10 : 5;
  const targetSize = room.maxPlayers * rosterSize;
  const catalog = await loadServerPlayerCatalog();
  if (catalog.length < targetSize) throw new Error('The server does not have enough eligible NBA players for this room.');
  const pool = shuffle(catalog).slice(0, targetSize);
  const teams = room.players.map(player => ({
    id: player.id, name: player.name, budget: 20, startBudget: 20, roster: [], drafted: [],
    lineup: { PG: null, SG: null, SF: null, PF: null, C: null }, bench: [], benchLimit: rosterSize === 10 ? 5 : 0
  }));
  room.draft = { phase: 'auction', rosterSize, teams, availablePlayers: pool, currentAuctionPlayer: null,
    highestBid: 0, highestBidderId: null, activeAuctionPlayers: [], currentPlayerId: null,
    nominationIndex: 0, round: 1, pendingPlacement: null, auctionHistory: [], lastPlacement: null };
  startNextAuction(room);
  broadcastDraft(room);
  return room.draft;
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
    auctionHistory: draft.auctionHistory,
    lastPlacement: draft.lastPlacement || null,
    lineupReviewTeamId: draft.phase === 'lineup-review' ? draft.teams[draft.lineupReviewIndex]?.id || null : null,
    lineupsLocked: draft.lineupsLocked || [],
    simulationSeed: draft.simulationSeed || null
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

function eligibleSlotsFor(player) {
  const listed = player?.eligibleSlots || player?.eligible_positions;
  if (Array.isArray(listed) && listed.length) return listed.filter(slot => slots.includes(slot));
  const primary = String(player?.position || '').toUpperCase();
  const secondary = String(player?.secondaryPosition || '').toUpperCase();
  return slots.filter(slot => slot === primary || slot === secondary);
}

function calculateChemistry(drafted) {
  if (!drafted?.length) return 50;
  const tags = drafted.flatMap(player => player.styles || []);
  let score = 50 + tags.length * 2;
  for (let index = 0; index < tags.length; index++) {
    for (let next = index + 1; next < tags.length; next++) {
      if (tags[index] === tags[next]) score += 4;
      if (['Scorer', 'Playmaker'].includes(tags[index]) && ['Scorer', 'Playmaker'].includes(tags[next])) score += 3;
    }
  }
  return clamp(score, 0, 100);
}

function placementScore(team) {
  const starters = Object.values(team.lineup).filter(Boolean);
  const ratings = starters.map(player => Number(player.slotRatings?.[player.slot] ?? player.rating ?? 0));
  const starterScore = ratings.length ? ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length : 0;
  const sorted = [...ratings].sort((a, b) => b - a);
  const starPowerScore = sorted.length >= 2 ? sorted[0] * 0.65 + sorted[1] * 0.35 : (sorted[0] || 0);
  const penalty = starters.reduce((sum, player) => sum + Math.max(0, Number(player.rating || 0) - Number(player.slotRatings?.[player.slot] ?? player.rating ?? 0)), 0);
  const fitScore = Math.max(40, 100 - penalty * 3.5 + (calculateChemistry(team.drafted) - 50) * 0.4);
  const missingSlots = slots.filter(slot => !team.lineup[slot]).length;
  const ratingSpread = sorted.length ? sorted[0] - sorted[sorted.length - 1] : 0;
  const balanceScore = Math.max(30, 100 - missingSlots * 25 - ratingSpread * 0.8);
  const benchRatings = (team.bench || []).map(player => Number(player.rating || 0)).sort((a, b) => b - a);
  const weights = [0.5, 0.3, 0.2, 0.12, 0.08];
  const totalWeight = benchRatings.reduce((sum, _, index) => sum + (weights[index] || 0.05), 0);
  const benchDepthScore = benchRatings.length
    ? benchRatings.reduce((sum, value, index) => sum + value * (weights[index] || 0.05), 0) / totalWeight
    : 50;
  return starterScore * 0.45 + fitScore * 0.25 + balanceScore * 0.15 + benchDepthScore * 0.10 + starPowerScore * 0.05;
}

function tryRehomePlayer(team, player, blockedSlot = null, visited = new Set()) {
  // Follow eligible slots recursively: a displaced SG may move to SF only after
  // the SF moves to an open PF. The visited set makes this bounded and safe.
  if (visited.has(player.id)) return { ok: false, reason: 'No valid place for displaced player' };
  const nextVisited = new Set(visited);
  nextVisited.add(player.id);
  const eligible = eligibleSlotsFor(player)
    .filter(slot => slot !== blockedSlot)
    .sort((a, b) => Number(player.slotRatings?.[b] || 0) - Number(player.slotRatings?.[a] || 0));

  const openSlot = eligible.find(slot => !team.lineup[slot]);
  if (openSlot) {
    team.lineup[openSlot] = { ...player, slot: openSlot };
    return { ok: true, action: `moved-to-${openSlot}` };
  }

  for (const slot of eligible) {
    const occupant = team.lineup[slot];
    if (!occupant || nextVisited.has(occupant.id)) continue;
    const moved = tryRehomePlayer(team, occupant, slot, nextVisited);
    if (moved.ok) {
      team.lineup[slot] = { ...player, slot };
      return { ok: true, action: `bumped-to-${slot}` };
    }
  }

  if (team.bench.length < team.benchLimit) {
    team.bench.push({ ...player, slot: 'BN' });
    return { ok: true, action: 'benched' };
  }
  return { ok: false, reason: 'No valid open slot and bench is full' };
}

function detachPlayerFromTeam(team, playerId) {
  for (const slot of slots) {
    if (team.lineup[slot]?.id === playerId) { team.lineup[slot] = null; return; }
  }
  const index = team.bench.findIndex(player => player.id === playerId);
  if (index !== -1) team.bench.splice(index, 1);
}

function resetLineup(team) {
  const allPlayers = [...Object.values(team.lineup).filter(Boolean), ...team.bench]
    .map(player => ({ ...player, slot: 'BN' }));
  team.lineup = { PG: null, SG: null, SF: null, PF: null, C: null };
  team.bench = allPlayers;
}

function optimizeBestLineup(team) {
  const players = [...team.drafted];
  let best = null;
  const search = (openSlots, remaining, lineup, score) => {
    if (!openSlots.length) {
      if (!best || score > best.score) best = { score, lineup: { ...lineup } };
      return;
    }
    const slot = openSlots[0];
    for (const player of remaining) {
      if (!eligibleSlotsFor(player).includes(slot)) continue;
      search(openSlots.slice(1), remaining.filter(item => item.id !== player.id), { ...lineup, [slot]: { ...player, slot } }, score + Number(player.slotRatings?.[slot] ?? player.rating ?? 0));
    }
  };
  search(slots, players, { PG: null, SG: null, SF: null, PF: null, C: null }, 0);
  if (!best) return { ok: false, reason: 'No legal five-player lineup could be built' };
  const starterIds = new Set(Object.values(best.lineup).filter(Boolean).map(player => player.id));
  team.lineup = best.lineup;
  team.bench = players.filter(player => !starterIds.has(player.id)).map(player => ({ ...player, slot: 'BN' }));
  return { ok: true, score: best.score };
}

function moveExistingPlayer(team, player, slot) {
  const savedLineup = { ...team.lineup };
  const savedBench = [...team.bench];
  detachPlayerFromTeam(team, player.id);
  let result;
  if (slot === 'BN') {
    team.bench.push({ ...player, slot: 'BN' });
    result = { ok: true, action: 'benched' };
  } else {
    const displaced = team.lineup[slot];
    team.lineup[slot] = { ...player, slot };
    result = displaced ? tryRehomePlayer(team, displaced, slot) : { ok: true, action: `placed-to-${slot}` };
  }
  if (!result.ok) { team.lineup = savedLineup; team.bench = savedBench; }
  return result;
}

function lineupIsReady(team, rosterSize) {
  if (slots.some(slot => !team.lineup[slot])) return false;
  const placed = [...Object.values(team.lineup).filter(Boolean), ...team.bench];
  const ids = placed.map(player => player.id);
  return placed.length === rosterSize && new Set(ids).size === rosterSize && team.drafted.every(player => ids.includes(player.id));
}

function beginLineupReview(draft) {
  draft.phase = 'lineup-review';
  draft.lineupReviewIndex = 0;
  draft.lineupsLocked = [];
}

function startNextAuction(room) {
  const draft = room.draft;
  if (draft.nominationIndex === -1 || !draft.availablePlayers.length) {
    beginLineupReview(draft);
    return;
  }
  draft.highestBid = 0;
  draft.highestBidderId = null;
  draft.currentAuctionPlayer = draft.availablePlayers.shift() || null;
  if (!draft.currentAuctionPlayer) {
    beginLineupReview(draft);
    return;
  }
  draft.activeAuctionPlayers = draft.teams
    .filter(team => team.drafted.length < draft.rosterSize && team.budget >= 1)
    .map(team => team.id);
  if (!draft.activeAuctionPlayers.length) {
    beginLineupReview(draft);
    return;
  }
  const nominator = draft.teams[draft.nominationIndex];
  draft.currentPlayerId = draft.activeAuctionPlayers.includes(nominator?.id)
    ? nominator.id
    : draft.activeAuctionPlayers[0];
  draft.phase = 'auction';
}

function completeDraft(draft) {
  draft.phase = 'complete';
  if (!draft.simulationSeed) draft.simulationSeed = Math.floor(Math.random() * 0x7fffffff) + 1;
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
    if (room.players.length !== room.maxPlayers) return callback?.({ ok: false, error: 'Waiting for the room to fill' });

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
    room.draft = { phase: 'auction', rosterSize, teams, availablePlayers: pool, currentAuctionPlayer: null,
      highestBid: 0, highestBidderId: null, activeAuctionPlayers: [], currentPlayerId: null,
      nominationIndex: 0, round: 1, pendingPlacement: null, auctionHistory: [], lastPlacement: null };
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
      // Mirror nextAuctionTurn() in the original index: reset to the removed
      // index, then advance once to the next active bidder.
      const baseIndex = currentIndex >= draft.activeAuctionPlayers.length ? 0 : currentIndex;
      draft.currentPlayerId = draft.activeAuctionPlayers[(baseIndex + 1) % draft.activeAuctionPlayers.length];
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
      draft.lastPlacement = { teamId: team.id, playerId: player.id, slot, action: 'benched' };
    } else {
      const displaced = team.lineup[slot];
      // Put the winner in their requested slot, then rehome the displaced
      // player through a bounded chain of valid positions if necessary.
      team.lineup[slot] = { ...player, slot };
      const reposition = displaced ? tryRehomePlayer(team, displaced, slot) : { ok: true, action: `placed-to-${slot}` };
      if (!reposition.ok) {
        if (displaced) team.lineup[slot] = displaced;
        else delete team.lineup[slot];
        return callback?.({ ok: false, error: reposition.reason });
      }
      draft.lastPlacement = { teamId: team.id, playerId: player.id, slot, action: reposition.action };
    }
    draft.pendingPlacement = null;
    draft.nominationIndex = nextEligibleNominator(draft, draft.nominationIndex + 1);
    draft.round += 1;
    if (draft.teams.every(item => item.drafted.length >= draft.rosterSize)) beginLineupReview(draft);
    else startNextAuction(room);
    callback?.({ ok: true });
    broadcastDraft(room);
  });

  const getEditableReviewTeam = (payload, callback) => {
    const room = getRoom(payload?.code);
    const draft = room?.draft;
    if (!draft || draft.phase !== 'lineup-review') {
      callback?.({ ok: false, error: 'Final lineup review is not active' });
      return null;
    }
    const team = draft.teams[draft.lineupReviewIndex];
    if (!team || team.id !== socket.id) {
      callback?.({ ok: false, error: 'It is not your lineup review turn' });
      return null;
    }
    return { room, draft, team };
  };

  socket.on('lineup:best', (payload, callback) => {
    const context = getEditableReviewTeam(payload, callback);
    if (!context) return;
    const result = optimizeBestLineup(context.team);
    if (!result.ok) return callback?.(result);
    callback?.({ ok: true, score: result.score });
    broadcastDraft(context.room);
  });

  socket.on('lineup:reset', (payload, callback) => {
    const context = getEditableReviewTeam(payload, callback);
    if (!context) return;
    resetLineup(context.team);
    callback?.({ ok: true });
    broadcastDraft(context.room);
  });

  socket.on('lineup:move', (payload, callback) => {
    const context = getEditableReviewTeam(payload, callback);
    if (!context) return;
    const slot = String(payload?.slot || '').toUpperCase();
    const player = context.team.drafted.find(item => item.id === payload?.playerId);
    if (!player || !['PG', 'SG', 'SF', 'PF', 'C', 'BN'].includes(slot)) return callback?.({ ok: false, error: 'Invalid player or roster slot' });
    const result = moveExistingPlayer(context.team, player, slot);
    if (!result.ok) return callback?.({ ok: false, error: result.reason || 'Move could not be completed' });
    context.draft.lastPlacement = { teamId: context.team.id, playerId: player.id, slot, action: result.action };
    callback?.({ ok: true });
    broadcastDraft(context.room);
  });

  socket.on('lineup:lock', (payload, callback) => {
    const context = getEditableReviewTeam(payload, callback);
    if (!context) return;
    if (!lineupIsReady(context.team, context.draft.rosterSize)) {
      return callback?.({ ok: false, error: 'Fill the five starters and place every drafted player before locking.' });
    }
    context.draft.lineupsLocked.push(context.team.id);
    context.draft.lineupReviewIndex += 1;
    if (context.draft.lineupReviewIndex >= context.draft.teams.length) completeDraft(context.draft);
    callback?.({ ok: true });
    broadcastDraft(context.room);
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
