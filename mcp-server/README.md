# ArusLog Remote MCP Server (`mcp-server/`)

Stateless MCP server (`POST /mcp`) for **Claude Web**, **Gemini Web**, and **Cloudflare MCP Portal**. Your `aruslog.sqlite` file stays in your own Google Drive `appDataFolder` — the server doesn't store user tokens or databases.

## Prerequisites

- Node.js 18+
- A Google Cloud project with **Google Drive API** enabled
- A Cloudflare Workers account (or Docker / Bun for self-hosting)

## 1. Google Cloud OAuth Setup

1. In [Google Cloud Console](https://console.cloud.google.com/), enable **Google Drive API**.
2. On **OAuth consent screen**, add `https://www.googleapis.com/auth/drive.appdata`.
   - Add yourself under **Test users** while testing, or switch to **In production** so refresh tokens don't expire every 7 days.
3. Create an **OAuth client ID** (Web application) and add your callback URL to **Authorized redirect URIs**:
   - Cloudflare Workers: `https://<your-worker-subdomain>.workers.dev/oauth/callback`
   - Self-hosted / Docker: `https://<your-domain>/oauth/callback`
   - Local dev: `http://localhost:8787/oauth/callback`
4. Copy the **Client ID** and **Client Secret**.

## 2. Deploy

### Cloudflare Workers

`wrangler.toml` bundles `../web` via `[assets]`, so a single Worker deployment serves both the PWA (`/`, `/privacy.html`) and the MCP / Auth Relay endpoints on the same domain. Static asset requests on Workers Static Assets do not consume your daily Worker invocation quota.

```bash
cd mcp-server
npm install
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler deploy
```

Receipt-upload links (`upload_url`) point to your ArusLog PWA. The PWA records its own address on the Drive snapshot when it saves, so no setup is needed. To force an address, set `APP_URL` (for example `APP_URL=https://your-pwa.example`) as a Worker variable or env var.

Check `/health`:

```bash
curl https://<your-worker-subdomain>.workers.dev/health
```

### Docker (Prebuilt Image)

```bash
docker run -d \
  --name aruslog-mcp \
  -p 8787:8787 \
  -e GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com \
  -e GOOGLE_CLIENT_SECRET=your-client-secret \
  khad1r/aruslog-mcp:latest
```

Or with Docker Compose (`khad1r/aruslog-mcp:latest`):

```yaml
services:
  aruslog-mcp:
    image: khad1r/aruslog-mcp:latest
    ports:
      - "${PORT:-8787}:8787"
    environment:
      - GOOGLE_CLIENT_ID=${GOOGLE_CLIENT_ID}
      - GOOGLE_CLIENT_SECRET=${GOOGLE_CLIENT_SECRET}
    restart: unless-stopped
```

### Docker (Build Locally)

1. Create `mcp-server/.env`:
   ```dotenv
   GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=your-client-secret
   PORT=8787
   ```
2. Start it behind HTTPS (Caddy, Nginx, or Cloudflare Tunnel):
   ```bash
   cd mcp-server
   docker compose up -d
   ```

Or run directly with Bun: `npm run start:docker`.

## 3. Connect Your AI Client

- **Claude Web:** Settings → Connectors → Add custom connector → `https://<your-domain>/mcp`, then sign in with Google.
- **Gemini Web:** Settings → Extensions / MCP → add `https://<your-domain>/mcp`, then sign in with Google.
- **Cloudflare MCP Portal:** In Zero Trust → Access → AI Controls → MCP Servers, add `https://<your-domain>/mcp` with **OAuth** auth and attach it to your Portal.

## Token Refresh

- Login requests `access_type=offline`, so your MCP client or Cloudflare MCP Portal gets a refresh token and renews expired 1-hour access tokens automatically.
- Keep your Google OAuth consent screen **In production** (verification isn't required for personal use) to avoid Google's 7-day Testing token expiry.

## 4. Cloudflare Production Hardening (Optional)

If you host both the PWA and `mcp-server` on the same Cloudflare custom domain and connect via **Cloudflare MCP Portal**:

- **Keep PWA public:** Leave `/` and static assets open so users and Google OAuth branding verification can access them.
- **Lock `/mcp` backend to Cloudflare AI Controls (WAF Custom Rule):** Do **not** wrap `/mcp`, `/.well-known/*`, `/oauth/register`, or `/oauth/token` in a Cloudflare Access login wall (it causes `302` redirects that break AI Controls sync). Instead, block public access at the WAF edge unless `ip.src.asnum eq 13335` (Cloudflare's network), and protect your **MCP Portal** (`mcp.<your-domain>`) with Cloudflare Access.
- **Lock `/web-auth/*` & `/health` with Cloudflare Access (`self_hosted`, `session_duration: 720h`):** Because the PWA and `/web-auth/*` share the same origin, `CF_Authorization` works as a first-party cookie. Saving your server URL in **Pengaturan** automatically redirects through `/web-auth/login?next=/#/setting` when Access login is needed. *(Make sure any reusable Access policy does not override the app's `session_duration` with a shorter value.)*
- **Edge anti-bot & quota protection (Free plan):**
  - Enable **Bot Fight Mode** (`Security → Bots`).
  - Add a **Rate Limiting Rule** (`20 requests / 10 seconds` per IP → `Block`) matching `/mcp*`, `/oauth*`, `/web-auth*`, and `/health`.
  - Add a **WAF Custom Rule** blocking common scanner probes (`/.env*`, `/.git*`, `/wp-*`, `/xmlrpc.php`, `*.php`).

## Local Development

Create `mcp-server/.dev.vars`:

```dotenv
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your-client-secret
```

```bash
cd mcp-server
npm run dev
npm run typecheck
```
