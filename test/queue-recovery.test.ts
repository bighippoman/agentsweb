import { env } from "cloudflare:test";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { queueRefresh, scheduleRefresh, remove } from "../src/store";
import { serviceStatus } from "../src/metrics";
import worker from "../src/index";
import type { Env } from "../src/types";

const sent: string[] = [];
const bindings = {
  ...env,
  REVALIDATE: {
    metrics: async () => ({ backlogCount: 0, backlogBytes: 0 }),
    send: async ({ url }: { url: string }) => {
      sent.push(url);
    },
  },
} as Env;
beforeEach(async () => {
  sent.length = 0;
  await env.DB.prepare("DELETE FROM jobs").run();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("No origin response");
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

it("classifies legacy orphaned leases and recovers fairly without treating them as live queue backlog", async () => {
  const old = Date.now() - 23 * 3600_000;
  const urls = [
    ...Array.from(
      { length: 85 },
      (_, i) => `https://concentrated.example.org/${i}`,
    ),
    ...Array.from(
      { length: 40 },
      (_, i) => `https://other-${i}.example.org/guide`,
    ),
  ];
  await env.DB.batch(
    urls.map((url, i) =>
      env.DB.prepare("INSERT INTO jobs(url,queued_at) VALUES(?,?)").bind(
        url,
        old + i,
      ),
    ),
  );
  expect(await scheduleRefresh(bindings)).toBe(40);
  expect(
    sent.filter((url) => new URL(url).hostname === "concentrated.example.org"),
  ).toHaveLength(4);
  expect(
    new Set(sent.map((url) => new URL(url).hostname)).size,
  ).toBeGreaterThan(1);
  const remaining = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM jobs WHERE status='recovery_required'",
  ).first<any>();
  expect(remaining.n).toBe(85);
  const recovered = await env.DB.prepare("SELECT * FROM jobs WHERE url=?")
    .bind(sent[0])
    .first<any>();
  expect(recovered.legacy_queued_at).toBe(old);
  expect(recovered.first_queued_at).toBeGreaterThan(old);
  expect(recovered.recovery_reason).toContain("outcome unknown");
  const status = await serviceStatus(bindings, {});
  expect(status.status).toBe("ok");
  expect(status.dependencies.queue.backlog_count).toBe(0);
  expect(status.metrics.pending_jobs).toBe(40);
  expect(status.metrics.recovery_jobs).toBe(85);
  expect(status.metrics.legacy_recovery_jobs).toBe(85);
  expect(status.dependencies.queue.warning).toContain(
    "not confirmed queued messages",
  );
  expect(status.metrics.oldest_job_age_seconds).toBeLessThan(60);
  expect(status.metrics.oldest_recovery_age_seconds).toBeGreaterThan(22 * 3600);
});

it("does not classify active current jobs as legacy or reset their unresolved age on requeue", async () => {
  const url = "https://current-attempt.example.org/guide",
    old = Date.now() - 3600_000;
  await env.DB.prepare(
    "INSERT INTO jobs(url,queued_at,updated_at,first_queued_at,status,host) VALUES(?,?,?,?,'pending',?)",
  )
    .bind(url, old, old, old, new URL(url).hostname)
    .run();
  expect(await scheduleRefresh(bindings)).toBe(1);
  const row = await env.DB.prepare(
    "SELECT status,first_queued_at,legacy_queued_at FROM jobs WHERE url=?",
  )
    .bind(url)
    .first<any>();
  expect(row).toEqual({
    status: "pending",
    first_queued_at: old,
    legacy_queued_at: null,
  });
  const status = await serviceStatus(bindings, {});
  expect(status.status).toBe("degraded");
  expect(status.metrics.recovery_jobs).toBe(0);
  expect(status.dependencies.queue.reason).toBe("verification jobs overdue");
});

it("keeps failed queue sends recoverable instead of deleting their durable record", async () => {
  const broken = {
    ...bindings,
    REVALIDATE: {
      ...bindings.REVALIDATE,
      send: async () => {
        throw new Error("Queue unavailable");
      },
    },
  } as Env;
  const url = "https://send-failure.example.org/guide";
  await expect(queueRefresh(broken, url)).rejects.toThrow("Queue unavailable");
  const before = await env.DB.prepare("SELECT * FROM jobs WHERE url=?")
    .bind(url)
    .first<any>();
  expect(before.status).toBe("recovery_required");
  expect(before.recovery_reason).toContain("delivery could not be confirmed");
  expect(await queueRefresh(bindings, url)).toBe(true);
  expect(
    (
      await env.DB.prepare("SELECT first_queued_at FROM jobs WHERE url=?")
        .bind(url)
        .first<any>()
    ).first_queued_at,
  ).toBe(before.first_queued_at);
});

it("records exhausted recovery as failed with the historical unknown outcome retained", async () => {
  const url = "https://terminal-recovery.example.org/guide",
    old = Date.now() - 86400_000;
  await env.DB.prepare(
    "INSERT INTO jobs(url,queued_at,status,legacy_queued_at,recovery_reason) VALUES(?,?,'recovery_required',?,'Legacy delivery outcome unknown')",
  )
    .bind(url, old, old)
    .run();
  await queueRefresh(bindings, url);
  const ack = vi.fn(),
    retry = vi.fn();
  await worker.queue(
    { messages: [{ body: { url }, attempts: 4, ack, retry }] } as any,
    bindings,
  );
  const row = await env.DB.prepare(
    "SELECT status,legacy_queued_at,recovery_reason,last_error FROM jobs WHERE url=?",
  )
    .bind(url)
    .first<any>();
  expect(ack).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  expect(row.status).toBe("failed");
  expect(row.legacy_queued_at).toBe(old);
  expect(row.recovery_reason).toContain("unknown");
  expect(row.last_error).toContain("No readable");
});

it("measures actual queue backlog independently of durable job records", async () => {
  const actual = {
    ...bindings,
    REVALIDATE: {
      ...bindings.REVALIDATE,
      metrics: async () => ({
        backlogCount: 3,
        backlogBytes: 300,
        oldestMessageTimestamp: new Date(Date.now() - 1900_000),
      }),
    },
  } as Env;
  const status = await serviceStatus(actual, {});
  expect(status.metrics.pending_jobs).toBe(0);
  expect(status.dependencies.queue.backlog_count).toBe(3);
  expect(status.dependencies.queue.oldest_message_age_seconds).toBeGreaterThan(
    1800,
  );
  expect(status.status).toBe("degraded");
});

it("reports a failed real queue probe even if D1 and KV are available", async () => {
  const broken = {
    ...bindings,
    REVALIDATE: {
      ...bindings.REVALIDATE,
      metrics: async () => {
        throw new Error("Queue unreachable");
      },
    },
  } as Env;
  const status = await serviceStatus(broken, {});
  expect(status.dependencies.d1.ok).toBe(true);
  expect(status.dependencies.kv.ok).toBe(true);
  expect(status.dependencies.queue.probe_ok).toBe(false);
  expect(status.dependencies.queue.backlog_count).toBeNull();
  expect(status.status).toBe("degraded");
});

it("keeps a valid nonempty queue probe healthy when oldest-message age is unknown", async () => {
  for (const oldestMessageTimestamp of [
    undefined,
    0,
    new Date(0),
    new Date(NaN),
  ]) {
    const unknownAge = {
      ...bindings,
      REVALIDATE: {
        ...bindings.REVALIDATE,
        metrics: async () => ({
          backlogCount: 1,
          backlogBytes: 100,
          oldestMessageTimestamp,
        }),
      },
    } as unknown as Env;
    const status = await serviceStatus(unknownAge, {});
    expect(status.status).toBe("ok");
    expect(status.dependencies.queue.probe_ok).toBe(true);
    expect(status.dependencies.queue.backlog_count).toBe(1);
    expect(status.dependencies.queue.oldest_message_age_seconds).toBeNull();
    expect(status.dependencies.queue.warning).toContain(
      "age is temporarily unavailable",
    );
  }
});

it("still degrades for overdue current work when actual queue age is unknown", async () => {
  const old = Date.now() - 1900_000;
  await env.DB.prepare(
    "INSERT INTO jobs(url,queued_at,updated_at,first_queued_at,status) VALUES(?,?,?,?,'pending')",
  )
    .bind("https://overdue-unknown-age.example.org/guide", old, old, old)
    .run();
  const unknownAge = {
    ...bindings,
    REVALIDATE: {
      ...bindings.REVALIDATE,
      metrics: async () => ({ backlogCount: 1, backlogBytes: 100 }),
    },
  } as Env;
  const status = await serviceStatus(unknownAge, {});
  expect(status.dependencies.queue.probe_ok).toBe(true);
  expect(status.dependencies.queue.oldest_message_age_seconds).toBeNull();
  expect(status.status).toBe("degraded");
  expect(status.dependencies.queue.reason).toBe("verification jobs overdue");
});

it("cancels recovery for owner-removed URLs without leaving permanent pending records", async () => {
  const url = "https://removed-recovery.example.org/guide";
  await env.DB.prepare(
    "INSERT INTO jobs(url,queued_at,status) VALUES(?,?,'recovery_required')",
  )
    .bind(url, Date.now() - 86400_000)
    .run();
  await remove(bindings, url, "owner removal");
  expect(await queueRefresh(bindings, url)).toBe(false);
  expect(sent).toHaveLength(0);
  expect(
    await env.DB.prepare("SELECT status,last_error FROM jobs WHERE url=?")
      .bind(url)
      .first(),
  ).toEqual({
    status: "failed",
    last_error: "Verification cancelled: owner removal",
  });
});
