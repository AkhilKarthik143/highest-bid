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
//
// Seats: every player who creates or joins a room gets a stable, room-scoped
// seat id (public; used as the team id) and a private resume token (only ever
// sent to that player). A refresh or dropped connection keeps the seat; the
// browser presents the token again with `room:resume` to reclaim it.
//
// rooms: { code, hostId, maxPlayers, gameMode, started, players: [seat], draft }
// seat:  { id, name, ready, token, socketId, connected, away, graceEndsAt, commands }
const crypto = require('crypto');
const rooms = {};

// How long a disconnected seat is held before the room stops waiting for it.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 30000;
// Pause before the server acts for an away seat, so the room can see it happen.
const AUTO_ACTION_DELAY_MS = Number(process.env.AUTO_ACTION_DELAY_MS) || 1500;
// A started room with nobody connected is deleted after this long.
const EMPTY_ROOM_TTL_MS = Number(process.env.EMPTY_ROOM_TTL_MS) || 10 * 60 * 1000;
const COMMAND_MEMORY = 100;

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generateCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms[code]);
  return code;
}

function createSeat(name, ready) {
  return {
    id: `s_${crypto.randomBytes(6).toString('hex')}`,
    token: crypto.randomBytes(24).toString('hex'),
    name, ready, socketId: null, connected: false, away: false,
    graceEndsAt: null, graceTimer: null, commands: new Map()
  };
}

function tokensMatch(expected, provided) {
  if (typeof provided !== 'string' || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

function seatPresence(room) {
  const now = Date.now();
  return room.players.map(seat => ({
    id: seat.id, name: seat.name, isHost: seat.id === room.hostId, ready: seat.ready,
    connected: seat.connected, away: seat.away,
    graceRemainingMs: !seat.connected && seat.graceEndsAt ? Math.max(0, seat.graceEndsAt - now) : 0
  }));
}

function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    maxPlayers: room.maxPlayers,
    gameMode: room.gameMode,
    started: room.started,
    graceMs: RECONNECT_GRACE_MS,
    players: seatPresence(room)
  };
}

function publicDraft(room) {
  const draft = room.draft;
  if (!draft) return null;
  return {
    version: draft.version || 0,
    phase: draft.phase,
    gameMode: room.gameMode,
    rosterSize: draft.rosterSize,
    teams: draft.teams,
    availablePlayers: draft.availablePlayers,
    currentAuctionPlayer: draft.currentAuctionPlayer,
    auctionId: draft.auctionId || 0,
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
    simulationSeed: draft.simulationSeed || null,
    events: draft.events || [],
    presence: seatPresence(room)
  };
}

function broadcastRoom(code) {
  const room = rooms[code];
  if (!room) return;
  io.to(code).emit('room:update', publicRoom(room));
}

function broadcastDraft(room) {
  if (!room?.draft) return;
  room.draft.version = (room.draft.version || 0) + 1;
  io.to(room.code).emit('draft:state', publicDraft(room));
  scheduleAutoAction(room);
}

function getRoom(code) {
  return rooms[String(code || '').toUpperCase()];
}

function seatById(room, seatId) {
  return room?.players.find(seat => seat.id === seatId) || null;
}

function teamName(draft, teamId) {
  return draft.teams.find(team => team.id === teamId)?.name || 'A player';
}

