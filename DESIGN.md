# T3 Thread Context Helper design

This design targets orchestration protocol v2 and uses T3 Code revision `ea01e1abe93` as its reference. The intervals, concurrency limits, and UI behavior below are recommendations for the first release. Performance criteria cover request counts and the amount of data requested. The helper has yet to undergo load testing in a live environment.

## 1. Goals and scope

Browsers and agents can query the latest reported context window usage for threads in one T3 environment. Both interfaces share a thread tree, usage calculations, a cache, and one upstream WebSocket connection. The priorities for long-running sessions are to avoid unnecessary queries and minimize memory use and network traffic.

The helper relies entirely on data from T3. It never starts or identifies the underlying provider, reads SQLite or provider files, calls a model, writes T3 configuration, or changes the theme. The first release excludes historical charts, push notifications, automatic compaction, and aggregation across environments.

## 2. Process and trust boundary

One TypeScript service running on Node.js hosts a static mobile web page, a same-origin read-only JSON API, and a Streamable HTTP MCP endpoint built with the official SDK. Both interfaces call `ContextService` directly in the same process. Neither browsers nor agents receive T3 credentials. MCP requests reuse the upstream connection.

The operator configures a fixed T3 origin and a regular environment session with a bearer token scoped to `orchestration:read`. An external `mcp-client` session cannot substitute for an environment session. The helper follows the T3 CLI’s server-side connection conventions. HTTP requests include `x-t3-orchestration-protocol: 2`. The WebSocket upgrade uses `/ws?orchestrationProtocol=2` with an `Authorization` header, and the connection uses T3’s Effect RPC JSON protocol. The helper rejects cross-origin redirects. Credentials come from process configuration and stay out of URLs, logs, web pages, and error bodies.

The service listens only on loopback, at `127.0.0.1:12800` by default. Both interfaces validate the client address, `Host`, and browser `Origin`. Direct local requests require no authentication and must omit forwarding headers. Setting `PROXY_ORIGIN` also allows requests through a local reverse proxy for one HTTPS origin. The proxy authenticates remote clients. The helper checks the forwarded host and scheme against its configuration and never uses forwarded addresses for authorization. Any local user or process can query thread summaries for the environment. Callers cannot assume that the project permissions T3 applies to its built-in agents carry over to the helper.

## 3. Upstream synchronization

1. Check the protocol version and capabilities with `GET /.well-known/t3/environment` to avoid triggering provider discovery. Create one reusable RPC client.
2. On cold start, fetch `GET /api/orchestration/shell` over HTTP. Set `omitIdleSubagents=1` when T3 supports `shellThreadFamilies` and `omitOlderSettled=1` when it supports `shellOlderSettled`. Keep the corresponding rows when a capability is missing. The first release uses standard JSON fields and makes no assumptions about compact IDs or default values before decoding.
3. Start a single `orchestration.subscribeShell` subscription using the snapshot’s `snapshotSequence` as `afterSequence`, its `eventLogId` if present, and the same omission options. Enable `acceptShellDeltas`, `requestCompletionMarker`, and `httpSnapshotFallback`. After a successful sync, the server may omit an unchanged log ID or cursor. Keep the previous values in that case. In patches, missing fields retain their values and explicit `null` clears them. Store only the fields needed to build the tree, track status, and invalidate cache entries.
4. In compact mode, group candidate top-level threads by `lineage.rootThreadId`. Call `orchestration.getThreadFamily` once per root using an existing member’s ID. Each response includes only metadata for forks and nested subagents sharing that root. Fetch missing families as needed once per full sync. Fetch again when a new family qualifies or local data is insufficient. Compare family snapshot sequence numbers with subsequent events so late responses cannot restore deleted rows or overwrite updates. Resync if a patch for an unknown row cannot be merged. In full mode, build the tree directly from the shell.
5. On disconnect, keep known readings and mark them stale. Retry with exponential backoff and jitter, resuming from the last confirmed cursor. Fetch a fresh HTTP snapshot on `snapshot-required` or a log ID change. Discard responses from previous sync cycles. Report authentication failures clearly and avoid rapid retries. Cancel requests, timers, and subscriptions at shutdown.

