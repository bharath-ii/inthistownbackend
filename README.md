# inthistownbackend

Real-time WebSocket multiplayer room & leaderboard server for **In This Town** (Unity AR laser-tag FPS).

## Endpoints
- WebSocket: `wss://<host>/ws` (local: `ws://localhost:8080/ws`)
- Health check: `GET` / `HEAD /health` (also `/api/health`)
- Leaderboard dashboard: `/leaderboard`
- Leaderboard API: `GET` / `POST /api/leaderboard`
- Active rooms API: `GET /api/rooms`

## Local Run & Test
```bash
npm start
npm test
```

## Render Deployment
- **Build Command:** `npm install --omit=dev`
- **Start Command:** `node server.js`
- **Health Check Path:** `/health`
- Config Blueprint included in `render.yaml`.
