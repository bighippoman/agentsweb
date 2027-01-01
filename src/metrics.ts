import type { Env } from "./types.js";

export async function metric(
  env: Env,
  route: string,
  method: string,
  status: number,
  latencyMs = 0,
): Promise<void> {
  const hour = Math.floor(Date.now() / 3600_000),
    statusClass = Math.floor(status / 100);
  await env.DB.prepare(
    `INSERT INTO route_metrics(hour,route,method,status_class,requests,latency_ms,max_latency_ms) VALUES(?,?,?,?,1,?,?)
    ON CONFLICT(hour,route,method,status_class) DO UPDATE SET requests=requests+1,latency_ms=latency_ms+excluded.latency_ms,max_latency_ms=MAX(max_latency_ms,excluded.max_latency_ms)`,
  )
    .bind(
      hour,
      route,
      method,
      statusClass,
      Math.max(0, Math.round(latencyMs)),
      Math.max(0, Math.round(latencyMs)),
    )
    .run();
}

export function metricRoute(path: string): string {
  if (path.startsWith("/collections/"))
    return (
      "/collections/:id" +
      (path.match(/\/(sources|refresh|changes|briefing)$/)?.[0] ?? "")
    );
  if (
    [
      "/",
      "/fetch",
      "/raw",
      "/chunks",
      "/changes",
      "/ask",
      "/context",
      "/search",
      "/web",
      "/research",
      "/batch",
      "/confirm",
      "/collections",
      "/health",
      "/status-data",
      "/stats",
    ].includes(path)
  )
    return path;
  return path.startsWith("/admin/") ? "/admin" : "/other";
}

