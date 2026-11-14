# ZKT SaaS — Production Deployment Guide

## 1. Required environment (`.env`)

```env
NODE_ENV=production
JWT_SECRET=<long random string — REQUIRED in production, server refuses to start without it>
PORT=8080

# Super-admin seed (first run only)
SUPERADMIN_USER=superadmin
SUPERADMIN_PASS=<strong password>

# BioTime (if used)
BIOTIME_PASSWORD=...

# Device reconnect/restart এ কত দিন পিছনের stored log টানা হবে।
# Default 7. Device বা server অনেক দিন বন্ধ থাকার পর backfill করতে হলে এটা
# সাময়িকভাবে বাড়িয়ে নিয়ে একবার restart করুন (যেমন 45), তারপর আবার নামিয়ে দিন —
# বড় মান মানে প্রতিটা reconnect এ বেশি record পড়া ও পাঠানো।
HISTORY_BACKFILL_DAYS=7

# Webhook delivery এ সর্বোচ্চ কত চেষ্টা (exponential backoff: 0.5s, 1s, 2s…)।
# 5xx ও network error এ retry হয়; 4xx (যেমন 401 invalid signature) এ হয় না,
# কারণ ওটা config ভুল। যেটাই হোক, ব্যর্থ payload webhook_dead_letter এ জমা থাকে।
WEBHOOK_MAX_ATTEMPTS=4

# SMTP for email notifications (optional; mock mode without it)
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=...
SMTP_PASS=...
SMTP_FROM="ZKT SaaS <no-reply@example.com>"
```

Generate a secret: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`

## 2. Run the server

```bash
cd ZKT && npm install
NODE_ENV=production node zkttcp.js
```

For a resilient service use pm2 (`pm2 start zkttcp.js --name zkt`) or a
Windows service (nssm), or IIS as a reverse proxy (see below).

## 3. HTTPS + WSS behind a reverse proxy

The React panel, the API, WebSocket dashboards, the device agent, and ADMS
push all go through one port. Terminate TLS at a proxy and forward to :8080.

### Caddy (simplest — automatic Let's Encrypt)

```
api.yourdomain.com {
    reverse_proxy localhost:8080
}
```

### nginx

```nginx
server {
    listen 443 ssl;
    server_name api.yourdomain.com;
    ssl_certificate     /etc/letsencrypt/live/api.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        # WebSocket upgrade (dashboard + device agent)
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;   # long-lived WS connections
    }
}
```

Frontend `.env`: `VITE_WS_URL=wss://api.yourdomain.com`

## 4. Frontend (React panel)

```bash
cd ZKT-front/zkt-dashboard
npm install && npm run build     # → dist/
```
Serve `dist/` from any static host (nginx, Netlify, IIS). Set `VITE_WS_URL`
before building.

## 5. Security checklist

- [ ] `JWT_SECRET` set (server exits in production without it)
- [ ] Default `superadmin/admin123` and `orgadmin/admin123` passwords changed
- [ ] TLS in front of everything (HTTPS + WSS)
- [ ] `zkt.db` on a disk with backups (see below)
- [ ] Login rate limiting is built in (10/min per IP+user)
- [ ] Firewall: only 80/443 public; :8080 bound to localhost when proxied

## 6. Backups

`zkt.db` is a single SQLite file. Safest online copy:

```bash
sqlite3 zkt.db ".backup 'backup/zkt-$(date +%F).db'"
```

Schedule daily (Task Scheduler / cron) and keep 7–30 rotations off-machine.

## 7. Device connectivity for remote customers

- **ADMS-capable devices**: point the device's cloud/ADMS server setting at
  `https://api.yourdomain.com/iclock` — no software needed on site.
- **Older TCP-only devices**: run the **ZKT Agent** (see `zkt-agent/README.md`)
  on any always-on PC in the customer's LAN; it connects outbound to
  `wss://api.yourdomain.com` with the org's agent key.
