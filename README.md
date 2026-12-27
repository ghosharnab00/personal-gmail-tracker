# Personal Gmail Read Tracker — Free, Open-Source Mailtrack / Mailsuite Alternative

![License: MIT](https://img.shields.io/badge/license-MIT-0095f6.svg)
![Chrome Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-0077cc.svg)
![Cloudflare Workers Free Tier](https://img.shields.io/badge/backend-Cloudflare%20Workers-f38020.svg)
![Zero Gmail OAuth](https://img.shields.io/badge/Gmail%20OAuth-none%20required-16a34a.svg)

A **free, self-hosted, open-source Gmail email tracker & read-receipt Chrome extension** powered by your own **Cloudflare Worker**. Get WhatsApp-style **double blue ticks**, **link-click tracking**, **Active** badges, **24H/48H/72H follow-up reminders**, and **daily reports** — with **no subscription, no "Sent with Mailtrack" signature, and zero Gmail OAuth permissions**.

---

## Why Use This Instead of Mailtrack / Mailsuite?

| Feature | Personal Gmail Read Tracker | Typical Paid Trackers |
|---|---|---|
| Price | **\$0/month** (Cloudflare free tier) | Paid subscription for full features |
| Branding / Email Signature | **None** | Forced signature on free tier |
| Gmail OAuth / Inbox Access | **None required** (pure DOM extension) | Often requests full Gmail read/send scopes |
| Data Ownership | **Your own Cloudflare KV store** | Third-party cloud servers |
| WhatsApp-style Double Blue Ticks | **Yes** — aligned before `To:` in Sent & Primary Inbox | Paid or green ticks |
| Link-Click Tracking | **Yes** (with open-redirect allowlist) | Usually paid |
| `Active` Badge on Recent Opens | **Yes** (pulsing blue pill, configurable window) | Usually paid |
| 24H / 48H / 72H Follow-up Reminders | **Yes** — inline thread banner + desktop notification | Sends clutter emails into your inbox |
| Daily Reports | **Yes** — in-popup `Report` tab + optional free Gmail digest | Paid / email-only |
| Self-Hosted & Open Source | **Yes (MIT)** | Proprietary |

---

## Features

- **Per-compose toggle:** Blue `✓✓ Track ON` / gray `✓ Track OFF` pill right next to Gmail's Send button.
- **Aligned ticks across Gmail:** Single gray `✓` (sent, unread) and double blue `✓✓` (read) aligned in a clean column before sender/recipient names in **Primary Inbox, Sent, Starred, Snoozed, Labels, and Search** (skips Drafts, Spam, and Trash).
- **Link-click tracking:** Rewrites `http://` and `https://` links through your Worker (`GET /c/:id?u=<url>`). Strict per-email allowlist blocks open-redirect abuse (`403` for unregistered URLs, `400` for non-HTTP schemes). Toggleable anytime in Settings.
- **`Active` & `Follow up` row tags:** Right-most pulsing blue **`Active`** pill on recently opened/clicked emails; amber **`Follow up`** pill on emails unopened past your threshold.
- **Inline follow-up reminder banner:** Appears inside unopened threads past 24h (configurable) with one-click **`24H`**, **`48H`**, **`72H`** snooze or **`Disable`** — synced to your Worker via `PATCH /api/emails/:id`.
- **Activity & Report dashboard:**
  - **Activity tab:** Tracked / Read / Active / Follow-up counters, read-rate progress bar, search, pill filters, click chips, and quick actions (`Snooze 24h`, `Reset`, `Copy URL`, `Delete`).
  - **Report tab:** **24H / 7D / 30D** digest showing Recently Active and Needs Follow-up emails, plus one-click **Copy Report**.
  - **Optional daily email digest:** Drop-in Google Apps Script (`backend/daily-report-gas.gs`) sends a free daily report email straight to your own Gmail inbox with zero third-party email services.
- **Desktop notifications:** Alerts on first read, link click, overdue follow-up, and once-a-day digest.

---

## Architecture

```mermaid
flowchart LR
  A["Gmail Compose (Chrome MV3)"] -->|"1. Inject 1×1 pixel + rewrite links"| B["Sent Email"]
  A -->|"2. POST /api/emails (Bearer API_SECRET)"| C["Cloudflare Worker"]
  B -->|"3. Recipient opens / clicks"| C
  C -->|"4. Async log (respects grace period)"| D["Cloudflare KV (TRACK_KV)"]
  A -->|"5. Sync status & report"| C
  C -->|"6. Single gray ✓ / Double blue ✓✓ / Active"| A
```

---

## 5-Minute Self-Hosting Setup

### 1. Deploy the Free Backend (Cloudflare Workers)

A public HTTPS URL is required so recipients' email clients can load the 1×1 GIF pixel and follow tracked links. Cloudflare Workers' free tier includes **100,000 requests/day**, zero cold starts, and proper `image/gif` responses (no redirects).

```bash
git clone https://github.com/ghosharnab00/personal-gmail-tracker.git
cd personal-gmail-tracker/backend

# Log in to Cloudflare (free account works)
npx wrangler login

# Create your KV namespace
npx wrangler kv namespace create TRACK_KV
```

Copy the returned KV namespace `id` into `backend/wrangler.toml`, replacing `YOUR_KV_NAMESPACE_ID`.

Then set a strong random API secret (never commit it) and deploy:

```bash
# Generate a secret and save it inside Cloudflare Secrets
npx wrangler secret put API_SECRET

# Deploy the Worker
npx wrangler deploy
```

Wrangler prints your live URL, e.g.:
`https://personal-gmail-tracker.<your-subdomain>.workers.dev`

*(Tip: Keep your own `wrangler.toml` with your KV ID in a gitignored `wrangler.local.toml` and deploy with `npx wrangler deploy -c wrangler.local.toml` if you plan to contribute back.)*

---

### 2. Install the Chrome Extension (Unpacked)

1. Open `chrome://extensions/` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder from this repo.
4. Click the blue **`✓✓`** extension icon → **Settings**.
5. Enter your **Backend Worker URL** and **API Secret**.
6. Click **Test Connection** → **Save Settings**.
7. Refresh Gmail (`https://mail.google.com/`). You'll see **`✓✓ Track ON`** next to **Send** in Compose.

*(No Google sign-in or Gmail OAuth authorization is required.)*

---

### 3. Optional: Daily Report Email in Your Inbox

The extension already includes a built-in **Report** tab and once-a-day desktop notification. If you also want a daily digest email delivered straight to your Primary Inbox (like *Mailsuite Daily Report*):

1. Open [script.google.com](https://script.google.com) → **New project**.
2. Paste [`backend/daily-report-gas.gs`](backend/daily-report-gas.gs).
3. Go to **Project Settings → Script Properties** and add:
   - `WORKER_URL` = your deployed Worker URL
   - `API_SECRET` = your Worker `API_SECRET`
4. Add a **Time-driven Trigger** → **Day timer** → **8am to 9am** → function `sendDailyTrackerReport`.

100% free — uses your own Google account, no SendGrid/Resend/Mailgun required.

---

### 4. Local Development Server (Optional)

Run the API locally without deploying (note: remote email recipients cannot reach `localhost`):

```bash
API_SECRET=my-test-secret node backend/dev-server.js
```

Point the extension's **Settings → Backend Worker URL** to `http://localhost:8787` with `my-test-secret`.

---

## REST API Reference

All `/api/*` routes require `Authorization: Bearer <API_SECRET>` (or `X-API-Key`).

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/p/:id.gif` | Public | Serves 42-byte transparent 1×1 `GIF89a` (`no-store`) and logs an open (respects grace period) |
| `GET` | `/c/:id?u=<url>` | Public | Redirects `302` to an allowlisted URL and logs a link click (also counts as read) |
| `GET` | `/health` | Public | Health check (`{ ok, service, configured }`) |
| `GET` | `/api/ping` | Bearer | Verifies authentication |
| `GET` | `/api/emails` | Bearer | Lists tracked emails sorted newest first |
| `POST` | `/api/emails` | Bearer | Registers a tracked email (`id`, `subject`, `recipient`, `sentAt`, `graceSeconds`, `links[]`) |
| `PATCH` | `/api/emails/:id` | Bearer | Updates `snoozeUntil` or `reminderDisabled` |
| `POST` | `/api/emails/:id/reset` | Bearer | Resets open and click counters/history |
| `DELETE` | `/api/emails/:id` | Bearer | Deletes a tracked email record |
| `GET` | `/api/report?hours=24` | Bearer | Returns structured report totals, active emails, and follow-up list |

---

## Security & Privacy

- **Zero Gmail OAuth:** The extension never requests Google API tokens or access to read your inbox server-side.
- **Timing-safe auth:** `/api/*` uses constant-time comparison against your `API_SECRET`.
- **Open-redirect protection:** `GET /c/:id?u=<url>` rejects any URL not registered in that email's `links` allowlist (`403`) and rejects non-HTTP(S) schemes (`400`).
- **Self-hosted storage:** All tracking metadata lives strictly in your own Cloudflare KV namespace — nothing is sent to the repo author or any third party.
- **Respect privacy & law:** Ensure your use of read-receipt pixels complies with local privacy laws and recipient expectations.

---

## Real-World Email Tracking Caveats

- **Apple Mail Privacy Protection:** Apple pre-fetches remote images via proxy servers even if a recipient hasn't read the email. The tracker flags these as `Apple Mail (may prefetch)`.
- **Gmail Image Proxy:** Gmail proxies and caches images via `GoogleImageProxy`, so repeated opens from Gmail can occasionally count once.
- **Self-opens / send-time fetches:** A configurable **grace period** (default `20` seconds) ignores immediate send-time fetches. If you open your own sent email later and trigger a hit, use **Reset** in the popup.
- **Blocked remote images:** If a recipient disables remote images (common in some corporate Outlook setups), the pixel won't load — though clicking a tracked link still marks the email read.
- **Desktop Chrome only:** Because this is a Chrome extension, it tracks emails sent from Gmail in desktop Chrome (not the Gmail mobile app).

---

## FAQ

**Is this completely free forever?**
Yes. Cloudflare Workers' free tier (100,000 requests/day) and KV free tier (1,000 writes/day) comfortably cover personal email tracking.

**Can I use this across multiple Gmail accounts or a small team?**
Yes — either deploy one free Worker per account, or migrate KV to Cloudflare D1 with per-user API keys so everyone shares one Worker with isolated data.

**Can I use my own custom domain instead of `*.workers.dev`?**
Yes. If your domain's DNS is on Cloudflare, attach it as a Custom Domain on your Worker and update **Backend Worker URL** in the extension's Settings.

**Does it work with the Chrome Web Store?**
To share without *Load unpacked*, you can narrow `host_permissions` in `extension/manifest.json` to your own Worker URL and publish as **Unlisted** on the Chrome Web Store (\$5 one-time developer fee).

---

## Contributing

Contributions, bug fixes, and UI improvements are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](.github/SECURITY.md).

## License

[MIT](LICENSE) — free to use, modify, and self-host.
