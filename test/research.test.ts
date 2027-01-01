import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import worker from "../src/index";
import {
  ingest,
  search,
  readDocument,
  queueRefresh,
  scheduleRefresh,
  refreshCadence,
  revalidateDocument,
  touchDocument,
  remove,
} from "../src/store";
import { fetchDocument } from "../src/retrieval";
import { passageDiff, watchFailure } from "../src/watch";
import { metric } from "../src/metrics";
import type { Env } from "../src/types";

let sequence = 0;
const unique = () => `https://research-${++sequence}.example.org/guide`;
const markdown =
  "# React useState guide\n\n" +
  Array.from(
    { length: 12 },
    (_, i) =>
      `## Lesson ${i + 1}\n\nReact useState declares a state variable for a component. Updating state schedules another render. Each render sees a snapshot of current values. Functional updates calculate the next value from previous state. Example ${i + 1} demonstrates event handlers and batched updates working together.\n\n`,
  ).join("");
const sent: string[] = [];
const testEnv = {
  ...env,
  REVALIDATE: {
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
    send: async ({ url }: { url: string }) => {
      sent.push(url);
    },
  },
} as Env;
async function seed(url = unique(), text = markdown, time = Date.now()) {
  return ingest(testEnv, {
    url,
    markdown: text,
    source: "origin",
    source_kind: "live",
    completeness: "complete",
    retrieved_at: time,
    verified_at: time,
  });
}
async function request(
  path: string,
  init: RequestInit = {},
  bindings: Env = testEnv,
) {
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", `test-ip-${++sequence}`);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("https://agentsweb.org" + path, { ...init, headers }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
async function collection(name = "Research watch") {
  const response = await request("/collections", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  expect(response.status).toBe(201);
  const result = await response.json<any>();
  return {
    ...result.collection,
    token: result.token,
    headers: { Authorization: `Bearer ${result.token}` },
  };
}
async function add(owner: any, url: string) {
  return request(`/collections/${owner.id}/sources`, {
    method: "POST",
    headers: owner.headers,
    body: JSON.stringify({ url }),
  });
}
beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("unmocked outbound request");
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("useful local search", () => {
  it("answers natural questions with compact, exact-offset evidence and source diversity", async () => {
    const docs = await Promise.all([seed(), seed(), seed()]);
    const results = await search(testEnv, "What does React useState do?", 5);
    expect(results.length).toBeGreaterThanOrEqual(3);
    expect(new Set(results.slice(0, 3).map((r) => r.url)).size).toBe(3);
    for (const result of results) {
      const doc = await readDocument(testEnv, result.url);
      expect(result.text.length).toBeLessThanOrEqual(900);
      expect(doc!.markdown.slice(result.start, result.end)).toBe(result.text);
      expect(result.text.toLowerCase()).toContain("usestate");
      expect(result.match_type).toBe("exact");
    }
    expect(results.some((r) => docs.some((d) => r.url === d.url))).toBe(true);
  });
  it("labels relaxed matching when an additional keyword has no exact match", async () => {
    const doc = await seed();
    const results = await search(
      testEnv,
      "React useState obscuremissingkeyword",
      5,
      doc.url,
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.match_type === "relaxed")).toBe(true);
  });
});

describe("freshness and bounded work", () => {
  it("conditionally validates the origin without pretending the body was downloaded again", async () => {
    const url = unique(),
      old = Date.now() - 40 * 86400_000;
    const original = await ingest(testEnv, {
      url,
      markdown,
      source: "origin",
      source_kind: "live",
      completeness: "complete",
      retrieved_at: old,
      verified_at: old,
      origin_etag: '"v1"',
      final_url: url,
      origin_last_modified: "Tue, 01 Dec 2026 12:00:00 GMT",
    });
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /");
      const headers = new Headers(init?.headers);
      expect(headers.get("if-none-match")).toBe('"v1"');
      expect(headers.get("if-modified-since")).toBe(
        "Tue, 01 Dec 2026 12:00:00 GMT",
      );
      return new Response(null, { status: 304, headers: { ETag: '"v1"' } });
    });
    const result = await fetchDocument(testEnv, url, { maxAge: 0 });
    expect(result?.doc.retrieved_at).toBe(original.retrieved_at);
    expect(result?.doc.verified_at).toBe(original.verified_at);
    expect(result?.doc.checked_at).toBeGreaterThan(original.retrieved_at);
    expect(result?.doc.content_hash).toBe(original.content_hash);
    expect(result?.doc.validated_not_modified).toBe(1);
    const response = await request(
      "/?url=" + encodeURIComponent(url) + "&max_age=60",
    );
    const data = await response.json<any>();
    expect(response.status).toBe(200);
    expect(data.validation).toBe("not_modified");
    expect(data.body_age_seconds).toBeGreaterThan(7100);
    const versions = await (
      await request("/changes?url=" + encodeURIComponent(url))
    ).json<any>();
    expect(versions.versions[0].retrieved_at).toBe(old);
    await worker.scheduled({ cron: "7,22,37,52 * * * *" } as ScheduledEvent, testEnv);
    const retained = await (
      await request("/changes?url=" + encodeURIComponent(url))
    ).json<any>();
    expect(retained.versions[0].retrieved_at).toBe(old);
    expect(
      (await search(testEnv, "React useState", 5, url)).length,
    ).toBeGreaterThan(0);
  });
  it("does not revive an expired index when a late 304 arrives during cleanup", async () => {
    const cached = await seed();
    await env.DB.prepare("UPDATE documents SET expires_at=? WHERE url=?")
      .bind(Date.now() - 1, cached.url)
      .run();
    expect(
      await revalidateDocument(testEnv, cached, Date.now(), { etag: '"v1"' }),
    ).toBeNull();
    expect(await readDocument(testEnv, cached.url)).toBeNull();
  });
  it("serves stale content only with explicit consent and queues one refresh", async () => {
    const doc = await seed(unique(), markdown, Date.now() - 7200_000);
    const path = "/?url=" + encodeURIComponent(doc.url) + "&max_age=60";
    expect((await request(path)).status).toBe(404);
    const stale = await request(path + "&allow_stale=true");
    const data = await stale.json<any>();
    expect(stale.status).toBe(200);
    expect(data.stale).toBe(true);
    expect(data.revalidation).toBe("queued");
    expect(sent.filter((url) => url === doc.url)).toHaveLength(1);
    expect(
      (
        await request(
          path.replace("max_age=60", "max_age=0") + "&allow_stale=true",
        )
      ).status,
    ).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("prioritizes watched and recently used content while bounding refresh work by run and host", async () => {
    const cold = await seed();
    expect(await refreshCadence(testEnv, cold.url)).toBe(86400_000);
    await touchDocument(testEnv, cold.url);
    expect(await refreshCadence(testEnv, cold.url)).toBe(3600_000);
    const watched = await seed(),
      owner = await collection();
    await add(owner, watched.url);
    expect(await refreshCadence(testEnv, watched.url)).toBe(3600_000);
    const now = Date.now(),
      due = now - 10000;
    await env.DB.prepare("UPDATE documents SET next_refresh_at=?")
      .bind(now + 86400_000)
      .run();
    const docs = Array.from({ length: 55 }, (_, i) => ({
      url: `https://bounded-${Math.floor(i / 5)}.example.org/${i}`,
      host: `bounded-${Math.floor(i / 5)}.example.org`,
    }));
    await env.DB.batch(
      docs.map((d) =>
        env.DB.prepare(
          `INSERT INTO documents(url,host,title,content_hash,source,source_kind,completeness,retrieved_at,verified_at,expires_at,next_refresh_at) VALUES(?,?,?,'hash','origin','live','complete',?,?,?,?)`,
        ).bind(d.url, d.host, "Schedule test", now, now, now + 86400_000, due),
      ),
    );
    sent.length = 0;
    const queued = await scheduleRefresh(testEnv);
    expect(queued).toBe(40);
    expect(sent).toHaveLength(40);
    for (const host of new Set(sent.map((url) => new URL(url).hostname)))
      expect(
        sent.filter((url) => new URL(url).hostname === host).length,
      ).toBeLessThanOrEqual(4);
    const first = sent[0];
    expect(await queueRefresh(testEnv, first)).toBe(false);
    await env.DB.prepare(
      "UPDATE jobs SET status='complete',updated_at=? WHERE url=?",
    )
      .bind(Date.now(), first)
      .run();
    expect(await queueRefresh(testEnv, first)).toBe(false);
  });
  it("records exhausted verification and stops retries, including malformed queue messages", async () => {
    const owner = await collection(),
      url = unique();
    await add(owner, url);
    const ack = vi.fn(),
      retry = vi.fn();
    await worker.queue(
      { messages: [{ body: { url }, attempts: 4, ack, retry }] } as any,
      testEnv,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare("SELECT status,attempts FROM jobs WHERE url=?")
        .bind(url)
        .first(),
    ).toEqual({ status: "failed", attempts: 1 });
    const source = (
      await (
        await request(`/collections/${owner.id}`, { headers: owner.headers })
      ).json<any>()
    ).sources[0];
    expect(source.status).toBe("unavailable");
    expect(source.error).toBeTruthy();
    const invalidAck = vi.fn();
    await worker.queue(
      {
        messages: [
          {
            body: { url: "invalid" },
            attempts: 1,
            ack: invalidAck,
            retry: vi.fn(),
          },
        ],
      } as any,
      testEnv,
    );
    expect(invalidAck).toHaveBeenCalledOnce();
  });
});

describe("private watched collections", () => {
  it("stores only token hashes and prevents cross-collection reads and deletion", async () => {
    const a = await collection("Alpha"),
      b = await collection("Beta"),
      doc = await seed();
    await add(a, doc.url);
    const stored = await env.DB.prepare(
      "SELECT token_hash FROM collections WHERE id=?",
    )
      .bind(a.id)
      .first<any>();
    expect(a.token).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.token_hash).not.toBe(a.token);
    for (const suffix of ["", "/changes", "/briefing"])
      expect(
        (await request(`/collections/${a.id}${suffix}`, { headers: b.headers }))
          .status,
      ).toBe(401);
    expect(
      (await request(`/collections/${a.id}?token=${a.token}`)).status,
    ).toBe(401);
    expect(
      (
        await request(
          `/collections/${a.id}/sources?url=${encodeURIComponent(doc.url)}`,
          { method: "DELETE", headers: b.headers },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await (
          await request(`/collections/${a.id}`, { headers: a.headers })
        ).json<any>()
      ).sources,
    ).toHaveLength(1);
    expect(
      (
        await (
          await request(`/collections/${b.id}/changes`, { headers: b.headers })
        ).json<any>()
      ).changes,
    ).toHaveLength(0);
  });
  it("enforces the 30-source cap under concurrent additions and rejects private URLs", async () => {
    const owner = await collection();
    const responses = await Promise.all(
      Array.from({ length: 32 }, () => add(owner, unique())),
    );
    expect(responses.filter((r) => r.status === 202)).toHaveLength(30);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(2);
    expect((await add(owner, "http://127.0.0.1/")).status).toBe(400);
    expect(
      (await add(owner, "https://example.org/?token=private")).status,
    ).toBe(400);
  });
  it("records short actual changes, preserves baselines and produces cited literal briefings", async () => {
    const owner = await collection(),
      url = unique(),
      old = markdown + "\n\nPrice: $10",
      before = await seed(url, old, Date.now() - 2000);
    await add(owner, url);
    let view = await (
      await request(`/collections/${owner.id}`, { headers: owner.headers })
    ).json<any>();
    expect(view.sources[0].change_count).toBe(0);
    const changed = await seed(
      url,
      markdown + "\n\nPrice: $20",
      Date.now() - 1000,
    );
    await seed(url, changed.markdown, Date.now());
    const events = (
      await (
        await request(`/collections/${owner.id}/changes`, {
          headers: owner.headers,
        })
      ).json<any>()
    ).changes;
    expect(events).toHaveLength(2);
    expect(events[0].added).toContain("Price: $20");
    expect(events[0].removed).toContain("Price: $10");
    expect(events[0].from_hash).toBe(before.content_hash);
    expect(events[0].to_hash).toBe(changed.content_hash);
    expect(events[1].initial_snapshot).toBe(true);
    view = await (
      await request(`/collections/${owner.id}`, { headers: owner.headers })
    ).json<any>();
    expect(view.sources[0].change_count).toBe(1);
    const briefing = await (
      await request(`/collections/${owner.id}/briefing`, {
        headers: owner.headers,
      })
    ).json<any>();
    expect(briefing.briefing).toContain("> Price: $20");
    expect(briefing.briefing).toContain("> Price: $10");
    expect(briefing.sources).toEqual([url]);
    await seed(url, changed.markdown + "\n\n");
    expect(
      (
        await (
          await request(`/collections/${owner.id}/changes`, {
            headers: owner.headers,
          })
        ).json<any>()
      ).changes,
    ).toHaveLength(2);
    await remove(testEnv, url, "owner request");
    expect(
      (
        await (
          await request(`/collections/${owner.id}/changes`, {
            headers: owner.headers,
          })
        ).json<any>()
      ).changes,
    ).toHaveLength(0);
  });
  it("diffs short status lines without inventing whitespace-only changes", () => {
    expect(passageDiff("Status: closed", "Status: open")).toMatchObject({
      added: ["Status: open"],
      removed: ["Status: closed"],
    });
    expect(passageDiff("Hello\n\nWorld", "Hello\n\n\nWorld\n")).toMatchObject({
      added: [],
      removed: [],
    });
  });
  it("does not let a slow older failure overwrite a newer successful watch observation", async () => {
    const owner = await collection(),
      url = unique(),
      now = Date.now();
    await seed(url, markdown, now - 2000);
    await add(owner, url);
    await seed(url, markdown + "\n\nStatus: open", now);
    await watchFailure(testEnv, url, "Old attempt failed", now - 1000);
    const view = await (
      await request(`/collections/${owner.id}`, { headers: owner.headers })
    ).json<any>();
    expect(view.sources[0].status).toBe("changed");
    expect(view.sources[0].error).toBeUndefined();
    expect(view.sources[0].change_count).toBe(1);
    expect(view.sources[0].last_checked_at).toBe(new Date(now).toISOString());
  });
});

describe("observable service health", () => {
  it("probes both dependencies and returns degraded health when either fails", async () => {
    const healthy = await request("/health");
    expect(healthy.status).toBe(200);
    expect((await healthy.json<any>()).dependencies.d1.ok).toBe(true);
    const badD1 = {
      ...testEnv,
      DB: {
        prepare() {
          throw new Error("D1 unavailable");
        },
      },
    } as unknown as Env;
    const badKV = {
      ...testEnv,
      CACHE: {
        get: async () => {
          throw new Error("KV unavailable");
        },
      },
    } as unknown as Env;
    for (const broken of [badD1, badKV]) {
      const response = await request("/health", {}, broken);
      expect(response.status).toBe(503);
      expect((await response.json<any>()).status).toBe("degraded");
    }
    expect((await request("/health", { method: "HEAD" }, badKV)).status).toBe(
      503,
    );
  });
  it("reports persisted route, empty-search, failure and provider metrics", async () => {
    await request("/ask?q=nonexistentsearchword");
    await metric(testEnv, "/fetch", "GET", 502, 125);
    await metric(testEnv, "origin", "PROVIDER", 502, 90);
    const status = await (await request("/status-data")).json<any>();
    expect(status.version).toBe("2.4.2");
    expect(status.metrics.empty_searches).toBeGreaterThan(0);
    expect(status.metrics.errors).toBeGreaterThan(0);
    expect(
      status.providers.some(
        (r: any) => r.route === "origin" && r.status_class === 5,
      ),
    ).toBe(true);
    expect(
      status.routes.every((r: any) => !r.route.includes("example.org")),
    ).toBe(true);
    expect(
      Object.keys(status.instance_provider_observations).every(
        (key) => !key.includes(":") && !key.includes("example.org"),
      ),
    ).toBe(true);
    await env.DB.prepare(
      "INSERT INTO jobs(url,queued_at,status,updated_at) VALUES(?,?,'pending',?)",
    )
      .bind(unique(), Date.now() - 1900_000, Date.now())
      .run();
    const stuck = await request("/health");
    expect(stuck.status).toBe(503);
    expect((await stuck.json<any>()).dependencies.queue.ok).toBe(false);
  });
});
