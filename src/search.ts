import { parseHTML } from "linkedom";
import { safeFetch, publicUrl } from "./transport.js";
import { search, removal } from "./store.js";
import type { Env } from "./types.js";
import { metric } from "./metrics.js";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}
export async function webSearch(
  env: Env,
  query: string,
  count: number,
  signal?: AbortSignal,
): Promise<{ results: SearchResult[]; source: string }> {
  const controller = new AbortController();
  const combined = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(8000),
    ...(signal ? [signal] : []),
  ]);
  try {
    // An explicitly configured provider is preferred; no paid dependency or
    // credential is needed to continue using the public fallbacks.
    if (env.BRAVE_API_KEY) {
      const started = Date.now();
      try {
        const response = await safeFetch(
          "https://api.search.brave.com/res/v1/web/search?q=" +
            encodeURIComponent(query) +
            "&count=" +
            count,
          {
            headers: {
              Accept: "application/json",
              "X-Subscription-Token": env.BRAVE_API_KEY,
            },
            signal: AbortSignal.any([combined, AbortSignal.timeout(4000)]),
          },
        );
        if (!response.ok) throw new Error("configured search unavailable");
        const data = await response.json<{
          web?: {
            results?: Array<{
              url: string;
              title: string;
              description?: string;
            }>;
          };
        }>();
        const found = [];
        for (const row of data.web?.results ?? [])
          if (!publicUrl(row.url) && !(await removal(env, row.url)))
            found.push({
              url: row.url,
              title: row.title,
              snippet: row.description ?? "",
            });
        if (found.length) {
          await metric(
            env,
            "search:brave",
            "PROVIDER",
            200,
            Date.now() - started,
          );
          return { results: found.slice(0, count), source: "brave" };
        }
      } catch {}
      await metric(env, "search:brave", "PROVIDER", 502, Date.now() - started);
    }
    const configured =
      env.SEARXNG_URL && !publicUrl(env.SEARXNG_URL)
        ? env.SEARXNG_URL.replace(/\/$/, "")
        : null;
    const bases = configured
      ? [configured]
      : [
          "https://search.sapti.me",
          "https://searx.be",
          "https://search.ononoki.org",
        ];
    const sources = bases.map(async (base) => {
      const started = Date.now();
      try {
        const response = await safeFetch(
          `${base}/search?q=${encodeURIComponent(query)}&format=json&categories=general`,
          { signal: combined },
        );
        if (!response.ok) throw new Error("search unavailable");
        const data = await response.json<{
          results?: Array<{ url: string; title: string; content: string }>;
        }>();
        const results = (data.results ?? [])
          .filter((r) => !publicUrl(r.url))
          .slice(0, count)
          .map((r) => ({
            url: r.url,
            title: r.title,
            snippet: r.content ?? "",
          }));
        if (!results.length) throw new Error("empty results");
        await metric(
          env,
          "search:searx",
          "PROVIDER",
          200,
          Date.now() - started,
        );
        return { results, source: new URL(base).hostname };
      } catch (error) {
        await metric(
          env,
          "search:searx",
          "PROVIDER",
          502,
          Date.now() - started,
        );
        throw error;
      }
    });
    sources.push(
      (async () => {
        const started = Date.now();
        try {
          const response = await safeFetch(
            `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
            { headers: { "User-Agent": "Mozilla/5.0" }, signal: combined },
          );
          if (!response.ok) throw new Error("search unavailable");
          const { document } = parseHTML(await response.text());
          const results: SearchResult[] = [];
          for (const item of document.querySelectorAll(".result")) {
            const a = item.querySelector("a.result__a");
            if (!a) continue;
            try {
              const link = new URL(
                a.getAttribute("href")!,
                "https://duckduckgo.com",
              );
              const url = link.searchParams.get("uddg") ?? link.href;
              if (publicUrl(url)) continue;
              results.push({
                url,
                title: a.textContent ?? url,
                snippet:
                  item.querySelector(".result__snippet")?.textContent ?? "",
              });
              if (results.length >= count) break;
            } catch {}
          }
          if (!results.length) throw new Error("empty results");
          await metric(
            env,
            "search:duckduckgo",
            "PROVIDER",
            200,
            Date.now() - started,
          );
          return { results, source: "duckduckgo" };
        } catch (error) {
          await metric(
            env,
            "search:duckduckgo",
            "PROVIDER",
            502,
            Date.now() - started,
          );
          throw error;
        }
      })(),
    );
    try {
      const found = await Promise.any(sources);
      const visible = await Promise.all(
        found.results.map(async (r) =>
          (await removal(env, r.url)) ? null : r,
        ),
      );
      return {
        ...found,
        results: visible.filter((r): r is SearchResult => r !== null),
      };
    } catch {
      const found = await search(env, query, count * 2),
        seen = new Set<string>();
      return {
        source: "cached-index",
        results: found
          .filter((r) => {
            if (seen.has(r.url)) return false;
            seen.add(r.url);
            return true;
          })
          .slice(0, count)
          .map((r) => ({
            url: r.url,
            title: r.title,
            snippet: r.text.slice(0, 500),
          })),
      };
    }
  } finally {
    controller.abort();
  }
}