Snapshots containing `resolvedRepositoryIdentityRoots` update only repository identities. Ignore these frames and retain the threads and cursor. Only snapshots without this field can replace the entire table. On the first resume, pass the HTTP snapshot’s `projectIdentities` as `knownProjectIdentities`.

### Thread visibility

Top-level eligibility follows T3’s `isListedThreadLineage` rule, which excludes `subagent`, `sideChat`, and `workflowStep`. If an ancestor qualifies, show the thread only once under that ancestor, even if the thread is an unsettled fork. Side chats can appear inside the tree.

Apply the eligibility filter only at the top level. Main threads and independent forks qualify if they are neither archived nor deleted and `settledOverride !== "settled"`. Follow `lineage.parentThreadId` recursively to include all visible descendants, including settled, failed, and interrupted subagents and forks. Preserve T3’s settlement and run states independently. When a parent settles, remove its subtree. Independent forks that remain unsettled can then appear at the top level.

A family response can include ancestors and sibling branches. Use parent links to identify the actual subtree of a fork, remove duplicates, and detect cycles. Never promote a subagent with a missing parent to the top level. If a family is missing, mark the list incomplete and allow a retry. Include only records that T3 exposes as threads in this environment. The default tree excludes archived and deleted records.

## 4. Usage accuracy and read costs

Pure functions process normalized inputs using the rules in T3 Web’s `packages/client-runtime/src/state/contextWindow.ts` and `apps/web/src/components/ChatView.tsx`.

- Identify `activeProviderThread`. Use runs and attempts to exclude turns marked `rolled_back`. Select the most recent report in the active provider thread by `tokenUsage.updatedAt`. If timestamps tie, choose the later entry. When there is no active record, follow T3’s candidate selection rules.
- Support the provider thread’s own `contextUsage` as a fallback. If no valid report or thread usage exists, consider `sourceTokenUsage` for pending or native forks, applying T3’s checks for the source, target, source run, provider, and strategy.
- Consider only compaction events on T3’s visible timeline. Exclude retired provider threads. Use `afterTokenCount` when the latest completed compaction is strictly newer than the usage report. The report wins a tie. If the post-compaction count is missing, suppress the obsolete reading. Retain the usage timestamp and source.
- Never sum `turnTokenUsage`. Return `null` for missing usage. If the limit is missing or invalid, keep the used count and leave the percentage and remaining count null. Clamp remaining tokens to a minimum of zero and the displayed percentage to a maximum of 100%. Show the automatic compaction threshold separately. Remaining space describes only the difference between the limit and usage in that snapshot.

If there is neither a report nor a completed compaction, try the latest available compaction value under T3’s rules. Mark the result `incomplete` if history was truncated, the window contains no valid completed compaction, and usage is missing or predates the visible window. Return `not_found` for unknown threads without caching the result.

### Two ways to fetch usage

Window requests enable `deferWork`, `deferTurns`, `compactItemBodies`, `pruneOffWindowMessages`, and `compactTurnItems`. This preserves compaction rows in `visibleTurnItems` while avoiding duplicate content. Send the latest window’s ETag when rechecking. On HTTP 304, reuse the corresponding summary. Keep that ETag separate from any different result produced by a partial projection update.

Fetch `GET /api/orchestration/threads/:id/bounded` over HTTP the first time a thread’s usage is needed, when a run ends, after a provider switch or rollback, or when compaction needs to be checked again. Read the projection’s control records and visible compaction rows. Prefer T3’s bounded window, which covers the same range as a newly opened thread in T3 Web. Extract only the necessary scalar values and immediately release messages, tool content, and other payloads. If truncation or missing data prevents a reliable result, mark it incomplete and avoid unbounded pagination. The initial tree loads independently of thread details.

During a run, periodic refreshes use the `fields` option of `orchestration.getThreadProjection` to select `providerThreads`, `providerTurns`, `runs`, `attempts`, and `contextTransfers`. Reuse the last confirmed compaction record. This partial projection skips `messages` and `turnItems` but may still read records for every turn in the thread. It can miss new compactions. The shell also filters out `provider-turn.updated` and some background changes, so `updatedAt` alone cannot establish cache validity.

