import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { GitHubRepositories, isRepository, githubDelay } from "../src/github";

const repo = "https://api.github.com/repos/example/project";
const numeric = "https://api.github.com/repositories/123";
const modified = "Fri, 01 Jan 2027 12:00:00 GMT";

function coordinator() {
  const namespace =
    env.GITHUB_REPOSITORIES as DurableObjectNamespace<GitHubRepositories>;
  return namespace.get(namespace.newUniqueId());
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shares only identical in-flight reads and gives each caller a readable body", async () => {
  const origin = vi.fn(async () =>
    Response.json({ full_name: "example/project" }),
  );
  vi.stubGlobal("fetch", origin);
  await runInDurableObject(coordinator(), async (worker) => {
    const read = (headers = {}) => worker.fetch(new Request(repo, { headers }));
    const [a, b, c, d] = await Promise.all([
      read(),
      read(),
      read({ "If-None-Match": '"etag"' }),
      read({ "If-Modified-Since": modified }),
    ]);
    expect(origin).toHaveBeenCalledTimes(3);
    for (const response of [a, b, c, d])
      expect(await response.json()).toEqual({ full_name: "example/project" });
    await read();
    expect(origin).toHaveBeenCalledTimes(4);
  });
});

it.each([
  [200, 30], // Last successful request consumed the available quota.
  [403, 30], // The reset is later than Retry-After.
  [429, 45], // Retry-After is later than the reset.
])(
  "persists the later quota deadline across repositories and restarts after HTTP %i",
  async (status, wait) => {
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const origin = vi.fn(
      async () =>
        new Response("{}", {
          status,
          headers: {
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset": String(start / 1000 + 30),
            ...(status === 200
              ? {}
              : { "Retry-After": status === 403 ? "10" : "45" }),
          },
        }),
    );
    vi.stubGlobal("fetch", origin);
    await runInDurableObject(coordinator(), async (initial, ctx) => {
      const first = await initial.fetch(new Request(repo));
      expect(first.status).toBe(status);
      if (status === 200) expect(await first.text()).toBe("{}");
      clock.mockReturnValue(start + 1000);
      // A new instance retains only the durable state.
      const worker = new GitHubRepositories(ctx, env);
      const limited = await worker.fetch(new Request(numeric));
      expect(limited.status).toBe(429);
      expect(limited.headers.get("X-Agentsweb-Cooldown")).toBe("1");
      expect(limited.headers.get("Retry-After")).toBe(String(wait - 1));
      expect(origin).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(start + wait * 1000);
      await worker.fetch(new Request(numeric));
      expect(origin).toHaveBeenCalledTimes(2);
    });
  },
);

it("returns redirects to the policy checker and forwards only public request headers", async () => {
  const origin = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response(null, {
        status: 301,
        headers: { Location: numeric, "Set-Cookie": "private=1" },
      }),
  );
  vi.stubGlobal("fetch", origin);
  const result = await coordinator().fetch(
    new Request(repo, {
      redirect: "manual",
      headers: {
        Authorization: "Bearer test",
        Cookie: "session=test",
        "X-Api-Key": "test",
        "If-None-Match": '"etag"',
        "If-Modified-Since": modified,
      },
    }),
  );
  expect(origin).toHaveBeenCalledTimes(1);
  const [url, init] = origin.mock.calls[0];
  expect(url).toBe(repo);
  expect(init.redirect).toBe("manual");
  const headers = new Headers(init.headers);
  expect(headers.get("accept")).toBe("application/vnd.github+json");
  expect(headers.get("if-none-match")).toBe('"etag"');
  expect(headers.get("if-modified-since")).toBe(modified);
  for (const name of ["authorization", "cookie", "x-api-key"])
    expect(headers.has(name)).toBe(false);
  expect(result.status).toBe(301);
  expect(result.headers.get("location")).toBe(numeric);
  expect(result.headers.has("set-cookie")).toBe(false);
});

