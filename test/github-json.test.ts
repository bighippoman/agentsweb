import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "../src/index";
import { afterEach, expect, it, vi } from "vitest";
import { fetchDocument } from "../src/retrieval";
import { readDocument } from "../src/store";
import type { Env } from "../src/types";

const bindings = {
  ...env,
  BROWSER: undefined,
  GITHUB_REPOSITORIES: undefined,
} as Env;
const repo = "https://api.github.com/repos/example/project";
const body = '{"full_name":"example/project","private":false,"stars":42}\n';
const etag = 'W/"repo-1"';
const refresh = {
  maxAge: 0,
  expectedText: "example/project",
  recordAccess: false,
};
const json = () =>
  new Response(body, { headers: { "Content-Type": "application/json", etag } });

afterEach(() => vi.unstubAllGlobals());

function mockOrigin(target: string, ...responses: Response[]) {
  const requests: { url: string; headers: Headers }[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url === new URL("/robots.txt", target).href)
      return new Response("User-agent: *\nAllow: /\n");
    requests.push({ url, headers: new Headers(init?.headers) });
    return responses.shift() ?? new Response(null, { status: 500 });
  });
  return requests;
}

it("preserves fresh repository JSON and revalidates its ETag on refresh", async () => {
  const requests = mockOrigin(
    repo,
    json(),
    new Response(null, { status: 304 }),
  );
  const first = await fetchDocument(bindings, repo, refresh);
  expect(first).toMatchObject({
    cached: false,
    doc: {
      markdown: body,
      source: "origin",
      source_kind: "live",
      completeness: "complete",
      final_url: repo,
      verified_at: expect.any(Number),
    },
  });
  const second = await fetchDocument(bindings, repo, refresh);
  expect(requests.map((r) => r.url)).toEqual([repo, repo]);
  expect(requests[1].headers.get("if-none-match")).toBe(etag);
  expect(second).toMatchObject({
    cached: false,
    doc: {
      validated_not_modified: 1,
      markdown: body,
      content_hash: first!.doc.content_hash,
      retrieved_at: first!.doc.retrieved_at,
      verified_at: first!.doc.verified_at,
    },
  });
});

it.each<{ status: number; headers: Record<string, string> }>([
  { status: 403, headers: { "X-RateLimit-Remaining": "0" } },
  { status: 403, headers: { "Retry-After": "45" } },
  { status: 429, headers: {} },
])(
  "reports GitHub $status throttling without a mirror or cache change",
  async ({ status, headers }) => {
    const requests = mockOrigin(
      repo,
      json(),
      new Response(null, { status, headers }),
    );
    await fetchDocument(bindings, repo, refresh);
    const before = await readDocument(bindings, repo);
    expect(before?.markdown).toBe(body);
    const onFailure = vi.fn();
    const result = await fetchDocument(bindings, repo, {
      ...refresh,
      onFailure,
      allowArchive: true,
    });
    expect(result).toBeNull();
    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "rate_limited",
        stage: "origin",
        http_status: status,
        retryable: true,
        ...(headers["Retry-After"] ? { retry_after_seconds: 45 } : {}),
      }),
    );
    expect(requests.map((r) => r.url)).toEqual([repo, repo]);
    expect(await readDocument(bindings, repo)).toEqual(before);
  },
);

it.each<{ url: string; headers: Record<string, string> }>([
  { url: repo, headers: {} },
  {
    url: "https://api.github.com.example.org/repos/example/project",
    headers: { "X-RateLimit-Remaining": "0" },
  },
])("keeps an access denial terminal for $url", async ({ url, headers }) => {
  const requests = mockOrigin(
    url,
    new Response(null, { status: 403, headers }),
  );
  const onFailure = vi.fn();
  expect(
    await fetchDocument(bindings, url, {
      ...refresh,
      onFailure,
      allowArchive: true,
    }),
  ).toBeNull();
  expect(onFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      code: "access_denied",
      stage: "origin",
      http_status: 403,
      retryable: false,
    }),
  );
  expect(requests.map((r) => r.url)).toEqual([url]);
});

it("returns repository redirects to the per-hop checks without forwarding app credentials", async () => {
  const destination = "https://public.example.org/data.json";
  const requests = mockOrigin(destination, json());
  const stub = vi.fn(
    async (_target: string, _init: RequestInit) =>
      new Response(null, { status: 302, headers: { location: destination } }),
  );
  const getByName = vi.fn(() => ({ fetch: stub }));
  const result = await fetchDocument(
    {
      ...bindings,
      GITHUB_REPOSITORIES: { getByName } as any,
      GITHUB_PUBLIC_CLIENT: "test:secret",
    },
    repo,
    refresh,
  );
  expect(result?.doc.final_url).toBe(destination);
  expect(stub).toHaveBeenCalledTimes(1);
  expect(stub.mock.calls[0][1].redirect).toBe("manual");
  expect(requests.map((r) => r.url)).toEqual([destination]);
  expect(requests[0].headers.has("authorization")).toBe(false);
});

