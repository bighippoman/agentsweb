import { DurableObject } from "cloudflare:workers";
import type { Env } from "./types.js";
import { boundedBody } from "./transport.js";

// Only public GitHub repository metadata can reach this binding. GitHub also
// redirects renamed repositories to their numeric resource URL.
export function isRepository(url: URL): boolean {
  return (
    url.origin === "https://api.github.com" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    /^\/(?:repos\/[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}|repositories\/\d+)\/?$/i.test(
      url.pathname,
    )
  );
}

// A normal 403 is a denial. Respect GitHub's later deadline when it supplies
// both a quota reset and a Retry-After. Never infer throttling from body text.
export function githubDelay(status: number, headers: Headers): number | null {
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const hint = headers.get("retry-after") ?? "";
  const retry = /^\d+$/.test(hint) ? Number(hint) : null;
  if (status !== 429 && !(status === 403 && (exhausted || retry !== null)))
    return null;
  const reset = exhausted ? Number(headers.get("x-ratelimit-reset")) : 0;
  const seconds = Math.max(
    retry !== null && Number.isSafeInteger(retry) ? retry : 0,
    Number.isSafeInteger(reset) ? Math.ceil(reset - Date.now() / 1000) : 0,
  );
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60;
}

type Snapshot = { body: ArrayBuffer | null; status: number; headers: Headers };

// GitHub limits anonymous reads by originating IP and app reads by client.
// Only Cloudflare's request.cf metadata selects the local coordinator. Never
// change locations to retry a failure. Background jobs have no inbound colo.
export function repositoryFetcher(env: Env, target: string, colo: unknown) {
  if (!env.GITHUB_REPOSITORIES || !isRepository(new URL(target))) return;
  const local =
    !env.GITHUB_PUBLIC_CLIENT &&
    typeof colo === "string" &&
    /^[A-Z]{3}$/.test(colo);
  return env.GITHUB_REPOSITORIES.getByName(
    local ? `anonymous-repositories:${colo}` : "public-repositories",
  );
}

// Only the quota deadline persists. A new refresh after a completed request
// must always contact GitHub, even if the caller already has a cached body.
export class GitHubRepositories extends DurableObject<Env> {
  // Anonymous and application requests have independent rate limits.
  private get deadlineKey() {
    return this.env.GITHUB_PUBLIC_CLIENT ? "app-retry-at" : "retry-at";
  }

  private pending = new Map<string, Promise<Snapshot>>();

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || !isRepository(url))
      return new Response(null, { status: 403 });
    const headers = new Headers({
      Accept: "application/vnd.github+json",
      "User-Agent": "agentsweb (+https://agentsweb.org/about)",
      "Accept-Encoding": "identity",
    });
    for (const key of ["if-none-match", "if-modified-since"]) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
    const key = JSON.stringify([url.href, ...headers]);
    let pending = this.pending.get(key);
    if (!pending) {
      const until = this.ctx.storage.kv.get<number>(this.deadlineKey) ?? 0;
      if (until > Date.now())
        return new Response(null, {
          status: 429,
          headers: {
            "Retry-After": String(Math.ceil((until - Date.now()) / 1000)),
            "X-Agentsweb-Cooldown": "1",
          },
        });
      pending = this.read(url.href, headers).finally(() =>
        this.pending.delete(key),
      );
      this.pending.set(key, pending);
    }
    // Streams are tied to the original request context. Share only bounded
    // bytes while in flight, then give each caller its own response stream.
    const snapshot = await pending;
    return new Response(snapshot.body, {
      status: snapshot.status,
      headers: snapshot.headers,
    });
  }

  private async read(url: string, headers: Headers): Promise<Snapshot> {
    // Authenticate only the outbound, allowlisted hop. Never use caller or
    // personal tokens. A redirect goes back to the normal URL/policy checks.
    const client = this.env.GITHUB_PUBLIC_CLIENT;
    if (client) {
      if (!/^[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+$/.test(client))
        return { status: 401, headers: new Headers(), body: null };
      headers.set("Authorization", "Basic " + btoa(client));
    }
    const signal = AbortSignal.timeout(5500);
    const response = await fetch(url, { headers, redirect: "manual", signal });
    const delay = githubDelay(response.status, response.headers);
    // Also pause when a successful response used the last available request.
    const reset =
      response.headers.get("x-ratelimit-remaining") === "0"
        ? Number(response.headers.get("x-ratelimit-reset")) * 1000
        : 0;
    const deadline = Math.max(
      delay ? Date.now() + delay * 1000 : 0,
      Number.isSafeInteger(reset) ? reset : 0,
    );
    if (
      deadline > Date.now() &&
      deadline > (this.ctx.storage.kv.get<number>(this.deadlineKey) ?? 0)
    )
      this.ctx.storage.kv.put(this.deadlineKey, deadline);

    const body =
      response.ok && response.body
        ? await new Response(boundedBody(response.body, signal)).arrayBuffer()
        : null;
    if (body === null) await response.body?.cancel();
    // OAuth app client authentication supports public data only. Fail closed
    // if an unexpected non-public representation ever reaches the binding.
    if (client && response.ok) {
      if (response.status !== 200 || !body)
        return { status: 403, headers: new Headers(), body: null };
      try {
        const data = JSON.parse(new TextDecoder().decode(body));
        if (data?.private !== false || data.visibility !== "public")
          return { status: 403, headers: new Headers(), body: null };
      } catch {
        return { status: 403, headers: new Headers(), body: null };
      }
    }
    const result = new Headers(response.headers);
    // Report only the authentication method, never credentials or quota usage.
    // A configured secret alone is insufficient proof of an authenticated read.
    result.delete("x-agentsweb-github-auth");
    if (
      client &&
      (response.status === 200 || response.status === 304) &&
      result.get("x-ratelimit-resource") === "core" &&
      Number(result.get("x-ratelimit-limit")) >= 5000
    )
      result.set("x-agentsweb-github-auth", "oauth-app");
    result.delete("set-cookie");
    result.delete("x-agentsweb-cooldown");
    if (body === null) result.delete("content-length");
    return { body, status: response.status, headers: result };
  }
}
