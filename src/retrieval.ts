import { githubDelay, isRepository, repositoryFetcher } from "./github.js";
import { safeFetch, publicUrl } from "./transport.js";
import { robotsAllows, robotsPathAllowed } from "./robots.js";
import { publicSitePage, siteRobots } from "./site.js";
import { convertHtmlToMarkdown } from "./html-to-md.js";
import { contentProblem, hash } from "./content.js";
import { contentReadinessProblem } from "./content-readiness.js";
import { responseFormat, RetrievalError } from "./response-format.js";
import { renderMarkdown } from "./browser-render.js";
import {
  ingest,
  readDocument,
  removal,
  touchDocument,
  revalidateDocument,
} from "./store.js";
import { normalizeUrl } from "./url-identity.js";
import type { Env, Document, RetrievalFailure } from "./types.js";
import { isDatabaseError } from "./d1.js";
import { metric } from "./metrics.js";

interface LiveResult {
  markdown: string;
  source: string;
  source_kind: "live" | "archive";
  archived_at?: string;
  notModified?: boolean;
  githubApp?: boolean;
  origin_etag?: string | null;
  origin_last_modified?: string | null;
  final_url?: string | null;
  content_type?: string | null;
  completeness?: "complete" | "partial";
  extraction_note?: string;
}
const health = new Map<string, { failures: number; retryAt: number }>();

async function provider(
  env: Env,
  name: string,
  run: () => Promise<LiveResult | null>,
): Promise<LiveResult> {
  // The origin must be visited to establish the current redirect/access policy
  // before any hosted fallback; a cooldown must never bypass those checks.
  if (
    !name.startsWith("origin:") &&
    (health.get(name)?.retryAt ?? 0) > Date.now()
  )
    throw new Error("provider cooling down");
  const started = Date.now();
  try {
    const result = await run();
    if (!result || contentProblem(result.markdown, result.content_type))
      throw new Error("no readable content");
    health.delete(name);
    await metric(
      env,
      name.startsWith("origin:") ? "origin" : name,
      "PROVIDER",
      200,
      Date.now() - started,
    ).catch(() => {});
    return result;
  } catch (error) {
    // An unavailable policy store is not a failed origin or a reason to try a mirror.
    if (isDatabaseError(error)) throw error;
    const expectedFailure = error instanceof RetrievalError;
    await metric(
      env,
      name.startsWith("origin:") ? "origin" : name,
      "PROVIDER",
      expectedFailure ? (error.failure.http_status ?? 422) : 502,
      Date.now() - started,
    ).catch(() => {});
    // A caller's required phrase, unsupported format or access policy is not
    // evidence that the provider is unhealthy for other callers.
    if (expectedFailure) throw error;
    const failures = (health.get(name)?.failures ?? 0) + 1;
    if (health.size > 1000) health.clear();
    health.set(name, {
      failures,
      retryAt:
        failures >= 3 && !name.startsWith("origin:") ? Date.now() + 30_000 : 0,
    });
    throw error;
  }
}

