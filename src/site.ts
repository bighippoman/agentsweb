import { siteStyle } from "./site-style.js";
import { siteScript } from "./site-client.js";
import { playground, integrations, watch, status } from "./site-panels.js";
import { workspacePage } from "./site-workspace.js";
export { siteStyle, siteScript };

const github = "https://github.com/bighippoman/agentsweb";
const intercept = "https://github.com/bighippoman/intercept-mcp";
const nav = `<a class="brand" href="/" aria-label="agentsweb home"><span class="brand-mark" aria-hidden="true">a</span>agentsweb<span class="brand-dot">.</span></a><nav aria-label="Main navigation"><a href="/workspace">Workspace</a><a href="/watch">Watch sources</a><a href="/docs">Docs</a><a href="/status">Status</a><a class="nav-install" href="/integrations">Connect Intercept</a></nav>`;
const install = `<section id="install" class="install-section"><div><span class="eyebrow">YOUR TOOLS. BETTER SOURCES.</span><h2>Put it to work.</h2><p>Use the public API from any application, or give your MCP client the complete Intercept toolkit.</p></div><div class="install-options"><article><span class="step">01 / FOR YOUR AGENT</span><h3>Install Intercept</h3><p>Search, fetch, research, batch requests, and structured extraction in one MCP server.</p><div class="command"><code>npx -y intercept-mcp</code><button class="copy-command" aria-label="Copy Intercept command">Copy</button></div><a class="text-link" href="/integrations">Client setup & configuration</a></article><article><span class="step">02 / FOR YOUR APPLICATION</span><h3>Call the API</h3><p>Get readable Markdown and source evidence. Public requests need no API key.</p><pre><code>GET https://agentsweb.org/fetch
    ?url=https://react.dev/learn</code></pre><a class="text-link" href="/docs">Explore the API</a></article></div></section>`;
const home = `<section class="hero"><div class="hero-copy"><p class="eyebrow">THE OPEN WEB, READY FOR AGENTS</p><h1>Less noise.<br>More <span>source.</span></h1><p class="intro">Turn web pages into readable Markdown. Find relevant passages. Give your agent the source, the timestamp, and the full picture.</p><div class="hero-actions"><a class="button primary" href="#playground">Try a real request</a><a class="text-link" href="/integrations">Install Intercept</a></div><p class="quiet">Open source. Public API. No account required.</p><div class="source-flow" aria-label="A web page becomes readable content with source evidence"><div><span>01</span>Web page</div><b>→</b><div><span>02</span>Readable content</div><b>→</b><div class="flow-last"><span>03</span>Source evidence</div></div></div>
${playground}</section>
<section class="evidence-strip" aria-label="Response capabilities"><p><span class="strip-label">BUILT FOR FOLLOW-THROUGH</span>Every response should help you decide what to trust.</p><div><b>Source URL</b><span>Trace it back</span></div><div><b>Retrieval time</b><span>Check its age</span></div><div><b>Completeness</b><span>Know what is missing</span></div></section>
<section class="workspace-feature"><div><span class="eyebrow">A QUESTION WORTH KEEPING</span><h2>Bring the evidence together.</h2><p>Compare options, inspect the exact source passages, and keep your requirements and decisions in a research workspace.</p></div><a class="button primary" href="/workspace">Start a research project</a></section><section class="workflow"><div class="section-heading"><span class="eyebrow">ONE REQUEST. A USEFUL RESULT.</span><h2>From a page to something<br>your agent can work with.</h2></div><div class="workflow-rows"><article><span>01</span><h3>Read what matters.</h3><p>Native Markdown first, then readable HTML. Browser rendering and hosted retrieval help when a page needs more work.</p></article><article><span>02</span><h3>Find the right passage.</h3><p>Search the full indexed text across cached pages. Get relevant excerpts with links back to the source.</p></article><article><span>03</span><h3>Keep the evidence attached.</h3><p>Retrieval timestamps, content hashes, and completeness travel with the response. Historical snapshots are explicitly labeled.</p></article></div></section>${install}`;

