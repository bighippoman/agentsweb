import { cancelInvalidRuns, liveRunGrant } from "./project-grant-policy.js";
import type { Env } from "./types.js";
import type { ResearchBudget, RunRow } from "./project-types.js";
import { hash } from "./content.js";

export class ProjectError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export const bounded = (
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
) =>
  typeof raw === "number" && Number.isFinite(raw)
    ? Math.max(min, Math.min(max, Math.floor(raw)))
    : fallback;
export function budgetFor(
  env: Env,
  raw: any = {},
  fallback?: ResearchBudget,
): ResearchBudget {
  const sourceMax = bounded(Number(env.PROJECT_MAX_RUN_SOURCES), 24, 1, 24),
    secondsMax = bounded(Number(env.PROJECT_MAX_RUN_SECONDS), 300, 30, 300),
    aiMax = bounded(Number(env.PROJECT_MAX_RUN_AI_TOKENS), 32000, 0, 32000);
  return {
    max_sources: bounded(
      raw?.max_sources,
      Math.min(fallback?.max_sources ?? 12, sourceMax),
      1,
      sourceMax,
    ),
    max_seconds: bounded(
      raw?.max_seconds,
      Math.min(fallback?.max_seconds ?? 180, secondsMax),
      30,
      secondsMax,
    ),
    max_ai_tokens: bounded(
      raw?.max_ai_tokens,
      Math.min(fallback?.max_ai_tokens ?? 16000, aiMax),
      0,
      aiMax,
    ),
  };
}
export async function dailyReserve(
  env: Env,
  kind: string,
  amount: number,
  limit: number,
): Promise<boolean> {
  if (amount < 0 || amount > limit) return false;
  const day = new Date().toISOString().slice(0, 10);
  return !!(await env.DB.prepare(
    `INSERT INTO research_daily_budget(day,kind,used) SELECT ?,?,? WHERE ?<=?
    ON CONFLICT(day,kind) DO UPDATE SET used=used+excluded.used WHERE used+excluded.used<=? RETURNING used`,
  )
    .bind(day, kind, amount, amount, limit, limit)
    .first());
}
export async function projectRateLimit(
  env: Env,
  ip: string,
  action: string,
  limit: number,
): Promise<boolean> {
  const hour = Math.floor(Date.now() / 3600_000),
    key = `project:${action}:${hour}:${(await hash(`${hour}:${ip}`)).slice(0, 32)}`;
  return !!(await env.DB.prepare(
    "INSERT INTO limits(key,count,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count<? RETURNING count",
  )
    .bind(key, (hour + 2) * 3600_000, limit)
    .first());
}
export async function reserveRun(
  env: Env,
  run: RunRow,
  kind: "fetches" | "searches" | "model_tokens",
  amount = 1,
): Promise<boolean> {
  const limits = JSON.parse(run.limits) as ResearchBudget;
  const cap =
    kind === "fetches"
      ? limits.max_sources
      : kind === "searches"
        ? 6
        : limits.max_ai_tokens;
  const column = `${kind}_used`;
  const reserved = await env.DB.prepare(
    `UPDATE research_runs SET ${column}=${column}+?,updated_at=? WHERE id=? AND status='running' AND ${column}+?<=? AND deadline_at>? AND ${liveRunGrant("research_runs")} RETURNING id`,
  )
    .bind(amount, Date.now(), run.id, amount, cap, Date.now(), Date.now())
    .first();
  if (!reserved) return false;
  const daily =
    kind === "model_tokens"
      ? bounded(Number(env.PROJECT_DAILY_AI_TOKENS), 250000, 0, 1000000)
      : kind === "fetches"
        ? bounded(Number(env.PROJECT_DAILY_SOURCES), 300, 1, 1000)
        : 120;
  if (!(await dailyReserve(env, kind, amount, daily))) return false;
  return true;
}
export async function canWork(env: Env, runId: string): Promise<RunRow | null> {
  const run = await env.DB.prepare("SELECT * FROM research_runs WHERE id=?")
    .bind(runId)
    .first<RunRow>();
  if (!run || !["queued", "running"].includes(run.status)) return null;
  if (run.agent_grant_id) {
    const active = await env.DB.prepare(
      `SELECT id FROM research_runs r WHERE id=? AND ${liveRunGrant("r")}`,
    )
      .bind(run.id, Date.now())
      .first();
    if (!active) {
      await env.DB.batch(cancelInvalidRuns(env, run.project_id));
      return null;
    }
  }
  if (run.deadline_at !== null && run.deadline_at < Date.now()) {
    await env.DB.prepare(
      "UPDATE research_runs SET status='budget_exhausted',error='Run time budget exhausted',updated_at=? WHERE id=? AND status IN ('queued','running')",
    )
      .bind(Date.now(), runId)
      .run();
    return null;
  }
  return run;
}
