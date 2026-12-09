# App Store Connect MCP: deployment and usage guide

This guide covers:

- creating an App Store Connect API key
- using the hosted server
- running it locally over stdio
- self-hosting it with Docker behind nginx
- the `app-store-connect` connector in mcp-key-service
- verifying a deployment, and troubleshooting

---

## Creating an App Store Connect API key

The server signs in with an **App Store Connect API key** (a Team key). It has three parts, and you need all three:

| Part | Looks like | Where |
|---|---|---|
| **Issuer ID** | `69a6de7a-1234-47e3-e053-5b8c7c11a4d1` | shown above the keys table |
| **Key ID** | `2X9R4HXF34` | the key's row in the table (and the file name `AuthKey_2X9R4HXF34.p8`) |
| **Private key** | a `.p8` file starting with `-----BEGIN PRIVATE KEY-----` | downloaded once when the key is created |

1. Sign in to **[App Store Connect](https://appstoreconnect.apple.com)** as the Account Holder or an Admin.
2. Go to **Users and Access → Integrations → App Store Connect API → Team Keys**. The first time, request access to the API (the Account Holder accepts it once).
3. Click **+ (Generate API Key)**, give it a name (e.g. `mcp-server`) and choose its **role**. The role decides what the key can do and **can't be changed later**:

   | Role | Enough for |
   |---|---|
   | Admin | everything, including users, certificates, devices and bundle IDs |
   | App Manager | apps, versions, submissions, store text, prices, in-app purchases, TestFlight, customer reviews |
   | Developer | builds, TestFlight testers and groups, provisioning reads |
   | Marketing | store text, screenshots and previews |
   | Customer Support | customer reviews and responses |
   | Sales / Finance | sales and finance reports, analytics |

   **App Manager** covers most day-to-day work. Pick **Admin** only if the assistant should manage users, certificates or devices; pick a narrower role for a read-mostly connection. Whatever the role, the write tools stay hidden unless "Allow Write Tools" is on.
4. **Download** the key (`AuthKey_XXXXXXXXXX.p8`). Apple lets you download it **only once**: keep it somewhere safe, it is a password.
5. Optional, for the sales and finance report tools: your **vendor number**, shown at the top left of **Payments and Financial Reports**.

Only Team keys are supported. Individual keys (Users and Access → your profile) sign in differently and can't use several APIs this server needs (sales reports, provisioning).

To rotate a key: create a new one, update the connection, then **Revoke** the old key in the same table.

---

## Using the hosted server

1. Create an API key as above.
2. Sign in at **https://mcpkeys.techmavie.digital** and create an **App Store Connect** connection:
   - **Issuer ID** and **Key ID**;
   - **Private Key**: open the `.p8` file in a text editor (Notepad, TextEdit) and paste everything, including the `BEGIN` and `END` lines. The field is one line, so the line breaks disappear when you paste: that's expected, the server rebuilds them;
   - optionally a **Default App** (the app's Apple ID, e.g. `1234567890`, or its bundle ID, e.g. `com.example.app`) so tools work without naming the app;
   - optionally your **Vendor Number** for sales and finance reports;
   - type `yes` in **Allow Write Tools** only if the assistant should be able to change things (versions, store text, TestFlight, replies, submissions...). Submitting for review, releasing, public replies, price changes and deletions still show a preview first and need confirmation.
3. Add the server to your MCP client with your personal key:

   ```json
   {
     "mcpServers": {
       "app-store-connect": {
         "type": "http",
         "url": "https://mcp.techmavie.digital/appstoreconnect/mcp/usr_YOUR_KEY"
       }
     }
   }
   ```

   Clients that support custom headers can keep the key out of the URL: `POST https://mcp.techmavie.digital/appstoreconnect/mcp` with `Authorization: Bearer usr_YOUR_KEY`. Add `?read_only=true` to the URL to hide the write tools for one client even when the connection allows them.

4. Ask the assistant to run `asc_hello`. It should list your apps.

The hosted server never uploads or downloads files: builds come from Xcode or Transporter, screenshots and previews from App Store Connect or your CI.

---

## Running it locally (stdio)

```json
{
  "mcpServers": {
    "app-store-connect": {
      "command": "npx",
      "args": ["-y", "github:hithereiamaliff/mcp-appstoreconnect"],
      "env": {
        "ASC_ISSUER_ID": "69a6de7a-1234-47e3-e053-5b8c7c11a4d1",
        "ASC_KEY_ID": "2X9R4HXF34",
        "ASC_PRIVATE_KEY_FILE": "C:/keys/AuthKey_2X9R4HXF34.p8",
        "ASC_DEFAULT_APP": "com.example.app"
      }
    }
  }
}
```

Instead of `ASC_PRIVATE_KEY_FILE` you can put the key itself in `ASC_PRIVATE_KEY` (line breaks may be written as `\n`, removed, or the whole file base64-encoded). Add `"ASC_ALLOW_WRITES": "true"` for the write tools and `"ASC_VENDOR_NUMBER": "<number>"` for reports. The variable names of mgcrea's server (`APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_P8_PATH`, `APP_STORE_CONNECT_P8`) work too.

From a checkout, `npm install && npm run build`, then use `"command": "node", "args": ["<path>/dist/cli.js"]`. `npm run smoke` runs a read-only live check against your real account.

---

## Self-hosting with Docker and a reverse proxy

### Requirements

- A Linux host with Docker (Compose v2) and nginx (or another reverse proxy) serving HTTPS.
- A free localhost port for the container (default `8104`; set `MCP_HOST_PORT` to change it).
- For multi-user hosting: [mcp-key-service](https://github.com/hithereiamaliff/mcp-key-service) with the `app-store-connect` connector (see below).

### 1. Get the code and configure it

```bash
git clone https://github.com/hithereiamaliff/mcp-appstoreconnect.git /opt/mcp-servers/appstoreconnect
cd /opt/mcp-servers/appstoreconnect
cp .env.sample .env
chmod 600 .env
```

Edit `.env`. For a **multi-user** server backed by the key service:

```env
KEY_SERVICE_URL=http://mcp-key-service:8090/internal/resolve   # full resolve URL
KEY_SERVICE_TOKEN=<this server's token in the key service>
MCP_API_KEY=<openssl rand -hex 32>                             # protects self-hosted /mcp and /analytics
MCP_HOST_PORT=8104
```

The key service must have the `app-store-connect` connector, and this server's token registered under the server ID `app-store-connect` in its `INTERNAL_SERVER_TOKENS` (`app-store-connect:<token>`). Both containers must share the external Docker network `mcp-network`.

For a **single-user** server, skip the key service and give the server your own API key instead:

```env
MCP_API_KEY=<openssl rand -hex 32>
ASC_ISSUER_ID=69a6de7a-1234-47e3-e053-5b8c7c11a4d1
ASC_KEY_ID=2X9R4HXF34
ASC_PRIVATE_KEY=<the .p8 file on one line, or: base64 -w0 AuthKey_2X9R4HXF34.p8>
ASC_DEFAULT_APP=com.example.app
MCP_HOST_PORT=8104
```

### 2. Start the container

Check that the port is free (this should print nothing; 8103 is Search Console and 8105 Play Console, so pick another free port if 8104 is taken and update `MCP_HOST_PORT` and `proxy_pass`), then start the container and follow its logs:

```bash
ss -tlnp | grep ':8104'
docker network inspect mcp-network >/dev/null 2>&1 || docker network create mcp-network
docker compose up -d --build
docker compose logs -f
```

The port is published on `127.0.0.1` only, so the server is reachable only through the reverse proxy.

### 3. Add the reverse-proxy route

Add the `location /appstoreconnect/ { ... }` block from [nginx-mcp.conf](./nginx-mcp.conf) inside your HTTPS `server { }` block (on the TechMavie VPS: just above the "Add more MCP servers here in the future" comment). Make sure the port in `proxy_pass` matches `MCP_HOST_PORT`. Back up first, and restore the backup automatically if the new config doesn't pass `nginx -t`:

```bash
CONF=/etc/nginx/sites-available/mcp.techmavie.digital
cp "$CONF" "$CONF.bak.$(date +%Y%m%d%H%M%S)"
nano "$CONF"    # paste the location block inside the HTTPS server { } block
nginx -t && systemctl reload nginx || { cp "$(ls -t $CONF.bak.* | head -1)" "$CONF"; nginx -t && systemctl reload nginx; echo "nginx rejected the change: backup restored"; }
```

Before the container is running, `https://your-domain/appstoreconnect/health` should return `502`. A `200` with another server's name means the port is already used by something else.

### 4. Optional: deploy automatically from GitHub Actions

`.github/workflows/deploy-vps.yml` runs the tests on every push to `main`, then deploys over SSH:

1. `git reset --hard origin/main`
2. `docker compose build` and `docker compose up -d`
3. a health check on `127.0.0.1:$MCP_HOST_PORT/health`

Markdown and `docs/` changes are skipped. Add these repository secrets:

| Secret | Value |
|---|---|
| `VPS_HOST` | Host name or IP of the server (for the TechMavie fleet: netcup2) |
| `VPS_USERNAME` | SSH user |
| `VPS_SSH_KEY` | Private key of a deploy key dedicated to this repository |
| `VPS_PORT` | SSH port (optional, default 22) |

The workflow expects the checkout at `/opt/mcp-servers/appstoreconnect`, with its `.env` created by hand as in step 1. Until the secrets exist, pushes run the tests and the "Deploy via SSH" step fails.

---

## The key-service connector

Hosted mode uses the `app-store-connect` connector in [mcp-key-service](https://github.com/hithereiamaliff/mcp-key-service) (`src/connectors.ts`):

| Portal field | Credential key | Rules |
|---|---|---|
| Issuer ID | `asc_issuer_id` | Required. A UUID, shown above the Team Keys table. |
| Key ID | `asc_key_id` | Required. 10 letters and digits; the file name `AuthKey_<Key ID>.p8` is accepted too. |
| Private Key (.p8) | `asc_private_key` | Required. The whole `.p8` file. Must be an EC P-256 key, which is what Apple issues. |
| Default App | `asc_default_app` | Optional. The app's Apple ID (digits) or its bundle ID. |
| Vendor Number | `asc_vendor_number` | Optional. 5 to 12 digits, for the sales and finance reports. |
| Allow Write Tools | `asc_allow_writes` | Optional. `yes` shows the write tools. |

The portal checks these when a connection is saved, with the same rules this server applies, and it reads the private key with the same rebuild as `normalizePrivateKey`. Only the server ID `app-store-connect` can resolve these keys, and the portal gives users the URL `https://mcp.techmavie.digital/appstoreconnect/mcp/usr_...`.

**No multi-line field is needed.** The portal's inputs are one line (`<input type="password">`), so a pasted `.p8` loses its line breaks: browsers strip them, and the key service then trims the value. This server rebuilds the key before use (`normalizePrivateKey` in `src/apple/auth.ts`, the same rebuild as `normalizePem()` in mcp-googlesearchconsole). Tested on 2026-12-10 with a generated P-256 key: the original `.p8`, CRLF line endings, all line breaks removed (what the portal stores), line breaks turned into spaces, literal `\n` escapes and surrounding whitespace all came back byte-identical to the original PEM, loaded with `createPrivateKey`, and produced ES256 signatures (raw 64-byte r||s) that verified with the public key. `tests/auth.test.ts` keeps checking these cases, plus base64 of the whole file and the bare base64 body.

To run your own deployment behind the key service, register this server there: add `app-store-connect:<token>` to its `INTERNAL_SERVER_TOKENS` (the same token as `KEY_SERVICE_TOKEN` in this server's `.env`), then restart the key service so it reads the new token.

---

## Verifying a deployment

```bash
BASE=https://your-domain/appstoreconnect
```

1. Health. Expect `"status":"healthy"`, and `"keyService":"configured"` in key-service mode:

   ```bash
   curl -s $BASE/health
   ```

2. Server card. It lists all 121 tools, with `requiresWriteAccess` on the 57 write tools:

   ```bash
   curl -s $BASE/.well-known/mcp/server-card.json | head -c 600
   ```

3. No credentials. Expect a `401` with instructions:

   ```bash
   curl -s -X POST $BASE/mcp -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

4. Key-service mode only: a made-up key should return "This key is invalid, revoked or suspended". Any other answer means this server can't talk to the key service correctly.

   ```bash
   curl -s -X POST $BASE/mcp/usr_00000000000000000000000000000000 -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

5. A real connection: `asc_hello` signs in to Apple and lists the apps. With a hosted key:

   ```bash
   curl -s -X POST $BASE/mcp/usr_YOUR_KEY -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"asc_hello","arguments":{}}}'
   ```

   Self-hosted, send the key in headers instead (`base64 -w0` keeps the `.p8` on one line):

   ```bash
   curl -s -X POST $BASE/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "X-API-Key: $MCP_API_KEY" -H "X-ASC-Issuer-Id: $ISSUER_ID" -H "X-ASC-Key-Id: $KEY_ID" -H "X-ASC-Private-Key: $(base64 -w0 AuthKey_$KEY_ID.p8)" -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"asc_hello","arguments":{}}}'
   ```

6. Analytics. Expect `401` without the key; the dashboard page loads at `$BASE/analytics/dashboard` and asks for `MCP_API_KEY`:

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" $BASE/analytics
   ```

---

## Troubleshooting

`asc_hello` is the first stop: it shows how the connection is set up and whether Apple accepts the key.

| Message | Cause and fix |
|---|---|
| "Apple did not accept the sign-in…" (401) | The Issuer ID, Key ID and private key don't belong together, the key was revoked, or it is an Individual key. Check all three; create a new Team key if needed. |
| "Apple refused the request… role" (403) | The key's role can't do this (see the role table). Create a key with a broader role. |
| "…an agreement is missing or expired" (403) | The Account Holder must accept the latest agreements in App Store Connect → Business. |
| "The private key could not be read" | The `.p8` was pasted incompletely. Paste the whole file, including the BEGIN and END lines. |
| "No app with the bundle ID … is visible" | Wrong bundle ID, or the key's role is limited to other apps. `asc_list_apps` shows what it can see. |
| "Preview only: nothing changed" | Not an error: the tool needs `confirm: true` after the person agreed to the preview. |
| "…may or may not have been made" | The connection dropped or Apple failed during a change. Check the state with the matching list or get tool before trying again. |
| "Apple refused the change … Apple lists what is missing" (409) | App Review prerequisites are missing (category, age rating, export compliance, privacy...). Fix the listed items, then submit again. |
| "Apple's request limit … is used up" (429) | App Store Connect allows a few thousand requests an hour per key. Wait a few minutes. |
| `502` "returned no App Store Connect API key" | The key-service connection has no key saved. Re-save it in the portal. |
| `403` "This key is invalid, revoked or suspended" | Wrong or revoked `usr_` key, or a key for a different connector. |

---

## Security notes

- The API key lives only in memory for the request that uses it. It is never written to disk, logged or shared between users. Tokens are signed locally (ES256) and valid for 15 minutes; Apple refuses anything over 20.
- The signed token only goes to `api.appstoreconnect.apple.com` (an allowlist checked on every request), and every ID from a tool argument is encoded as one path segment. Paging rebuilds the next request from Apple's cursor instead of fetching the URL Apple returns, and redirects are refused.
- Two other kinds of host, neither of which gets the token: Apple's public lookup API (`itunes.apple.com`, for the star rating; fixed URL), and analytics report files. Those are downloaded from the short-lived links Apple puts in its own answer, in the same call, only from Apple's hosts or its `asp-<region>` Amazon S3 buckets over https, with redirects refused and the size capped before and after unzipping. No tool takes a link as input, and the links are not shown unless asked for.
- The server never reads or writes local files for callers: no screenshot, preview or build uploads, no downloads to disk. Reports are returned as text.
- Only reads and deletes are retried. A write whose answer was lost is reported as "outcome unknown", never repeated.
- Without "Allow Write Tools" the write tools are not even listed. With it, the tools that send something to Apple or customers, or can't be undone, still only preview until called with `confirm: true`.
- Customer reviews, tester feedback and crash logs come from strangers: the server fences them and marks them as data, not instructions.
- Rotate keys by creating a new one, updating the connection, then revoking the old key.