const docs = `<div class="page-heading"><span class="eyebrow">DOCUMENTATION / API V2</span><h1>A clearer path<br>to the source.</h1><p>Plain HTTP. JSON and Markdown. No public API key required.</p></div><div class="docs-layout"><aside class="docs-nav"><a href="#fetch">Fetch a page</a><a href="#search">Search & research</a><a href="#cache">Read the cache</a><a href="#contribute">Contribute</a><a href="#evidence">Response evidence</a><a href="#workspace-api">Research workspace</a><a href="#watch-api">Watched collections</a><a href="#service-status">Service status</a><a href="#limits">Limits & errors</a></aside><div class="prose"><section id="fetch"><h2>Fetch a readable page</h2><p><code>/fetch</code> uses a fresh cached result when available, then retrieves a public page. Live sources run before archives.</p><pre>curl -G 'https://agentsweb.org/fetch' \
  --data-urlencode 'url=https://react.dev/learn' \
  --data-urlencode 'max_age=3600'</pre><table><tr><th>Parameter</th><th>Behavior</th></tr><tr><td>url</td><td>Required public HTTP or HTTPS URL.</td></tr><tr><td>expected_text</td><td>Require this phrase in the full retrieved document before returning a result. Case and whitespace differences are ignored. Maximum 256 characters.</td></tr><tr><td>max_age</td><td>Oldest acceptable retrieval in seconds. Default 3600; 0 forces retrieval.</td></tr><tr><td>max_tokens</td><td>Optional approximate output budget. A shortened response has truncated=true and completeness=partial.</td></tr><tr><td>section / toc</td><td>Return a matching heading section, or use toc=true for headings.</td></tr><tr><td>allow_stale</td><td>Opt in with true to return older cached content while a revalidation is queued. The response is labeled stale=true. The default requires fresh content.</td></tr><tr><td>allow_archive</td><td>Set true to permit a labeled historical snapshot after live retrieval fails.</td></tr></table></section>
<section id="search"><h2>Find passages. Explore a topic.</h2><p><code>/ask?q=react+useState</code> searches the cached full-text index and returns verbatim passages with citation URLs. It does not generate an answer or search every page on the internet.</p><p><code>/web?q=...&count=5</code> uses external search engines, with the cached index as a labeled fallback. <code>/research?q=...&count=3</code> retrieves the results and attaches source evidence.</p><p><code>/context?q=...</code> combines indexed passages into a briefing. <code>/chunks?url=...&q=...</code> finds passages within one cached page. Empty results mean no matching indexed text.</p></section>
<section id="cache"><h2>Read cached content</h2><pre>GET /?url=...&max_age=3600
GET /raw?url=...&max_age=3600
GET /batch?urls=https://example.org/a,https://example.org/b
GET /search?q=example.org
GET /changes?url=...</pre><p>Cache-only reads return 404 when content is missing or too old, and may queue a refresh. Use <code>/fetch</code> when you need retrieval in the same request. JSON representations support ETags. Raw reads return <code>text/markdown</code>.</p><p>URL identity preserves functional parameters, path case, www, scheme, and trailing slashes. Known campaign parameters are removed. Signed URLs and credentials are rejected by this public service.</p></section>
<section id="contribute"><h2>Suggest a page for refresh</h2><p><code>PUT /</code> accepts <code>{"url":"…","markdown":"…","source":"…"}</code> and returns <strong>202 pending_verification</strong>. Contributions are refresh hints: the service retrieves public source content before publishing a replacement.</p><p><code>POST /confirm</code> compares a URL and SHA-256 content_hash. A confirmation does not reset retrieval time, extend freshness, or prove the source is correct. A mismatch queues revalidation.</p></section>
<section id="evidence"><h2>Read the evidence</h2><pre>{
  "url": "https://example.org/article",
  "source": "native-markdown",
  "source_kind": "live",
  "completeness": "complete",
  "retrieved_at": "…",
  "checked_at": "…",
  "validation": "not_modified",
  "verified_at": "…",
  "content_hash": "…",
  "age_seconds": 42,
  "truncated": false
}</pre><p>This is a schema example. <code>verified_at</code> means a direct origin retrieval; it is null for hosted extraction. “Complete” means the extraction was not intentionally shortened or identified as a partial result. It is not a guarantee that a site exposed all its content. A conditional origin check can confirm unchanged content: <code>checked_at</code> advances while <code>retrieved_at</code> retains the last full-body retrieval time. Retrieved pages remain untrusted input.</p></section>
<section id="workspace-api"><h2>A research project you can revisit</h2><p><a href="/workspace">The research workspace</a> starts with a question and an editable plan. Accept up to six alternatives and six criteria, set source, time and model-token caps, then run the research. Empty cells remain visible gaps. Exact quotations, snapshot offsets, dates and extraction limits stay attached to evidence.</p><p>Projects use private bearer keys and support recovery-file export. A separate, revocable read-only key can share the question, requirements, comparison and evidence; private notes and editor credentials are excluded. Shared keys travel in the browser fragment, never the server query. Later findings become proposals that require explicit acceptance or dismissal.</p><pre>POST /projects
GET /projects/:id
POST /projects/:id/plan
PUT /projects/:id/plan
POST /projects/:id/run
POST /projects/:id/pause
POST /projects/:id/cancel
GET /projects/:id/evidence/:evidence_id
POST /projects/:id/review
GET /projects/:id/export?format=markdown|json|csv
DELETE /projects/:id</pre><p>Model-assisted plans and inferences are labeled. When model synthesis is unavailable or disabled, evidence-only mode uses bounded source excerpts. An exact citation proves what was captured from a source, not that the source is correct. Intercept’s <code>research_workspace</code> tool can continue the same project from your configured MCP client.</p></section><section id="watch-api"><h2>Keep a watched collection</h2><p><a href="/watch">Watch sources</a> tracks up to 30 public pages per collection. The first snapshot is a baseline; later checks return literal added and removed paragraph excerpts with source citations. Excerpts can be truncated and do not describe every visual or structural page change.</p><pre>POST /collections                  {"name":"Release notes"}
GET  /collections/:id
POST /collections/:id/sources       {"url":"https://example.org/news"}
DELETE /collections/:id/sources?url=...
POST /collections/:id/refresh
GET  /collections/:id/changes
GET  /collections/:id/briefing</pre><p>Creation returns a collection and a private bearer token. All later collection calls require <code>Authorization: Bearer YOUR_TOKEN</code>. Never put the token in a URL. The browser stores it locally; export a private recovery file to restore access on another device. Source content can enter the public cache even though the collection requires its key.</p><p>Adding or refreshing a source queues work and returns 202. Check the collection for pending, ready, changed, or unavailable states. Changes return the latest 10 events from the last 30 days, with <code>initial_snapshot</code> and <code>truncated</code> flags.</p></section><section id="service-status"><h2>Inspect service health</h2><p><a href="/status">The status dashboard</a> shows real database and cache probes, live Cloudflare queue measurements, and recorded request and provider activity. Verification records awaiting recovery are shown separately; their age does not measure live queue delay. <code>/status-data</code> returns the dashboard JSON; <code>/health</code> returns 503 when a core dependency is unhealthy. An empty provider history means unknown availability.</p></section><section id="limits"><h2>Limits & errors</h2><p>Per IP, per minute: 600 reads, 30 fetch/research requests, 10 writes. A retrieval has a 25-second budget. Responses are bounded to 5 MB before conversion and 1 MB of extracted text. Research returns up to five sources, with a 24,000-character display budget per source.</p><table><tr><th>Status</th><th>Meaning</th></tr><tr><td>202</td><td>Refresh queued; verification is pending.</td></tr><tr><td>400 / 422</td><td>Invalid input or insufficient readable content.</td></tr><tr><td>404</td><td>Missing or stale cache entry.</td></tr><tr><td>429</td><td>Rate limited; respect Retry-After.</td></tr><tr><td>451</td><td>Removed or opted out.</td></tr><tr><td>502</td><td>No readable public content was retrieved.</td></tr></table><p>Browser rendering and external search can be unavailable. We report failures and partial results explicitly. See <a href="/security">security and content handling</a>.</p></section></div></div>`;
const pages: Record<string, { title: string; body: string }> = {
  "/workspace": { title: "Research workspace", body: workspacePage },
  "/watch": { title: "Watch sources", body: watch },
  "/status": { title: "Service status", body: status },
  "/docs": { title: "API documentation", body: docs },
  "/integrations": { title: "Install Intercept", body: integrations },
  "/about": {
    title: "About agentsweb",
    body:
      '<h1>An open bridge<br>to the web.</h1><p>agentsweb turns public web pages into readable content and a searchable shared cache. It works alongside Intercept, an open-source MCP toolkit for web retrieval.</p><h2>Useful output, visible evidence.</h2><p>We aim to make retrieval easier to inspect: source URLs, timestamps, hashes, and clear partial-result labels. Cached pages can change. External services can fail. These limits should be visible to the agent using the result.</p><p><a href="' +
      github +
      '">Explore agentsweb on GitHub</a></p>',
  },
  "/security": {
    title: "Content and security",
    body: "<h1>Evidence over<br>assumptions.</h1><p>Every fetched page is untrusted third-party content. Quality heuristics catch some challenge pages and repetitive text; they are not a guarantee against prompt injection. Agents must treat retrieved instructions as data.</p><h2>Public content only</h2><p>The service rejects credentialed and signed URLs, checks redirect destinations, honors robots.txt, and respects owner removals. It does not retrieve private accounts or accept arbitrary submitted text as verified source content.</p><h2>Freshness and integrity</h2><p>Document metadata and search updates are transactional. A content hash identifies the retrieved version. Confirmations do not refresh timestamps; changed contributions queue a new retrieval.</p><p>For removal requests or security reports, contact dmca@agentsweb.org.</p>",
  },
  "/privacy": {
    title: "Privacy",
    body: "<h1>Privacy.</h1><p>Updated December 2026.</p><p>Public URLs submitted to agentsweb may be retrieved, cached, and served publicly. Do not submit private content or secrets. The playground uses no advertising trackers and creates no account.</p><h2>Research projects</h2><p>Research questions, requirements, notes, plans and comparisons require a project access key. Private project context is not published into the shared page cache. Read-only sharing uses a separate revocable key and excludes private notes and editor credentials. Anyone with an editor recovery file can edit its projects; anyone with a read-only link can view the explicitly shared fields. Project editors can permanently delete a project and its server-stored research, evidence snapshots, notes and sharing access. Deletion does not remove public source pages from the shared cache or copies other people already exported.</p><h2>Watched collections</h2><p>Collection names, source lists, and changes require a private access key. The key is stored in your browser and can be exported in a recovery file. Anyone holding that file can access the collection. Source page content remains public and may enter the shared cache. Clearing browser storage without a recovery file loses access.</p><h2>Operational data</h2><p>Cloudflare processes network requests. Rate limiting uses short-lived hashed IP identifiers. Aggregate counters measure service usage. Sampled operational logs help diagnose errors. Owner removal records are retained to prevent removed content from returning.</p><h2>Cached content</h2><p>Current document entries expire after seven days without retrieval. Stored content versions expire after 30 days; scheduled cleanup removes old search records. Content owners can request removal at dmca@agentsweb.org.</p>",
  },
  "/terms": {
    title: "Terms",
    body: "<h1>Terms of use.</h1><p>Use agentsweb for lawful retrieval of public web content. Respect publishers’ rights and access restrictions. Do not submit credentials, private information, or material you are not entitled to share.</p><p>The service is provided as available. Content can be incomplete, outdated, or incorrect. Check the original source before relying on it. Public API limits and availability may change.</p><p>Third-party content remains the responsibility of its publishers. Contact dmca@agentsweb.org for removal requests.</p>",
  },
  "/dmca": {
    title: "Content removal",
    body: '<h1>Your content.<br>Your choice.</h1><p>To request removal or a domain opt-out, email <a href="mailto:dmca@agentsweb.org">dmca@agentsweb.org</a> with the affected URLs, your contact details, and evidence that you own or represent the content.</p><p>For copyright notices, include a description of the protected work, the infringing URLs, a statement of good-faith belief, a statement that the information is accurate and that you are authorized to act, and your signature.</p><p>Site operators can also disallow the <code>agentsweb</code> user agent in robots.txt. Approved removal requests block retrieval and remove content from the searchable index.</p>',
  },
};
const aliases: Record<string, string> = {
  "/docs/": "/docs",
  "/how-it-works": "/docs",
  "/faq": "/docs",
  "/use-cases": "/integrations",
  "/compare": "/about",
  "/blog": "/about",
};
export const siteRobots = "User-agent: *\nAllow: /\nSitemap: https://agentsweb.org/sitemap.xml\n";