it("rejects anything outside HTTPS public repository metadata before fetching", async () => {
  const origin = vi.fn();
  vi.stubGlobal("fetch", origin);
  const worker = coordinator();
  for (const url of [
    repo.replace("https:", "http:"),
    repo.replace(".com/", ".com.example.org/"),
    repo.replace(".com/", ".com:8080/"),
    repo + "/issues",
    repo + "?token=test",
    numeric + "/contents",
    numeric + "abc",
  ]) {
    expect((await worker.fetch(new Request(url))).status).toBe(403);
  }
  expect(isRepository(new URL(repo.replace("//", "//user:pass@")))).toBe(false);
  expect(isRepository(new URL(repo + "#fragment"))).toBe(false);
  expect(
    (await worker.fetch(new Request(repo, { method: "POST" }))).status,
  ).toBe(403);
  expect(origin).not.toHaveBeenCalled();
});

it("uses only the OAuth app client on a permitted hop, independent of anonymous backoff", async () => {
  const client = "example-id:example-secret";
  const origin = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      private: false,
      visibility: "public",
      full_name: "example/project",
    }),
  );
  vi.stubGlobal("fetch", origin);
  await runInDurableObject(coordinator(), async (_, ctx) => {
    ctx.storage.kv.put("retry-at", Date.now() + 60_000);
    const service = new GitHubRepositories(ctx, {
      ...env,
      GITHUB_PUBLIC_CLIENT: client,
    });
    const result = await service.fetch(
      new Request(repo, {
        headers: { Authorization: "Bearer caller", Cookie: "session=caller" },
      }),
    );
    expect(result.status).toBe(200);
    expect(result.headers.has("authorization")).toBe(false);
    expect(await result.text()).not.toContain(client);
    const [url, init] = origin.mock.calls[0];
    expect(url).toBe(repo);
    expect(init.redirect).toBe("manual");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Basic " + btoa(client));
    expect(headers.has("cookie")).toBe(false);
    await service.fetch(
      new Request("https://api.github.com.example.org/repos/example/project"),
    );
    expect(origin).toHaveBeenCalledTimes(1);
  });
});

it("never sends a lone token or publishes private or unexpected app responses", async () => {
  const origin = vi.fn(async () =>
    Response.json({ private: true, visibility: "private", name: "hidden" }),
  );
  vi.stubGlobal("fetch", origin);
  await runInDurableObject(coordinator(), async (_, ctx) => {
    const read = (client: string) =>
      new GitHubRepositories(ctx, {
        ...env,
        GITHUB_PUBLIC_CLIENT: client,
      }).fetch(new Request(repo));
    expect((await read("token-only")).status).toBe(401);
    expect(origin).not.toHaveBeenCalled();
    const result = await read("app:secret");
    expect(result.status).toBe(403);
    expect(await result.text()).toBe("");
    origin.mockResolvedValueOnce(
      Response.json({ private: true, visibility: "private" }, { status: 202 }),
    );
    expect((await read("app:secret")).status).toBe(403);
    origin.mockResolvedValueOnce(new Response("<html>Login</html>"));
    expect((await read("app:secret")).status).toBe(403);
  });
});

it("keeps a valid retry delay when the reset time is malformed", () => {
  expect(
    githubDelay(
      403,
      new Headers({
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": "unavailable",
        "Retry-After": "305",
      }),
    ),
  ).toBe(305);
});

it.each([
  ["app:secret", 200, "5000", "core", true],
  ["app:secret", 304, "5000", "core", true],
  ["app:secret", 200, "60", "core", false],
  ["app:secret", 200, "5000", "search", false],
  [undefined, 200, "5000", "core", false],
  ["app:secret", 403, "5000", "core", false],
] as const)(
  "checks the app quota for %s HTTP %s with %s %s requests",
  async (client, status, limit, resource, verified) => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          status === 304
            ? null
            : JSON.stringify({ private: false, visibility: "public" }),
          {
            status,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Limit": limit,
              "X-RateLimit-Resource": resource,
              "X-Agentsweb-GitHub-Auth": "injected",
            },
          },
        ),
    );
    await runInDurableObject(coordinator(), async (_, ctx) => {
      const service = new GitHubRepositories(ctx, {
        ...env,
        GITHUB_PUBLIC_CLIENT: client,
      });
      const response = await service.fetch(new Request(repo));
      expect(response.headers.get("X-Agentsweb-GitHub-Auth")).toBe(
        verified ? "oauth-app" : null,
      );
    });
  },
);
