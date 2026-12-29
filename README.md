# mcp-hub

Plug-and-play MCP gateway — connect any MCP server, expose unified tools to your AI assistant.

## What it does

- **Aggregates** multiple upstream MCP servers (stdio, SSE, or Streamable HTTP) into one endpoint
- **Gates** — only the tools/resources/prompts you explicitly allow are exposed to clients
- **Logs** every tool call with client IP, upstream, duration, and request/response byte sizes
- **Custom tools** — built-in tools for Gmail, Google Calendar, health metrics, hub status/logs
- **Resilient** — failed upstreams are skipped and retried automatically in the background
- **Health endpoint** — `GET /health` shows upstream connection states and tool counts
- **Bearer token auth** — optional `HUB_API_KEY` to restrict access

## Quick start

```bash
cp config.example.json config.json    # edit to your upstreams
cp env.example .env                   # fill in secrets
npm install
npm run build
npm start
```

Configure VS Code / Claude Desktop to connect to `http://localhost:3000/mcp` (Streamable HTTP) or `http://localhost:3000/sse` (SSE, legacy).

## Configuration (`config.json`)

```json
{
  "port": 3000,
  "upstreams": [
    {
      "name": "slack",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-slack"],
      "env": {
        "SLACK_BOT_TOKEN": "${SLACK_BOT_TOKEN}",
        "SLACK_TEAM_ID": "${SLACK_TEAM_ID}"
      },
      "namePrefix": "slack__",
      "allowAll": true
    },
    {
      "name": "github",
      "transport": "streamable-http",
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}" },
      "namePrefix": "github__",
      "allowAll": true
    }
  ]
}
```

### Upstream options

| Field | Required | Description |
|---|---|---|
| `name` | ✅ | Unique name, used in logs and as default prefix |
| `transport` | ✅ | `"stdio"`, `"sse"`, or `"streamable-http"` |
| `command` | stdio only | Command to spawn |
| `args` | stdio only | Arguments to command |
| `env` | stdio only | Extra env vars for child process |
| `url` | sse/streamable-http | Full URL of upstream endpoint |
| `headers` | sse/streamable-http | Extra HTTP headers (supports `${ENV_VAR}`) |
| `namePrefix` | | Prefix for tool names (default: `"<name>__"`) |
| `allowAll` | | `true` to allow all tools/resources/prompts |
| `allowedTools` | | Explicit list of allowed tool names |
| `allowedResources` | | Explicit list of allowed resource names |
| `allowedPrompts` | | Explicit list of allowed prompt names |
| `enabled` | | Set to `false` to disable without removing |

Values containing `${VAR_NAME}` are substituted from environment variables at startup.

### Top-level options

| Field | Description |
|---|---|
| `port` | Port to listen on (default: `3000`) |
| `builtinTools` | Built-in tools to expose, by exact name or `*` wildcard (e.g. `"health__*"`), including `hub__status` / `hub__logs`. Omit to expose all; `[]` exposes none. Patterns that match nothing are logged as a warning. |

## Environment variables

| Variable | Description |
|---|---|
| `HUB_API_KEY` | Bearer token clients must send. Unset = no auth (warns on startup) |
| `HUB_CONFIG` | Path to config file (default: `./config.json`) |
| `LOG_LEVEL` | `trace` \| `debug` \| `info` \| `warn` \| `error` (default: `info`) |
| `NODE_ENV` | `production` for JSON logs; any other value → pretty-printed |

> **Tip:** Set `LOG_LEVEL=debug` to also log tool call arguments. Avoid in production — sensitive data may appear in logs.

## Logging

Pretty-printed in dev:
```
[10:23:11] INFO  tool_call     slack__list_channels  ← 192.168.1.5  42ms ✓  [24b → 3841b]
[10:23:19] WARN  tool_blocked  slack__delete_channel ← 192.168.1.5  not in allowlist or not found
```

JSON in production (pipe through `pino-pretty` for human viewing):
```bash
node dist/index.js | npx pino-pretty
```

## Built-in custom tools

The hub includes built-in tools implemented directly in TypeScript:

