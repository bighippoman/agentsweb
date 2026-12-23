import type { Env, Document, RetrievalFailure } from "./types.js";
import { normalizeUrl } from "./url-identity.js";
import { publicUrl } from "./transport.js";
import { hash, passages, selectSection, contentProblem } from "./content.js";
import {
  readDocument,
  ingest,
  search,
  rateLimit,
  queueRefresh,
  count,
  removal,
  remove,
  evidence,
  legacyIdentity,
  touchDocument,
  scheduleRefresh,
  refreshFailed,
} from "./store.js";
import { fetchDocument, providerStatus } from "./retrieval.js";
import { webSearch } from "./search.js";
import { sitePage, siteScript, siteStyle } from "./site.js";
import { collectionRoute } from "./collections.js";
import { metric, metricRoute, serviceStatus } from "./metrics.js";
import { watchFailure } from "./watch.js";
import { projectRoute } from "./project-api.js";
import { processProjectTask, recoverProjectTasks } from "./project-engine.js";
import type { ResearchQueueMessage } from "./project-types.js";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods":
    "GET, HEAD, PUT, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, If-None-Match, X-Agentsweb-Grant",
  "Access-Control-Expose-Headers": "X-Agentsweb-Grant",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};
const json = (
  data: unknown,
  status = 200,
  extra: Record<string, string> = {},
) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...headers,
      "Content-Type": "application/json; charset=utf-8",
      ...extra,
    },
  });
const finite = (
  value: string | null,
  fallback: number,
  min: number,
  max: number,
) =>
  value === null
    ? fallback
    : Number.isFinite(Number(value))
      ? Math.min(max, Math.max(min, Math.floor(Number(value))))
      : fallback;

async function admin(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_SECRET) return false;
  const supplied =
    request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
  return (await hash(supplied)) === (await hash(env.ADMIN_SECRET));
}
async function body(request: Request): Promise<any> {
  if (Number(request.headers.get("content-length")) > 1_100_000)
    throw new Error("body too large");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("body required");
  const decoder = new TextDecoder();
  let result = "",
    bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 1_100_000) {
      await reader.cancel();
      throw new Error("body too large");
    }
    result += decoder.decode(value, { stream: true });
  }
  result += decoder.decode();
  return JSON.parse(result);
}
function documentResponse(
  doc: Document,
  params: URLSearchParams,
  request: Request,
  cached = true,
): Response {
  let markdown = doc.markdown;
  const toc = [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1]);
  if (params.get("toc") === "true")
    return json({ ...evidence(doc), headings: toc, count: toc.length });
  const section = params.get("section");
  if (section) {
    const selected = selectSection(markdown, section);
    if (!selected)
      return json({ error: "section not found", available_headings: toc }, 404);
    markdown = selected;
  }
  const maxTokens = finite(params.get("max_tokens"), 0, 0, 250_000),
    totalTokens = Math.ceil(doc.markdown.length / 4);
  const truncated = maxTokens > 0 && markdown.length > maxTokens * 4;
  if (truncated) markdown = markdown.slice(0, maxTokens * 4);
  // ETags identify the representation, including partial variants.
  const etag = `"${doc.content_hash.slice(0, 24)}-${maxTokens}-${encodeURIComponent(section ?? "")}"`;
  if (request.headers.get("if-none-match") === etag)
    return new Response(null, {
      status: 304,
      headers: { ...headers, ETag: etag },
    });
  return json(
    {
      ...evidence(doc),
      markdown,
      tokens: Math.ceil(markdown.length / 4),
      total_tokens: totalTokens,
      truncated,
      completeness: truncated || section ? "partial" : doc.completeness,
      cached,
      fresh: !cached,
      stale:
        Date.now() - (doc.checked_at ?? doc.retrieved_at) >
        finite(params.get("max_age"), 3600, 0, 2592000) * 1000,
    },
    200,
    { ETag: etag },
  );
}
async function stats(env: Env) {
  const [docs, chunks, counters] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS n FROM documents WHERE expires_at>?")
      .bind(Date.now())
      .first<{ n: number }>(),
    env.DB.prepare(
      "SELECT COUNT(*) AS n FROM chunks c JOIN documents d ON c.url=d.url AND c.content_hash=d.content_hash WHERE d.expires_at>?",
    )
      .bind(Date.now())
      .first<{ n: number }>(),
    env.DB.prepare("SELECT name,value FROM counters").all<{
      name: string;
      value: number;
    }>(),
  ]);
  const values = Object.fromEntries(
    counters.results.map((r) => [r.name, r.value]),
  );
  return {
    pages_cached: docs?.n ?? 0,
    passages_indexed: chunks?.n ?? 0,
    cache_hits: values.hits ?? 0,
    successful_retrievals: values.writes ?? 0,
    confirmations: values.confirms ?? 0,
    rejected: values.rejected ?? 0,
    counters_since: "2026-11-02",
    search: "D1 FTS5",
    version: "2.4.0",
  };
}