A partial refresh gives the latest reported usage. Track the last window check separately. Refresh visible active rows at most once every 10 seconds. During continuous runs, replace the partial refresh with a window check every 60 seconds. When a run ends, check previously viewed rows once more. When an idle row comes back into view, use its update time and the next check deadline to decide whether to refresh. Prefer cached results for settled rows and invalidate them when activity resumes. A manual refresh can force a window check. Stop periodic usage queries when there are no consumers and check for changes on the next read. Expose the report time, check time, and stale flag. Updates can lag behind token generation.

Share concurrent reads of the same thread. A partial projection cannot satisfy a request for a window check. Start with a suggested global concurrency limit of three and prioritize individual queries and visible rows. Isolate timeouts and failures so other results remain available. Cache only normalized summaries, evict entries when threads leave the tree, and cap the cache for threads queried by ID outside the tree. Use request generation numbers to prevent late results from overwriting newer state.

## 5. User interfaces

### Mobile web

A single card follows the standard T3 sidebar order, with pinned threads first, then active threads, then snoozed threads. Active threads use a manual sort key or one derived from creation and reopening times. Indent descendants under their parents and sort siblings newest first by creation time. Subtrees start collapsed. Click the left side of a row to expand it.

Each row shows the project name, disclosure arrow, thread title, progress bar, and usage from left to right. Omit repeated project names for children in the same project. The bar’s width depends only on the layout width. Truncate long text. Show a tooltip on hover only over the bar and the area to its right. The same area supports keyboard focus and touch. The bottom menu lets users search, refresh, and expand or collapse all threads.

- `GET /api/threads` returns the compact tree and sync status. A version check allows the browser to reuse unchanged results. The browser caches usage for visible rows separately.
- `POST /api/contexts` accepts a bounded batch of thread IDs for a read-only query and returns individual results. The page requests only visible rows and pauses refreshes when hidden.
- `GET /api/health` returns only availability and sync status.

### MCP for agents

The only tool is `get_thread_context(threadId)`. It can query threads outside the default tree by ID. An agent can use `currentThreadId` from T3’s built-in `t3_thread_list` to query its own thread. The shared HTTP service does not infer caller identity.

Every call checks the window with T3 regardless of the web cache’s refresh schedule. Concurrent requests for the same thread can share a window check in progress. If a partial projection is already in progress, wait for it to finish before checking the window. Reuse the corresponding result when T3 confirms an unchanged window with HTTP 304.

A successful response contains only `used`, `max`, `remaining`, and `percent`, with `null` for unknown values and percentages rounded to one decimal place. Incomplete history adds `incomplete: true`. On failure, return an MCP tool error with an error code. Never fall back to a stale reading.

## 6. Acceptance criteria and limitations

Use synthetic data, a controllable clock, and local mock HTTP and WebSocket servers. Avoid connecting to live providers or probing the user’s T3 instance. Record the types and counts of upstream requests during tests.

1. Simulate 8 top-level threads, 68 children, and 30 grandchildren, with 94 settled descendants. The tree should contain 106 rows without issuing 106 detail requests on initial load. Also test independent forks, missing parents, and reopening and archiving top-level threads.
2. Replay races between snapshots and patches and between family requests and deletions. Exercise reconnects, resumption, and forced resyncs. Maintain one upstream connection and one shell subscription. Avoid full thread stream subscriptions. Expect zero periodic detail requests when there are no consumers.
3. Cover turn and thread reports, provider switches, rollbacks, forks, compactions before and after reports, tied timestamps, unknown limits, and missing data. Both interfaces should produce identical numbers for the same snapshot and distinguish unknown values from zero.
4. Combine reads when multiple clients view the same thread. Refreshing active threads should avoid repeated loads of idle and hidden subtrees. Allow retries for individual failures and clearly mark stale readings.
5. Verify unauthenticated local access, cross-origin blocking, MCP tool discovery and invocation, narrow-screen layout, and refresh behavior when the page is hidden and shown again. Check that responses contain no upstream credentials, raw messages, or tool output.

T3’s HTTP and WebSocket interfaces are client protocols. When upgrading, review `packages/contracts/src/{environmentHttp,orchestrationV2}.ts`, `apps/server/src/ws.ts`, `apps/server/src/orchestration-v2/ShellStream.ts`, and the context calculation rules. If the protocol is incompatible, report an error and avoid any automatic fallback to database reads.
