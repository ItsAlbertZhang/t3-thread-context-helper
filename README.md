# T3 Thread Context Helper

Check context usage for each T3 Code thread in a local browser or let an agent query it over MCP. A single Node.js process serves both interfaces and shares one upstream WebSocket connection. The helper has read-only access to one T3 environment. It targets T3 Code orchestration protocol v2, using revision `ea01e1abe93` as its reference.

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
| PORT | Local listening port. Defaults to `12800`. |
| PROXY_ORIGIN | Optional HTTPS origin for a local reverse proxy, such as `https://context.example.com`. Leave unset for local access only. |

The web and MCP endpoints require no authentication. Only the helper needs a token to connect to T3. Use a regular environment session. External MCP credentials won’t work.

To issue a read-only session, run `t3 auth session issue --scope orchestration:read --label t3-thread-context-helper --token-only` on the machine running T3. Store the output securely. Replace the token and restart the helper before the session expires. Keep the token out of chats, URLs, scheduled task arguments, and version control.

```powershell
npm start
```

Open `http://127.0.0.1:12800/` on the same machine. The helper listens only on the IPv4 loopback address. Both endpoints check the client address, `Host`, and browser `Origin`. By default they reject proxy forwarding headers.

**Other users and processes on this machine can also read thread titles, projects, status, and usage.** Keep the loopback port private.

## Optional reverse proxy

Configure authentication for the entire site, including `/mcp` and `/api/*`, before enabling `PROXY_ORIGIN`. For example, require client certificates at the HTTPS gateway. If a separate gateway connects to the local proxy, restrict that route to the gateway.

Set `PROXY_ORIGIN` to the external HTTPS origin and restart the helper. The local proxy must preserve the external `Host` and browser `Origin`, supply a matching `X-Forwarded-Host`, set `X-Forwarded-Proto` to `https`, and provide `X-Forwarded-For`. Strip untrusted forwarding headers and omit the RFC `Forwarded` header. These checks do not authenticate callers. The proxy is responsible for access control.

## MCP

Connect to `http://127.0.0.1:12800/mcp` over Streamable HTTP. No API key is required.

The only tool, `get_thread_context`, takes one required argument, `threadId`. To check its own usage, an agent can get `currentThreadId` from T3’s built-in `t3_thread_list` tool. Every call checks the latest window with T3, regardless of the web refresh interval.

A typical response looks like this.

```json
{"used":280000,"max":828400,"remaining":548400,"percent":33.8}
```

The first three values are token counts. `percent` is the percentage of the window in use, rounded to at most one decimal place. Unknown values are `null`. If truncated history could affect the result, the response also includes `"incomplete":true`.

On failure, the tool sets `isError: true` and returns only an error code in the body, such as `{"error":"offline"}`. It never returns a stale reading as current.

## Reading the dashboard

Click a thread title or the arrow on the left to expand or collapse its descendants, including settled subagents. To see details, hover over the bar or the value to its right, focus the usage indicator with the keyboard, or tap it on a touchscreen. The **···** menu at the bottom lets you search, refresh, and expand or collapse all threads.

Top-level threads use the same pinning and activity sort keys as the standard T3 sidebar. Siblings appear newest first by creation time. The helper omits device-specific views and settings such as the Working section, custom thread groups, filters, and temporary sort orders. Snoozed threads appear in order of scheduled wake time. If T3 wakes a thread early for an approval, a question, or a failure, the helper may still list it at the bottom.

Usage comes from T3’s latest context window report or compaction record and may lag behind generation. A dash (—) means no reading is available. If the window limit is unknown, only the used token count appears. Remaining space is measured against the window limit. Automatic compaction may happen sooner.

While the page is visible, it checks the list and visible rows every 10 seconds. Active threads use a smaller query between window checks, so a new compaction may only appear at the next check. Window checks run on demand, normally at 60-second intervals. The interval increases to 30 minutes only for settled, inactive threads whose last check succeeded. Select **Refresh** to request a check immediately.

If a check fails, the dashboard keeps the last reading and marks it stale until a check succeeds. When T3 truncates history, the smaller query can sometimes find a usage report outside the window. The display may then alternate between an unknown value and an estimate. `incomplete` means earlier compaction records may be missing. `stale` means the reading may be out of date.

The helper tries to resume after a disconnect. If authentication fails, check the upstream token and its permissions. If the protocol is incompatible, check your T3 version.

## Development and testing

```powershell
npm run check
npm test
```

Tests connect only to local mock services. Set `TEST_CHROME` to the absolute path of your local Chrome executable before running the tests to include headless browser checks for narrow-screen interactions. See the [design document](DESIGN.md) for details.

## License

[MIT](LICENSE) © 2026 Albert Zhang
