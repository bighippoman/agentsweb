import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isDatabaseError } from "../src/d1";
import type { ResearchQueueMessage } from "../src/project-types";
import { handleQueue } from "../src/queue";
import type { Env } from "../src/types";

const overload =
  "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";
const message = (body: unknown, attempts = 1) => ({
  body,
  attempts,
  ack: vi.fn(),
  retry: vi.fn(),
});
function deliver(bindings: Env, ...messages: ReturnType<typeof message>[]) {
  return handleQueue(
    { messages } as unknown as MessageBatch<ResearchQueueMessage>,
    bindings,
  );
}
function withFault(fail: (sql: string) => boolean) {
  const prepare = vi.fn((sql: string) => {
    if (fail(sql)) throw new Error(overload);
    return env.DB.prepare(sql);
  });
  const bindings = {
    ...env,
    DB: { prepare, batch: env.DB.batch.bind(env.DB) },
  } as Env;
  return { bindings, prepare };
}
async function pending() {
  const url = `https://queue.example.org/${crypto.randomUUID()}`,
    queuedAt = Date.now();
  await env.DB.prepare(
    "INSERT INTO jobs(url,queued_at,updated_at) VALUES(?,?,?)",
  )
    .bind(url, queuedAt, queuedAt)
    .run();
  return { url, queuedAt };
}
function job(url: string) {
  return env.DB.prepare(
    "SELECT status,attempts,queued_at,last_error FROM jobs WHERE url=?",
  )
    .bind(url)
    .first();
}
const warnings = vi.fn();
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  warnings.mockClear();
  vi.spyOn(console, "warn").mockImplementation(warnings);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("distinguishes wrapped database failures from origin errors", () => {
  expect(
    isDatabaseError(new Error("unavailable", { cause: new Error(overload) })),
  ).toBe(true);
  expect(
    isDatabaseError(
      new AggregateError([new Error("timed out"), new Error("SQLITE_BUSY")]),
    ),
  ).toBe(true);
  expect(isDatabaseError(new Error("D1_EXEC_ERROR: statement failed"))).toBe(
    true,
  );
  expect(isDatabaseError(new Error("origin unavailable"))).toBe(false);
});

it("backs off a D1 read without attempting a failure write, and finishes the next delivery", async () => {
  const first = await pending(),
    removed = await pending();
  await env.DB.prepare(
    "INSERT INTO removals(key,reason,created_at) VALUES(?,'owner removal',?)",
  )
    .bind(removed.url, Date.now())
    .run();
  const { bindings, prepare } = withFault((sql) =>
    sql.includes("SELECT * FROM documents"),
  );
  const retry = message(first),
    ack = message(removed);
  await deliver(bindings, retry, ack);
  expect(retry.retry).toHaveBeenCalledOnce();
  expect(retry.ack).not.toHaveBeenCalled();
  expect(ack.ack).toHaveBeenCalledOnce();
  expect(ack.retry).not.toHaveBeenCalled();
  expect(
    prepare.mock.calls.filter(([sql]) => sql.includes("UPDATE jobs")),
  ).toHaveLength(1);
  expect(await job(first.url)).toMatchObject({
    status: "pending",
    attempts: 0,
    last_error: null,
  });
  expect(await job(removed.url)).toMatchObject({
    status: "failed",
    last_error: "owner removal",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(warnings).toHaveBeenCalledOnce();
  expect(JSON.stringify(warnings.mock.calls)).not.toContain(first.url);
});

it("defers each message with jitter, including the final delivery for dead-letter handling", async () => {
  const { bindings } = withFault(() => true);
  const rng = vi
    .spyOn(Math, "random")
    .mockReturnValueOnce(0)
    .mockReturnValue(0.999);
  const project = { type: "project_task", task_id: crypto.randomUUID() };
  const deliveries = [1, 1, 2, 3, 4].map((attempts, index) =>
    message(
      index === 0 ? project : { url: "https://queue.example.org/page" },
      attempts,
    ),
  );
  await deliver(bindings, ...deliveries);
  expect(rng).toHaveBeenCalledTimes(deliveries.length);
  expect(
    deliveries.map(({ retry }) => retry.mock.calls[0][0].delaySeconds),
  ).toEqual([61, 90, 150, 270, 270]);
  for (const delivery of deliveries) {
    expect(delivery.ack).not.toHaveBeenCalled();
    expect(delivery.retry).toHaveBeenCalledOnce();
  }
  expect(JSON.stringify(warnings.mock.calls)).not.toContain(project.task_id);
});

it("catches an overload inside refreshFailed even on the final delivery", async () => {
  const first = await pending();
  const batch = vi.fn().mockRejectedValue(new Error(overload));
  const bindings = {
    ...env,
    DB: { prepare: env.DB.prepare.bind(env.DB), batch },
  } as Env;
  const retry = message(first, 4),
    next = message({ type: "project_task", task_id: crypto.randomUUID() });
  await deliver(bindings, retry, next);
  expect(batch).toHaveBeenCalledOnce();
  expect(retry.retry).toHaveBeenCalledOnce();
  expect(retry.ack).not.toHaveBeenCalled();
  expect(next.ack).toHaveBeenCalledOnce();
  expect(await job(first.url)).toMatchObject({
    status: "pending",
    attempts: 0,
  });
});

it("backs off when redirect policy cannot be checked, without fetching a mirror", async () => {
  const current = await pending(),
    retry = message(current);
  let redirected = false;
  const { bindings } = withFault(
    (sql) => redirected && sql.includes("FROM removals"),
  );
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string) => {
      if (raw.endsWith("/robots.txt"))
        return new Response(null, { status: 404 });
      requests.push(raw);
      redirected = true;
      return new Response(null, {
        status: 302,
        headers: { Location: "/next" },
      });
    }),
  );
  await deliver(bindings, retry);
  expect(requests).toEqual([current.url]);
  expect(retry.retry).toHaveBeenCalledOnce();
  expect(retry.ack).not.toHaveBeenCalled();
  expect(await job(current.url)).toMatchObject({
    status: "pending",
    attempts: 0,
  });
});