async function handle(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const started = Date.now(),
    u = new URL(request.url),
    p = u.searchParams,
    method = request.method,
    path = u.pathname;
  if (method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method))
    return json({ error: "method not allowed" }, 405);
  if (method === "HEAD" && path !== "/health" && !path.startsWith("/projects"))
    return new Response(null, { status: 200, headers });
  if (path === "/assets/site.css")
    return new Response(siteStyle, {
      headers: {
        ...headers,
        "Content-Type": "text/css",
        "Cache-Control": "public, max-age=3600",
      },
    });
  if (path === "/assets/site.js")
    return new Response(siteScript, {
      headers: {
        ...headers,
        "Content-Type": "text/javascript",
        "Cache-Control": "public, max-age=3600",
      },
    });
  if (method === "GET" && !p.has("url")) {
    const page = sitePage(path);
    if (page) return page;
  }
  if (path === "/og.svg")
    return new Response(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#f6f4ef"/><rect x="64" y="60" width="64" height="64" rx="12" fill="#edb34f"/><text x="79" y="109" font-family="Arial,sans-serif" font-size="60" font-weight="700" fill="#20241c">a</text><text x="148" y="108" font-family="Arial,sans-serif" font-size="44" font-weight="700" fill="#20241c">agentsweb.</text><text x="64" y="295" font-family="Arial,sans-serif" font-size="100" font-weight="700" fill="#20241c">Less noise.</text><text x="64" y="405" font-family="Georgia,serif" font-size="108" font-style="italic" fill="#20241c">More source.</text><text x="64" y="535" font-family="Arial,sans-serif" font-size="28" fill="#62685b">Readable web content. Citable passages. Built for agents.</text></svg>`,
      {
        headers: {
          ...headers,
          "Content-Type": "image/svg+xml",
          "Cache-Control": "public, max-age=3600",
        },
      },
    );
  if (path === "/robots.txt")
    return new Response(
      "User-agent: *\nAllow: /\nSitemap: https://agentsweb.org/sitemap.xml\n",
      { headers: { ...headers, "Content-Type": "text/plain" } },
    );
  if (path === "/sitemap.xml")
    return new Response(
      '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        ["", "docs", "about", "integrations", "privacy", "terms", "dmca"]
          .map((s) => `<url><loc>https://agentsweb.org/${s}</loc></url>`)
          .join("") +
        "</urlset>",
      { headers: { ...headers, "Content-Type": "application/xml" } },
    );
  if (path === "/stats") return json(await stats(env));
  if (path === "/health" || path === "/status-data") {
    const status = await serviceStatus(env, providerStatus());
    if (method === "HEAD")
      return new Response(null, {
        status: status.status === "ok" ? 200 : 503,
        headers,
      });
    return json(
      status,
      path === "/health" && status.status !== "ok" ? 503 : 200,
    );
  }
  const isAdmin = await admin(request, env),
    ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const action =
    method === "PUT" ||
    method === "POST" ||
    method === "PATCH" ||
    method === "DELETE"
      ? "write"
      : path === "/fetch" || path === "/research"
        ? "fetch"
        : "read";
  if (!isAdmin && !(await rateLimit(env, ip, action)))
    return json(
      { error: "rate limited; retry after the current minute" },
      429,
      { "Retry-After": "60" },
    );
  if (path === "/projects" || path.startsWith("/projects/")) {
    const response = await projectRoute(request, env, json, body);
    if (response) return response;
  }
  if (path === "/collections" || path.startsWith("/collections/")) {
    const collectionResponse = await collectionRoute(request, env, json, body);
    if (collectionResponse) return collectionResponse;
  }
  const target = p.get("url");
  if (target) {
    const reason = publicUrl(target);
    if (reason) return json({ error: reason }, 400);
    const removed = await removal(env, target);
    if (removed) return json({ error: removed }, 451);
  }
  if (
    method === "GET" &&
    target &&
    ["/", "/raw", "/chunks", "/changes"].includes(path)
  ) {
    const doc = await readDocument(env, target);
    if (!doc) {
      ctx.waitUntil(metric(env, "miss", "CACHE", 200));
      if (path === "/") ctx.waitUntil(queueRefresh(env, target));
      return json(
        {
          status: "miss",
          error: "page not cached; use /fetch for live retrieval",
        },
        404,
      );
    }
    const maxAge = finite(p.get("max_age"), 3600, 0, 2592000);
    ctx.waitUntil(touchDocument(env, target));
    if (
      maxAge === 0 ||
      (Date.now() - (doc.checked_at ?? doc.retrieved_at)) / 1000 > maxAge
    ) {
      ctx.waitUntil(queueRefresh(env, target));
      if (p.get("allow_stale") !== "true" || maxAge === 0 || path !== "/") {
        ctx.waitUntil(metric(env, "miss", "CACHE", 200));
        return json(
          {
            status: "stale",
            age_seconds: evidence(doc).age_seconds,
            revalidation: "queued",
          },
          404,
        );
      }
      const response = documentResponse(doc, p, request);
      if (response.status === 200) {
        const data = await response.json<any>();
        return json({ ...data, stale: true, revalidation: "queued" }, 200, {
          Warning: '110 - "Response is stale"',
        });
      }
      return response;
    }
    ctx.waitUntil(metric(env, "hit", "CACHE", 200));
    ctx.waitUntil(count(env, "hits"));
    if (path === "/raw")
      return new Response(doc.markdown, {
        headers: {
          ...headers,
          "Content-Type": "text/markdown; charset=utf-8",
          "X-Content-Hash": doc.content_hash,
          "X-Source": doc.source,
          "X-Source-Kind": doc.source_kind,
          "X-Retrieved-At": new Date(doc.retrieved_at).toISOString(),
          "X-Checked-At": new Date(
            doc.checked_at ?? doc.retrieved_at,
          ).toISOString(),
          "X-Completeness": doc.completeness,
        },
      });
    if (path === "/chunks")
      return json({
        ...evidence(doc),
        chunks: p.get("q")
          ? await search(env, p.get("q")!, 5, target)
          : passages(doc.markdown, doc.url),
      });
    if (path === "/changes") {
      const versions = await env.DB.prepare(
        "SELECT content_hash,retrieved_at FROM versions WHERE url=? ORDER BY retrieved_at DESC LIMIT 10",
      )
        .bind(normalizeUrl(target))
        .all();
      return json({
        url: doc.url,
        changed: versions.results.length > 1,
        current_hash: doc.content_hash,
        last_updated: new Date(doc.retrieved_at).toISOString(),
        versions: versions.results,
      });
    }
    return documentResponse(doc, p, request);
  }
  if (method === "GET" && path === "/fetch" && target) {
    const expectedText = p.get("expected_text")?.trim();
    if (p.has("expected_text") && (!expectedText || expectedText.length > 256))
      return json({ error: "expected_text must contain 1 to 256 characters" }, 400);
    if (
      !expectedText && p.get("allow_stale") === "true" &&
      p.get("refresh") !== "true" &&
      finite(p.get("max_age"), 3600, 0, 2592000) > 0
    ) {
      const cached = await readDocument(env, target);
      if (
        cached &&
        (Date.now() - (cached.checked_at ?? cached.retrieved_at)) / 1000 >
          finite(p.get("max_age"), 3600, 0, 2592000)
      ) {
        ctx.waitUntil(queueRefresh(env, target));
        ctx.waitUntil(touchDocument(env, target));
        ctx.waitUntil(metric(env, "stale", "CACHE", 200));
        const response = documentResponse(cached, p, request);
        if (response.status === 200) {
          const data = await response.json<any>();
          return json({ ...data, stale: true, revalidation: "queued" }, 200, {
            Warning: '110 - "Response is stale"',
          });
        }
        return response;
      }
    }
    let failure: RetrievalFailure | undefined;
    const result = await fetchDocument(env, target, {
      expectedText,
      onFailure: reason => { failure = reason; },
      maxAge:
        p.get("refresh") === "true"
          ? 0
          : finite(p.get("max_age"), 3600, 0, 2592000),
      signal: request.signal,
      allowArchive: !expectedText && p.get("allow_archive") === "true",
    });
    if (!result)
      return json(
        {
          error: "No readable public content was retrieved",
          ...(failure ? { failure } : {}),
          completeness: "unavailable",
          timing_ms: Date.now() - started,
        },
        502,
      );
    const response = documentResponse(result.doc, p, request, result.cached);
    response.headers.set(
      "Server-Timing",
      `retrieval;dur=${Date.now() - started}`,
    );
    return response;
  }
  if (method === "GET" && path === "/batch") {
    const maxAge = finite(p.get("max_age"), 3600, 0, 2592000);
    const urls = (p.get("urls") ?? "").split(",").filter(Boolean).slice(0, 20);
    if (!urls.length) return json({ error: "urls required" }, 400);
    const pairs = await Promise.all(
      urls.map(async (url) => {
        if (publicUrl(url))
          return [url, { status: "error", error: "invalid public URL" }];
        const doc = await readDocument(env, url);
        if (
          doc &&
          (maxAge === 0 ||
            (Date.now() - (doc.checked_at ?? doc.retrieved_at)) / 1000 > maxAge)
        ) {
          ctx.waitUntil(queueRefresh(env, url));
          return [
            url,
            {
              status: "stale",
              revalidation: "queued",
              age_seconds: evidence(doc).age_seconds,
            },
          ];
        }
        return [
          url,
          doc
            ? { status: "hit", ...evidence(doc), markdown: doc.markdown }
            : { status: "miss" },
        ];
      }),
    );
    return json({ results: Object.fromEntries(pairs) });
  }
  if (
    method === "GET" &&
    ["/ask", "/context", "/search", "/web", "/research"].includes(path)
  ) {
    const query = (p.get("q") ?? "").trim();
    if (query.length < 2 || query.length > 500)
      return json({ error: "query must be 2–500 characters" }, 400);
    const limit = finite(
      p.get("count") ?? p.get("pages"),
      path === "/research" ? 3 : 5,
      1,
      path === "/research" ? 5 : 20,
    );
    if (path === "/ask" || path === "/context") {
      const results = await search(env, query, limit);
      ctx.waitUntil(count(env, "searches"));
      if (!results.length)
        ctx.waitUntil(metric(env, "empty_search", "OUTCOME", 200));
      const sources = [...new Set(results.map((r) => r.url))];
      return json({
        query,
        results,
        sources,
        search_source: "cached-index",
        timing_ms: Date.now() - started,
        ...(path === "/context"
          ? {
              briefing: results
                .map(
                  (r, i) =>
                    `## [${i + 1}] ${r.heading}\n${r.citation_url}\n\n${r.text}`,
                )
                .join("\n\n"),
              chunks_used: results.length,
              tokens: Math.ceil(
                results.reduce((s, r) => s + r.text.length, 0) / 4,
              ),
            }
          : {}),
      });
    }
    if (path === "/search") {
      const rows = await env.DB.prepare(
        "SELECT url FROM documents WHERE url LIKE ? AND expires_at>? LIMIT 40",
      )
        .bind(`%${query}%`, Date.now())
        .all<{ url: string }>();
      const visible = await Promise.all(
        rows.results.map(async (r) =>
          (await removal(env, r.url)) ? null : r.url,
        ),
      );
      const results = visible.filter(Boolean).slice(0, 20);
      return json({ query, results, total: results.length });
    }
    const found = await webSearch(env, query, limit, request.signal);
    if (!found.results.length)
      ctx.waitUntil(metric(env, "empty_search", "OUTCOME", 200));
    if (path === "/web")
      return json({ query, ...found, timing_ms: Date.now() - started });
    const results = await Promise.all(
      found.results.map(async (r) => {
        const value = await fetchDocument(env, r.url, {
          signal: request.signal,
        });
        if (!value)
          return { ...r, markdown: null, completeness: "unavailable" };
        const selected = await search(env, query, 2, r.url);
        return {
          ...r,
          ...evidence(value.doc),
          cached: value.cached,
          markdown: value.doc.markdown.slice(0, 24000),
          truncated: value.doc.markdown.length > 24000,
          completeness:
            value.doc.markdown.length > 24000
              ? "partial"
              : value.doc.completeness,
          passages: selected,
        };
      }),
    );
    ctx.waitUntil(count(env, "researches"));
    return json({
      query,
      results,
      search_source: found.source,
      timing_ms: Date.now() - started,
    });
  }
  if (method === "PUT" && path === "/") {
    const data = await body(request);
    if (typeof data.url !== "string" || publicUrl(data.url))
      return json({ error: "valid public url required" }, 400);
    if (typeof data.markdown !== "string" || contentProblem(data.markdown)) {
      ctx.waitUntil(count(env, "rejected"));
      return json({ error: "readable markdown required" }, 422);
    }
    if (await removal(env, data.url))
      return json({ error: "content removed" }, 451);
    // Submissions are refresh hints, not authority to publish arbitrary text.
    // Neither an unverified contribution nor a confirmation extends freshness.
    const queued = await queueRefresh(env, data.url);
    return json(
      { status: "pending_verification", queued, url: normalizeUrl(data.url) },
      202,
    );
  }
  if (method === "POST" && path === "/confirm") {
    const data = await body(request);
    if (typeof data.url !== "string" || publicUrl(data.url))
      return json({ error: "valid public url required" }, 400);
    const doc = await readDocument(env, data.url);
    if (!doc) return json({ status: "miss" }, 404);
    const matches = data.content_hash === doc.content_hash;
    ctx.waitUntil(count(env, "confirms"));
    if (!matches) ctx.waitUntil(queueRefresh(env, data.url));
    return json({
      status: matches ? "confirmed" : "mismatch",
      trust_level: doc.verified_at ? 2 : 1,
      retrieved_at: new Date(doc.retrieved_at).toISOString(),
      checked_at: new Date(doc.checked_at ?? doc.retrieved_at).toISOString(),
      revalidation: matches ? "not needed" : "queued",
    });
  }
  if (
    method === "POST" &&
    (path.startsWith("/admin/") || ["/takedown", "/opt-out"].includes(path))
  ) {
    if (!isAdmin)
      return json(
        {
          error:
            "admin authentication required; contact dmca@agentsweb.org for removals",
        },
        403,
      );
    const data = await body(request);
    if (path === "/takedown") {
      if (typeof data.url !== "string" || publicUrl(data.url))
        return json({ error: "valid url required" }, 400);
      const url = normalizeUrl(data.url);
      await remove(env, url, "removed at owner request");
      return json({ status: "removed", url });
    }
    if (path === "/opt-out") {
      const domain = String(data.domain ?? "")
        .toLowerCase()
        .replace(/^www\./, "");
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain))
        return json({ error: "valid domain required" }, 400);
      await remove(env, `domain:${domain}`, "domain opted out");
      return json({ status: "opted out", domain });
    }
    if (path === "/admin/clear-dmca") {
      const url = normalizeUrl(data.url);
      await env.DB.prepare("DELETE FROM removals WHERE key=?").bind(url).run();
      // Owner-approved reinstatement must also clear pre-v2 URL identities.
      await Promise.all(
        [...new Set([url, legacyIdentity(url)])].map(async (identity) =>
          env.CACHE.delete(`dmca:${await hash(identity)}`),
        ),
      );
      return json({ status: "cleared", url });
    }
    if (
      path === "/admin/rebuild-index" ||
      path === "/admin/rebuild-search-index"
    ) {
      const urls = (data.urls ?? data.entries?.map((r: any) => r.url) ?? [])
        .filter((url: unknown) => typeof url === "string" && !publicUrl(url))
        .slice(0, 100);
      await Promise.all(urls.map((url: string) => queueRefresh(env, url)));
      return json({ status: "revalidation queued", count: urls.length }, 202);
    }
    if (path === "/admin/purge-ban" || path === "/admin/purge-ban-ip") {
      await env.CACHE.delete(`abuse:${data.ip ?? ip}`);
      return json({ status: "legacy ban cleared" });
    }
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const started = Date.now();
    let response: Response;
    try {
      response = await handle(request, env, ctx);
    } catch (error) {
      const invalid =
        error instanceof SyntaxError ||
        (error instanceof Error &&
          /body (required|too large)/.test(error.message));
      if (!invalid)
        console.error(
          "request failed",
          error instanceof Error ? error.message : "unknown",
        );
      response = json(
        {
          error: invalid
            ? "valid JSON request body required"
            : "request could not be completed",
        },
        invalid ? 400 : 500,
      );
    }
    ctx.waitUntil(
      metric(
        env,
        metricRoute(new URL(request.url).pathname),
        request.method,
        response.status,
        Date.now() - started,
      ).catch(() => {}),
    );
    return response;
  },
  async queue(
    batch: MessageBatch<ResearchQueueMessage>,
    env: Env,
  ): Promise<void> {
    for (const message of batch.messages) {
      if ("type" in message.body && message.body.type === "project_task") {
        if (!/^[a-f0-9-]{36}$/.test(message.body.task_id)) {
          message.ack();
          continue;
        }
        try {
          await processProjectTask(env, message.body.task_id);
          message.ack();
        } catch {
          message.retry({ delaySeconds: 30 });
        }
        continue;
      }
      if (
        !("url" in message.body) ||
        typeof message.body?.url !== "string" ||
        publicUrl(message.body.url)
      ) {
        message.ack();
        continue;
      }
      const url = normalizeUrl(message.body.url);
      const attemptedAt = Date.now();
      try {
        const removed = publicUrl(url) || (await removal(env, url));
        if (removed) {
          await watchFailure(env, url, removed, attemptedAt);
          await env.DB.prepare(
            "UPDATE jobs SET status='failed',updated_at=?,last_error=? WHERE url=?",
          )
            .bind(Date.now(), removed, url)
            .run();
          message.ack();
          continue;
        }
        const result = await fetchDocument(env, url, {
          maxAge: 0,
          recordAccess: false,
        });
        if (!result) throw new Error("origin unavailable");
        await env.DB.prepare(
          "UPDATE jobs SET status='complete',updated_at=?,last_error=NULL WHERE url=?",
        )
          .bind(Date.now(), url)
          .run();
        message.ack();
      } catch {
        const terminal = message.attempts >= 4;
        await refreshFailed(env, url, terminal, attemptedAt);
        if (terminal) message.ack();
        else message.retry({ delaySeconds: 120 });
      }
    }
  },
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    await recoverProjectTasks(env);
    await scheduleRefresh(env);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM limits WHERE expires_at<?").bind(Date.now()),
      env.DB.prepare(
        "DELETE FROM jobs WHERE status IN ('complete','failed') AND COALESCE(updated_at,queued_at)<?",
      ).bind(Date.now() - 7 * 86400_000),
      env.DB.prepare("DELETE FROM route_metrics WHERE hour<?").bind(
        Math.floor(Date.now() / 3600_000) - 24 * 30,
      ),
      env.DB.prepare("DELETE FROM collection_changes WHERE changed_at<?").bind(
        Date.now() - 30 * 86400_000,
      ),
      env.DB.prepare(
        "DELETE FROM chunks WHERE url IN (SELECT url FROM documents WHERE expires_at<?)",
      ).bind(Date.now()),
      env.DB.prepare(
        `DELETE FROM versions WHERE retrieved_at<? AND NOT EXISTS
        (SELECT 1 FROM documents d WHERE d.url=versions.url AND d.content_hash=versions.content_hash AND d.expires_at>?)`,
      ).bind(Date.now() - 30 * 86400_000, Date.now()),
      env.DB.prepare(
        "DELETE FROM chunks WHERE NOT EXISTS (SELECT 1 FROM versions v WHERE v.url=chunks.url AND v.content_hash=chunks.content_hash)",
      ),
      env.DB.prepare("DELETE FROM documents WHERE expires_at<?").bind(
        Date.now(),
      ),
    ]);
  },
};
