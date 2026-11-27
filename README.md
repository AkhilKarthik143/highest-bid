# NBA Auction Draft

A full-stack, real-time auction draft game. Bid against friends for real NBA players, build a balanced 5-man or 10-man roster, and see a projected series winner based on team ratings and chemistry.

## Features
- Live bidding auction with per-team budgets and roster-space-aware max bid caps
- Dual OFF/DEF player ratings blended into a 40–99 OVR score, computed from granular attributes (shooting, playmaking, defense, athleticism)
- Position-fit penalty system for placing players outside their natural slot
- Playstyle tags (Scorer, Playmaker, Rebounder, Defender, etc.) and pairwise chemistry scoring
- Phone-friendly bid dock: the player, current bid and leader, your budget, your max bid (and why it is lower than your cash), roster-fit cues, and Bid/Fold stay on screen
- Results screen that breaks the series down by the simulator's actual inputs (offense, defense, matchup ratings, fit and chemistry, bench depth)
- Three ways to play:
  - **Same Computer** — pass-and-play on one device
  - **Host Room** — create a private room with a 6-character code, play with friends on separate devices
  - **Join Code** — join a friend's room

## Running it locally

```bash
npm install
npm start
```

Then open **http://localhost:3000** in your browser. To test multiplayer, open a second browser tab/window (or have a friend on the same network hit `http://<your-ip>:3000`). Each tab holds its own seat.

## Online rooms

Online drafts are server-authoritative: the server owns turns, bids, budgets, rosters, lineups and the series seed, and every phone renders the same state.

**Seats and reconnecting.** Creating or joining a room gives that browser tab a seat with a private resume token. Refreshing the page, or losing the connection and getting it back, restores the same team, budget, roster and draft position. If the tab was closed, the setup screen offers **Rejoin as _name_**. Opening the same seat in a second tab moves it there.

**Grace period and fallbacks.** When a player drops, everyone sees "reconnecting" with a countdown (30 seconds by default). The room waits during that time. After it, the player is marked away and the server acts for them only when the draft is waiting on them:

| Situation | What the server does |
| --- | --- |
| Their bidding turn | Folds for them. If no one connected can still bid on this player and there is no bid yet, it opens at $1 instead so the draft can finish. |
| They are the high bidder | Their bid stands. If everyone else folds, they win the player at that price. |
| They owe a placement | Places the player in the best open slot he is eligible for, then the bench, then any open slot. |
| Their final lineup review | Applies Best Lineup and locks it. |

An away player who comes back takes control again immediately. A started room with nobody connected is removed after 10 minutes.

**Retries.** Every bid, fold, placement and lineup action carries a command id. If a phone loses its connection before the server answers, it re-sends the same id after reconnecting, and the server returns the original result instead of applying the action twice. Bids also name the auction they belong to, so a late bid cannot land on the next player.

**Limits.** Rooms live in server memory. Restarting or redeploying the server (including a free Render instance spinning down) ends every active room. Players then see "That room has ended" and can start a new one.

Tuning (environment variables): `RECONNECT_GRACE_MS` (default `30000`), `AUTO_ACTION_DELAY_MS` (pause before an away seat's automatic move, default `1500`), `EMPTY_ROOM_TTL_MS` (default `600000`).

## Deploying privately for friends

This project includes `render.yaml`, so it is ready to deploy as one Node/Socket.IO web service on Render. Push the project to a private GitHub repository, then in Render choose **New +** → **Blueprint** and select that repository. Render will run `npm ci` and `npm start`, then give you a shareable HTTPS URL.

Share that URL (or the room's **Share Link**) with friends instead of your IP address.

## Project structure
- `server.js` — Express + Socket.IO server: rooms, seats and reconnects, and the authoritative auction, placement and lineup-review commands
- `public/index.html` — the entire game client (UI, Same Computer draft logic, rating system, chemistry engine, series simulation)
- `public/current_nba_players.csv` — player pool data (swap in your own roster/ratings CSV)

## Player data format
The CSV expects columns like `name`, `team`, `position_1`, `overall`, `group_outside_scoring`, `group_defense`, `three_point_shot`, `steal`, `block`, etc. See `public/current_nba_players.csv` for the full column set — the parser is tolerant of missing columns and falls back to `overall` where needed.
