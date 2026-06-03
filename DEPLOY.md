# nonos Push Server — Render Deployment Guide

This is a standalone Node.js server that handles Web Push notification delivery
and schedules the 3-hour water reminder cron job for all users.

## Why a separate server?

InfinityFree is PHP shared hosting — it cannot run Node.js processes.
This server lives on Render (free tier) and does the WebPush delivery that
InfinityFree cannot do.

## Deploy to Render (free tier) — step by step

### 1. Create a GitHub repository for the push server

```bash
# From the push-server/ folder:
git init
git add .
git commit -m "init nonos push server"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/nonos-push-server.git
git push -u origin main
```

### 2. Create a new Render Web Service

- Go to https://render.com → New → Web Service
- Connect your GitHub repository
- Settings:
  - **Name**: `nonos-push` (or any name — this becomes your URL)
  - **Runtime**: Node
  - **Build Command**: `npm install`
  - **Start Command**: `node index.js`
  - **Instance Type**: Free

### 3. Set environment variables on Render

In your Render service → Environment tab, add:

| Key | Value |
|-----|-------|
| `VAPID_PUBLIC_KEY` | `BGl3HhMUtChBTmhD9OAPT_J7ChEjtN3c7kQEaTi3DdXD2Y3FYFJpwgU-2dfRg6j-VSS-thfiZfDu6fGwTrjnOc4` |
| `VAPID_PRIVATE_KEY` | `p38sNSmc3rijTKW4en3wiNorxpUn5mOx19AZW2tGA4U` |
| `VAPID_EMAIL` | `mailto:nonos@nonos.app` |
| `PUSH_SECRET` | *(any random string you choose — e.g., `abc123xyz789`)* |
| `ALLOWED_ORIGINS` | `https://yoursite.infinityfreeapp.com` *(your InfinityFree URL)* |

### 4. Note your Render URL

After deploying, Render gives you a URL like:
```
https://nonos-push.onrender.com
```
(or whatever you named the service)

### 5. Update the nonos frontend

Edit `artifacts/nonos/.env.production` and set:
```
VITE_PUSH_SERVER_URL=https://nonos-push.onrender.com
VITE_PUSH_SECRET=abc123xyz789
```
Use the same `PUSH_SECRET` you set on Render.

Then rebuild the nonos app:
```bash
cd artifacts/nonos
VITE_PUSH_SERVER_URL=https://nonos-push.onrender.com \
VITE_PUSH_SECRET=abc123xyz789 \
PORT=5173 BASE_PATH=/ pnpm run build
```

### 6. Set up UptimeRobot (REQUIRED for water reminders)

Render free tier sleeps after 15 minutes of no traffic.
If it sleeps, the 3-hour water reminder cron job pauses.
**Fix: add a free UptimeRobot monitor:**

1. Go to https://uptimerobot.com — create a free account
2. Add Monitor:
   - Type: HTTP(s)
   - URL: `https://nonos-push.onrender.com/health`
   - Monitoring Interval: 5 minutes
3. Save — UptimeRobot will ping your server every 5 min, keeping it awake.

## Verify it works

```bash
# Health check
curl https://nonos-push.onrender.com/health

# Test push send (replace with a real push subscription)
curl -X POST https://nonos-push.onrender.com/push/send \
  -H "Content-Type: application/json" \
  -H "X-Push-Secret: YOUR_SECRET" \
  -d '{"subscriptions":[...], "title":"Test", "body":"Hello!"}'
```

## Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Status check — ping with UptimeRobot |
| `POST` | `/push/send` | Send push to provided subscriptions |
| `POST` | `/push/register` | Register a subscription for water reminders |

All write endpoints accept an `X-Push-Secret` header (or `secret` in the body)
matching the `PUSH_SECRET` env var.
