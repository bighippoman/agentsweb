# agentsweb

An evidence-based research workspace, readable web content and a searchable public cache for AI agents. Works with [Intercept MCP](https://github.com/bighippoman/intercept-mcp).

- [Research workspace](https://agentsweb.org/workspace)
- [Live playground](https://agentsweb.org)
- [API documentation](https://agentsweb.org/docs)
- [Install Intercept](https://agentsweb.org/integrations)
- [Watched collections](https://agentsweb.org/watch)
- [Service status](https://agentsweb.org/status)
- [Daily public API benchmark](https://github.com/bighippoman/agentsweb/actions/workflows/benchmark.yml)

## What changed in 2.4.4

Agentsweb uses a dedicated GitHub OAuth app for public repository metadata. Both production domains and the isolated preview share the app’s [GitHub API allowance](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-oauth-apps). The service needs no personal token or user sign-in. Private repositories stay out of the public cache.

The [daily benchmark](https://github.com/bighippoman/agentsweb/actions/workflows/benchmark.yml) makes one forced repository read. It requires verified app authentication and fails immediately if GitHub throttles that request. The report records `repository_attempts: 1` and `quota_waits: []` on a clean run.

To verify a deployment, run `AGENTSWEB_REQUIRE_GITHUB_APP=true npm run benchmark`. To inspect just the authentication header, use the following command.

```sh
curl -fsSG 'https://agentsweb.org/fetch' -D - -o /dev/null \
  --data-urlencode 'url=https://api.github.com/repos/bighippoman/agentsweb' \
  --data-urlencode 'refresh=true' |
  grep -i '^x-agentsweb-github-auth:'
```

A fresh GitHub response or a successful HTTP 304 revalidation carries `X-Agentsweb-GitHub-Auth: oauth-app` when GitHub confirms the app’s quota. Ordinary cache hits omit the header. The Worker keeps credentials and remaining quota counts out of the public response.

## What changed in 2.4.3

Agentsweb coordinates anonymous GitHub repository metadata requests by Cloudflare location. One location’s cooldown no longer stops reads everywhere. Within each quota, simultaneous reads with identical URLs and validators share one request. A later forced refresh still contacts GitHub and can revalidate the stored JSON with an ETag.

Try a fresh read of this repository.

```sh
curl -fsSG 'https://agentsweb.org/fetch' \
  --data-urlencode 'url=https://api.github.com/repos/bighippoman/agentsweb' \
  --data-urlencode 'refresh=true' \
  --data-urlencode 'expected_text=bighippoman/agentsweb' |
  jq '{source, cached, validation, completeness, repository: (.markdown | fromjson | .full_name)}'
```

The result should identify `bighippoman/agentsweb` with `source: "origin"`, `cached: false` and `completeness: "complete"`. The `markdown` field contains the original JSON text. If GitHub throttles requests, the API returns HTTP 502 with `failure.code: "rate_limited"`. Wait for the indicated `Retry-After` seconds before trying again. The same delay is available in `failure.retry_after_seconds`. A failed refresh leaves the last verified body intact. A regular GitHub access denial remains terminal.

## What changed in 2.4.2

Agentsweb can retrieve its own [API documentation](https://agentsweb.org/docs) directly on both production domains. The Worker converts the same public page that a browser receives into Markdown. It checks the published robots rules and removal records at each redirect, and uses the usual cache, content hashes and passage offsets. The home and integrations pages now include all their sections.

Try a fresh read of the documentation.

```sh
curl -fsSG 'https://agentsweb.org/fetch' \
  --data-urlencode 'url=https://agentsweb.org/docs' \
  --data-urlencode 'refresh=true' \
  --data-urlencode 'expected_text=Read cached content'
```

Look for `source: "origin"`, `cached: false`, `completeness: "complete"` and the requested heading in `markdown`. [Run the example in a browser](https://agentsweb.org/fetch?url=https%3A%2F%2Fagentsweb.org%2Fdocs&refresh=true&expected_text=Read%20cached%20content). The local reader only handles public site pages. API routes and nested requests with a `url` parameter cannot invoke the Worker recursively. A missing required phrase on a local page returns a failure without sending the request to a rendering service or archive.

## What changed in 2.4.1

Cache refreshes and database cleanup now run on separate schedules. Cleanup works in small, indexed batches. A temporary database failure delays the affected message without marking its source unreadable or interrupting other deliveries. The [status page](https://agentsweb.org/status) shows how many failed deliveries are being held for review. See [refresh recovery](#refresh-recovery) for operational details.

## What changed in 2.4

Give a research agent temporary access to a single project. The [grant guide](docs/agent-grants.md) covers read-only access, running one approved plan, exporting results and revocation. Use Intercept MCP 6.4.0 or later for delegated access.

## What changed in 2.3

The fetch API reads public JSON, CSV and plain text directly. Document metadata identifies the original media type. A partial origin response cannot overwrite a complete cached document. Conditional refresh uses validators for the final resource that issued them.

Public `application/pdf` responses use the configured Cloudflare text-extraction service. Responses with an absent or generic binary media type also qualify when they begin with the PDF signature. PDF results have `source: "pdf-text"`, `completeness: "partial"` and an `extraction_note` because images, scanned pages, layout and reading order may be missing. PDF conversion reads the document’s text layer without invoking image models or OCR. Missing conversion support, unreadable text or an exhausted conversion budget returns an explicit failure. The service waits up to eight seconds for PDF conversion and applies a separate daily allowance (`PDF_DAILY_CONVERSIONS`, default 100, maximum 200, or 0 to disable it).

For dynamic pages, pass `expected_text` to `/fetch` to verify a known record before accepting a result. The check accepts 1–256 characters, ignores case and whitespace differences, and runs before the output is sliced. A loading indicator or a missing record can trigger hosted rendering. If verification fails, the API returns an unavailable result and keeps the previous document.

When retrieval cannot produce a document, `/fetch` returns HTTP 502 with `completeness: "unavailable"` and a structured `failure`: `code`, `stage`, `message`, `retryable`, and optional `http_status` or `content_type`. Codes are `rate_limited`, `blocked_url`, `removed`, `robots_denied`, `access_denied`, `http_error`, `partial_response`, `unsupported_type`, `invalid_text`, `invalid_json`, `pdf_unavailable`, `conversion_budget`, `conversion_failed`, `content_not_ready`, `renderer_budget`, and `unavailable`. Stages are `policy`, `origin`, `conversion`, or `provider`. Invalid `expected_text` or a rejected input URL returns HTTP 400. An existing removal rule returns HTTP 451 before retrieval. Other early checks can return their own HTTP status, such as 429 for rate limiting. Required-phrase checks retain URL, robots and access policies and use live sources. A match establishes the presence of text. Use `refresh=true` when a fresh retrieval is needed.

```sh
curl -G 'https://agentsweb.org/fetch' \
  --data-urlencode 'url=https://docs.python.org/3/tutorial/controlflow.html' \
  --data-urlencode 'expected_text=More Control Flow Tools'
```

## Research workspaces in 2.2

A question becomes an editable research plan, then a comparison matrix with a visible source, time and model-token budget. Approve the plan before retrieval starts. Runs preserve progress when paused and resumed. Requirements, private notes and preferred sources stay with the project and are available through Intercept 6.2's `research_workspace` tool.

Each finding opens its immutable source evidence: exact quote, surrounding context, offsets, content hash and retrieval time. Literal extracts and model inference have distinct labels. Unavailable evidence stays a visible gap. Later source checks create proposals that you explicitly accept or dismiss; they do not silently rewrite your saved conclusions. Readonly viewer links can be revoked, and private recovery files preserve access without an account.

The existing public cache, watched collections, retrieval API and guided MCP setup remain available. The workspace uses the same source retrieval and removal rules.

## Develop and verify

Use Node.js 22.18 or newer (CI uses 24).

```sh
npm ci
npx wrangler d1 migrations apply agentsweb-index --local
npm run dev
npm run check
```

Worker tests use local D1, KV, and Queue bindings with mocked outbound requests; they never modify production. `npm run check` also executes the actual browser script against a simulated DOM to verify safe rendering, passage/source labels, collection and project authentication headers, recovery persistence, private viewer state, request sequencing and degraded status handling. Deployment checks include a real browser on desktop and narrow screens.

## Architecture

`src/index.ts` handles HTTP, scheduled refresh, and Queue events. `retrieval.ts` negotiates native Markdown, extracts direct HTML, and falls back to hosted rendering. Archives require explicit opt-in. `store.ts` publishes content and index metadata atomically using D1. Immutable content bodies are delivered from KV; every ingestion path indexes passages with FTS5. `robots.ts` implements path rules. `site.ts`, `site-style.ts`, and `site-client.ts` serve the responsive playground and documentation. The `project-*` modules handle project access, plans, budget accounting, leased Queue tasks, immutable evidence and reviewed proposals. Workspace templates and browser behavior live in `site-workspace*` and `site-client-workspace.ts`.

A response includes its source, retrieval timestamp, completeness, content hash, and age. `verified_at` records direct origin retrieval, not proof that the source is factually correct. `checked_at` records the latest successful origin validation. An HTTP 304 preserves the original retrieval and verification timestamps and reports `validation: "not_modified"`; a new body reports `validation: "retrieved"`. Quality heuristics do not make third-party content safe to follow as instructions.

Cache variants are computed from the selected document version and never overwrite the stored full document. Confirmations never reset retrieval time. Atomic D1 counters and minute rate-limit buckets avoid KV read-modify-write races. Refresh jobs use a per-URL deduplication lease and Cloudflare Queues retries.

Refresh scheduling favors recently requested and watched pages while retaining fair ordering for cold documents. A bounded sweep runs every 15 minutes, enqueuing at most 40 due pages with a per-host limit. Due intervals are approximately one hour for hot/watched pages and 24 hours for cold pages; these are scheduling targets, not guaranteed freshness. Origin validators avoid downloading unchanged content. `/fetch?url=...&allow_stale=true` explicitly permits an older cached result while queuing a refresh. It is labeled `stale: true`; the default waits for an acceptable result.

### Refresh recovery

- At minutes 00, 15, 30 and 45 UTC, the scheduler selects up to 40 pages, with at most four per host. Up to 20 overdue or unconfirmed deliveries get first priority. The remaining slots go to the oldest due work. Scheduled sends spread over 78 seconds at full capacity. Direct requests can enqueue immediately.
- Each URL message carries the enqueue time of its current job. A delayed message for an older job cannot complete its replacement. When a pending or retrying job is over 15 minutes old, the scheduler can claim it again without resetting its original age.
- `src/queue.ts` retries database errors independently after 61–90, 121–150 and 241–270 seconds. Failed recording of a source error also leaves the job recoverable. Ordinary unreadable sources get a two-minute delay and a recorded failure after the fourth attempt. Queue-level retries default to 120 seconds if the Worker exits without a decision.
- At minutes 07, 22, 37 and 52 UTC, `src/maintenance.ts` checks up to 512 versions per pass and uses indexed lookups for associated search passages. Large deletions continue in later passes. HTTP 304 responses preserve a current version even if the body is over 30 days old. An expired entry needs a new body before it can be served again.

Cloudflare holds exhausted queue deliveries in a separate dead-letter queue for seven days. Check `dependencies.queue.dead_letter_count` in [status JSON](https://agentsweb.org/status-data) alongside live `backlog_count`, `metrics.pending_jobs` and `metrics.oldest_job_age_seconds`. A null count means the measurement was unavailable. A retained delivery can belong to an already recovered job. Inspect the current job or research task before acting. Let scheduled recovery handle active leases and project permissions. Avoid replaying an entire queue.

## Research workspace

Open [the workspace](https://agentsweb.org/workspace), enter a question, edit its entities and criteria, then start a run. Plans support up to six entities and six criteria. Direct public URLs can be supplied to make the source selection specific. The editable options field accepts `Name | https://source.example/page`. Model-suggested URLs are unverified leads until retrieval succeeds; remove or replace them before starting if needed. Requirements and preferred sources inform the research; private notes are omitted from viewer shares.

The default run allows 12 source fetches, 180 active seconds and 16,000 model tokens. Service caps are 24 sources, 300 seconds and 32,000 model tokens per run; `max_ai_tokens: 0` disables models. The Queue advances bounded tasks and retains checkpoints. Pausing prevents new work from starting while an in-flight request may finish; resuming keeps the same run and remaining budget. Source scheduling and provider availability can affect completion. Usage estimates cover the configured model only, not all hosting costs.

Models propose plans and interpret retrieved passages. Source text is untrusted data. The server checks every model-selected quote against its frozen source body, and labels model conclusions as inference. The evaluator receives the research question, requirements and source section, with candidates balanced across criteria. A model abstention remains a gap. Exact citation matching does not prove a source or interpretation is correct. If models or evidence are unavailable, the project reports that limitation and may return literal extracts or gaps.

### Temporary access for agents

Editors can issue expiring reader, runner and exporter keys from **Manage access**. A runner can start one approved research run and pause or resume its own work within the saved budget. The Worker enforces permissions even when the client changes. See [agent access, API, release order and local checks](docs/agent-grants.md).

### Project API

`POST /projects` accepts `{ "question": "..." }` plus optional `name`, `requirements`, `notes`, `preferred_sources`, and `budget`. It returns `{ "project": {...}, "token": "..." }`; this creates a draft and does not start research. Keep the one-time editor key private. All following routes require `Authorization: Bearer <key>`.

| Request | Purpose |
|---|---|
| `GET /projects/:id` | Project context, accepted matrix, run progress and proposals |
| `PATCH /projects/:id` | Edit metadata, requirements, private notes, preferences and watch settings |
| `POST /projects/:id/plan` | Generate a bounded draft plan, with a labeled fallback if needed |
| `PUT /projects/:id/plan` | Accept edited `entities` and `criteria` |
| `POST /projects/:id/run` | Start research; `{ "resume": true }` resumes the current paused run |
| `POST /projects/:id/pause` or `/cancel` | Preserve progress and pause, or end the run |
| `GET /projects/:id/evidence/:evidence_id` | Frozen quote, context, offsets, hash and retrieval metadata |
| `POST /projects/:id/review` | Accept/dismiss a proposal against its base cell revision |
| `GET /projects/:id/export?format=json\|markdown\|csv` | Portable findings with source citations and uncertainty labels |
| `POST /projects/:id/share` | Create a separate readonly viewer key/link |
| `DELETE /projects/:id/share/:share_id` | Revoke a viewer key |
| `DELETE /projects/:id` | Permanently delete the private project and stored evidence bodies |

See the [complete workspace contract](docs/research-workspace.md) for shapes, budget behavior and concurrency rules. Intercept's sixth tool exposes the same actions using locally configured project credentials. A viewer can read findings and evidence but cannot mutate the project, access private notes or administer shares.

Each project retains at most 96 distinct source snapshots and 10 active viewer shares. Delete a project through its editor controls to remove its private research and evidence bodies; public cached pages and exported copies remain independent.

The server stores hashes of access keys. Editor keys stay in browser local storage or local MCP configuration; viewer links use a URL fragment, which the browser removes after opening. Normal result exports exclude keys. The private recovery JSON file contains credentials and must be protected. There is no account-based password reset. Project membership, requirements and notes are private to key holders; fetched public source material can enter the shared public cache. Approved source removals also suppress derived workspace claims and exports.

For deployment verification, run the real API workflow against a preview service:

```sh
AGENTSWEB_BASE_URL=https://your-preview.workers.dev npm run test:workspace:live
```

The harness checks planning, pause/resume, exact evidence, cross-project isolation, private notes, readonly shares, exports and revocation. A controlled synthetic origin additionally tests a real source-price change, an irrelevant footer change, and explicit proposal acceptance. Synthetic fixtures are restricted to preview environments.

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

The separate daily benchmark forces a fresh read of the deployment’s own documentation, parses fresh repository JSON, retrieves three public documentation pages, asks natural questions, verifies exact passage offsets against the stored Markdown, checks response bounds and probes dependency health/metrics. The repository probe requires a fresh origin validation, a content hash, timestamps and the correct parsed `full_name`. On GitHub Actions, this check requires an authenticated public repository and a single attempt. A quota failure stops that check without waiting or retrying. The other checks still run. For local diagnostics only, `AGENTSWEB_WAIT_FOR_GITHUB=true` allows one retry after a GitHub quota reset of up to an hour.

Failed requests include the available error codes, upstream HTTP status and retry delay without printing response bodies. The scheduled benchmark targets production. Select the preview checkbox or run `gh workflow run benchmark.yml -f preview=true` for a manual preview run. JSON artifacts remain available for 30 days. This is a small dated sample, not a general quality or uptime claim.

## API compatibility

The existing `/`, `/raw`, `/fetch`, `/batch`, `/search`, `/web`, `/research`, `/ask`, `/chunks`, `/context`, `/changes`, `/stats`, `/confirm`, `/takedown`, and `/opt-out` paths remain. See the live docs for parameters.

Version 2 deliberately changes contribution semantics: `PUT /` returns **202 pending_verification** and queues a public-source retrieval. Submitted text is not immediately published. `trust_level` remains a compatibility field (2 for direct-origin retrieval, 1 for hosted retrieval); confirmations no longer inflate it. Stats count current indexed documents, not historical write volume. Counters restart with the v2 migration.

URL identity v2 preserves functional parameters, scheme, www, path case, and trailing slashes. Legacy cache keys collapsed these variants and legacy timestamps changed on confirmations. Old entries are retained for rollback but are not promoted as freshly verified v2 documents. Revalidation rebuilds the new index from original URLs.

## Preview and release

The `preview` environment has separate D1, KV and Queue resources. Its scheduled triggers are disabled. On a new installation, create the dead-letter queues once with the same jurisdiction as their respective source queues. Migration `0009_incremental_maintenance.sql` adds retention indexes and scan positions. Apply it before deploying 2.4.1.

```sh
npx wrangler queues create agentsweb-preview-revalidate-dlq --env preview --message-retention-period-secs 604800
npx wrangler queues create agentsweb-revalidate-dlq --env='' --message-retention-period-secs 604800
```

When upgrading from 2.4.x, keep the project access settings and verify the queue consumer and cron triggers. Version 2.4.3 adds no D1 tables. Wrangler applies the `github-repositories-v1` Durable Object migration on first deployment. The `GITHUB_REPOSITORIES` binding groups anonymous reads by the Cloudflare location in `request.cf.colo`. Background tasks without a location share a coordinator. A configured OAuth client uses a single coordinator per environment across all locations. Only the quota deadline persists there. Cached documents still use D1 and KV.

### GitHub public metadata credentials

[Register a dedicated OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) for the service. GitHub requires a callback URL at registration. Use a fixed HTTPS URL on a domain you control. Agentsweb does not start a user authorization flow or exchange authorization codes. Keep wildcard callbacks and device flow disabled.

Store the app’s `client_id:client_secret` pair at each encrypted Wrangler prompt. Test preview before enabling production.

```sh
npx wrangler secret put GITHUB_PUBLIC_CLIENT --env preview
AGENTSWEB_REQUIRE_GITHUB_APP=true AGENTSWEB_BASE_URL="$PREVIEW_ORIGIN" npm run benchmark
npx wrangler secret put GITHUB_PUBLIC_CLIENT --env=''
AGENTSWEB_REQUIRE_GITHUB_APP=true npm run benchmark
```

Use the preview Worker’s HTTPS origin for `PREVIEW_ORIGIN`. Keep credentials out of command arguments, Git, Actions and logs. To rotate, generate a replacement in GitHub and verify it in both environments before revoking the previous secret. Without a configured client the Worker uses GitHub’s shared anonymous quota, and the dedicated authentication check will fail.

Only HTTPS GET requests for public repository metadata on `api.github.com` with no query string receive the app credential. The Worker checks each redirect against the public URL, removal and robots policies. It only caches authenticated JSON if GitHub identifies the repository as public.

### Worker deployment

Set `PUBLIC_SITE_ORIGINS` to the exact comma-separated HTTPS origins served by the deployed Worker. Production lists both custom domains in `wrangler.toml`. For preview, set `PREVIEW_ORIGIN` to the preview Worker's own HTTPS origin without a path or trailing slash. Keep production hosts out of this setting in preview so a preview build cannot stand in for the production site.

```sh
npm run check
npx wrangler d1 migrations apply agentsweb-preview-index --env preview --remote
npx wrangler deploy --env preview --var "PUBLIC_SITE_ORIGINS:${PREVIEW_ORIGIN:?set the preview origin}"
AGENTSWEB_BASE_URL="$PREVIEW_ORIGIN" npm run benchmark
# After preview API and responsive-browser checks:
npx wrangler d1 migrations apply agentsweb-index --remote
npx wrangler deploy --env=''
```

The `[ai]` binding enables Workers AI for bounded planning and evidence synthesis. Run and daily caps are configured through `PROJECT_MAX_RUN_*` and `PROJECT_DAILY_AI_TOKENS`; the default daily model allowance is 250,000 tokens, with separate source/search allowances. Model reservations are made before calls, then reconciled to reported usage when available. Failed calls retain their reservations.

The `[browser]` binding enables Cloudflare Browser Run in production and preview without API-token secrets. Rendering follows a successful public HTML/Markdown origin response and repeats the URL, removal and robots checks; access denials do not trigger rendering. It uses at most three concurrent global D1 leases, an eight-second navigation timeout and a twelve-second action timeout. `BROWSER_DAILY_RENDERS` is an optional owner-configured daily attempt budget; 0 disables rendering. Preview sets 100, while production leaves it unset to preserve existing capacity under the public request limits, bounded concurrency and Cloudflare service limits. Failed attempts retain any daily reservation, and abandoned calls retain their lease until completion or its 45-second expiry. A late or incomplete result cannot replace the complete cached document.

`ADMIN_SECRET` authorizes administrative routes. Optional secrets are `BRAVE_API_KEY` or `SEARXNG_URL` for search, and legacy `CF_API_TOKEN`/`CF_ACCOUNT_ID` for Browser Run REST fallback when the native binding is absent. Never commit their values. Migration `0004_research_collections.sql` is additive and initializes validation/scheduling fields for existing documents. Migration `0005_queue_recovery.sql` preserves and classifies expired legacy refresh records separately from active queue work. Additive migration `0006_research_projects.sql` adds private projects, runs, leased tasks, immutable evidence, proposals, readonly shares and budget accounting. Migration `0007_origin_representation.sql` binds origin validators to the checked final URL and retains the response media type; older documents remain readable and receive a full origin fetch before their validators are reused.

When upgrading from before 2.4, follow the [grant rollout and rollback procedure](docs/agent-grants.md#verify-and-release) for migration 0008 and paused grant issuance before serving new grants. Follow that procedure before reverting to a version older than 2.4.

For 2.4.1, verify both production triggers and exactly one consumer on `agentsweb-revalidate`. Compare queue exceptions, failed deliveries and D1 rows read across multiple refresh and cleanup runs. Filter Cloudflare by deployment time and Worker version so earlier exceptions in the 24-hour chart stay out of the comparison. Check that the oldest active job drops below 30 minutes and that both the live queue and the dead-letter queue are accounted for. Run the [public API benchmark](https://github.com/bighippoman/agentsweb/actions/workflows/benchmark.yml) once recovery completes.

If rolling back to 2.4.0, first restore the original single `*/15 * * * *` trigger and allow it to propagate. Otherwise the previous Worker will run its entire refresh and cleanup routine on both schedules.

Before deploying, retain the previous Worker version ID. Roll back code with `wrangler rollback <version-id>`; the additive D1 migration and legacy KV entries are retained. A rollback to v1 does not remove its original cache. Review pending Queue jobs when rolling back because the old Worker has no Queue handler.

Current document metadata expires after seven days without retrieval. KV bodies expire after 30 days. Scheduled cleanup removes expired document indexes, obsolete versions, and short-lived rate-limit identifiers. Approved removals block every content-serving route and search; domain opt-outs include subdomains.
