# Awesome Tanks MP

Multiplayer prototype using the sprite atlas from Awesome Tanks 2
(`public/game.png` + `public/game.json`, copied from the `gh-pages` branch of ubg98/AwesomeTanks2).

## Run locally
```
npm install
npm start        # http://localhost:3000
```
Open it in two browser tabs to test.

## Deploy on Render (free)
1. Push this folder to a GitHub repo (`node_modules` is git-ignored).
2. Render → New → Web Service → pick the repo.
3. Build command `npm install`, start command `npm start` (or just use the included `render.yaml`).
4. Open the `.onrender.com` URL. WebSockets work on the free tier; it sleeps after ~15 min idle, so the first load can take ~30 s.

## Controls
WASD / arrows drive · mouse aims the turret · click fires · 1-7 switch weapon (cannon, minigun, shotgun, rockets, laser, railgun, mines). Ammo does not regenerate and each weapon has its own reserve capacity (minigun 200, mines 50); damaged barrels explode when destroyed and crates have health and restore 30 ammo to the weapon that destroyed them.

## How it works
- `server.js` – authoritative: 30 Hz tick, tile map, bullets, damage, respawns, scores.
- `public/sim.js` – map generator + tank movement/collision, shared by server and browser so the client can predict its own tank and replay unacknowledged inputs after each snapshot.
- `public/client.js` – canvas renderer. Your tank is predicted; other tanks are interpolated 100 ms in the past.
- Map is generated from a seed on server start (40×28 tiles, 4-way symmetric, enclosed pockets filled). Bricks take 3 hits.
- Each player is a hue-shifted copy of the orange player sprites.

## Ideas for next steps
Sounds (`sounds/*.mp3` in the original repo), the other turret types (laser, flamethrower, ricochet...), pickups (`game/bonuses/*`), teams, hand-made maps, touch controls.

## Note on assets
The sprites belong to the original Awesome Tanks 2 author. Fine for a personal prototype; get permission before publishing it publicly.