it("blocks a private redirect from the GitHub binding before another request", async () => {
  const requests = mockOrigin(repo);
  const stub = vi.fn(
    async () =>
      new Response(null, {
        status: 301,
        headers: { location: "https://127.0.0.1/private" },
      }),
  );
  const getByName = () => ({ fetch: stub });
  const onFailure = vi.fn();
  const result = await fetchDocument(
    { ...bindings, GITHUB_REPOSITORIES: { getByName } as any },
    repo,
    { ...refresh, onFailure },
  );
  expect(result).toBeNull();
  expect(onFailure).toHaveBeenCalledWith(
    expect.objectContaining({ code: "blocked_url" }),
  );
  expect(requests).toHaveLength(0);
});

it("exposes the upstream wait in both the API failure and Retry-After", async () => {
  const requests = mockOrigin(
    repo,
    new Response(null, {
      status: 403,
      headers: { "Retry-After": "41" },
    }),
  );
  const ctx = createExecutionContext();
  const url = new URL("https://agentsweb.org/fetch");
  url.search = new URLSearchParams({ url: repo, refresh: "true" }).toString();
  const response = await worker.fetch(new Request(url), bindings, ctx);
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(502);
  expect(response.headers.get("retry-after")).toBe("41");
  expect(await response.json()).toMatchObject({
    completeness: "unavailable",
    failure: {
      code: "rate_limited",
      retry_after_seconds: 41,
      http_status: 403,
    },
  });
  expect(requests).toHaveLength(1);
});

it("does not attribute a local cooldown to a new GitHub response", async () => {
  const requests = mockOrigin(repo);
  const getByName = () => ({
    fetch: async () =>
      new Response(null, {
        status: 429,
        headers: { "Retry-After": "75", "X-Agentsweb-Cooldown": "1" },
      }),
  });
  const onFailure = vi.fn();
  expect(
    await fetchDocument(
      { ...bindings, GITHUB_REPOSITORIES: { getByName } as any },
      repo,
      { ...refresh, onFailure },
    ),
  ).toBeNull();
  const failure = onFailure.mock.calls[0][0];
  expect(failure).toMatchObject({
    stage: "provider",
    code: "rate_limited",
    retry_after_seconds: 75,
  });
  expect(failure.http_status).toBeUndefined();
  expect(requests).toHaveLength(0);
});

it("isolates anonymous waits by trusted Cloudflare colo and keeps app quotas global", async () => {
  const seen: string[] = [];
  const getByName = (name: string) => ({
    fetch: async () => {
      seen.push(name);
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "20" },
      });
    },
  });
  const requests = mockOrigin(repo);
  const call = async (colo?: string, client?: string) => {
    const ctx = createExecutionContext();
    const url = new URL("https://agentsweb.org/fetch");
    url.search = new URLSearchParams({
      url: repo,
      refresh: "true",
      colo: "LHR",
    }).toString();
    const request = new Request(url, {
      headers: { "CF-Ray": "client-LHR", "X-Colo": "LHR" },
      cf: { colo },
    });
    const result = await worker.fetch(
      request,
      {
        ...bindings,
        GITHUB_REPOSITORIES: { getByName } as any,
        GITHUB_PUBLIC_CLIENT: client,
      },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(result.status).toBe(502);
  };
  await call("ORD");
  await call("DFW");
  await call("ORD");
  await call("invalid");
  await call();
  await call("ORD", "app:secret");
  await call("DFW", "app:secret");
  expect(seen).toEqual([
    "anonymous-repositories:ORD",
    "anonymous-repositories:DFW",
    "anonymous-repositories:ORD",
    "public-repositories",
    "public-repositories",
    "public-repositories",
    "public-repositories",
  ]);
  expect(requests).toHaveLength(0);
});

it("reports app verification on a fresh fetch and 304, never on cache hits or foreign headers", async () => {
  const header = "X-Agentsweb-GitHub-Auth";
  const other = "https://public.example.org/foreign.json";
  const requests = mockOrigin(
    other,
    new Response(body, {
      headers: { "Content-Type": "application/json", [header]: "oauth-app" },
    }),
  );
  const stub = vi.fn(
    async () =>
      new Response(null, { status: 304, headers: { [header]: "oauth-app" } }),
  );
  stub.mockResolvedValueOnce(
    new Response(body, {
      headers: {
        "content-type": "application/json",
        etag,
        [header]: "oauth-app",
      },
    }),
  );
  const service = {
    ...bindings,
    GITHUB_REPOSITORIES: { getByName: () => ({ fetch: stub }) } as any,
    GITHUB_PUBLIC_CLIENT: "app:secret",
  };
  async function read(url: string, refresh: boolean) {
    const ctx = createExecutionContext();
    const location = new URL("https://agentsweb.org/fetch");
    location.search = new URLSearchParams({
      url,
      refresh: String(refresh),
    }).toString();
    const result = await worker.fetch(new Request(location), service, ctx);
    await waitOnExecutionContext(ctx);
    expect(result.status).toBe(200);
    return result;
  }
  const fresh = await read(repo, true);
  expect(fresh.headers.get(header)).toBe("oauth-app");
  expect((await read(repo, false)).headers.has(header)).toBe(false);
  const updated = await read(repo, true);
  expect(updated.headers.get(header)).toBe("oauth-app");
  expect(await updated.json()).toMatchObject({
    validation: "not_modified",
    cached: false,
  });
  expect((await read(other, true)).headers.has(header)).toBe(false);
  expect(requests.map((r) => r.url)).toEqual([other]);
  expect(stub).toHaveBeenCalledTimes(2);
});
