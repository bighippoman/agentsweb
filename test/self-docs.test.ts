import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { convertHtmlToMarkdown } from "../src/html-to-md";
import { siteRobots } from "../src/site";
import { readDocument, remove, queueRefresh } from "../src/store";
import { retrieve } from "../src/retrieval";
import type { Env } from "../src/types";

const web = "https://agentsweb.org";
const api = "https://api.agentsweb.org";
const docs = web + "/docs";
const render = vi.fn(async () => {
  throw new Error("unexpected renderer");
});
const bindings = { ...env, BROWSER: { quickAction: render } } as Env;

async function call(
  path: string,
  params: Record<string, string> = {},
  host = web,
) {
  const ctx = createExecutionContext();
  const target = new URL(path, host);
  target.search = new URLSearchParams(params).toString();
  const response = await worker.fetch(new Request(target), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unexpected network request");
    }),
  );
  render.mockClear();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await env.DB.prepare("DELETE FROM removals WHERE key=?").bind(docs).run();
});

it.each([web, api])(
  "reads the exact public docs on %s and stores their Markdown, hash and citations",
  async (host) => {
    const url = host + "/docs";
    const html = await (await call("/docs", {}, host)).text();
    expect(await (await call("/robots.txt", {}, host)).text()).toBe(siteRobots);
    const result = await call(
      "/fetch",
      { url, refresh: "true", expected_text: "Read cached content" },
      host === web ? api : web,
    );
    expect(result.status).toBe(200);
    const body = await result.json<any>();
    expect(body).toMatchObject({
      source: "origin",
      source_kind: "live",
      fresh: true,
      cached: false,
      completeness: "complete",
      url,
      final_url: url,
    });
    expect(body.verified_at).toBeTruthy();
    expect(body.markdown).toBe(convertHtmlToMarkdown(html, url));
    expect(body.markdown).toContain("](" + host + "/security)");
    const cached = await (await call("/fetch", { url })).json<any>();
    expect(cached.cached).toBe(true);
    expect(cached.content_hash).toBe(body.content_hash);
    const raw = await call("/raw", { url });
    expect(raw.headers.get("X-Content-Hash")).toBe(body.content_hash);
    expect(await raw.text()).toBe(body.markdown);
    const { chunks } = await (await call("/chunks", { url })).json<any>();
    expect(chunks.length).toBeGreaterThan(0);
    for (const chunk of chunks)
      expect(body.markdown.slice(chunk.start, chunk.end)).toBe(chunk.text);
    expect(fetch).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  },
);

it("follows local aliases and checks removals at the final destination, even on cache hits", async () => {
  for (const path of ["/docs/", "/faq", "/how-it-works"]) {
    const result = await call("/fetch", { url: web + path, refresh: "true" });
    expect(await result.json()).toMatchObject({
      url: web + path,
      final_url: docs,
      source: "origin",
    });
  }
  await remove(bindings, docs, "owner removal");
  expect((await call("/fetch", { url: docs })).status).toBe(451);
  expect(await readDocument(bindings, web + "/faq")).toBeNull();
  const blocked = await call("/fetch", { url: web + "/faq", refresh: "true" });
  expect(await blocked.json()).toMatchObject({ failure: { code: "removed" } });
  expect(fetch).not.toHaveBeenCalled();
});

it("does not fall back to external services or replace a good copy if required text is missing", async () => {
  const good = await (await call("/fetch", { url: docs })).json<any>();
  const missing = await call("/fetch", {
    url: docs,
    expected_text: "a deliberately absent test phrase",
    refresh: "true",
  });
  expect(missing.status).toBe(502);
  expect(await missing.json()).toMatchObject({
    failure: { code: "content_not_ready" },
  });
  expect((await readDocument(bindings, docs))?.content_hash).toBe(
    good.content_hash,
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

it("keeps self-retrieval out of API routes and request-controlled URLs", async () => {
  for (const path of [
    "/fetch?url=https://example.org/",
    "/?url=https://example.org/",
    "/docs?url=",
    "/projects/test",
    "/admin/rebuild-index",
  ]) {
    const resp = await call("/fetch", {
      url: web + path,
      refresh: "true",
      allow_archive: "true",
    });
    expect(await resp.json()).toMatchObject({
      failure: { stage: "policy", code: "blocked_url" },
    });
  }
  for (const url of [
    "https://user:password@agentsweb.org/docs",
    docs + "?token=private",
  ]) {
    expect((await call("/fetch", { url })).status).toBe(400);
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
});

it("checks external robots for lookalike hosts and environments serving another build", async () => {
  vi.mocked(fetch).mockImplementation(
    async () => new Response("User-agent: *\nDisallow: /docs"),
  );
  for (const url of [
    "https://agentsweb.org.example.net/docs",
    "https://other.agentsweb.org/docs",
    docs,
  ]) {
    const failure = vi.fn();
    const otherEnv =
      url === docs
        ? { ...bindings, PUBLIC_SITE_ORIGINS: "https://preview.example.org" }
        : bindings;
    expect(await retrieve(otherEnv, url, { onFailure: failure })).toBeNull();
    expect(failure).toHaveBeenCalledWith(
      expect.objectContaining({ code: "robots_denied" }),
    );
    expect(fetch).toHaveBeenCalledWith(
      new URL("/robots.txt", url).href,
      expect.anything(),
    );
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("applies the same checks after an external origin redirects to the public docs", async () => {
  const original = "https://public-docs-link.example.org/start";
  vi.mocked(fetch).mockImplementation(async (request) => {
    if (String(request) === original)
      return new Response(null, { status: 302, headers: { Location: docs } });
    if (String(request) === new URL("/robots.txt", original).href)
      return new Response("User-agent: *\nAllow: /");
    throw new Error("unexpected outbound call");
  });
  const result = await retrieve(bindings, original);
  expect(result?.markdown).toContain("Read cached content");
  expect(result?.final_url).toBe(docs);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("verifies submitted docs through the normal background queue without a loop", async () => {
  const send = vi.fn(async (_message: unknown) => {});
  const queueEnv = { ...bindings, REVALIDATE: { send } } as unknown as Env;
  const url = docs + "?view=queue";
  expect(await queueRefresh(queueEnv, url)).toBe(true);
  const ack = vi.fn(),
    retry = vi.fn();
  await worker.queue(
    {
      messages: [{ body: send.mock.calls[0][0], ack, retry, attempts: 1 }],
    } as any,
    queueEnv,
  );
  expect(ack).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  expect((await readDocument(bindings, url))?.markdown).toContain(
    "Read cached content",
  );
  expect(
    await env.DB.prepare("SELECT status FROM jobs WHERE url=?")
      .bind(url)
      .first("status"),
  ).toBe("complete");
  expect(fetch).not.toHaveBeenCalled();
});