function pushEvent(draft, type, text, seatId = null) {
  // Names like "Kelly Oubre Jr." already end a sentence.
  text = text.replace(/\.\./g, '.');
  draft.eventSeq = (draft.eventSeq || 0) + 1;
  draft.events = [...(draft.events || []), { id: draft.eventSeq, type, text, seatId }].slice(-20);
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

// Used only when an away seat must lock a lineup the optimizer cannot build
// legally (for example, no eligible center): fill each slot with the best
// remaining slot rating, ignoring eligibility, so the room can still finish.
function greedyLineup(team) {
  const remaining = [...team.drafted];
  const lineup = { PG: null, SG: null, SF: null, PF: null, C: null };
  for (const slot of slots) {
    remaining.sort((a, b) => Number(b.slotRatings?.[slot] ?? b.rating ?? 0) - Number(a.slotRatings?.[slot] ?? a.rating ?? 0));
    const pick = remaining.shift();
    if (pick) lineup[slot] = { ...pick, slot };
  }
  team.lineup = lineup;
  team.bench = remaining.map(player => ({ ...player, slot: 'BN' }));
}

function moveExistingPlayer(team, player, slot) {
  const savedLineup = { ...team.lineup };
  const savedBench = [...team.bench];
  detachPlayerFromTeam(team, player.id);
  let result;
  if (slot === 'BN') {
    if (team.bench.length >= team.benchLimit) result = { ok: false, reason: 'Bench is full' };
    else {
      team.bench.push({ ...player, slot: 'BN' });
      result = { ok: true, action: 'benched' };
    }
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
  draft.currentAuctionPlayer = null;
  pushEvent(draft, 'phase', 'Draft complete. Final lineup review begins.');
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
  draft.auctionId = (draft.auctionId || 0) + 1;
  const nominator = draft.teams[draft.nominationIndex];
  draft.currentPlayerId = draft.activeAuctionPlayers.includes(nominator?.id)
    ? nominator.id
    : draft.activeAuctionPlayers[0];
  draft.phase = 'auction';
}

function completeDraft(draft) {
  draft.phase = 'complete';
  if (!draft.simulationSeed) draft.simulationSeed = Math.floor(Math.random() * 0x7fffffff) + 1;
  pushEvent(draft, 'phase', 'All lineups locked. Simulating the series.');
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
    pushEvent(draft, 'sold', `SOLD: ${player.name} to ${winner.name} for $${draft.highestBid}.`, winner.id);
    return;
  }
  if (player) {
    draft.availablePlayers.push(player);
    pushEvent(draft, 'unsold', `No bids on ${player.name}. He goes back to the end of the pool.`);
  }
  draft.nominationIndex = nextEligibleNominator(draft, draft.nominationIndex + 1);
  draft.round += 1;
  startNextAuction(room);
}

// ---- Draft commands ----
// Each returns a result object and mutates the draft only when ok. They are
// called by socket handlers (for connected seats) and by the away-seat
// fallback, so both paths enforce the same rules.

function applyBid(room, seatId, bid, auctionId, auto = false) {
  const draft = room.draft;
  if (!draft || draft.phase !== 'auction') return { ok: false, error: 'No live auction' };
  if (auctionId != null && auctionId !== draft.auctionId) return { ok: false, error: 'That auction already ended' };
  if (draft.currentPlayerId !== seatId) return { ok: false, error: 'It is not your turn' };
  const team = draft.teams.find(item => item.id === seatId);
  const amount = Number(bid);
  const minimum = draft.highestBid + 1;
  const cap = maxBid(team, draft.rosterSize);
  if (cap < minimum) return { ok: false, error: `You can bid at most $${cap} (keeping $${reserveNeeded(team, draft.rosterSize)} for open roster spots), so you cannot raise to $${minimum}.` };
  if (!Number.isInteger(amount) || amount < minimum || amount > cap) {
    const reserve = reserveNeeded(team, draft.rosterSize);
    return { ok: false, error: amount > cap && reserve > 0
      ? `Max bid is $${cap}: $${reserve} of your $${team.budget} is reserved for ${reserve} open roster spot${reserve === 1 ? '' : 's'}.`
      : `Bid must be $${minimum}–$${cap}` };
  }
  draft.highestBid = amount;
  draft.highestBidderId = seatId;
  const active = draft.activeAuctionPlayers;
  const at = active.indexOf(seatId);
  draft.currentPlayerId = active[(at + 1) % active.length];
  pushEvent(draft, auto ? 'auto' : 'bid', auto
    ? `${team.name} is away and nobody else can bid, so the server opened at $${amount} on ${draft.currentAuctionPlayer.name} to keep the draft moving.`
    : `${team.name} bid $${amount} on ${draft.currentAuctionPlayer.name}.`, seatId);
  return { ok: true, bid: amount };
}

function applyFold(room, seatId, auctionId, auto = false) {
  const draft = room.draft;
  if (!draft || draft.phase !== 'auction') return { ok: false, error: 'No live auction' };
  if (auctionId != null && auctionId !== draft.auctionId) return { ok: false, error: 'That auction already ended' };
  if (draft.currentPlayerId !== seatId) return { ok: false, error: 'It is not your turn' };
  pushEvent(draft, auto ? 'auto' : 'fold', auto
    ? `${teamName(draft, seatId)} is away, so the server folded for them.`
    : `${teamName(draft, seatId)} folded.`, seatId);
  const currentIndex = draft.activeAuctionPlayers.indexOf(seatId);
  draft.activeAuctionPlayers = draft.activeAuctionPlayers.filter(id => id !== seatId);
  if (draft.activeAuctionPlayers.length <= 1) {
    resolveAuction(room);
  } else {
    // Mirror nextAuctionTurn() in the client: reset to the removed index,
    // then advance once to the next active bidder.
    const baseIndex = currentIndex >= draft.activeAuctionPlayers.length ? 0 : currentIndex;
    draft.currentPlayerId = draft.activeAuctionPlayers[(baseIndex + 1) % draft.activeAuctionPlayers.length];
  }
  return { ok: true };
}

function applyPlacement(room, seatId, rawSlot, playerId, auto = false) {
  const draft = room.draft;
  if (!draft || draft.phase !== 'placement') return { ok: false, error: 'No player is waiting for placement' };
  const pending = draft.pendingPlacement;
  if (pending?.teamId !== seatId) return { ok: false, error: 'Only the winning bidder can place this player' };
  if (playerId != null && playerId !== pending.playerId) return { ok: false, error: 'That player was already placed' };
  const team = draft.teams.find(item => item.id === seatId);
  const player = team?.drafted.find(item => item.id === pending.playerId);
  const slot = String(rawSlot || '').toUpperCase();
  if (!player || !['PG', 'SG', 'SF', 'PF', 'C', 'BN'].includes(slot)) return { ok: false, error: 'Invalid roster slot' };
  if (slot === 'BN') {
    if (team.bench.length >= team.benchLimit) return { ok: false, error: 'Bench is full' };
    team.bench.push({ ...player, slot: 'BN' });
    draft.lastPlacement = { teamId: team.id, playerId: player.id, slot, action: 'benched' };
  } else {
    const displaced = team.lineup[slot];
    // Put the winner in their requested slot, then rehome the displaced
    // player through a bounded chain of valid positions if necessary.
    team.lineup[slot] = { ...player, slot };
    const reposition = displaced ? tryRehomePlayer(team, displaced, slot) : { ok: true, action: `placed-to-${slot}` };
    if (!reposition.ok) {
      team.lineup[slot] = displaced || null;
      return { ok: false, error: reposition.reason };
    }
    draft.lastPlacement = { teamId: team.id, playerId: player.id, slot, action: reposition.action };
  }
  pushEvent(draft, auto ? 'auto' : 'placed', auto
    ? `${team.name} is away, so the server placed ${player.name} at ${slot === 'BN' ? 'the bench' : slot}.`
    : `${team.name} placed ${player.name} at ${slot === 'BN' ? 'the bench' : slot}.`, seatId);
  draft.pendingPlacement = null;
  draft.nominationIndex = nextEligibleNominator(draft, draft.nominationIndex + 1);
  draft.round += 1;
  if (draft.teams.every(item => item.drafted.length >= draft.rosterSize)) beginLineupReview(draft);
  else startNextAuction(room);
  return { ok: true };
}

// Placement order for an away seat: best-rated open slot the player is
// eligible for, then the bench, then any open slot, then the best slot with
// the normal bump chain.
function autoPlacementSlots(team, player) {
  // Ties go to the listed primary position, then the secondary one.
  const preference = slot => slot === player.position ? 2 : slot === player.secondaryPosition ? 1 : 0;
  const byRating = [...slots].sort((a, b) =>
    Number(player.slotRatings?.[b] ?? 0) - Number(player.slotRatings?.[a] ?? 0) || preference(b) - preference(a));
  const eligible = eligibleSlotsFor(player);
  const open = byRating.filter(slot => !team.lineup[slot]);
  return [...new Set([
    ...open.filter(slot => eligible.includes(slot)),
    ...(team.bench.length < team.benchLimit ? ['BN'] : []),
    ...open,
    ...byRating
  ])];
}

function getReviewTeam(room, seatId) {
  const draft = room.draft;
  if (!draft || draft.phase !== 'lineup-review') return { error: 'Final lineup review is not active' };
  const team = draft.teams[draft.lineupReviewIndex];
  if (!team || team.id !== seatId) return { error: 'It is not your lineup review turn' };
  return { team };
}

function applyLock(room, seatId, auto = false) {
  const draft = room.draft;
  const { team, error } = getReviewTeam(room, seatId);
  if (error) return { ok: false, error };
  if (auto) {
    if (!lineupIsReady(team, draft.rosterSize) && !optimizeBestLineup(team).ok) greedyLineup(team);
  }
  if (!lineupIsReady(team, draft.rosterSize)) {
    return { ok: false, error: 'Fill the five starters and place every drafted player before locking.' };
  }
  draft.lineupsLocked.push(team.id);
  draft.lineupReviewIndex += 1;
  pushEvent(draft, auto ? 'auto' : 'locked', auto
    ? `${team.name} is away, so the server set their best lineup and locked it.`
    : `${team.name} locked their lineup.`, seatId);
  if (draft.lineupReviewIndex >= draft.teams.length) completeDraft(draft);
  return { ok: true };
}

// ---- Away-seat fallback ----
// After the grace period a seat is "away". Whenever the draft is waiting on an
// away seat, the server acts for it after a short visible delay:
//   auction turn      -> fold (a standing high bid stays binding)
//   placement owed    -> best open eligible slot, else bench, else best slot
//   lineup review     -> Best Lineup, then lock
function actorFor(draft) {
  if (!draft) return null;
  if (draft.phase === 'auction') return draft.currentPlayerId;
  if (draft.phase === 'placement') return draft.pendingPlacement?.teamId || null;
  if (draft.phase === 'lineup-review') return draft.teams[draft.lineupReviewIndex]?.id || null;
  return null;
}

function scheduleAutoAction(room) {
  clearTimeout(room.autoTimer);
  room.autoTimer = null;
  const actorId = actorFor(room.draft);
  const seat = seatById(room, actorId);
  if (!seat?.away) return;
  const version = room.draft.version;
  room.autoTimer = setTimeout(() => performAutoAction(room.code, actorId, version), AUTO_ACTION_DELAY_MS);
}

function performAutoAction(code, actorId, version) {
  const room = rooms[code];
  const draft = room?.draft;
  if (!draft || draft.version !== version || actorFor(draft) !== actorId) return;
  const seat = seatById(room, actorId);
  if (!seat?.away) return;
  let result = { ok: false };
  if (draft.phase === 'auction') {
    // If nobody connected can still buy this player, folding would send the
    // same player round the pool forever. Take him at the $1 opening instead.
    const othersAway = draft.activeAuctionPlayers
      .filter(id => id !== actorId)
      .every(id => seatById(room, id)?.away);
    result = draft.highestBid === 0 && othersAway
      ? applyBid(room, actorId, 1, draft.auctionId, true)
      : applyFold(room, actorId, draft.auctionId, true);
  } else if (draft.phase === 'placement') {
    const team = draft.teams.find(item => item.id === actorId);
    const player = team?.drafted.find(item => item.id === draft.pendingPlacement.playerId);
    for (const slot of autoPlacementSlots(team, player)) {
      result = applyPlacement(room, actorId, slot, player.id, true);
      if (result.ok) break;
    }
  } else if (draft.phase === 'lineup-review') {
    result = applyLock(room, actorId, true);
  }
  if (result.ok) broadcastDraft(room);
  else console.error(`Auto action failed in room ${code} for ${actorId}:`, result.error);
}

// ---- Connection lifecycle ----

function bindSocketToSeat(socket, room, seat) {
  if (seat.socketId && seat.socketId !== socket.id) {
    // The same person opened the room again (new tab, second phone). The
    // newest connection owns the seat; tell the old one it was replaced.
    const previous = io.sockets.sockets.get(seat.socketId);
    if (previous) {
      previous.emit('seat:replaced');
      previous.leave(room.code);
      previous.data.seatId = null;
      previous.data.code = null;
    }
  }
  clearTimeout(seat.graceTimer);
  seat.graceTimer = null;
  seat.socketId = socket.id;
  seat.connected = true;
  seat.away = false;
  seat.graceEndsAt = null;
  socket.data.code = room.code;
  socket.data.seatId = seat.id;
  socket.join(room.code);
  clearTimeout(room.cleanupTimer);
  room.cleanupTimer = null;
}

function boundSeat(socket) {
  const room = getRoom(socket.data.code);
  const seat = seatById(room, socket.data.seatId);
  if (!room || !seat || seat.socketId !== socket.id) return null;
  return { room, seat };
}

function credentialsFor(seat) {
  return { seatId: seat.id, token: seat.token };
}

function reassignHostIfNeeded(room) {
  const host = seatById(room, room.hostId);
  if (host && !host.away) return;
  const next = room.players.find(seat => seat.connected);
  if (!next || next.id === room.hostId) return;
  room.hostId = next.id;
  // A started room whose host vanished before building the pool would be
  // stuck; ask the new host's browser to initialize it.
  if (room.started && !room.draft) io.to(next.socketId).emit('room:started', publicRoom(room));
}

function onGraceExpired(code, seatId) {
  const room = rooms[code];
  const seat = seatById(room, seatId);
  if (!room || !seat || seat.connected) return;
  seat.graceTimer = null;
  seat.away = true;
  if (!room.started) {
    // Lobby seats are released so someone else can take the spot.
    room.players = room.players.filter(item => item.id !== seatId);
    if (!room.players.length) { delete rooms[code]; return; }
  }
  reassignHostIfNeeded(room);
  broadcastRoom(code);
  if (room.draft) {
    pushEvent(room.draft, 'away', `${seat.name} did not reconnect in ${Math.round(RECONNECT_GRACE_MS / 1000)}s. The server will act for them until they return.`, seat.id);
    broadcastDraft(room);
  }
}

function scheduleCleanupIfEmpty(room) {
  if (room.players.some(seat => seat.connected)) return;
  clearTimeout(room.cleanupTimer);
  room.cleanupTimer = setTimeout(() => {
    const current = rooms[room.code];
    if (current && !current.players.some(seat => seat.connected)) {
      clearTimeout(current.autoTimer);
      current.players.forEach(seat => clearTimeout(seat.graceTimer));
      delete rooms[room.code];
    }
  }, room.started ? EMPTY_ROOM_TTL_MS : RECONNECT_GRACE_MS + 1000);
}

function markDisconnected(room, seat) {
  seat.socketId = null;
  seat.connected = false;
  seat.graceEndsAt = Date.now() + RECONNECT_GRACE_MS;
  clearTimeout(seat.graceTimer);
  seat.graceTimer = setTimeout(() => onGraceExpired(room.code, seat.id), RECONNECT_GRACE_MS);
  broadcastRoom(room.code);
  if (room.draft) {
    pushEvent(room.draft, 'presence', `${seat.name} disconnected. Waiting up to ${Math.round(RECONNECT_GRACE_MS / 1000)}s for them to reconnect.`, seat.id);
    broadcastDraft(room);
  }
  scheduleCleanupIfEmpty(room);
}

// Wraps a seat command with replay protection. A retried command carries the
// same cmdId, so the server returns the first result instead of applying it
// twice (e.g. the ack was lost when a phone dropped off Wi-Fi).
function runCommand(socket, payload, callback, handler) {
  const context = boundSeat(socket);
  if (!context) return callback?.({ ok: false, error: 'Your seat is not connected yet. Reconnecting…', code: 'NO_SEAT' });
  const { room, seat } = context;
  const cmdId = typeof payload?.cmdId === 'string' && payload.cmdId ? payload.cmdId.slice(0, 64) : null;
  if (cmdId && seat.commands.has(cmdId)) return callback?.({ ...seat.commands.get(cmdId), duplicate: true });
  const result = handler(room, seat) || { ok: false, error: 'Command failed' };
  if (cmdId) {
    seat.commands.set(cmdId, result);
    if (seat.commands.size > COMMAND_MEMORY) seat.commands.delete(seat.commands.keys().next().value);
  }
  callback?.(result);
  if (result.ok && result.changed !== false) broadcastDraft(room);
}

io.on('connection', socket => {
  socket.on('room:create', (payload, callback) => {
    const { name, maxPlayers, gameMode } = payload || {};
    if (!name || !maxPlayers) {
      return callback?.({ ok: false, error: 'Missing name or maxPlayers' });
    }
    const code = generateCode();
    const seat = createSeat(String(name).slice(0, 40), true);
    const room = {
      code,
      hostId: seat.id,
      maxPlayers: Number(maxPlayers),
      gameMode: gameMode === 'fullRoster10' ? 'fullRoster10' : 'starters5',
      started: false,
      players: [seat]
    };
    rooms[code] = room;
    bindSocketToSeat(socket, room, seat);
    callback?.({ ok: true, room: publicRoom(room), seat: credentialsFor(seat) });
  });

  socket.on('room:join', (payload, callback) => {
    const { code, name } = payload || {};
    const room = getRoom(code);
    if (!room) return callback?.({ ok: false, error: 'Room not found' });
    if (room.started) return callback?.({ ok: false, error: 'Draft already started. If you were in this room, reopen it on the device you joined from.' });
    if (room.players.length >= room.maxPlayers) return callback?.({ ok: false, error: 'Room is full' });

    const seat = createSeat(String(name || `Player ${room.players.length + 1}`).slice(0, 40), false);
    room.players.push(seat);
    bindSocketToSeat(socket, room, seat);
    callback?.({ ok: true, room: publicRoom(room), seat: credentialsFor(seat) });
    broadcastRoom(room.code);
    // Private rooms begin as soon as every invited seat is occupied. This
    // avoids the old host-only Ready/Start dead end.
    if (room.players.length === room.maxPlayers) {
      room.started = true;
      io.to(room.code).emit('room:started', publicRoom(room));
    }
  });

  // Reclaim a seat after a refresh or reconnect.
  socket.on('room:resume', (payload, callback) => {
    const room = getRoom(payload?.code);
    if (!room) return callback?.({ ok: false, code: 'ROOM_GONE', error: 'That room has ended or the server restarted.' });
    const seat = seatById(room, payload?.seatId);
    if (!seat || !tokensMatch(seat.token, payload?.token)) {
      return callback?.({ ok: false, code: 'SEAT_GONE', error: 'Your seat in this room is no longer held.' });
    }
    const wasAway = seat.away;
    bindSocketToSeat(socket, room, seat);
    callback?.({ ok: true, room: publicRoom(room), seat: credentialsFor(seat), state: publicDraft(room) });
    broadcastRoom(room.code);
    if (room.draft) {
      pushEvent(room.draft, 'presence', wasAway ? `${seat.name} is back and in control again.` : `${seat.name} reconnected.`, seat.id);
      broadcastDraft(room);
    }
  });

  socket.on('room:leave', (payload, callback) => {
    const context = boundSeat(socket);
    if (!context) return callback?.({ ok: true });
    const { room, seat } = context;
    socket.leave(room.code);
    socket.data.seatId = null;
    socket.data.code = null;
    if (!room.started) {
      room.players = room.players.filter(item => item.id !== seat.id);
      if (!room.players.length) { delete rooms[room.code]; return callback?.({ ok: true }); }
      if (room.hostId === seat.id) room.hostId = room.players[0].id;
      broadcastRoom(room.code);
      return callback?.({ ok: true });
    }
    // A team cannot leave a started draft; leaving skips the grace period.
    seat.socketId = null;
    seat.connected = false;
    seat.away = true;
    seat.graceEndsAt = null;
    clearTimeout(seat.graceTimer);
    reassignHostIfNeeded(room);
    broadcastRoom(room.code);
    if (room.draft) {
      pushEvent(room.draft, 'away', `${seat.name} left the room. The server will act for them.`, seat.id);
      broadcastDraft(room);
    }
    scheduleCleanupIfEmpty(room);
    callback?.({ ok: true });
  });

  socket.on('room:set_ready', (payload, callback) => {
    const context = boundSeat(socket);
    if (!context) return callback?.({ ok: false, error: 'Not in this room' });
    context.seat.ready = !!payload?.ready;
    callback?.({ ok: true });
    broadcastRoom(context.room.code);
  });

  socket.on('room:start', (payload, callback) => {
    const context = boundSeat(socket);
    if (!context) return callback?.({ ok: false, error: 'Room not found' });
    const { room, seat } = context;
    if (room.hostId !== seat.id) return callback?.({ ok: false, error: 'Only the host can start' });
    if (room.players.length !== room.maxPlayers) return callback?.({ ok: false, error: 'Waiting for the room to fill' });

    room.started = true;
    callback?.({ ok: true });
    io.to(room.code).emit('room:started', publicRoom(room));
  });

  socket.on('draft:initialize', (payload, callback) => {
    const context = boundSeat(socket);
    if (!context) return callback?.({ ok: false, error: 'Room not found' });
    const { room, seat } = context;
    if (room.hostId !== seat.id) return callback?.({ ok: false, error: 'Only the host can initialize this draft' });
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
      nominationIndex: 0, round: 1, pendingPlacement: null, auctionHistory: [], lastPlacement: null,
      version: 0, auctionId: 0, events: [], eventSeq: 0 };
    startNextAuction(room);
    callback?.({ ok: true });
    broadcastDraft(room);
  });

  socket.on('draft:bid', (payload, callback) => runCommand(socket, payload, callback,
    (room, seat) => applyBid(room, seat.id, payload?.bid, payload?.auctionId)));

  socket.on('draft:fold', (payload, callback) => runCommand(socket, payload, callback,
    (room, seat) => applyFold(room, seat.id, payload?.auctionId)));

  socket.on('draft:place', (payload, callback) => runCommand(socket, payload, callback,
    (room, seat) => applyPlacement(room, seat.id, payload?.slot, payload?.playerId)));

  socket.on('lineup:best', (payload, callback) => runCommand(socket, payload, callback, (room, seat) => {
    const { team, error } = getReviewTeam(room, seat.id);
    if (error) return { ok: false, error };
    const result = optimizeBestLineup(team);
    return result.ok ? result : { ok: false, error: `${result.reason}. Move players by hand instead.` };
  }));

  socket.on('lineup:reset', (payload, callback) => runCommand(socket, payload, callback, (room, seat) => {
    const { team, error } = getReviewTeam(room, seat.id);
    if (error) return { ok: false, error };
    resetLineup(team);
    return { ok: true };
  }));

  socket.on('lineup:move', (payload, callback) => runCommand(socket, payload, callback, (room, seat) => {
    const { team, error } = getReviewTeam(room, seat.id);
    if (error) return { ok: false, error };
    const slot = String(payload?.slot || '').toUpperCase();
    const player = team.drafted.find(item => item.id === payload?.playerId);
    if (!player || !['PG', 'SG', 'SF', 'PF', 'C', 'BN'].includes(slot)) return { ok: false, error: 'Invalid player or roster slot' };
    const result = moveExistingPlayer(team, player, slot);
    if (!result.ok) return { ok: false, error: result.reason || 'Move could not be completed' };
    room.draft.lastPlacement = { teamId: team.id, playerId: player.id, slot, action: result.action };
    return { ok: true };
  }));

  socket.on('lineup:lock', (payload, callback) => runCommand(socket, payload, callback,
    (room, seat) => applyLock(room, seat.id)));

  socket.on('disconnect', () => {
    const context = boundSeat(socket);
    if (!context) return;
    markDisconnected(context.room, context.seat);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`NBA Auction Draft server running at http://localhost:${PORT}`);
});
