# NBA Auction Draft

A full-stack, real-time auction draft game. Bid against friends for real NBA players, build a balanced 5-man or 10-man roster, and see a projected series winner based on team ratings and chemistry.

## Features
- Live bidding auction with per-team budgets and roster-space-aware max bid caps
- Dual OFF/DEF player ratings blended into a 40–99 OVR score, computed from granular attributes (shooting, playmaking, defense, athleticism)
- Position-fit penalty system for placing players outside their natural slot
- Playstyle tags (Scorer, Playmaker, Rebounder, Defender, etc.) and pairwise chemistry scoring
- Three ways to play:
  - **Same Computer** — pass-and-play locally, no server needed
  - **Host Room** — create a private room with a 6-character code, play with friends on separate devices
  - **Join Code** — join a friend's room

## Running it locally

```bash
npm install
npm start
```

Then open **http://localhost:3000** in your browser. To test multiplayer, open a second browser tab/window (or have a friend on the same network hit `http://<your-ip>:3000`).

## Deploying privately for friends

This project includes `render.yaml`, so it is ready to deploy as one Node/Socket.IO web service on Render. Push the project to a private GitHub repository, then in Render choose **New +** â†’ **Blueprint** and select that repository. Render will run `npm ci` and `npm start`, then give you a shareable HTTPS URL.

Share that URL with friends instead of your IP address. The room lobby is synchronized, but live cross-device bidding is still not server-authoritative, so use Same Computer for complete drafts until online auction synchronization is implemented.

## Project structure
- `server.js` — Express + Socket.io server; handles room creation/joining/starting
- `public/index.html` — the entire game client (UI, draft logic, rating system, chemistry engine)
- `public/current_nba_players.csv` — player pool data (swap in your own roster/ratings CSV)

## Player data format
The CSV expects columns like `name`, `team`, `position_1`, `overall`, `group_outside_scoring`, `group_defense`, `three_point_shot`, `steal`, `block`, etc. See `public/current_nba_players.csv` for the full column set — the parser is tolerant of missing columns and falls back to `overall` where needed.
