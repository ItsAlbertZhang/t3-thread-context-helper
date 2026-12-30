# T3 Thread Context Helper

Check context usage for each T3 Code thread in a mobile browser or let an agent query it over MCP. A single Node.js process serves both interfaces and shares one upstream WebSocket connection. The helper has read-only access to one T3 environment. It targets T3 Code orchestration protocol v2, using revision `ea01e1abe93` as its reference.

## Getting started

You need Node.js 24.12 or later and a running T3 Code server. Run these PowerShell commands from the repository root. They preserve any existing `.env` file.

```powershell
npm ci
if (-not (Test-Path -LiteralPath .env)) { Copy-Item .env.example .env }
```

Edit your local `.env` file or set the corresponding environment variables directly.

| Variable | Description |
| --- | --- |
| T3_ORIGIN | HTTP(S) origin of your T3 server. Include only the scheme, host, and port. Replace the example port with your server’s port. |
| T3_TOKEN | Bearer token for a regular T3 environment session with `orchestration:read` scope. Enter only the token value. |
| WEB_KEY | Random key for browser sign-in. |
| MCP_KEY | Separate random key for MCP. |
| PORT | Local listening port. Defaults to `4317`. |
| PUBLIC_ORIGIN | Optional full HTTPS origin of the reverse proxy. |

External MCP credentials won’t work for the upstream HTTP and WebSocket connections. To create a dedicated read-only environment session, run `t3 auth session issue --scope orchestration:read --token-only` on the machine running T3. Store the output securely. Replace the token and restart the helper when the session expires. Keep secrets out of chats, URLs, and version control.

Use two distinct service keys of at least 24 characters each. Generate them with a password manager or run `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` twice locally.

```powershell
npm start
```

Open `http://127.0.0.1:4317/` locally and enter `WEB_KEY`. Each sign-in creates a separate HttpOnly session cookie. Signing out revokes only that session. The server keeps the last 32 sessions in memory for up to seven days. Sign in again after a restart.

For mobile access, point a private HTTPS reverse proxy at the loopback address, preserve the original `Host` header, and set `PUBLIC_ORIGIN` to the origin used on your phone. Serve the app at the root path. Limit proxy access to the dashboard and `/api/`. Use HTTPS when connecting to a remote T3 server.

## MCP

Configure your Streamable HTTP client to use `http://127.0.0.1:4317/mcp`. Set `Authorization: Bearer <MCP_KEY>` in the client’s secure configuration. The helper does not register itself. Share the key only with trusted agents. It grants access to usage across all projects in the environment, including settled threads queried by ID.

- `get_thread_context` takes a required `threadId` and an optional `refresh` flag. An agent can get its own `currentThreadId` from T3’s built-in `t3_thread_list` tool. The shared HTTP server does not infer the caller’s identity.
- `list_thread_contexts` accepts an optional `projectId` filter. The default page size is 12 and the maximum is 32. Pass `nextCursor` back as `cursor` for the next page. The list may change between requests. If `partial: true`, some descendants may be missing. Start again at the first page after the sync finishes.

## Reading the dashboard

Unsettled root threads include their settled descendants. The expand button shows the number of direct children. T3’s latest usage report or compaction record may lag behind generation. Missing usage appears as unknown. The percentage is unavailable if the limit is unknown. Remaining space reflects the window limit, though automatic compaction can happen sooner.

While the page is visible, it checks the list and visible rows every 10 seconds. Active threads use a smaller query between window checks, so a new compaction may only appear at the next check. Window checks run on demand, normally at 60-second intervals. The interval increases to 30 minutes for settled, inactive threads. Select **Recheck** or pass `refresh: true` to request a check immediately. The dashboard reads a bounded history window. `incomplete` means earlier compaction records may be missing. `stale` means the reading may be out of date.

The helper tries to resume after a disconnect. If authentication fails, check the upstream token and its permissions. If the protocol is incompatible, check your T3 version.

## Development and testing

```powershell
npm run check
npm test
```

Tests connect only to local mock services. Set `TEST_CHROME` to the absolute path of your local Chrome executable before running the tests to include headless browser checks for narrow-screen interactions. See the [design document](DESIGN.md) for details.