it("preserves the normal retry and terminal failure for an unavailable origin", async () => {
  const current = await pending();
  const first = message(current),
    last = message(current, 4);
  await deliver(env, first);
  expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
  expect(first.ack).not.toHaveBeenCalled();
  expect(await job(current.url)).toMatchObject({
    status: "retrying",
    attempts: 1,
  });
  await deliver(env, last);
  expect(last.ack).toHaveBeenCalledOnce();
  expect(last.retry).not.toHaveBeenCalled();
  expect(await job(current.url)).toMatchObject({
    status: "failed",
    attempts: 2,
  });
});

it("acknowledges malformed, stale and completed deliveries without fetching", async () => {
  const current = await pending();
  const stale = message({ ...current, queuedAt: current.queuedAt - 1 });
  const invalid = [
    null,
    1,
    {},
    { url: "wrong" },
    { url: "http://localhost" },
    { ...current, queuedAt: "invalid" },
    { type: "project_task", task_id: "invalid" },
  ].map((body) => message(body));
  await deliver(env, stale, ...invalid);
  expect(await job(current.url)).toMatchObject({
    status: "pending",
    attempts: 0,
  });
  await env.DB.prepare("UPDATE jobs SET status='complete' WHERE url=?")
    .bind(current.url)
    .run();
  const duplicate = message(current);
  await deliver(env, duplicate);
  for (const delivery of [stale, duplicate, ...invalid]) {
    expect(delivery.ack).toHaveBeenCalledOnce();
    expect(delivery.retry).not.toHaveBeenCalled();
  }
  expect(fetch).not.toHaveBeenCalled();
});

const article =
  "# Test\n\n" +
  "An example of a document with enough material to retrieve. ".repeat(30);

it("accepts legacy deliveries and completes the current lease exactly once", async () => {
  const legacy = await pending(),
    current = await pending();
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string) => {
      if (raw.endsWith("/robots.txt"))
        return new Response(null, { status: 404 });
      requests.push(raw);
      return new Response(article, {
        headers: { "Content-Type": "text/markdown" },
      });
    }),
  );
  const deliveries = [
    message({ url: legacy.url }),
    message(current),
    message(current),
  ];
  await deliver(env, ...deliveries);
  expect(requests).toEqual([legacy.url, current.url]);
  for (const delivery of deliveries) {
    expect(delivery.ack).toHaveBeenCalledOnce();
    expect(delivery.retry).not.toHaveBeenCalled();
  }
  for (const { url } of [legacy, current]) {
    expect(await job(url)).toMatchObject({
      status: "complete",
      attempts: 0,
      last_error: null,
    });
  }
});

it.each([200, 404])(
  "does not overwrite a replacement lease after an HTTP %i",
  async (status) => {
    const current = await pending(),
      replacement = current.queuedAt + 1;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string) => {
        if (raw !== current.url) return new Response(null, { status: 404 });
        await env.DB.prepare("UPDATE jobs SET queued_at=? WHERE url=?")
          .bind(replacement, current.url)
          .run();
        return new Response(article, {
          status,
          headers: { "Content-Type": "text/markdown" },
        });
      }),
    );
    const last = message(current, 4);
    await deliver(env, last);
    expect(await job(current.url)).toMatchObject({
      queued_at: replacement,
      status: "pending",
      attempts: 0,
    });
    expect(last.ack).toHaveBeenCalledOnce();
    expect(last.retry).not.toHaveBeenCalled();
  },
);