| Tool prefix | Description |
|---|---|
| `gmail__` | List messages, get full email body, create draft emails (plain text or HTML) |
| `google_calendar__` | List, create, update, delete calendar events |
| `gsheets__` | Read/write spreadsheet values, append rows, clear ranges |
| `hub__` | Hub status, upstream health, log viewer |
| `health__` | Heart rate, steps, sleep metrics (via InfluxDB) |
| `imap__` | Read any IMAP mailbox (folders, filtered message list, full message) and save drafts — never sends; see [IMAP mailbox](#imap-mailbox) |
| `invoices__` | Search accounts and invoices of the invoicing platform, create and change draft invoices — never sends; see [Invoices](#invoices) |
| `mopidy__` | Play songs, artists, albums and playlists on Mopidy; now playing, pause/skip/volume (`MOPIDY_URL`) |
| `portracker__` | Open ports, services, and tracked servers (via portracker) |
| `registry__` | List images and tags in the private Docker registry (v2 API) |
| `paperless__` | Browse/search Paperless-ngx documents (metadata only) and fetch a single document's full content by id |
| `wol__` | Send a Wake-on-LAN magic packet to a configured PC |

These require Google OAuth credentials — see [Google services setup](#google-services-gmail--calendar) below.

## Adding custom tools

Edit `src/tools/index.ts`:

```typescript
import type { CustomTool } from "../types.js";

const myTool: CustomTool = {
  definition: {
    name: "hub__my_tool",
    description: "Does something useful",
    inputSchema: {
      type: "object",
      properties: { input: { type: "string" } },
      required: ["input"],
    },
  },
  handler: async ({ input }) => ({
    content: [{ type: "text", text: `Result: ${input}` }],
  }),
};

export const customTools: CustomTool[] = [myTool];
```

Rebuild with `npm run build`.

## Connecting clients

The hub exposes two server-side transports:

| Endpoint | Transport | Notes |
|---|---|---|
| `POST /mcp` | Streamable HTTP (2025) | Preferred — use this for modern clients |
| `GET /sse` | SSE (legacy) | Backwards-compatible fallback |

### VS Code (`.vscode/mcp.json`)
```json
{
  "servers": {
    "mcp-hub": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer your-api-key" }
    }
  }
}
```

### Claude Desktop
Add to your `claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "mcp-hub": {
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

## Service-specific setup

### Google services (Gmail, Calendar & Sheets)

Gmail, Calendar, and Sheets tools are built into the hub and share a single set of OAuth2 credentials stored in `~/.google-oauth/`.

**1. Create a Google Cloud project & OAuth credentials**

1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a project
2. Enable the **Gmail API**, **Google Calendar API**, and **Google Sheets API**
3. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**
4. Choose **Desktop app**, download the JSON, rename it `gcp-oauth.keys.json`

**2. Authenticate (once)**

Use [cubits-be/google-auth](https://github.com/cubits-be/google-auth) to run the OAuth flow and generate credentials:

```bash
mkdir -p ~/.google-oauth
cp gcp-oauth.keys.json ~/.google-oauth/
# Follow the instructions in cubits-be/google-auth to complete the OAuth flow
# It saves credentials.json in ~/.google-oauth/
```

> The hub loads `credentials.json` from `~/.google-oauth/` automatically on startup — no further interaction needed.
>
> Make sure your OAuth consent screen includes all required scopes: Gmail, Calendar, and Sheets.

---

### GitHub

Uses the hosted GitHub MCP server via Streamable HTTP. Requires a GitHub Personal Access Token with `repo` and `read:org` scopes.

```env
GITHUB_PERSONAL_ACCESS_TOKEN=your_pat_here
```

---

### Home Assistant

**1. Generate a Long-Lived Access Token**

In Home Assistant: **Profile → Long-Lived Access Tokens → Create Token**.

**2. Set env vars**

```env
HASS_HOST=http://homeassistant.local:8123
HASS_TOKEN=your_long_lived_access_token
```

Set `"enabled": true` on the `home-assistant` upstream in `config.json` to activate it.

---

### Paperless-ngx

Implemented as built-in custom tools (`src/tools/paperless.ts`), not a proxied upstream — this gives the hub full control over what's returned instead of depending on a third-party package's fixed response shape.

- `paperless__list_documents` / `paperless__search_documents` return metadata only (title, correspondent, type, tags, dates, and — for search — a short highlighted snippet). They deliberately never include a document's full OCR'd text.
- `paperless__get_document` fetches one document by id, including its full content. This is the only tool that returns full text — used deliberately, after browsing/searching, not as a side effect of listing.
- There are no write/delete tools at all — nothing to allowlist, nothing to accidentally expose.

(An earlier iteration proxied the community [`@nloui/paperless-mcp`](https://www.npmjs.com/package/@nloui/paperless-mcp) stdio server instead, which always returned full document content on every list/search/get call regardless of what was actually needed — every tool call fed full document text into the AI client.)

**1. Create a dedicated read-only Paperless-ngx user**

Don't reuse your personal account's token: Paperless-ngx only supports one active API token per user, and regenerating it invalidates it everywhere else it's used. Instead, create a separate user (**Settings → Users & Groups**) with only **View** permission on:

- Document
- Tag
- Correspondent
- Document type

Leave everything else unchecked, and don't make it a superuser or staff user.

**2. Generate its API token**

Log in as that user → username (top right) → **My Profile** → click the circular-arrow button.

**3. Set env vars**

```env
PAPERLESS_URL=http://your-paperless-instance:8000
PAPERLESS_API_TOKEN=the_dedicated_users_token
```

> **Note:** `view_document` permission doesn't guarantee visibility into every document. Paperless-ngx documents can be owner-restricted per-object (**Settings → Permissions** on a document). If some documents are missing from search/list results, check whether they're scoped to a different owner.
>
> The same applies to tags, correspondents, and document types — they have their own owners. If results show `#id` instead of names (e.g. `tags=[#7, #2]`), those objects are owned by another user and not shared with the read-only one. Fix it under **Manage → Tags / Correspondents / Document Types**: select all → **Permissions** → grant the read-only user **View** (or clear the owner). Names are cached for 5 minutes, but an id missing from the cache triggers an early reload (at most every 30 seconds), so newly created or shared objects show up almost immediately.

---

### IMAP mailbox

Implemented as built-in custom tools (`src/tools/imap.ts`) on top of [`imapflow`](https://imapflow.com/) and `mailparser`, for any mailbox reachable over IMAP (e.g. a hosting provider's mail server).

- `imap__list_folders` — folders with total/unread counts
- `imap__list_messages` — newest first, UID/sender/subject/date/flags only; optional filters `unreadOnly`, `from`, `to`, `subject`, `text`, `since`, `before`
- `imap__get_message` — one message by UID: headers, body (HTML converted to text, truncated at `maxChars`) and attachment list (no attachment content)
- `imap__create_draft` — stores a draft in the Drafts folder with IMAP `APPEND`; with `replyToUid` it adds `In-Reply-To`/`References` and defaults To/Subject from the original

Folders are opened read-only (`EXAMINE`), so reading never marks mail as read, and there are no tools to move, flag or delete. The module contains no SMTP client, so mail can never be sent from the hub — drafts are reviewed and sent from the mail client. Each call opens its own connection and logs out afterwards.

```env
IMAP_HOST=mail.example.com
IMAP_PORT=993
IMAP_SECURE=true
IMAP_USER=you@example.com
IMAP_PASS=app_password
# IMAP_FROM="Your Name <you@example.com>"
# IMAP_DRAFTS_FOLDER=Drafts
```

---

### Invoices

Implemented as built-in custom tools (`src/tools/invoices.ts`) on top of the invoicing platform's partner API (`/partner/v1`, header `X-Api-Key`).

- `invoices__find_accounts` — accounts by name, alias or tag; gives the id a new invoice needs
- `invoices__list` — newest first, without lines; optional filters `query`, `state`, `account_id`
- `invoices__get` — one invoice with its lines and totals
- `invoices__create_draft` — creates a draft; the document template defaults to that of the account's latest invoice
- `invoices__update_draft` — changes a draft that was created through this hub

The API only creates drafts and only changes drafts made by the same partner, so an invoice can't be sent, and invoices made in the platform itself can't be changed. Checking and sending happens in the platform.

Create a key in the platform under **Instellingen → Configuratie → API-sleutels** with only the scopes `accounts:read`, `invoices:read` and `invoices:write` (leave out `invoices:write` for a read-only hub).

```env
INVOICES_URL=http://your-invoicing-server:3000   # API server, without /partner/v1
INVOICES_API_KEY=the_key
```

These tools show financial data: keep them out of `builtinTools` in `config.public.json`.

---

### Wake-on-LAN

Implemented as a built-in custom tool (`src/tools/wol.ts`) backed by a small `wol-agent` service (`src/wol-agent.ts`). `wol__wake` takes no arguments and sends 3 magic packets (6×`0xFF` + the target MAC ×16) as a UDP broadcast to the single PC configured in the environment — the MAC can't be chosen by the caller. It is fire-and-forget: there is no confirmation that the PC actually booted.

**1. Set env vars**

```env
WOL_MAC=34:5A:60:73:A0:39
WOL_NAME=titan                  # label used in the tool description/output
WOL_BROADCAST=192.168.1.255     # broadcast address of the target's LAN (see `ip -br addr`)
WOL_PORT=9
```

**2. wol-agent sends the packets**

UDP broadcasts from a bridged Docker container never reach the physical network. Rather than giving the whole hub host networking, `docker-compose.yml` runs a separate `wol-agent` service (same image, `node dist/wol-agent.js`) with `network_mode: host`. It exposes `POST /wake` (bearer `WOL_AGENT_TOKEN`) and `GET /health`, listens only on the Docker bridge address (`WOL_AGENT_BIND`, default `172.17.0.1`, port `WOL_AGENT_PORT`, default `50509`), and refuses to start without a token. The hub calls it via `WOL_AGENT_URL`, which `docker-compose.yml` derives from `WOL_AGENT_BIND`.

```env
WOL_AGENT_TOKEN=...             # openssl rand -hex 32 — shared by hub and wol-agent
```

**Sharing it with Home Assistant (or other LAN clients):** set `WOL_AGENT_BIND` to the host's LAN IP (e.g. `192.168.1.11`) and call it with the token. Plain HTTP, so the token is visible on the LAN; it can only trigger a wake of the configured PC.

```yaml
# configuration.yaml
rest_command:
  wake_pc:
    url: http://192.168.1.11:50509/wake
    method: post
    headers:
      Authorization: !secret wol_agent_auth   # secrets.yaml: wol_agent_auth: "Bearer <WOL_AGENT_TOKEN>"
```

Call it from an automation, script or dashboard button with the `rest_command.wake_pc` action.

The target MAC lives in the agent's environment, so callers can only trigger a wake, never choose what to wake. The agent's host must be in the same broadcast domain as the target (no VLAN/subnet in between). Outside Docker (no `WOL_AGENT_URL`), the hub sends the packets itself.

**3. Target PC setup**

- Wired Ethernet only (not Wi-Fi), cable plugged in, PSU switch on.
- Windows: install the vendor LAN driver (the generic inbox driver reports `WakeOnMagicPacket : Unsupported`), then in admin PowerShell run `Enable-NetAdapterPowerManagement -Name "Ethernet" -WakeOnMagicPacket`. In the adapter's advanced properties enable *Wake on Magic Packet* and *Shutdown Wake-On-LAN*.
- Disable Fast Startup (keep hibernate): `Set-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Power" -Name HiberbootEnabled -Value 0`
- BIOS/UEFI: enable the PCI-E / LAN wake option (MSI: *Wake Up Event Setup → Resume By PCI-E Device = Enabled*, *Power Management Setup → ErP Ready = Disabled*; other vendors call it "Power On By PCI-E" / "Resume by LAN").

Tailscale can't wake a powered-off PC by itself — the hub (on the LAN) has to send the packet.

---

## Docker

```bash
cp config.example.json config.json   # edit to your upstreams
cp env.example .env                  # fill in secrets

docker compose up -d
```

The hub runs on a bridge network and publishes `HUB_PORT` (which must match `"port"` in `config.json`). In `.env`, `localhost` means the container itself — point URLs at LAN IPs or `host.docker.internal`. Only the small [`wol-agent`](#wake-on-lan) service uses host networking. The `docker-compose.yml` mounts `config.json` read-only and persists the npm cache so stdio upstreams (launched via `npx`) don't re-download on every restart.

### Internet-facing instance (`hub-public`)

`docker-compose.yml` also defines an opt-in `hub-public` service: a second, independent hub that exposes only a small subset of tools, e.g. for Claude on mobile. It runs on a normal bridge network (no Wake-on-LAN), mounts only its own config, and publishes on `127.0.0.1:${HUB_PUBLIC_PORT:-3001}` so it is reachable from outside only through a reverse proxy / tunnel with TLS.

```bash
cp config.public.example.json config.public.json   # pick tools via "builtinTools" / upstream allowlists
touch .env.public                                  # only the secrets those tools need + its own HUB_API_KEY
docker compose --profile public up -d hub-public
```

Set `COMPOSE_PROFILES=public` in `.env` to have plain `docker compose up -d` start it too. If the public config exposes Google tools, uncomment the `.google-oauth` mount for the service.

Because it runs on a bridge network, `localhost` in `.env.public` means the container itself: point URLs at `host.docker.internal` or a LAN IP instead (services bound only to `127.0.0.1` on the host are unreachable).

> **Auth:** the hub only supports a static bearer token (`HUB_API_KEY`). Claude's custom connectors (web/mobile) don't appear to support a static bearer header (OAuth or no auth), so plan for an OAuth-capable proxy in front of `hub-public` rather than exposing it unauthenticated. `/health` is always unauthenticated and lists upstream names and errors.

> **Note on stdio upstreams in Docker:** paths in `args` refer to paths *inside* the container. Mount host directories as volumes if needed.
