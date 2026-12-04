# agentsweb

Readable web content and a searchable public cache for AI agents. Works with [Intercept MCP](https://github.com/bighippoman/intercept-mcp).

- [Live playground](https://agentsweb.org)
- [API documentation](https://agentsweb.org/docs)
- [Install Intercept](https://agentsweb.org/integrations)
- [Watched collections](https://agentsweb.org/watch)
- [Service status](https://agentsweb.org/status)
- [Daily public API benchmark](https://github.com/bighippoman/agentsweb/actions/workflows/benchmark.yml)

## What changed in 2.1

Ask natural questions against the public cache and receive compact passages with exact source offsets and a mix of sources. The playground provides expandable source cards, readable Markdown tables and lists, response budgets, downloads and shareable request links. Guided setup distinguishes a public API check from Intercept's local `doctor` diagnostic.

Watched collections keep track of public pages, establish an initial snapshot, and record added and removed text on later checks. Briefings cite those actual changes and snapshots; they are deterministic summaries of retrieved material. Dependency health and recorded metrics are visible on the status page.

Patch 2.1.1 reports an unavailable queue backlog age as unknown with a warning. Known overdue work and failed dependency probes still degrade health. Benchmark reports identify which dependency failed, including the queue.

## Develop and verify

Use Node.js 22.18 or newer (CI uses 24).

```sh
npm ci
npx wrangler d1 migrations apply agentsweb-index --local
npm run dev
npm run check
```

Worker tests use local D1, KV, and Queue bindings with mocked outbound requests; they never modify production. `npm run check` also executes the actual browser script against a simulated DOM to verify safe rendering, passage/source labels, collection authentication headers, recovery persistence and degraded status handling. Deployment checks include a real browser on desktop and narrow screens.

## Architecture

`src/index.ts` handles HTTP, scheduled refresh, and Queue events. `retrieval.ts` negotiates native Markdown, extracts direct HTML, and falls back to hosted rendering. Archives require explicit opt-in. `store.ts` publishes content and index metadata atomically using D1. Immutable content bodies are delivered from KV; every ingestion path indexes passages with FTS5. `robots.ts` implements path rules. `site.ts`, `site-style.ts`, and `site-client.ts` serve the responsive playground and documentation.

A response includes its source, retrieval timestamp, completeness, content hash, and age. `verified_at` records direct origin retrieval, not proof that the source is factually correct. `checked_at` records the latest successful origin validation. An HTTP 304 preserves the original retrieval and verification timestamps and reports `validation: "not_modified"`; a new body reports `validation: "retrieved"`. Quality heuristics do not make third-party content safe to follow as instructions.

Cache variants are computed from the selected document version and never overwrite the stored full document. Confirmations never reset retrieval time. Atomic D1 counters and minute rate-limit buckets avoid KV read-modify-write races. Refresh jobs use a per-URL deduplication lease and Cloudflare Queues retries.

Refresh scheduling favors recently requested and watched pages while retaining fair ordering for cold documents. A bounded sweep runs every 15 minutes, enqueuing at most 40 due pages with a per-host limit. Due intervals are approximately one hour for hot/watched pages and 24 hours for cold pages; these are scheduling targets, not guaranteed freshness. Origin validators avoid downloading unchanged content. `/fetch?url=...&allow_stale=true` explicitly permits an older cached result while queuing a refresh. It is labeled `stale: true`; the default waits for an acceptable result.

## Watched-source API

Create a collection with `POST /collections` and JSON `{ "name": "Release notes" }`. The response contains `{ "collection": { "id", "name" }, "token" }`. Retain the token: subsequent requests require `Authorization: Bearer <token>`, and the server stores only its hash.

| Request | Purpose |
|---|---|
| `GET /collections/:id` | Collection and source status |
| `POST /collections/:id/sources` with `{ "url": "https://..." }` | Add a public URL; at most 30 per collection |
| `DELETE /collections/:id/sources?url=...` | Remove a watched source |
| `POST /collections/:id/refresh` | Queue fresh source checks |
| `GET /collections/:id/changes` | Initial snapshots and later added/removed text |
| `GET /collections/:id/briefing` | Compact Markdown with citations |

The browser stores collection credentials locally and can export or restore a private recovery JSON file. Anyone with that file can access or alter the collection. There is no account or password reset. Credentials never belong in share links. Collection membership is protected; the underlying public source content may enter the shared cache. Initial snapshots are labeled and do not count as changes. Change history is bounded and retained for up to 30 days.

## Search, health and measurements

`/ask?q=What%20does%20React%20useState%20do%3F` searches documents already in the cache. It removes common question words, relaxes overly restrictive matching and limits repeated passages from one source. It is not a search of the entire web. `/web` and `/research` use configured Brave (`BRAVE_API_KEY`) or SearXNG (`SEARXNG_URL`) before the unauthenticated DuckDuckGo fallback; optional provider secrets can be set with Wrangler.

`/health` probes D1, KV and the Cloudflare queue and returns 503 when dependencies or active processing are degraded. `/status-data` separates live queue backlog from durable verification records, including expired legacy attempts awaiting bounded recovery. Legacy records retain their original time and reason; they are never presented as delivered messages or silently marked successful. Counters describe their reported windows; absent provider observations mean unknown availability. No fixed uptime or cache-hit percentage is inferred from incompatible counters.

```sh
npm run benchmark
AGENTSWEB_BASE_URL=https://your-preview.workers.dev npm run benchmark
```

The separate daily benchmark retrieves three public documentation pages, asks natural questions, verifies exact passage offsets against the stored Markdown, checks response bounds and probes dependency health/metrics. Failed requests and empty expected results fail the run. JSON artifacts remain available for 30 days. This is a small dated sample, not a general quality or uptime claim.

## API compatibility

The existing `/`, `/raw`, `/fetch`, `/batch`, `/search`, `/web`, `/research`, `/ask`, `/chunks`, `/context`, `/changes`, `/stats`, `/confirm`, `/takedown`, and `/opt-out` paths remain. See the live docs for parameters.

Version 2 deliberately changes contribution semantics: `PUT /` returns **202 pending_verification** and queues a public-source retrieval. Submitted text is not immediately published. `trust_level` remains a compatibility field (2 for direct-origin retrieval, 1 for hosted retrieval); confirmations no longer inflate it. Stats count current indexed documents, not historical write volume. Counters restart with the v2 migration.

URL identity v2 preserves functional parameters, scheme, www, path case, and trailing slashes. Legacy cache keys collapsed these variants and legacy timestamps changed on confirmations. Old entries are retained for rollback but are not promoted as freshly verified v2 documents. Revalidation rebuilds the new index from original URLs.

## Preview and release

The `preview` environment has separate D1, KV, and Queue resources and no production custom-domain routes.

```sh
npm run check
npx wrangler d1 migrations apply agentsweb-preview-index --env preview --remote
npx wrangler deploy --env preview
# After preview API and responsive-browser checks:
npx wrangler d1 migrations apply agentsweb-index --remote
npm run deploy
```

Production secrets are existing `ADMIN_SECRET`, `CF_API_TOKEN`, and `CF_ACCOUNT_ID` bindings, plus optional `BRAVE_API_KEY` or `SEARXNG_URL`. Never commit their values. Preview can test direct/native retrieval without renderer secrets. Migration `0004_research_collections.sql` is additive and initializes validation/scheduling fields for existing documents. Migration `0005_queue_recovery.sql` preserves and classifies expired legacy refresh records separately from active queue work.

Before deploying, retain the previous Worker version ID. Roll back code with `wrangler rollback <version-id>`; the additive D1 migration and legacy KV entries are retained. A rollback to v1 does not remove its original cache. Review pending Queue jobs when rolling back because the old Worker has no Queue handler.

Current document metadata expires after seven days without retrieval. KV bodies expire after 30 days. Scheduled cleanup removes expired document indexes, obsolete versions, and short-lived rate-limit identifiers. Approved removals block every content-serving route and search; domain opt-outs include subdomains.