async function probe(
  run: () => Promise<unknown>,
): Promise<{ ok: boolean; latency_ms: number; error?: string }> {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(run),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 3000);
      }),
    ]);
    return { ok: true, latency_ms: Date.now() - start };
  } catch {
    return {
      ok: false,
      latency_ms: Date.now() - start,
      error: "Dependency did not respond successfully",
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function serviceStatus(env: Env, providers: unknown) {
  let queueMetrics:
    | {
        backlogCount: number;
        backlogBytes: number;
        oldestMessageTimestamp?: Date;
      }
    | undefined;
  let deadLetters: number | null = null;
  const [d1, kv, queueProbe, deadLetterProbe] = await Promise.all([
    probe(() => env.DB.prepare("SELECT 1 AS healthy").first()),
    probe(() => env.CACHE.get("health:read-probe")),
    probe(async () => {
      const snapshot = await env.REVALIDATE.metrics();
      if (
        !Number.isFinite(snapshot.backlogCount) ||
        snapshot.backlogCount < 0 ||
        !Number.isFinite(snapshot.backlogBytes) ||
        snapshot.backlogBytes < 0
      )
        throw new Error("Invalid queue metrics");
      queueMetrics = snapshot;
    }),
    env.REVALIDATE_DLQ
      ? probe(async () => {
          const { backlogCount } = await env.REVALIDATE_DLQ!.metrics();
          if (!Number.isSafeInteger(backlogCount) || backlogCount < 0)
            throw new Error("Invalid dead-letter queue metrics");
          deadLetters = backlogCount;
        })
      : null,
  ]);
  const metrics = {
    requests: 0,
    errors: 0,
    empty_searches: 0,
    cache_hits: 0,
    cache_misses: 0,
    avg_latency_ms: 0,
    revalidation_failures: 0,
    pending_jobs: 0,
    recovery_jobs: 0,
    legacy_recovery_jobs: 0,
    failed_jobs: 0,
    oldest_job_age_seconds: 0,
    oldest_recovery_age_seconds: 0,
  };
  let routes: unknown[] = [],
    durableProviders: unknown[] = [];
  if (d1.ok) {
    try {
      const [rows, jobs, counters] = await Promise.all([
        env.DB.prepare(
          `SELECT route,method,status_class,SUM(requests) AS requests,SUM(latency_ms) AS latency_ms,MAX(max_latency_ms) AS max_latency_ms
          FROM route_metrics WHERE hour>=? GROUP BY route,method,status_class`,
        )
          .bind(Math.floor(Date.now() / 3600_000) - 23)
          .all<any>(),
        env.DB.prepare(
          `SELECT SUM(CASE WHEN status IN ('pending','retrying') THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN status='recovery_required' THEN 1 ELSE 0 END) AS recovery,
            SUM(CASE WHEN status='recovery_required' AND legacy_queued_at IS NOT NULL THEN 1 ELSE 0 END) AS legacy_recovery,
            SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
            MIN(CASE WHEN status IN ('pending','retrying') THEN COALESCE(first_queued_at,queued_at) END) AS oldest,
            MIN(CASE WHEN status='recovery_required' THEN COALESCE(legacy_queued_at,first_queued_at,queued_at) END) AS oldest_recovery FROM jobs`,
        ).first<any>(),
        env.DB.prepare(
          "SELECT value FROM counters WHERE name='revalidation_failures'",
        ).first<{ value: number }>(),
      ]);
      let latency = 0;
      for (const row of rows.results) {
        if (row.method === "CACHE") {
          if (row.route === "hit") metrics.cache_hits += row.requests;
          else if (row.route === "miss") metrics.cache_misses += row.requests;
        } else if (row.method === "OUTCOME") {
          if (row.route === "empty_search")
            metrics.empty_searches += row.requests;
        } else if (row.method !== "PROVIDER") {
          metrics.requests += row.requests;
          latency += row.latency_ms;
          if (row.status_class >= 5) metrics.errors += row.requests;
        }
      }
      metrics.avg_latency_ms = metrics.requests
        ? Math.round(latency / metrics.requests)
        : 0;
      metrics.pending_jobs = jobs?.pending ?? 0;
      metrics.recovery_jobs = jobs?.recovery ?? 0;
      metrics.legacy_recovery_jobs = jobs?.legacy_recovery ?? 0;
      metrics.failed_jobs = jobs?.failed ?? 0;
      metrics.oldest_job_age_seconds = jobs?.oldest
        ? Math.max(0, Math.floor((Date.now() - jobs.oldest) / 1000))
        : 0;
      metrics.oldest_recovery_age_seconds = jobs?.oldest_recovery
        ? Math.max(0, Math.floor((Date.now() - jobs.oldest_recovery) / 1000))
        : 0;
      metrics.revalidation_failures = counters?.value ?? 0;
      routes = rows.results.filter(
        (row) => !["CACHE", "OUTCOME", "PROVIDER"].includes(row.method),
      );
      durableProviders = rows.results.filter(
        (row) => row.method === "PROVIDER",
      );
    } catch {
      d1.ok = false;
      d1.error = "Service metadata could not be read";
    }
  }
  // A nonempty queue can briefly omit its oldest timestamp. That is unknown
  // age, not a failed probe or evidence of an overdue message.
  const oldestTimestamp = Number(queueMetrics?.oldestMessageTimestamp);
  const oldestMessageAge = !queueMetrics
    ? null
    : queueMetrics.backlogCount === 0
      ? 0
      : Number.isFinite(oldestTimestamp) && oldestTimestamp > 0
        ? Math.max(0, Math.floor((Date.now() - oldestTimestamp) / 1000))
        : null;
  // The DLQ holds historical deliveries even after a job recovers. Report
  // it separately so it cannot inflate current backlog or hide overdue work.
  const warnings = [
    ...(deadLetterProbe && !deadLetterProbe.ok
      ? ["Dead-letter queue metrics are unavailable"]
      : deadLetters
        ? [
            "Failed deliveries are retained for review. Some jobs may already have recovered.",
          ]
        : []),
    ...(queueMetrics &&
    queueMetrics.backlogCount > 0 &&
    oldestMessageAge === null
      ? ["Queue backlog age is temporarily unavailable"]
      : []),
    ...(metrics.recovery_jobs > 0
      ? [
          "Expired verification records await bounded recovery; these are not confirmed queued messages",
        ]
      : []),
  ];
  const queue = {
    ...queueProbe,
    probe_ok: queueProbe.ok,
    ok:
      d1.ok &&
      queueProbe.ok &&
      (oldestMessageAge === null || oldestMessageAge < 1800) &&
      metrics.oldest_job_age_seconds < 1800,
    backlog_count: queueMetrics?.backlogCount ?? null,
    dead_letter_count: deadLetterProbe?.ok ? deadLetters : null,
    backlog_bytes: queueMetrics?.backlogBytes ?? null,
    oldest_message_age_seconds: oldestMessageAge,
    recovery_pending: metrics.recovery_jobs,
    reason: !queueProbe.ok
      ? "queue metrics unavailable"
      : metrics.oldest_job_age_seconds >= 1800 ||
          (oldestMessageAge !== null && oldestMessageAge >= 1800)
        ? "verification jobs overdue"
        : null,
    warning: warnings.length ? warnings.join(". ") : null,
    observed_via: "Cloudflare Queue.metrics() and durable verification records",
  };
  return {
    status: d1.ok && kv.ok && queue.ok ? "ok" : "degraded",
    version: "2.4.1",
    checked_at: new Date().toISOString(),
    dependencies: { d1, kv, queue },
    metrics,
    metric_window:
      "last 24 hourly buckets; revalidation_failures is cumulative",
    routes,
    providers: durableProviders,
    instance_provider_observations: providers,
  };
}
