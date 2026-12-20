# 7. Deployment (Ubuntu): the earlier Node version

> **Not the current setup.** The backend now runs on Cloudflare Workers + D1. To deploy it, follow [Cloudflare Workers + D1](11-cloudflare-workers.md#7-deploying-step-by-step).
>
> This doc describes the self-hosted Node version (Express, `better-sqlite3`, `src/server.js`, `.env`, systemd), which isn't in the current code. A copy of that version was kept as `strava-bro-node-backend-backup.tar.gz` next to the project folder. The commands below only work with that copy. Sections 9 to 12 (test, raise capacity, invite) still apply to either setup.

```mermaid
flowchart LR
    PH["iPhone"] -- "HTTPS 443" --> EDGE["Tunnel edge<br/>Tailscale or Cloudflare"]
    ST["Strava webhooks"] -- "HTTPS 443" --> EDGE
    EDGE -- "encrypted tunnel,<br/>started from your machine" --> AGENT["tailscaled or cloudflared<br/>on Ubuntu"]
    AGENT -- "http://127.0.0.1:3000" --> NODE["Node backend<br/>systemd service"]
    NODE --> DB[("data/leaderboard.db")]
```

The tunnel connects **outbound** from your machine, so you don't open any router ports, and your home IP isn't exposed.

## 1. Prerequisites

```bash
sudo apt update
sudo apt install -y git sqlite3 build-essential python3   # build tools only needed if better-sqlite3 has to compile
node -v     # needs v22 or newer
```

If Node is older, install the current LTS (for example with [nvm](https://github.com/nvm-sh/nvm) or NodeSource packages).

## 2. Get the code in place

```bash
sudo mkdir -p /opt/weekly-leaderboard && sudo chown $USER: /opt/weekly-leaderboard
git clone <your repo> /opt/weekly-leaderboard
cd /opt/weekly-leaderboard
npm ci --omit=dev
cp .env.example .env && chmod 600 .env
```

## 3. Configure `.env`

| Variable | Required | Example | Notes |
|----------|----------|---------|-------|
| `BASE_URL` | yes | `https://my-box.tail1234.ts.net` | Public HTTPS address, no trailing slash. Its host must match Strava's Authorization Callback Domain. |
| `PORT` | no | `3000` | Local port |
| `HOST` | no | `127.0.0.1` | Keep it on localhost. The tunnel reaches it there. |
| `STRAVA_CLIENT_ID` | yes | `12345` | From strava.com/settings/api |
| `STRAVA_CLIENT_SECRET` | yes | `abc…` | Keep private |
| `STRAVA_WEBHOOK_VERIFY_TOKEN` | yes | output of `openssl rand -hex 16` | Any random string |
| `STRAVA_SUBSCRIPTION_ID` | after step 7 | `120475` | Ignores events for any other subscription |
| `INVITE_CODE` | no | `blue-otter-42` | The first room's code, set on first use. Other rooms get theirs from `npm run room`. Make it hard to guess. |
| `LEADERBOARD_TZ` | no | `Australia/Brisbane` | Weeks run Monday to Monday in this zone. For friends in several countries, use the one furthest behind, so everyone gets their whole Sunday. Awards about the time of day use each runner's own clock. |
| `DB_PATH` | no | `./data/leaderboard.db` | SQLite file |
| `RECONCILE_HOURS` | no | `6` | Catch-up sync interval |

Load it with Node's built-in flag: `node --env-file=.env src/server.js`. You don't need the `dotenv` package.

## 4. Public HTTPS. Pick one option.

### Option A: Tailscale Funnel (free, no domain needed)

You get `https://<machine>.<tailnet>.ts.net`.

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

In the Tailscale admin console, turn on **MagicDNS** and **HTTPS certificates**. Then:

```bash
sudo tailscale funnel --bg 3000     # public https://<machine>.<tailnet>.ts.net → localhost:3000
tailscale funnel status             # shows the public URL
sudo tailscale funnel reset         # turns it off
```

- `--bg` keeps it running after you close the terminal, and brings it back after a reboot.
- The first run may ask you to allow Funnel in your tailnet policy. Follow the link it prints.
- Funnel is in beta. Public ports are limited to 443, 8443 and 10000. The command above uses 443.

### Option B: Cloudflare Tunnel (needs a domain on Cloudflare)

You get `https://leaderboard.example.com`.

```bash
# Install cloudflared from Cloudflare's apt repository (see their docs), then:
cloudflared tunnel login                          # pick your domain in the browser
cloudflared tunnel create leaderboard             # note the UUID and credentials file path
cloudflared tunnel route dns leaderboard leaderboard.example.com
```

Write `~/.cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /home/<you>/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: leaderboard.example.com
    service: http://localhost:3000
  - service: http_status:404
```

```bash
cloudflared tunnel run leaderboard        # test it in the foreground
sudo cloudflared service install          # then run it as a service on boot
```

### After either option

1. Put the public URL in `.env` as `BASE_URL`.
2. Put its **host** in Strava's **Authorization Callback Domain**.

## 5. Run it as a systemd service

`/etc/systemd/system/weekly-leaderboard.service`:

```ini
[Unit]
Description=Weekly Leaderboard
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<you>
WorkingDirectory=/opt/weekly-leaderboard
ExecStart=/usr/bin/env node --env-file=.env src/server.js
Restart=on-failure
RestartSec=5
Environment=NODE_ENV=production
# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=read-only
ReadWritePaths=/opt/weekly-leaderboard/data

[Install]
WantedBy=multi-user.target
```

If you installed Node with nvm, replace `/usr/bin/env node` with the full path from `which node`, because systemd doesn't load your shell profile.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now weekly-leaderboard
journalctl -u weekly-leaderboard -f          # logs
curl -s https://<your-public-host>/healthz   # → {"ok":true}
```

## 6. Keep the machine awake

Webhooks only arrive while the machine is on. On a desktop or laptop:

```bash
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
```

The 6-hourly catch-up fills gaps after any downtime, but an always-on machine means the board updates within seconds.

## 7. Register the Strava webhook (once)

With the service running and reachable:

```bash
npm run webhook:create       # or use the curl command in the Strava integration doc
# → {"id": 120475}
```

Add `STRAVA_SUBSCRIPTION_ID=120475` to `.env`, then `sudo systemctl restart weekly-leaderboard`.

If your public URL ever changes, delete the old subscription and create a new one. You can only have one.

## 8. Invite your friends

Rooms are made by you, the owner, from the project folder (the Workers version):

```bash
npm run room -- create "Run club"             # prints a new random code, starts at 20 Sweat
npm run room -- create "Run club" --code rc7  # or pick the code
npm run room -- list                          # every room: id, code, members, target
npm run room -- rename 1 "Weekend crew"       # by id or code
npm run room -- code 1 new-code               # change a code; the old one stops working
```

Add `--local` to use the `wrangler dev` database. The first room also takes `INVITE_CODE`, if set, the first time someone signs in.

Send each friend:

1. The URL
2. Their room's code (also on the People screen, for anyone in the room)
3. These steps: "Open it in Safari → Share → Add to Home Screen → open it **from the Home Screen** → enter the code → Connect with Strava → choose your name and tick sharing."

## 9. Backups

```bash
mkdir -p /opt/weekly-leaderboard/backups && chmod 700 /opt/weekly-leaderboard/backups
crontab -e
# 03:30 every night: back up, keep 7 days
30 3 * * * cd /opt/weekly-leaderboard && sqlite3 data/leaderboard.db ".backup 'backups/lb-$(date +\%F).db'" && find backups -name 'lb-*.db' -mtime +7 -delete
```

## 10. Updating

```bash
cd /opt/weekly-leaderboard
git pull
npm ci --omit=dev
sudo systemctl restart weekly-leaderboard
```

If anything in `public/` changed, bump `CACHE` in `public/sw.js` (for example `leaderboard-v2`) so phones pick up the new files.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Strava says "invalid redirect_uri" | Callback domain doesn't match `BASE_URL`'s host | Set Authorization Callback Domain to the exact host |
| A second friend can't authorise | Still in Single Player Mode | Upgrade to 10 athletes in the Strava API dashboard |
| `webhook:create` fails | Server not reachable, slow, or wrong verify token | Check `curl $BASE_URL/healthz`, logs, and `.env` |
| Leaderboard doesn't update after a run | Webhook not registered, or machine was asleep | `npm run webhook:view`, then wait for catch-up or tap Refresh |
| Friend signed in but the Home Screen app still shows Join | They signed in from Safari, not the Home Screen app | Open the Home Screen app and connect from there |
| `better-sqlite3` fails to install | No prebuilt binary for your Node version | `sudo apt install build-essential python3`, then `npm ci` again |
| 429s in the logs | Too many refreshes or a loop | Check the rate-limit headers and the catch-up interval |
