# Deploying to Northflank

This bot uses `@whiskeysockets/baileys` (pure Node.js WebSocket—no Chromium or Puppeteer required) and persists WhatsApp session credentials, raid cooldown state, and logs in `RAID_DATA_DIR` (`/data` in the container).

## 1. Service Type & Build

1. Push this repository to GitHub (make sure `.baileys_auth/` and `.env` remain gitignored).
2. In Northflank, create a **Combined Service** (or **Deployment Service**) connected to your repository.
3. Under **Build**, choose **Dockerfile** (defaults to `/Dockerfile`).

## 2. Persistent Volume (Required)

WhatsApp authentication and raid cooldown state must survive restarts and redeploys:

1. Go to **Volumes** in your Northflank service and add a persistent volume.
2. Set **Mount path** to `/data`.
3. Size: **1 GB** is plenty for `baileys-auth.sqlite`, `raid-state.json`, and `raid-logs/`.

> The container entrypoint automatically ensures `/data` is writable by the `node` user on startup.

## 3. Compute Plan

Because Baileys runs over Node.js WebSocket without a browser, memory usage is typically **~50–100 MB**:

- Works comfortably on Northflank's **free tier / 512 MB RAM** plan.

## 4. Networking & Health Check

- **Port:** `3000` (HTTP) — or whatever `PORT` you configure. (You do **not** need to expose it publicly.)
- **Health check (Liveness / Readiness):** HTTP `GET` on `/health` (returns `200` JSON with WhatsApp state and `afkEnabled`, or `503` on fatal disconnect so Northflank restarts the container).

## 5. Environment Variables

Set these in Northflank under **Environment**:

| Variable | Recommended Value | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port for `/health` endpoint |
| `RAID_DATA_DIR` | `/data` | Matches the mounted persistent volume |
| `PAIR_PHONE` | `2348012345678` | Your WhatsApp number with country code (no `+`). Prints an 8-character pairing code in logs on first login |
| `AUTO_AFK` | `true` | Automatically enables AFK mode after WhatsApp becomes ready (survives container restarts) |
| `TZ` | `Africa/Lagos` | Sets timezone for log timestamps |

Optional troubleshooting variables:
- `FRESH_SESSION=true` — wipes `/data/baileys-auth.sqlite` (and any legacy `/data/.baileys_auth`) on startup if your session is logged out or stuck. **Remove or set to `false` once linked.**
- `DEBUG_WA=true` — prints Baileys socket logs.

## 6. First-Time WhatsApp Linking

1. Deploy the service and open **Logs** in Northflank.
2. If `PAIR_PHONE` is set, look for:
   ```text
   WHATSAPP PAIRING CODE: XXXX-XXXX
   ```
   On your phone: **WhatsApp → Linked Devices → Link a Device → Link with phone number instead** and enter the code.
3. Once linked, the session is saved inside `/data/baileys-auth.sqlite` (a single SQLite database—migrated automatically from any legacy `/data/.baileys_auth` folder while pruning `message-secret-*` files to avoid inode exhaustion). Future restarts and redeploys will reconnect automatically without re-linking.
4. Send `afk on` or `afk off` to your own WhatsApp chat ("Message Yourself") at any time to toggle automation.