export async function retrieve(
  env: Env,
  raw: string,
  options: {
    signal?: AbortSignal;
    allowArchive?: boolean;
    previous?: Document | null;
    expectedText?: string;
    colo?: unknown;
    onFailure?: (failure: RetrievalFailure) => void;
  } = {},
): Promise<LiveResult | null> {
  const url = normalizeUrl(raw);
  // A same-zone fetch can miss the Worker that actually serves these pages.
  // Trust only configured origins, never a caller-supplied Host header.
  const siteOrigins = new Set(
    env.PUBLIC_SITE_ORIGINS?.split(",").map((s) => s.trim()),
  );
  const local = (target: URL) =>
    target.protocol === "https:" && siteOrigins.has(target.origin);
  let servedLocally = false;
  let lastFailure: RetrievalFailure | undefined;
  let renderableUrl: string | undefined;
  const failed = (failure: RetrievalFailure) => {
    lastFailure = failure;
  };
  const unavailable = () => {
    options.onFailure?.(
      lastFailure ?? {
        code: "unavailable",
        stage: "provider",
        message: "No readable public content was retrieved",
        retryable: true,
      },
    );
    return null;
  };
  const policyCheck = async (target: string) => {
    const blocked = publicUrl(target);
    if (blocked)
      throw new RetrievalError({
        code: "blocked_url",
        stage: "policy",
        message: blocked,
        retryable: false,
      });
    if (await removal(env, target))
      throw new RetrievalError({
        code: "removed",
        stage: "policy",
        message: "The source is excluded from retrieval",
        retryable: false,
      });
  };
  try {
    await policyCheck(url);
  } catch (error) {
    if (isDatabaseError(error)) throw error;
    if (error instanceof RetrievalError) failed(error.failure);
    return unavailable();
  }
  const cancel = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(25_000),
    cancel.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  try {
    const allowed = async (target: string) => {
      await policyCheck(target);
      const location = new URL(target);
      const permitsRetrieval = local(location)
        ? robotsPathAllowed(siteRobots, location.pathname + location.search)
        : await robotsAllows(target, env.CACHE, signal);
      if (!permitsRetrieval)
        throw new RetrievalError({
          code: "robots_denied",
          stage: "policy",
          message: "Source robots policy does not permit retrieval",
          retryable: false,
        });
    };
    const ready = (result: LiveResult): LiveResult => {
      const quality = contentProblem(result.markdown, result.content_type);
      if (quality === "challenge page" || quality === "access wall")
        throw new RetrievalError({
          code: "access_denied",
          stage: "origin",
          message: quality,
          retryable: false,
        });
      const problem = contentReadinessProblem(
        result.markdown,
        options.expectedText,
        result.content_type ?? undefined,
      );
      if (problem)
        throw new RetrievalError(
          {
            code: "content_not_ready",
            stage: "conversion",
            message: problem,
            retryable: true,
          },
          false,
        );
      return result;
    };
    try {
      await allowed(url);
    } catch (error) {
      if (isDatabaseError(error)) throw error;
      if (error instanceof RetrievalError) failed(error.failure);
      return unavailable();
    }
    // One request negotiates native Markdown, with HTML as the fallback.
    try {
      const direct = await provider(
        env,
        `origin:${new URL(url).host}`,
        async () => {
          const previous = options.previous;
          const conditional =
            previous &&
            previous.final_url &&
            ["origin", "native-markdown"].includes(previous.source) &&
            !contentReadinessProblem(
              previous.markdown,
              options.expectedText,
              previous.content_type ?? undefined,
            );
          const validators: Record<string, string> = {};
          if (conditional && previous.origin_etag)
            validators["If-None-Match"] = previous.origin_etag;
          if (conditional && previous.origin_last_modified)
            validators["If-Modified-Since"] = previous.origin_last_modified;
          const response = await safeFetch(
            url,
            {
              headers: {
                Accept:
                  "text/markdown, text/html;q=0.9, application/json;q=0.9, text/plain;q=0.8, text/csv;q=0.8, application/pdf;q=0.7",
                "User-Agent": "agentsweb/2.3 (+https://agentsweb.org/about)",
              },
              signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
            },
            {
              beforeRequest: allowed,
              fetcherForUrl: (target) =>
                repositoryFetcher(env, target, options.colo),
              localResponse: (target) => {
                const location = new URL(target);
                if (!local(location)) return;
                servedLocally = true;
                const page = publicSitePage(location);
                if (!page)
                  throw new RetrievalError({
                    code: "blocked_url",
                    stage: "policy",
                    message:
                      "Only public site pages can be read from this service",
                    retryable: false,
                  });
                return page;
              },
              headersForUrl: (target) =>
                conditional && target === previous.final_url ? validators : {},
            },
          );
          // Trust only the final GitHub hop through our repository binding.
          const githubApp =
            !!env.GITHUB_PUBLIC_CLIENT &&
            !!env.GITHUB_REPOSITORIES &&
            isRepository(new URL(response.url)) &&
            response.headers.get("x-agentsweb-github-auth") === "oauth-app";
          if (
            response.status === 304 &&
            previous &&
            response.url === previous.final_url &&
            Object.keys(validators).length
          ) {
            return ready({
              markdown: previous.markdown,
              source: previous.source,
              source_kind: "live",
              notModified: true,
              githubApp,
              final_url: response.url,
              content_type: previous.content_type,
              origin_etag: response.headers.get("etag") ?? previous.origin_etag,
              origin_last_modified:
                response.headers.get("last-modified") ??
                previous.origin_last_modified,
            });
          }
          const ct = response.headers.get("content-type") ?? "";
          if (response.status === 206 || response.headers.has("content-range"))
            throw new RetrievalError({
              code: "partial_response",
              stage: "origin",
              message: "The origin returned an incomplete HTTP representation",
              retryable: true,
              http_status: response.status,
              content_type: ct,
            });
          const delay =
            new URL(response.url).origin === "https://api.github.com"
              ? githubDelay(response.status, response.headers)
              : null;
          if (delay !== null) {
            const paused = response.headers.get("x-agentsweb-cooldown") === "1";
            throw new RetrievalError({
              code: "rate_limited",
              stage: paused ? "provider" : "origin",
              message: "GitHub has temporarily limited public API requests",
              retryable: true,
              ...(paused
                ? {}
                : { http_status: response.status, content_type: ct }),
              retry_after_seconds: delay,
            });
          }
          if ([401, 403, 451].includes(response.status))
            throw new RetrievalError({
              code: "access_denied",
              stage: "origin",
              message: "The source does not permit public access",
              retryable: false,
              http_status: response.status,
              content_type: ct,
            });
          if (!response.ok)
            throw new RetrievalError(
              {
                code: "http_error",
                stage: "origin",
                message: "The source returned an unsuccessful HTTP status",
                retryable: response.status >= 500 || response.status === 429,
                http_status: response.status,
                content_type: ct,
              },
              response.status < 500 &&
                response.status !== 429 &&
                !(options.allowArchive && [404, 410].includes(response.status)),
            );
          const formatted = await responseFormat(env, response, signal);
          if (
            /^(?:text\/(?:html|markdown)|application\/xhtml\+xml)(?:;|$)/i.test(
              ct,
            )
          )
            renderableUrl = response.url;
          return ready({
            ...formatted,
            githubApp,
            source_kind: "live",
            final_url: response.url,
            origin_etag: response.headers.get("etag"),
            origin_last_modified: response.headers.get("last-modified"),
          });
        },
      );
      return direct;
    } catch (error) {
      if (isDatabaseError(error)) throw error;
      if (error instanceof RetrievalError) {
        failed(error.failure);
        if (error.terminal) return unavailable();
      }
      // A missing phrase on a local page must never fall through to a
      // third-party renderer, mirror or archive.
      if (servedLocally || signal.aborted) return unavailable();
    }
    // Hosted retrieval runs only when the origin did not yield readable text.
    const hosted = [
      provider(env, "jina", async () => {
        const response = await safeFetch(`https://r.jina.ai/${url}`, {
          headers: { Accept: "text/markdown" },
          signal,
        });
        return response.ok &&
          response.status !== 206 &&
          !response.headers.has("content-range")
          ? ready({
              markdown: await response.text(),
              source: "jina",
              source_kind: "live",
            })
          : null;
      }),
    ];
    if (
      renderableUrl &&
      (env.BROWSER || (env.CF_API_TOKEN && env.CF_ACCOUNT_ID))
    )
      hosted.push(
        provider(env, "browser-run", async () => {
          await allowed(renderableUrl!);
          let rendered;
          try {
            rendered = await renderMarkdown(
              env,
              renderableUrl!,
              signal,
              allowed,
            );
          } catch (error) {
            if (error instanceof RetrievalError) failed(error.failure);
            throw error;
          }
          return rendered !== null
            ? ready({
                markdown: rendered.markdown,
                source: "browser-run",
                source_kind: "live",
                content_type: "text/markdown",
                final_url: rendered.finalUrl,
              })
            : null;
        }),
      );
    try {
      return await Promise.any(hosted);
    } catch (error) {
      if (isDatabaseError(error)) throw error;
      if (signal.aborted || !options.allowArchive) return unavailable();
    }
    // Historical sources are opt-in and are never allowed to outrun live ones.
    try {
      return await provider(env, "wayback", async () => {
        const response = await safeFetch(
          `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`,
          { signal },
        );
        if (!response.ok) return null;
        const data = await response.json<{
          archived_snapshots?: {
            closest?: { available: boolean; url: string; timestamp: string };
          };
        }>();
        const snap = data.archived_snapshots?.closest;
        if (!snap?.available || !/^\d{14}$/.test(snap.timestamp)) return null;
        const replay = new URL(snap.url);
        if (replay.hostname !== "web.archive.org") return null;
        replay.protocol = "https:";
        replay.pathname = replay.pathname.replace(
          /\/web\/(\d+)\//,
          "/web/$1id_/",
        );
        const page = await safeFetch(replay.href, { signal });
        if (
          !page.ok ||
          page.status === 206 ||
          page.headers.has("content-range")
        )
          return null;
        const ts = snap.timestamp;
        return ready({
          markdown: convertHtmlToMarkdown(await page.text(), url),
          source: "wayback",
          source_kind: "archive",
          archived_at: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}Z`,
        });
      });
    } catch {
      return unavailable();
    }
  } finally {
    cancel.abort();
  }
}

export async function fetchDocument(
  env: Env,
  url: string,
  options: {
    maxAge?: number;
    signal?: AbortSignal;
    allowArchive?: boolean;
    recordAccess?: boolean;
    expectedText?: string;
    colo?: unknown;
    onFailure?: (failure: RetrievalFailure) => void;
  } = {},
): Promise<{ doc: Document; cached: boolean; githubApp?: boolean } | null> {
  const cached = await readDocument(env, url),
    maxAge = options.maxAge ?? 3600;
  if (options.recordAccess !== false) await touchDocument(env, url);
  if (
    cached &&
    !contentReadinessProblem(
      cached.markdown,
      options.expectedText,
      cached.content_type ?? undefined,
    ) &&
    maxAge > 0 &&
    (Date.now() - (cached.checked_at ?? cached.retrieved_at)) / 1000 <=
      maxAge &&
    (cached.source_kind !== "archive" || options.allowArchive)
  ) {
    if (options.recordAccess !== false) await metric(env, "hit", "CACHE", 200);
    return { doc: cached, cached: true };
  }
  if (options.recordAccess !== false) await metric(env, "miss", "CACHE", 200);
  const started = Date.now();
  const result = await retrieve(env, url, { ...options, previous: cached });
  if (!result) return null;
  // Never persist an authentication signal on the cached document.
  const auth = result.githubApp ? { githubApp: true } : {};
  if (result.notModified && cached) {
    const doc = await revalidateDocument(env, cached, started, {
      etag: result.origin_etag,
      lastModified: result.origin_last_modified,
    });
    return doc ? { doc, cached: false, ...auth } : null;
  }
  // Historical fallback is specific to this opt-in request. It must not
  // replace live content or appear on subsequent default cache-only reads.
  if (result.source_kind === "archive" || result.completeness === "partial") {
    return {
      cached: false,
      doc: {
        ...result,
        url: normalizeUrl(url),
        completeness: result.completeness ?? "complete",
        retrieved_at: started,
        verified_at: null,
        content_hash: await hash(result.markdown),
        expires_at: started,
        title:
          result.markdown.match(/^#\s+(.+)/m)?.[1]?.slice(0, 250) ||
          new URL(url).hostname,
      },
    };
  }
  const doc = await ingest(env, {
    url,
    markdown: result.markdown,
    source: result.source,
    source_kind: result.source_kind,
    completeness: "complete",
    retrieved_at: started,
    verified_at:
      result.source === "origin" || result.source === "native-markdown"
        ? started
        : null,
    archived_at: result.archived_at,
    origin_etag: result.origin_etag ?? null,
    origin_last_modified: result.origin_last_modified ?? null,
    final_url: result.final_url ?? null,
    content_type: result.content_type ?? null,
  });
  if (options.recordAccess !== false) await touchDocument(env, url);
  return { doc, cached: false, ...auth };
}

export function providerStatus() {
  const observations: Record<
    string,
    { failures: number; cooling_down: boolean }
  > = {};
  for (const [key, value] of health) {
    const name = key.startsWith("origin:") ? "origin" : key;
    const previous = observations[name];
    observations[name] = {
      failures: (previous?.failures ?? 0) + value.failures,
      cooling_down: !!previous?.cooling_down || value.retryAt > Date.now(),
    };
  }
  return observations;
}
