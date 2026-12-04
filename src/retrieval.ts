import { safeFetch, publicUrl } from "./transport.js";
import { robotsAllows } from "./robots.js";
import { convertHtmlToMarkdown } from "./html-to-md.js";
import { contentProblem, cleanMarkdown, hash } from "./content.js";
import {
  ingest,
  readDocument,
  removal,
  touchDocument,
  revalidateDocument,
} from "./store.js";
import { normalizeUrl } from "./url-identity.js";
import type { Env, Document } from "./types.js";
import { metric } from "./metrics.js";

interface LiveResult {
  markdown: string;
  source: string;
  source_kind: "live" | "archive";
  archived_at?: string;
  notModified?: boolean;
  origin_etag?: string | null;
  origin_last_modified?: string | null;
}
const health = new Map<string, { failures: number; retryAt: number }>();

async function provider(
  env: Env,
  name: string,
  run: () => Promise<LiveResult | null>,
): Promise<LiveResult> {
  if ((health.get(name)?.retryAt ?? 0) > Date.now())
    throw new Error("provider cooling down");
  const started = Date.now();
  try {
    const result = await run();
    if (!result || contentProblem(result.markdown))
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
    await metric(
      env,
      name.startsWith("origin:") ? "origin" : name,
      "PROVIDER",
      502,
      Date.now() - started,
    ).catch(() => {});
    const failures = (health.get(name)?.failures ?? 0) + 1;
    if (health.size > 1000) health.clear();
    health.set(name, {
      failures,
      retryAt: failures >= 3 ? Date.now() + 30_000 : 0,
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
  } = {},
): Promise<LiveResult | null> {
  const url = normalizeUrl(raw);
  if (publicUrl(url) || (await removal(env, url))) return null;
  const cancel = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(25_000),
    cancel.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  try {
    if (!(await robotsAllows(url, env.CACHE, signal))) return null;
    // One request negotiates native Markdown, with HTML as the fallback.
    try {
      const direct = await provider(
        env,
        `origin:${new URL(url).host}`,
        async () => {
          const previous = options.previous;
          const conditional =
            previous && ["origin", "native-markdown"].includes(previous.source);
          const validators: Record<string, string> = {};
          if (conditional && previous.origin_etag)
            validators["If-None-Match"] = previous.origin_etag;
          if (conditional && previous.origin_last_modified)
            validators["If-Modified-Since"] = previous.origin_last_modified;
          const response = await safeFetch(url, {
            headers: {
              Accept: "text/markdown, text/html;q=0.9",
              "User-Agent": "agentsweb/2.2 (+https://agentsweb.org/about)",
              ...validators,
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
          });
          if (
            response.status === 304 &&
            previous &&
            Object.keys(validators).length
          ) {
            return {
              markdown: previous.markdown,
              source: previous.source,
              source_kind: "live",
              notModified: true,
              origin_etag: response.headers.get("etag") ?? previous.origin_etag,
              origin_last_modified:
                response.headers.get("last-modified") ??
                previous.origin_last_modified,
            };
          }
          if (!response.ok) return null;
          const ct = response.headers.get("content-type") ?? "";
          if (!/text\/(html|markdown|plain)|application\/xhtml\+xml/i.test(ct))
            return null;
          const text = await response.text();
          const markdown = /html/i.test(ct)
            ? convertHtmlToMarkdown(text, response.url)
            : cleanMarkdown(text, response.url);
          return {
            markdown,
            source: /markdown/i.test(ct) ? "native-markdown" : "origin",
            source_kind: "live",
            origin_etag: response.headers.get("etag"),
            origin_last_modified: response.headers.get("last-modified"),
          };
        },
      );
      return direct;
    } catch {
      if (signal.aborted) return null;
    }
    // Hosted retrieval runs only when the origin did not yield readable text.
    const hosted = [
      provider(env, "jina", async () => {
        const response = await safeFetch(`https://r.jina.ai/${url}`, {
          headers: { Accept: "text/markdown" },
          signal,
        });
        return response.ok
          ? {
              markdown: await response.text(),
              source: "jina",
              source_kind: "live",
            }
          : null;
      }),
    ];
    if (env.CF_API_TOKEN && env.CF_ACCOUNT_ID)
      hosted.push(
        provider(env, "browser-run", async () => {
          const response = await safeFetch(
            `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/browser-rendering/markdown`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${env.CF_API_TOKEN}`,
              },
              body: JSON.stringify({ url }),
              signal,
            },
          );
          if (!response.ok) return null;
          const data = await response.json<{
            success: boolean;
            result: string;
          }>();
          return data.success && typeof data.result === "string"
            ? {
                markdown: data.result,
                source: "browser-run",
                source_kind: "live",
              }
            : null;
        }),
      );
    try {
      return await Promise.any(hosted);
    } catch {
      if (signal.aborted || !options.allowArchive) return null;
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
        if (!page.ok) return null;
        const ts = snap.timestamp;
        return {
          markdown: convertHtmlToMarkdown(await page.text(), url),
          source: "wayback",
          source_kind: "archive",
          archived_at: `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(8, 10)}:${ts.slice(10, 12)}:${ts.slice(12, 14)}Z`,
        };
      });
    } catch {
      return null;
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
  } = {},
): Promise<{ doc: Document; cached: boolean } | null> {
  const cached = await readDocument(env, url),
    maxAge = options.maxAge ?? 3600;
  if (options.recordAccess !== false) await touchDocument(env, url);
  if (
    cached &&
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
  if (result.notModified && cached) {
    const doc = await revalidateDocument(env, cached, started, {
      etag: result.origin_etag,
      lastModified: result.origin_last_modified,
    });
    return doc ? { doc, cached: false } : null;
  }
  // Historical fallback is specific to this opt-in request. It must not
  // replace live content or appear on subsequent default cache-only reads.
  if (result.source_kind === "archive") {
    return {
      cached: false,
      doc: {
        ...result,
        url: normalizeUrl(url),
        completeness: "complete",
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
  });
  if (options.recordAccess !== false) await touchDocument(env, url);
  return { doc, cached: false };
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