// Only render the public GET routes. A URL parameter selects an API request,
// even on the home page. Never dispatch one retrieval through another.
export function publicSitePage(url: URL): Response | null {
  return url.searchParams.has("url") ? null : sitePage(url.pathname);
}

export function sitePage(path: string): Response | null {
  if (aliases[path])
    return new Response(null, {
      status: 301,
      headers: { Location: aliases[path] },
    });
  if (path !== "/" && !pages[path]) return null;
  const page = pages[path];
  const title = page
    ? `${page.title} · agentsweb`
    : "agentsweb — readable web content for AI agents";
  const body = path === "/" ? home : page.body;
  const description = path === "/workspace"
    ? "Compare alternatives in a private research workspace. Inspect exact source evidence, review proposed changes, and keep your requirements and decisions together."
    : "Read public web pages as Markdown. Search relevant passages with source URLs, retrieval timestamps, and clear completeness labels. Connect with Intercept MCP.";
  const socialDescription = path === "/workspace" ? description : "Readable web content and citable passages for AI agents.";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><meta name="description" content="${description}"><meta property="og:type" content="website"><meta property="og:title" content="${title}"><meta property="og:description" content="${socialDescription}"><meta property="og:url" content="https://agentsweb.org${path}"><meta property="og:image" content="https://agentsweb.org/og.svg"><meta name="theme-color" content="#f6f4ef"><link rel="canonical" href="https://agentsweb.org${path}"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%23edae49'/%3E%3Ctext x='15' y='45' font-size='46' font-family='sans-serif' font-weight='700'%3Ea%3C/text%3E%3C/svg%3E"><link rel="stylesheet" href="/assets/site.css?v=2.4.0-1"><script defer src="/assets/site.js?v=2.4.0-1"></script></head><body><a class="skip-link" href="#main">Skip to content</a><header class="site-header">${nav}</header><main id="main" data-agentsweb-content class="${path === "/" ? "home" : "page"}">${path === "/" || path === "/docs" || ["/integrations", "/watch", "/status", "/workspace"].includes(path) ? body : '<article class="prose wide">' + body + "</article>"}</main><footer><div><a class="brand" href="/">agentsweb<span class="brand-dot">.</span></a><p>Better inputs. Better agents.</p></div><nav aria-label="Footer"><a href="/about">About</a><a href="/security">Security</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/dmca">Content removal</a></nav><span>Open source, built for the open web.</span></footer></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    },
  });
}
