import type { Env } from "./types.js";
import type {
  ProjectRow,
  ResearchPlan,
  RunRow,
  CellRow,
  ProposalRow,
  ResearchBudget,
} from "./project-types.js";
import { hash } from "./content.js";
import { publicUrl } from "./transport.js";
import { normalizeUrl } from "./url-identity.js";
import {
  ProjectError,
  budgetFor,
  dailyReserve,
  bounded,
} from "./project-budget.js";
import { readEvidence, evidenceIsAvailable } from "./project-evidence.js";

export const iso = (time: number | null) =>
  time === null ? null : new Date(time).toISOString();
export const capability = () =>
  [...crypto.getRandomValues(new Uint8Array(32))]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
export const parsePlan = (project: ProjectRow) =>
  JSON.parse(project.plan) as ResearchPlan;
export const projectRow = (env: Env, id: string) =>
  env.DB.prepare("SELECT * FROM research_projects WHERE id=?")
    .bind(id)
    .first<ProjectRow>();
export function textField(
  raw: unknown,
  name: string,
  max: number,
  required = false,
): string {
  if (typeof raw !== "string") {
    if (required) throw new ProjectError(`${name} is required`);
    return "";
  }
  const text = raw.trim();
  if (
    (required && !text) ||
    text.length > max ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)
  )
    throw new ProjectError(`Invalid ${name}`);
  return text;
}
export function sourceUrls(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (
    !Array.isArray(raw) ||
    raw.length > 24 ||
    raw.some((value) => typeof value !== "string" || publicUrl(value))
  )
    throw new ProjectError("Preferred sources must be up to 24 public URLs");
  return [...new Set(raw.map(normalizeUrl))];
}
export async function authorizeProject(
  env: Env,
  id: string,
  authorization: string | null,
) {
  const token = authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if (!token) throw new ProjectError("Project capability required", 401);
  const project = await projectRow(env, id);
  if (!project) throw new ProjectError("Project capability required", 401);
  const digest = await hash(token);
  if (project.token_hash === digest)
    return { project, access: "editor" as const };
  const share = await env.DB.prepare(
    "SELECT id FROM research_shares WHERE project_id=? AND token_hash=? AND revoked_at IS NULL",
  )
    .bind(id, digest)
    .first();
  if (share) return { project, access: "viewer" as const };
  throw new ProjectError("Project capability required", 401);
}
export async function createProject(env: Env, input: any) {
  const question = textField(input?.question, "question", 2000, true),
    name = textField(input?.name ?? question.slice(0, 100), "name", 100, true);
  const requirements = textField(input?.requirements, "requirements", 8000),
    notes = textField(input?.notes, "notes", 8000),
    sources = sourceUrls(input?.preferred_sources);
  if (!(await dailyReserve(env, "projects", 1, 50)))
    throw new ProjectError("Daily project creation budget reached", 429);
  const id = crypto.randomUUID(),
    token = capability(),
    now = Date.now();
  const plan: ResearchPlan = {
    entities: [],
    criteria: [],
    status: "needs_input",
    method: "user",
    limitations: [],
  };
  await env.DB.prepare(
    "INSERT INTO research_projects(id,name,question,requirements,notes,preferred_sources,token_hash,plan,budget,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
  )
    .bind(
      id,
      name,
      question,
      requirements,
      notes,
      JSON.stringify(sources),
      await hash(token),
      JSON.stringify(plan),
      JSON.stringify(budgetFor(env, input?.budget)),
      now,
      now,
    )
    .run();
  return {
    project: await projectSnapshot(env, (await projectRow(env, id))!, "editor"),
    token,
  };
}
export async function updateProject(env: Env, project: ProjectRow, input: any) {
  if (
    input?.expected_revision !== undefined &&
    input.expected_revision !== project.revision
  )
    throw new ProjectError("Project changed; reload before editing", 409);
  const name =
    input?.name === undefined
      ? project.name
      : textField(input.name, "name", 100, true);
  const requirements =
    input?.requirements === undefined
      ? project.requirements
      : textField(input.requirements, "requirements", 8000);
  const notes =
    input?.notes === undefined
      ? project.notes
      : textField(input.notes, "notes", 8000);
  const sources =
    input?.preferred_sources === undefined
      ? project.preferred_sources
      : JSON.stringify(sourceUrls(input.preferred_sources));
  const budget = JSON.stringify(
    budgetFor(env, input?.budget, JSON.parse(project.budget)),
  );
  if (
    input?.watch_enabled !== undefined &&
    typeof input.watch_enabled !== "boolean"
  )
    throw new ProjectError("watch_enabled must be boolean");
  const enabled =
    input?.watch_enabled === undefined
      ? project.watch_enabled
      : Number(input.watch_enabled);
  const result = await env.DB.prepare(
    "UPDATE research_projects SET name=?,requirements=?,notes=?,preferred_sources=?,budget=?,watch_enabled=?,watch_paused=CASE WHEN ?=1 THEN 0 ELSE watch_paused END,revision=revision+1,updated_at=? WHERE id=? AND revision=? RETURNING id",
  )
    .bind(
      name,
      requirements,
      notes,
      sources,
      budget,
      enabled,
      input?.watch_enabled === true ? 1 : 0,
      Date.now(),
      project.id,
      project.revision,
    )
    .first();
  if (!result)
    throw new ProjectError("Project changed; reload before editing", 409);
  if (enabled)
    await env.DB.prepare(
      "UPDATE documents SET next_refresh_at=MIN(COALESCE(next_refresh_at,?),?) WHERE url IN (SELECT url FROM research_snapshots WHERE project_id=?)",
    )
      .bind(Date.now(), Date.now(), project.id)
      .run();
  return projectSnapshot(env, (await projectRow(env, project.id))!, "editor");
}
export async function savePlan(
  env: Env,
  project: ProjectRow,
  input: any,
  accepted: boolean,
) {
  if (
    !Array.isArray(input?.entities) ||
    !Array.isArray(input?.criteria) ||
    input.entities.length > 6 ||
    input.criteria.length > 6 ||
    (accepted && (!input.entities.length || !input.criteria.length))
  )
    throw new ProjectError("Plan requires 1–6 alternatives and 1–6 criteria");
  const previous = parsePlan(project);
  const entities = input.entities.map((row: any) => ({
    id:
      previous.entities.find((e) => e.id === row.id && e.name === row.name)
        ?.id ?? crypto.randomUUID(),
    name: textField(row?.name, "alternative name", 100, true),
    ...(row?.url ? { url: sourceUrls([row.url])[0] } : {}),
  }));
  const criteria = input.criteria.map((row: any) => ({
    id:
      previous.criteria.find(
        (c) =>
          c.id === row.id &&
          c.name === row.name &&
          c.description === (row.description ?? ""),
      )?.id ?? crypto.randomUUID(),
    name: textField(row?.name, "criterion name", 100, true),
    description: textField(row?.description, "criterion description", 400),
  }));
  if (
    new Set(entities.map((e: any) => e.name.toLowerCase())).size !==
      entities.length ||
    new Set(criteria.map((c: any) => c.name.toLowerCase())).size !==
      criteria.length
  )
    throw new ProjectError(
      "Alternatives and criteria must have distinct names",
    );
  const active = await env.DB.prepare(
    "SELECT id FROM research_runs WHERE project_id=? AND status IN ('queued','running','paused')",
  )
    .bind(project.id)
    .first();
  if (active)
    throw new ProjectError(
      "Cancel the current run before changing its plan",
      409,
    );
  const populated = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM research_cells WHERE project_id=? AND revision>0",
  )
    .bind(project.id)
    .first<{ n: number }>();
  if (
    populated?.n &&
    JSON.stringify({ entities, criteria }) !==
      JSON.stringify({
        entities: previous.entities,
        criteria: previous.criteria,
      })
  )
    throw new ProjectError(
      "This project already has findings. Create a new project to change its comparison structure safely.",
      409,
    );
  const plan: ResearchPlan = {
    entities,
    criteria,
    status: accepted
      ? "accepted"
      : input.status === "needs_input"
        ? "needs_input"
        : "draft",
    method: accepted
      ? "user"
      : input.method === "model"
        ? "model"
        : "heuristic",
    limitations: Array.isArray(input.limitations)
      ? input.limitations
          .slice(0, 5)
          .map((s: unknown) => textField(s, "limitation", 500))
      : [],
  };
  const serialized = JSON.stringify(plan),
    now = Date.now();
  const noActive =
    "NOT EXISTS(SELECT 1 FROM research_runs WHERE project_id=? AND status IN ('queued','running','paused'))";
  const acceptedGuard = `EXISTS(SELECT 1 FROM research_projects WHERE id=? AND revision=? AND plan=?) AND ${noActive}`;
  const guardArgs = [project.id, project.revision + 1, serialized, project.id];
  const statements = [
    env.DB.prepare(
      `UPDATE research_projects SET plan=?,plan_revision=plan_revision+1,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND ${noActive}`,
    ).bind(serialized, now, project.id, project.revision, project.id),
  ];
  if (accepted) {
    statements.push(
      env.DB.prepare(
        `DELETE FROM research_cells WHERE project_id=? AND revision=0 AND ${acceptedGuard}`,
      ).bind(project.id, ...guardArgs),
    );
    statements.push(
      ...entities.flatMap((entity: any) =>
        criteria.map((criterion: any) =>
          env.DB.prepare(
            `INSERT INTO research_cells(id,project_id,entity_id,criterion_id,updated_at) SELECT ?,?,?,?,? WHERE ${acceptedGuard} ON CONFLICT(project_id,entity_id,criterion_id) DO NOTHING`,
          ).bind(
            crypto.randomUUID(),
            project.id,
            entity.id,
            criterion.id,
            now,
            ...guardArgs,
          ),
        ),
      ),
    );
  }
  const result = await env.DB.batch(statements);
  if (!result[0].meta.changes)
    throw new ProjectError(
      "Project changed or a run started; reload before editing",
      409,
    );
  return plan;
}
export async function runView(env: Env, run: RunRow | null) {
  if (!run) return null;
  const planRow = await projectRow(env, run.project_id),
    plan = planRow ? parsePlan(planRow) : { criteria: [], entities: [] };
  const tasks = await env.DB.prepare(
    "SELECT status,phase,COUNT(*) AS n FROM research_tasks WHERE run_id=? GROUP BY status,phase",
  )
    .bind(run.id)
    .all<{ status: string; phase: string; n: number }>();
  const total = tasks.results.reduce((n, row) => n + row.n, 0),
    completed = tasks.results
      .filter((r) => r.status === "complete")
      .reduce((n, row) => n + row.n, 0);
  const reservations = await env.DB.prepare(
    "SELECT COALESCE(SUM(reserved),0) AS n FROM research_ai_reservations WHERE run_id=? AND settled=0",
  )
    .bind(run.id)
    .first<{ n: number }>();
  return {
    id: run.id,
    status: run.status,
    completed_tasks: completed,
    total_tasks: total,
    completed_cells: completed * plan.criteria.length,
    total_cells: plan.entities.length * plan.criteria.length,
    fetches_used: run.fetches_used,
    searches_used: run.searches_used,
    model_tokens_used: run.model_tokens_used,
    model_tokens_reserved: reservations?.n ?? 0,
    actual_input_tokens: run.actual_input_tokens,
    actual_output_tokens: run.actual_output_tokens,
    limits: {
      ...JSON.parse(run.limits),
      max_searches: 6,
      token_accounting:
        "actual usage when reported; otherwise conservative reservation",
    },
    estimated_model_cost_usd: Number(
      (
        (run.actual_input_tokens * 0.293 + run.actual_output_tokens * 2.253) /
        1000000
      ).toFixed(6),
    ),
    cost_note:
      "Estimate from reported generation tokens; not a bill. Unreported usage and reranking charges may be additional.",
    phases: tasks.results,
    ...(run.error ? { error: run.error } : {}),
    started_at: iso(run.started_at),
    updated_at: iso(run.updated_at),
  };
}
export async function projectSnapshot(
  env: Env,
  project: ProjectRow,
  access: "editor" | "viewer",
) {
  const [cells, proposals, run, shares] = await Promise.all([
    env.DB.prepare(
      "SELECT * FROM research_cells WHERE project_id=? ORDER BY rowid LIMIT 36",
    )
      .bind(project.id)
      .all<CellRow>(),
    env.DB.prepare(
      "SELECT * FROM research_proposals WHERE project_id=? ORDER BY created_at DESC LIMIT 100",
    )
      .bind(project.id)
      .all<ProposalRow>(),
    env.DB.prepare(
      "SELECT * FROM research_runs WHERE project_id=? ORDER BY started_at DESC LIMIT 1",
    )
      .bind(project.id)
      .first<RunRow>(),
    access === "editor"
      ? env.DB.prepare(
          "SELECT id,created_at,revoked_at FROM research_shares WHERE project_id=? ORDER BY created_at DESC LIMIT 20",
        )
          .bind(project.id)
          .all<any>()
      : Promise.resolve({ results: [] }),
  ]);
  const available = new Map<string, Promise<boolean>>();
  const supports = (raw: string) => {
    const ids = JSON.parse(raw) as string[];
    return Promise.all(
      ids.map((id) => {
        if (!available.has(id))
          available.set(
            id,
            readEvidence(env, project.id, id, false).then(
              (e) => !!e?.available,
            ),
          );
        return available.get(id)!;
      }),
    ).then((values) => values.every(Boolean));
  };
  const visibleCells = await Promise.all(
    cells.results.map(async (row) => {
      const valid = await supports(row.evidence_ids);
      return {
        id: row.id,
        entity_id: row.entity_id,
        criterion_id: row.criterion_id,
        value: valid ? row.value : "",
        status: valid ? row.status : "unavailable",
        method: row.method,
        evidence_ids: JSON.parse(row.evidence_ids),
        revision: row.revision,
        updated_at: iso(row.updated_at),
        last_checked_at: iso(row.last_checked_at),
        pending_proposal_count: proposals.results.filter(
          (p) => p.cell_id === row.id && p.status === "pending",
        ).length,
      };
    }),
  );
  const visibleProposals = await Promise.all(
    proposals.results.map(async (row) => ({
      id: row.id,
      cell_id: row.cell_id,
      status: row.status,
      old_value: (await supports(row.old_evidence_ids)) ? row.old_value : "",
      new_value: (await supports(row.new_evidence_ids)) ? row.new_value : "",
      old_evidence_ids: JSON.parse(row.old_evidence_ids),
      new_evidence_ids: JSON.parse(row.new_evidence_ids),
      base_revision: row.base_revision,
      reason: row.reason,
      created_at: iso(row.created_at),
    })),
  );
  const plan = parsePlan(project);
  return {
    id: project.id,
    name: project.name,
    question: project.question,
    requirements: project.requirements,
    ...(access === "editor" ? { notes: project.notes } : {}),
    preferred_sources: JSON.parse(project.preferred_sources),
    budget: JSON.parse(project.budget),
    revision: project.revision,
    created_at: iso(project.created_at),
    updated_at: iso(project.updated_at),
    watch_enabled: !!project.watch_enabled,
    watch_paused: !!project.watch_paused,
    plan,
    entities: plan.entities,
    criteria: plan.criteria,
    cells: visibleCells,
    run: await runView(env, run),
    proposals: visibleProposals,
    ...(access === "editor"
      ? {
          shares: shares.results.map((s) => ({
            id: s.id,
            created_at: iso(s.created_at),
            revoked_at: iso(s.revoked_at),
          })),
        }
      : {}),
    access,
  };
}
export async function reviewProposal(
  env: Env,
  project: ProjectRow,
  input: any,
) {
  if (
    !["accept", "dismiss"].includes(input?.action) ||
    typeof input?.proposal_id !== "string"
  )
    throw new ProjectError("A proposal and review action are required");
  const proposal = await env.DB.prepare(
    "SELECT * FROM research_proposals WHERE id=? AND project_id=?",
  )
    .bind(input.proposal_id, project.id)
    .first<ProposalRow>();
  if (!proposal) throw new ProjectError("Proposal not found", 404);
  const cell = await env.DB.prepare(
    "SELECT * FROM research_cells WHERE id=? AND project_id=?",
  )
    .bind(proposal.cell_id, project.id)
    .first<CellRow>();
  if (!cell) throw new ProjectError("Cell not found", 404);
  if (proposal.status !== "pending")
    throw new ProjectError("Proposal was already reviewed", 409);
  if (input.action === "accept") {
    if (
      cell.revision !== proposal.base_revision ||
      (input.expected_revision !== undefined &&
        input.expected_revision !== cell.revision)
    )
      throw new ProjectError("Finding changed; this proposal is stale", 409);
    if (
      !(await evidenceIsAvailable(
        env,
        project.id,
        JSON.parse(proposal.new_evidence_ids),
      ))
    )
      throw new ProjectError("Proposed evidence is unavailable", 451);
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE research_cells SET value=?,status=?,method=?,evidence_ids=?,revision=revision+1,last_review_id=?,updated_at=? WHERE id=? AND project_id=? AND revision=?
        AND EXISTS(SELECT 1 FROM research_proposals WHERE id=? AND status='pending')`,
      ).bind(
        proposal.new_value,
        proposal.new_status,
        proposal.new_method,
        proposal.new_evidence_ids,
        proposal.id,
        Date.now(),
        cell.id,
        project.id,
        proposal.base_revision,
        proposal.id,
      ),
      env.DB.prepare(
        `UPDATE research_proposals SET status='accepted',reviewed_at=? WHERE id=? AND status='pending' AND EXISTS(SELECT 1 FROM research_cells WHERE id=? AND last_review_id=? AND revision=?)`,
      ).bind(
        Date.now(),
        proposal.id,
        cell.id,
        proposal.id,
        proposal.base_revision + 1,
      ),
    ]);
    if (!results[0].meta.changes)
      throw new ProjectError("Finding changed; this proposal is stale", 409);
  } else
    await env.DB.prepare(
      "UPDATE research_proposals SET status='dismissed',reviewed_at=? WHERE id=? AND status='pending'",
    )
      .bind(Date.now(), proposal.id)
      .run();
  const snapshot = await projectSnapshot(
    env,
    (await projectRow(env, project.id))!,
    "editor",
  );
  return {
    cell: snapshot.cells.find((row) => row.id === cell.id),
    proposal: snapshot.proposals.find((row) => row.id === proposal.id),
  };
}
