import { isDatabaseError } from "./d1.js";
import { processProjectTask } from "./project-engine.js";
import type { ResearchQueueMessage } from "./project-types.js";
import { fetchDocument } from "./retrieval.js";
import { refreshFailed, removal } from "./store.js";
import { publicUrl } from "./transport.js";
import type { Env } from "./types.js";
import { normalizeUrl } from "./url-identity.js";
import { watchFailureStatement } from "./watch.js";

// Three retries plus the first delivery. Keep this in sync with wrangler.toml.
const lastAttempt = 4;

function backoff(attempt: number): number {
  // Wait past a project task's 60s lease, then spread retries over 30s.
  // 61–90, 121–150 and 241–270s leave room in the 15-minute refresh lease.
  const exponent = Math.min(2, Math.max(0, attempt - 1));
  return 60 * 2 ** exponent + 1 + Math.floor(Math.random() * 30);
}

// A delayed delivery must not complete or fail a replacement lease. Messages
// sent before queuedAt was introduced still follow the original URL contract.
const activeLease = "queued_at=? AND status IN ('pending','retrying')";

async function refresh(
  env: Env,
  url: string,
  queuedAt: number | undefined,
  attempt: number,
): Promise<"ack" | "retry"> {
  const attemptedAt = Date.now();
  if (queuedAt !== undefined) {
    const current = await env.DB.prepare(
      `SELECT 1 FROM jobs WHERE url=? AND ${activeLease}`,
    )
      .bind(url, queuedAt)
      .first();
    if (!current) return "ack";
  }
  const removed = publicUrl(url) || (await removal(env, url));
  if (!removed) {
    // Only origin failures should update document freshness and watch state.
    // Failure accounting itself can throw if D1 is overloaded.
    const result = await fetchDocument(env, url, {
      maxAge: 0,
      recordAccess: false,
    }).catch((error) => {
      if (isDatabaseError(error)) throw error;
      return null;
    });
    if (!result) {
      const terminal = attempt >= lastAttempt;
      await refreshFailed(env, url, terminal, attemptedAt, queuedAt);
      return terminal ? "ack" : "retry";
    }
  }
  const finish = env.DB.prepare(
    `UPDATE jobs SET status=?,updated_at=?,last_error=? WHERE url=?${queuedAt === undefined ? "" : " AND " + activeLease}`,
  ).bind(
    removed ? "failed" : "complete",
    Date.now(),
    removed,
    url,
    ...(queuedAt === undefined ? [] : [queuedAt]),
  );
  if (removed) {
    await env.DB.batch([
      watchFailureStatement(env, url, removed, attemptedAt, queuedAt),
      finish,
    ]);
  } else {
    await finish.run();
  }
  return "ack";
}

export async function handleQueue(
  batch: MessageBatch<ResearchQueueMessage>,
  env: Env,
): Promise<void> {
  for (const message of batch.messages) {
    const { body, attempts = 1 } = message;
    if (!body || typeof body !== "object") {
      message.ack();
      continue;
    }
    const project = "type" in body;
    try {
      if (project) {
        if (
          body.type === "project_task" &&
          typeof body.task_id === "string" &&
          /^[a-f0-9-]{36}$/.test(body.task_id)
        )
          await processProjectTask(env, body.task_id);
      } else if (
        typeof body.url === "string" &&
        !publicUrl(body.url) &&
        (body.queuedAt === undefined || Number.isSafeInteger(body.queuedAt))
      ) {
        const result = await refresh(
          env,
          normalizeUrl(body.url),
          body.queuedAt,
          attempts,
        );
        if (result === "retry") {
          message.retry({ delaySeconds: 120 });
          continue;
        }
      }
      message.ack();
    } catch (error) {
      // Retry only this message, even on the last attempt so the queue can
      // dead-letter it. Never issue another database write from this handler.
      const database = isDatabaseError(error);
      const delaySeconds = project && !database ? 30 : backoff(attempts);
      message.retry({ delaySeconds });
      console.warn(
        JSON.stringify({
          event: "queue.retry",
          reason: database ? "database" : "processing",
          kind: project ? "project_task" : "refresh",
          attempts,
          delaySeconds,
        }),
      );
    }
  }
}
