import {
  cancelInvalidRuns,
  liveRunGrant,
  type AgentGrant,
} from "./project-grant-policy.js";
import type { Env, Document } from "./types.js";
import type {
  RunRow,
  TaskRow,
  ProjectRow,
  SnapshotRow,
  CellRow,
  Entity,
  Criterion,
  EvidenceRow,
  CellStatus,
  CellMethod,
} from "./project-types.js";
import { projectRow, parsePlan, runView } from "./project-core.js";
import {
  ProjectError,
  budgetFor,
  bounded,
  reserveRun,
  canWork,
} from "./project-budget.js";
import {
  saveSnapshot,
  saveEvidence,
  excerptCandidates,
  normalizeQuote,
  stableId,
  numericClaimsSupported,
  evidenceRelevant,
} from "./project-evidence.js";
import { generateObject, SYNTHESIS_INSTRUCTION } from "./project-model.js";
import { fetchDocument } from "./retrieval.js";
import { webSearch } from "./search.js";
import { removal } from "./store.js";
import { publicUrl } from "./transport.js";
import { normalizeUrl } from "./url-identity.js";

type TaskState = {
  urls?: string[];
  source_quota?: number;
  cursor?: number;
  snapshot_ids?: string[];
  failures?: number;
};
export function relevantSourceLinks(
  markdown: string,
  originUrl: string,
  criteria: Criterion[],
  entity?: Entity,
): string[] {
  const origin = new URL(originUrl);
  const domain = origin.hostname.split(".").slice(-2).join(".");
  const [brand, suffix] = domain.split(".");
  const entityTerms: string[] =
    entity?.name.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  // Sibling documentation hosts are permitted only for a brand explicitly
  // named in the accepted entity. Do not generalize this to shared hosting,
  // arbitrary subdomains, or unknown/multipart public suffixes.
  const corporateDomain =
    /^(?:com|org|net|io|dev|app|ai)$/.test(suffix ?? "") &&
    entityTerms.includes(brand) &&
    !/^(?:workers\.dev|pages\.dev|github\.io|gitlab\.io|netlify\.app|vercel\.app|web\.app|firebaseapp\.com|blogspot\.com|wordpress\.com)$/.test(
      domain,
    )
      ? domain
      : null;
  const productTerms = corporateDomain
    ? entityTerms.filter((term) => term !== brand && term !== suffix)
    : [];
  let terms = criteria.flatMap(
    (criterion) => criterion.name.toLowerCase().match(/[a-z]{3,}/g) ?? [],
  );
  const deployment = criteria.some((criterion) =>
    /deploy|ci\s*\/\s*cd/.test(criterion.name.toLowerCase()),
  );
  if (deployment) {
    // A deployment workflow is not a vendor's separate Workflows product.
    terms = terms.filter((term) => !/^workflows?$/.test(term));
    terms.push(
      "deploy",
      "deployment",
      "get-started",
      "getting-started",
      "quickstart",
    );
  }
  if (terms.some((term) => /pric|cost|budget/.test(term)))
    terms.push("pricing", "plans", "cost");
  if (terms.some((term) => /limit|runtime|quota|perform/.test(term)))
    terms.push("limits", "quotas", "runtime", "duration", "cpu", "memory");
  const candidates = [];
  for (const match of markdown.matchAll(/\[([^\]]{1,180})\]\(([^)\s]+)\)/g)) {
    try {
      const target = new URL(match[2], originUrl);
      const documentationSibling =
        corporateDomain &&
        new RegExp(
          `^(?:docs|documentation|developer|developers)\\.${corporateDomain.replaceAll(".", "\\.")}$`,
        ).test(target.hostname);
      const scopedCorporatePage =
        corporateDomain &&
        [corporateDomain, `www.${corporateDomain}`].includes(target.hostname) &&
        productTerms.length > 0 &&
        productTerms.every((term) =>
          target.pathname.toLowerCase().includes(term),
        );
      if (
        (target.origin !== origin.origin &&
          !documentationSibling &&
          !scopedCorporatePage) ||
        (origin.protocol === "https:" && target.protocol !== "https:") ||
        publicUrl(target.href) ||
        /\b(?:logout|login|signin|signup|checkout|account|admin|settings)\b/i.test(
          target.pathname,
        )
      )
        continue;
      const text = `${match[1]} ${target.pathname}`.toLowerCase();
      if (productTerms.some((term) => !text.includes(term))) continue;
      const topicTerms = [...new Set(terms)];
      const leaf =
        target.pathname
          .split("/")
          .filter(Boolean)
          .at(-1)
          ?.replace(/\.md$/, "") ?? "";
      const canonical = topicTerms.some(
        (term) => leaf === term || leaf === term + "s",
      );
      const score =
        topicTerms.reduce(
          (sum, term) => sum + (text.includes(term) ? 1 : 0),
          0,
        ) + (canonical ? 4 : 0);
      if (score) candidates.push({ url: normalizeUrl(target.href), score });
    } catch {}
  }
  return [
    ...new Set(
      candidates
        .sort((a, b) => b.score - a.score)
        .map((candidate) => candidate.url),
    ),
  ];
}
type Choice = {
  value: string;
  status: CellStatus;
  method: CellMethod;
  evidence: EvidenceRow[];
};
export async function enqueueTask(
  env: Env,
  id: string,
  delaySeconds = 0,
): Promise<boolean> {
  const now = Date.now();
  const claimed = await env.DB.prepare(
    `UPDATE research_tasks SET last_enqueued_at=? WHERE id=? AND status='pending'
    AND (last_enqueued_at IS NULL OR last_enqueued_at<?) AND EXISTS(SELECT 1 FROM research_runs r WHERE r.id=research_tasks.run_id AND r.status IN ('queued','running')) RETURNING id`,
  )
    .bind(now, id, now - 120000)
    .first();
  if (!claimed) return false;
  try {
    await env.REVALIDATE.send(
      { type: "project_task", task_id: id },
      { delaySeconds },
    );
    return true;
  } catch {
    await env.DB.prepare(
      "UPDATE research_tasks SET last_enqueued_at=NULL,error=? WHERE id=? AND last_enqueued_at=?",
    )
      .bind(
        "Queue delivery unavailable; scheduled recovery will retry",
        id,
        now,
      )
      .run();
    return false;
  }
}
export async function startRun(
  env: Env,
  project: ProjectRow,
  input: any = {},
  automatic = false,
  grant?: AgentGrant,
) {
  if (
    grant &&
    (grant.profile !== "runner" || grant.project_revision !== project.revision)
  )
    throw new ProjectError("Runner grant no longer valid", 403);
  const plan = parsePlan(project);
  if (
    plan.status !== "accepted" ||
    !plan.entities.length ||
    !plan.criteria.length
  )
    throw new ProjectError("Accept a research plan before running", 409);
  const existing = await env.DB.prepare(
    "SELECT * FROM research_runs WHERE project_id=? AND status IN ('queued','running','paused') LIMIT 1",
  )
    .bind(project.id)
    .first<RunRow>();
  if (existing) {
    if (grant && existing.agent_grant_id !== grant.id)
      throw new ProjectError("Another principal owns this run", 403);
    if (existing.status === "paused" && input.resume === true) {
      const remaining =
        JSON.parse(existing.limits).max_seconds * 1000 - existing.elapsed_ms;
      if (remaining <= 0)
        throw new ProjectError(
          "The paused run has no remaining time budget",
          409,
        );
      const resumed = await env.DB.prepare(
        `UPDATE research_runs SET status='queued',active_since=NULL,deadline_at=NULL,updated_at=?
          WHERE id=? AND status='paused' AND ${liveRunGrant("research_runs")} RETURNING id`,
      )
        .bind(Date.now(), existing.id, Date.now())
        .first();
      if (!resumed) throw new ProjectError("Run is no longer resumable", 409);
      if (!grant)
        await env.DB.prepare(
          "UPDATE research_projects SET watch_paused=0 WHERE id=?",
        )
          .bind(project.id)
          .run();
      const tasks = await env.DB.prepare(
        "SELECT id FROM research_tasks WHERE run_id=? AND status='pending'",
      )
        .bind(existing.id)
        .all<{ id: string }>();
      for (const task of tasks.results) await enqueueTask(env, task.id);
    }
    return runView(
      env,
      (await env.DB.prepare("SELECT * FROM research_runs WHERE id=?")
        .bind(existing.id)
        .first<RunRow>())!,
    );
  }
  if (input.resume)
    throw new ProjectError("There is no paused run to resume", 409);
  const day = new Date().toISOString().slice(0, 10),
    maxRuns = bounded(Number(env.PROJECT_DAILY_RUNS), 30, 1, 100);
  const limits = budgetFor(
      env,
      grant ? undefined : input.budget,
      JSON.parse(project.budget),
    ),
    id = crypto.randomUUID(),
    now = Date.now();
  try {
    // One transaction for the authorisation check, single-use receipt, daily
    // budget and tasks. A denied start must never consume research capacity.
    const create = env.DB.prepare(
      `INSERT INTO research_runs(id,project_id,plan_revision,status,limits,force_refresh,started_at,updated_at,agent_grant_id)
       SELECT ?,p.id,p.plan_revision,'queued',?,?,?,?,? FROM research_projects p
       WHERE p.id=? AND p.plan_revision=? AND p.plan=? AND json_extract(p.plan,'$.status')='accepted'
       AND NOT EXISTS(SELECT 1 FROM research_daily_budget WHERE day=? AND kind='runs' AND used>=?)
       AND (? IS NULL OR EXISTS(SELECT 1 FROM research_agent_grants g
          WHERE g.id=? AND g.project_id=p.id AND g.profile='runner' AND g.project_revision=p.revision
          AND p.revision=? AND g.revoked_at IS NULL AND g.expires_at>?))`,
    ).bind(
      id,
      JSON.stringify(limits),
      !grant && input.force_refresh === true ? 1 : 0,
      now,
      now,
      grant?.id ?? null,
      project.id,
      project.plan_revision,
      project.plan,
      day,
      maxRuns,
      grant?.id ?? null,
      grant?.id ?? null,
      project.revision,
      now,
    );
    const inserted = await env.DB.batch([
      create,
      env.DB.prepare(
        `INSERT INTO research_daily_budget(day,kind,used)
         SELECT ?,'runs',1 WHERE EXISTS(SELECT 1 FROM research_runs WHERE id=?)
         ON CONFLICT(day,kind) DO UPDATE SET used=used+1`,
      ).bind(day, id),
      ...plan.entities.map((entity) =>
        env.DB.prepare(
          `INSERT INTO research_tasks(id,run_id,entity_id,updated_at) SELECT ?,?,?,?
      WHERE EXISTS(SELECT 1 FROM research_runs WHERE id=? AND project_id=? AND plan_revision=?)`,
        ).bind(
          crypto.randomUUID(),
          id,
          entity.id,
          now,
          id,
          project.id,
          project.plan_revision,
        ),
      ),
      ...(grant
        ? []
        : [
            env.DB.prepare(
              `UPDATE research_projects SET last_watch_at=?,watch_paused=CASE WHEN ?=0 THEN 0 ELSE watch_paused END,updated_at=? WHERE id=?
        AND EXISTS(SELECT 1 FROM research_runs WHERE id=? AND project_id=?)`,
            ).bind(now, automatic ? 1 : 0, now, project.id, id, project.id),
          ]),
    ]);
    if (!inserted[0].meta.changes) {
      if (
        await env.DB.prepare(
          "SELECT 1 FROM research_daily_budget WHERE day=? AND kind='runs' AND used>=?",
        )
          .bind(day, maxRuns)
          .first()
      )
        throw new ProjectError("Daily research run budget reached", 429);
      throw new ProjectError(
        "Research plan changed; reload before starting",
        409,
      );
    }
  } catch (error) {
    const winner = await env.DB.prepare(
      "SELECT * FROM research_runs WHERE project_id=? AND status IN ('queued','running','paused')",
    )
      .bind(project.id)
      .first<RunRow>();
    if (winner) {
      if (grant && winner.agent_grant_id !== grant.id)
        throw new ProjectError("Another principal owns this run", 403);
      return runView(env, winner);
    }
    if (
      grant &&
      (await env.DB.prepare(
        "SELECT id FROM research_runs WHERE agent_grant_id=?",
      )
        .bind(grant.id)
        .first())
    )
      throw new ProjectError("This grant already started a run", 409);
    if (error instanceof ProjectError) throw error;
    throw new ProjectError("Run could not be created", 503);
  }
  const tasks = await env.DB.prepare(
    "SELECT id FROM research_tasks WHERE run_id=?",
  )
    .bind(id)
    .all<{ id: string }>();
  for (const task of tasks.results) await enqueueTask(env, task.id);
  return runView(
    env,
    (await env.DB.prepare("SELECT * FROM research_runs WHERE id=?")
      .bind(id)
      .first<RunRow>())!,
  );
}
export async function stopRun(
  env: Env,
  project: ProjectRow,
  cancel: boolean,
  grant?: AgentGrant,
) {
  const run = await env.DB.prepare(
    "SELECT * FROM research_runs WHERE project_id=? AND status IN ('queued','running','paused')",
  )
    .bind(project.id)
    .first<RunRow>();
  if (
    grant &&
    (cancel || grant.profile !== "runner" || run?.agent_grant_id !== grant.id)
  )
    throw new ProjectError("Only your own delegated run may be paused", 403);
  if (!grant)
    await env.DB.prepare(
      "UPDATE research_projects SET watch_paused=1,updated_at=? WHERE id=?",
    )
      .bind(Date.now(), project.id)
      .run();
  if (!run) return { run: null };
  const now = Date.now(),
    elapsed =
      run.elapsed_ms +
      (run.active_since ? Math.max(0, now - run.active_since) : 0);
  const changed = await env.DB.prepare(
    `UPDATE research_runs SET status=?,elapsed_ms=?,active_since=NULL,deadline_at=NULL,updated_at=?
    WHERE id=? AND status IN ('queued','running','paused') AND (?=1 OR ${liveRunGrant("research_runs")}) RETURNING id`,
  )
    .bind(
      cancel ? "cancelled" : "paused",
      elapsed,
      now,
      run.id,
      grant ? 0 : 1,
      now,
    )
    .first();
  if (!changed) throw new ProjectError("Run is no longer active", 409);
  if (cancel)
    await env.DB.prepare(
      "UPDATE research_tasks SET status='cancelled',lease_token=NULL,lease_until=NULL,updated_at=? WHERE run_id=? AND status IN ('pending','running')",
    )
      .bind(now, run.id)
      .run();
  else
    await env.DB.prepare(
      "UPDATE research_tasks SET last_enqueued_at=NULL WHERE run_id=? AND status='pending'",
    )
      .bind(run.id)
      .run();
  return {
    run: await runView(
      env,
      (await env.DB.prepare("SELECT * FROM research_runs WHERE id=?")
        .bind(run.id)
        .first<RunRow>())!,
    ),
  };
}
async function taskSignal(env: Env, run: RunRow) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined,
    stopped = false;
  const check = async () => {
    if (stopped) return;
    try {
      if (!(await canWork(env, run.id))) {
        controller.abort();
        return;
      }
    } catch {
      controller.abort();
      return;
    }
    if (!stopped) timer = setTimeout(check, 2000);
  };
  timer = setTimeout(check, 2000);
  return {
    signal: AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(
        Math.max(
          1,
          Math.min(45000, (run.deadline_at ?? Date.now() + 45000) - Date.now()),
        ),
      ),
    ]),
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort();
    },
  };
}
async function taskProgress(
  env: Env,
  task: TaskRow,
  token: string,
  state: TaskState,
  phase: string,
  complete = false,
) {
  await env.DB.prepare(
    `UPDATE research_tasks SET state=?,phase=?,status=?,lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL,error=NULL,updated_at=? WHERE id=? AND lease_token=?
    AND EXISTS(SELECT 1 FROM research_runs r WHERE r.id=research_tasks.run_id AND r.status IN ('queued','running','paused'))`,
  )
    .bind(
      JSON.stringify(state),
      phase,
      complete ? "complete" : "pending",
      Date.now(),
      task.id,
      token,
    )
    .run();
  if (!complete) await enqueueTask(env, task.id);
}
async function documentsForTask(env: Env, projectId: string, ids: string[]) {
  const result: Array<{ snapshot: SnapshotRow; markdown: string }> = [];
  for (const id of ids.slice(0, 4)) {
    const snapshot = await env.DB.prepare(
      "SELECT * FROM research_snapshots WHERE id=? AND project_id=?",
    )
      .bind(id, projectId)
      .first<SnapshotRow>();
    if (!snapshot || (await removal(env, snapshot.url))) continue;
    const markdown = await env.CACHE.get(snapshot.body_key);
    if (markdown) result.push({ snapshot, markdown });
  }
  return result;
}
async function collectChoices(
  env: Env,
  project: ProjectRow,
  run: RunRow,
  entity: Entity,
  sources: Awaited<ReturnType<typeof documentsForTask>>,
  signal: AbortSignal,
): Promise<Map<string, Choice>> {
  const criteria = parsePlan(project).criteria;
  const candidates = criteria.flatMap((criterion) =>
    sources.flatMap((source) =>
      excerptCandidates(source.markdown, criterion, {
        entityName: entity.name,
        entityUrl: entity.url,
        researchQuestion: project.question,
        requirements: project.requirements,
        sourceUrl: source.snapshot.url,
        sourceTitle: source.snapshot.title,
      })
        .slice(0, 2)
        .map((excerpt) => ({
          criterion_id: criterion.id,
          ...source,
          ...excerpt,
        })),
    ),
  );
  // Give each criterion a place before adding second-choice passages. A separate
  // reranker used to consume unreported reservations before answer evaluation.
  const pools = criteria.map((criterion) =>
    candidates
      .filter((candidate) => candidate.criterion_id === criterion.id)
      .sort((a, b) => b.score - a.score),
  );
  const selected: typeof candidates = [];
  for (let rank = 0; rank < 2; rank++) {
    for (const pool of pools) {
      if (pool[rank] && selected.length < 8) selected.push(pool[rank]);
    }
  }
  const model = selected.length
    ? await generateObject(
        env,
        project,
        SYNTHESIS_INSTRUCTION,
        {
          question: project.question,
          requirements: project.requirements,
          entity: entity.name,
          criteria,
          candidates: selected.map((c, i) => ({
            candidate_id: i,
            criterion_id: c.criterion_id,
            url: c.snapshot.url,
            title: c.snapshot.title,
            section: c.section,
            quote: c.text,
          })),
        },
        run,
        signal,
      )
    : null;
  const choices = new Map<string, Choice>();
  for (const criterion of criteria) {
    const own = candidates.filter((c) => c.criterion_id === criterion.id);
    const distinct = own
      .filter(
        (c, i, a) =>
          a.findIndex((p) => p.snapshot.url === c.snapshot.url) === i,
      )
      .slice(0, 2);
    const modelFinding = Array.isArray(model?.findings)
      ? model.findings.find((f: any) => f?.criterion_id === criterion.id)
      : null;
    let chosen: Array<{ candidate: (typeof selected)[number]; quote: string }> =
        [],
      value = "",
      method: CellMethod = "extractive",
      status: CellStatus = "supported";
    if (
      modelFinding &&
      typeof modelFinding.value === "string" &&
      modelFinding.value.length <= 450 &&
      Array.isArray(modelFinding.quotes) &&
      modelFinding.quotes.length > 0 &&
      modelFinding.quotes.length <= 2
    ) {
      for (const q of modelFinding.quotes) {
        const candidate = selected[q?.candidate_id];
        if (
          !candidate ||
          candidate.criterion_id !== criterion.id ||
          typeof q.quote !== "string" ||
          q.quote.length < 3 ||
          !candidate.text.includes(q.quote) ||
          !evidenceRelevant(q.quote, criterion, {
            entityName: entity.name,
            entityUrl: entity.url,
            researchQuestion: project.question,
            requirements: project.requirements,
            sourceUrl: candidate.snapshot.url,
            sourceTitle: candidate.snapshot.title,
            section: candidate.section,
          })
        ) {
          chosen = [];
          break;
        }
        chosen.push({ candidate, quote: q.quote });
      }
      const firstSource = chosen[0]?.candidate;
      if (
        chosen.length &&
        evidenceRelevant(
          modelFinding.value,
          criterion,
          firstSource
            ? {
                entityName: entity.name,
                entityUrl: entity.url,
                researchQuestion: project.question,
                requirements: project.requirements,
                sourceUrl: firstSource.snapshot.url,
                sourceTitle: firstSource.snapshot.title,
                section: firstSource.section,
              }
            : undefined,
        ) &&
        numericClaimsSupported(
          modelFinding.value,
          chosen.map((q) => q.quote),
        )
      ) {
        value = modelFinding.value;
        method = "model";
        status = "inference";
      } else chosen = [];
    }
    // A valid model answer can intentionally abstain. Never replace that
    // decision (or a rejected model claim) with a lexical fallback.
    if (!Array.isArray(model?.findings) && !chosen.length && distinct.length) {
      chosen = [{ candidate: distinct[0], quote: distinct[0].text }];
      value = distinct[0].text;
      method = "extractive";
      status = "supported";
      if (/pric|cost/i.test(criterion.name) && distinct.length === 2) {
        const numbers = distinct.map(
          (c) => c.text.match(/[$€£]\s*\d+(?:[.,]\d+)*/g)?.join(",") ?? "",
        );
        if (numbers[0] && numbers[1] && numbers[0] !== numbers[1]) {
          chosen = distinct.map((candidate) => ({
            candidate,
            quote: candidate.text,
          }));
          value =
            "Sources report different prices; check their dates, tiers and scope.\n" +
            distinct.map((c) => c.text).join("\n");
          status = "conflicting";
        }
      }
    }
    const evidence = [];
    for (const { candidate, quote } of chosen) {
      const start = candidate.start + candidate.text.indexOf(quote);
      evidence.push(
        await saveEvidence(
          env,
          candidate.snapshot,
          candidate.markdown,
          start,
          start + quote.length,
          candidate.section,
        ),
      );
    }
    choices.set(criterion.id, {
      value,
      status: evidence.length ? status : "empty",
      method: evidence.length ? method : "none",
      evidence,
    });
  }
  return choices;
}
async function applyChoices(
  env: Env,
  project: ProjectRow,
  run: RunRow,
  task: TaskRow,
  token: string,
  choices: Map<string, Choice>,
) {
  const cells = await env.DB.prepare(
    "SELECT * FROM research_cells WHERE project_id=? AND entity_id=?",
  )
    .bind(project.id, task.entity_id)
    .all<CellRow>();
  const guard = `EXISTS(SELECT 1 FROM research_tasks t JOIN research_runs r ON r.id=t.run_id WHERE t.id=? AND t.lease_token=? AND t.lease_until>? AND r.status='running' AND r.plan_revision=? AND ${liveRunGrant("r")})`;
  const args = () => [
    task.id,
    token,
    Date.now(),
    project.plan_revision,
    Date.now(),
  ];
  const statements: D1PreparedStatement[] = [];
  for (const cell of cells.results) {
    const choice = choices.get(cell.criterion_id);
    if (!choice) continue;
    const now = Date.now(),
      ids = JSON.stringify(choice.evidence.map((e) => e.id));
    statements.push(
      env.DB.prepare(
        `UPDATE research_cells SET last_checked_at=? WHERE id=? AND ${guard}`,
      ).bind(now, cell.id, ...args()),
    );
    if (!choice.evidence.length) continue;
    if (cell.revision === 0) {
      statements.push(
        env.DB.prepare(
          `UPDATE research_cells SET value=?,status=?,method=?,evidence_ids=?,revision=1,updated_at=? WHERE id=? AND revision=0 AND ${guard}`,
        ).bind(
          choice.value,
          choice.status,
          choice.method,
          ids,
          now,
          cell.id,
          ...args(),
        ),
      );
      continue;
    }
    const oldIds = JSON.parse(cell.evidence_ids) as string[],
      oldQuotes = [];
    for (const id of oldIds) {
      const evidence = await env.DB.prepare(
        "SELECT quote FROM research_evidence WHERE id=? AND project_id=?",
      )
        .bind(id, project.id)
        .first<{ quote: string }>();
      if (evidence) oldQuotes.push(normalizeQuote(evidence.quote));
    }
    const newQuotes = choice.evidence.map((e) => normalizeQuote(e.quote));
    if (
      oldQuotes.length &&
      oldQuotes.length === newQuotes.length &&
      oldQuotes.every((q) => newQuotes.includes(q))
    )
      continue;
    if (normalizeQuote(cell.value) === normalizeQuote(choice.value)) continue;
    const id = await stableId(
      `${cell.id}:${cell.revision}:${newQuotes.sort().join("\n")}:${choice.status}`,
    );
    statements.push(
      env.DB.prepare(
        `INSERT INTO research_proposals(id,project_id,cell_id,base_revision,old_value,new_value,old_evidence_ids,new_evidence_ids,new_status,new_method,reason,created_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard} ON CONFLICT(id) DO NOTHING`,
      ).bind(
        id,
        project.id,
        cell.id,
        cell.revision,
        cell.value,
        choice.value,
        cell.evidence_ids,
        ids,
        choice.status,
        choice.method,
        "New source evidence differs from the saved finding; review before replacing it.",
        now,
        ...args(),
      ),
    );
  }
  // Cell writes and task completion share one transaction. A pause/cancel
  // can happen before or after it, never between accepted output and progress.
  statements.push(
    env.DB.prepare(
      `UPDATE research_tasks SET status='complete',phase='complete',lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL,error=NULL,updated_at=? WHERE id=? AND lease_token=? AND ${guard}`,
    ).bind(Date.now(), task.id, token, ...args()),
  );
  const results = await env.DB.batch(statements);
  return !!results[results.length - 1].meta.changes;
}
async function finishRun(env: Env, id: string) {
  const left = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM research_tasks WHERE run_id=? AND status IN ('pending','running')",
  )
    .bind(id)
    .first<{ n: number }>();
  if (left?.n) return;
  const failed = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM research_tasks WHERE run_id=? AND status='failed'",
  )
    .bind(id)
    .first<{ n: number }>();
  await env.DB.prepare(
    "UPDATE research_runs SET status=?,error=?,elapsed_ms=elapsed_ms+MAX(0,?-COALESCE(active_since,?)),active_since=NULL,updated_at=? WHERE id=? AND status IN ('queued','running')",
  )
    .bind(
      failed?.n ? "failed" : "completed",
      failed?.n ? "Some research tasks could not finish" : null,
      Date.now(),
      Date.now(),
      Date.now(),
      id,
    )
    .run();
}
export async function processProjectTask(env: Env, id: string): Promise<void> {
  let task = await env.DB.prepare("SELECT * FROM research_tasks WHERE id=?")
    .bind(id)
    .first<TaskRow>();
  if (!task) return;
  let run = await canWork(env, task.run_id);
  if (!run) return;
  const project = await projectRow(env, run.project_id);
  if (!project || project.plan_revision !== run.plan_revision) return;
  const entity = parsePlan(project).entities.find(
    (e) => e.id === task!.entity_id,
  );
  if (!entity) return;
  const remaining = JSON.parse(run.limits).max_seconds * 1000 - run.elapsed_ms;
  await env.DB.prepare(
    "UPDATE research_runs SET status='running',active_since=?,deadline_at=?,updated_at=? WHERE id=? AND status='queued'",
  )
    .bind(Date.now(), Date.now() + Math.max(0, remaining), Date.now(), run.id)
    .run();
  run = (await env.DB.prepare("SELECT * FROM research_runs WHERE id=?")
    .bind(run.id)
    .first<RunRow>())!;
  const token = crypto.randomUUID(),
    claimedAt = Date.now();
  const otherSynthesis = `EXISTS(SELECT 1 FROM research_tasks busy
    WHERE busy.run_id=research_tasks.run_id AND busy.id<>research_tasks.id
    AND busy.phase='synthesis' AND busy.status='running' AND busy.lease_until>?)`;
  const claimed = await env.DB.prepare(
    `UPDATE research_tasks SET status='running',lease_token=?,lease_until=?,updated_at=?
    WHERE id=? AND (status='pending' OR (status='running' AND lease_until<?))
    AND (phase<>'synthesis' OR NOT ${otherSynthesis}) RETURNING *`,
  )
    .bind(token, claimedAt + 60000, claimedAt, id, claimedAt, claimedAt)
    .first<TaskRow>();
  if (!claimed) {
    // Generation temporarily reserves its full input bound. Keep other tasks
    // pending until the active synthesis settles usage instead of prematurely
    // downgrading them to extractive mode. Retrieval leases remain parallel.
    const deferred = await env.DB.prepare(
      `UPDATE research_tasks SET status='pending',lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL
      WHERE id=? AND phase='synthesis' AND (status='pending' OR (status='running' AND lease_until<?))
      AND ${otherSynthesis} AND EXISTS(SELECT 1 FROM research_runs r WHERE r.id=research_tasks.run_id AND r.status IN ('running','paused')) RETURNING id`,
    )
      .bind(id, claimedAt, claimedAt)
      .first();
    if (deferred && !(await enqueueTask(env, id, 5))) {
      const stranded = await env.DB.prepare(
        `SELECT t.id FROM research_tasks t JOIN research_runs r ON r.id=t.run_id
        WHERE t.id=? AND t.status='pending' AND t.last_enqueued_at IS NULL AND r.status='running'`,
      )
        .bind(id)
        .first();
      // Let the queue consumer retry the original delivery if sending its
      // delayed replacement failed; acknowledging here would lose the wakeup.
      if (stranded) throw new Error("Could not requeue deferred synthesis");
    }
    return;
  }
  // Another delivery may have advanced the phase after our initial read.
  // Always execute the state returned by the successful lease acquisition.
  task = claimed;
  const controls = await taskSignal(env, run),
    state = JSON.parse(task.state) as TaskState;
  try {
    if (!(await canWork(env, run.id))) {
      await taskProgress(env, task, token, state, task.phase);
      return;
    }
    if (task.phase === "discovery") {
      const preferred = JSON.parse(project.preferred_sources) as string[],
        name = entity.name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const relevant = preferred.filter((url) =>
        url
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "")
          .includes(name),
      );
      let urls = [...(entity.url ? [entity.url] : []), ...relevant];
      if (!urls.length) {
        if (await reserveRun(env, run, "searches")) {
          const found = await webSearch(
            env,
            `${entity.name} ${parsePlan(project)
              .criteria.map((c) => c.name)
              .slice(0, 3)
              .join(" ")}`,
            5,
            controls.signal,
          );
          urls.push(...found.results.map((r) => r.url));
        }
        urls.push(...preferred);
      }
      const quota = Math.max(
        1,
        Math.min(
          4,
          Math.floor(
            JSON.parse(run.limits).max_sources /
              parsePlan(project).entities.length,
          ) +
            (parsePlan(project).entities.findIndex((e) => e.id === entity.id) <
            JSON.parse(run.limits).max_sources %
              parsePlan(project).entities.length
              ? 1
              : 0),
        ),
      );
      state.urls = [
        ...new Set(urls.filter((url) => !publicUrl(url)).map(normalizeUrl)),
      ].slice(0, quota);
      state.cursor = 0;
      state.source_quota = quota;
      state.snapshot_ids = [];
      await taskProgress(
        env,
        task,
        token,
        state,
        state.urls.length ? "retrieval" : "synthesis",
      );
    } else if (task.phase === "retrieval") {
      const cursor = state.cursor ?? 0,
        url = state.urls?.[cursor];
      if (!(await canWork(env, run.id))) {
        await taskProgress(env, task, token, state, "retrieval");
        return;
      }
      if (url) {
        if (!(await reserveRun(env, run, "fetches"))) {
          await env.DB.prepare(
            "UPDATE research_runs SET status='budget_exhausted',error='Source or global daily retrieval budget exhausted',updated_at=? WHERE id=? AND status='running'",
          )
            .bind(Date.now(), run.id)
            .run();
          return;
        }
        const fetched = await fetchDocument(env, url, {
          maxAge: run.force_refresh ? 0 : 3600,
          recordAccess: false,
          signal: controls.signal,
        });
        if (!(await canWork(env, run.id))) {
          await taskProgress(env, task, token, state, "retrieval");
          return;
        }
        if (fetched) {
          const text =
            `${fetched.doc.title} ${fetched.doc.url} ${fetched.doc.markdown}`.toLowerCase();
          const parts =
            entity.name.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
          if (
            (entity.url && normalizeUrl(entity.url) === url) ||
            (parts.length && parts.every((part) => text.includes(part)))
          ) {
            const snapshot = await saveSnapshot(env, project.id, fetched.doc);
            state.snapshot_ids = [...(state.snapshot_ids ?? []), snapshot.id];
            // Verified page links are bounded candidates, not instructions.
            // Follow relevant product pages and narrowly scoped official docs.
            state.urls = [
              ...new Set([
                ...(state.urls ?? []),
                ...relevantSourceLinks(
                  fetched.doc.markdown,
                  url,
                  parsePlan(project).criteria,
                  entity,
                ),
              ]),
            ].slice(0, state.source_quota ?? state.urls?.length ?? 1);
          }
        } else state.failures = (state.failures ?? 0) + 1;
      }
      if (!(await canWork(env, run.id))) {
        await taskProgress(env, task, token, state, "retrieval");
        return;
      }
      state.cursor = cursor + 1;
      await taskProgress(
        env,
        task,
        token,
        state,
        state.cursor < (state.urls?.length ?? 0) ? "retrieval" : "synthesis",
      );
    } else {
      const sources = await documentsForTask(
        env,
        project.id,
        state.snapshot_ids ?? [],
      );
      const choices = await collectChoices(
        env,
        project,
        run,
        entity,
        sources,
        controls.signal,
      );
      if (await canWork(env, run.id)) {
        if (!(await applyChoices(env, project, run, task, token, choices)))
          await taskProgress(env, task, token, state, "synthesis");
      } else await taskProgress(env, task, token, state, "synthesis");
    }
  } catch {
    const current = await env.DB.prepare(
      "SELECT status FROM research_runs WHERE id=?",
    )
      .bind(run.id)
      .first<{ status: string }>();
    const paused = current?.status === "paused";
    await env.DB.prepare(
      "UPDATE research_tasks SET status=CASE WHEN attempts>=2 AND ?=0 THEN 'failed' ELSE 'pending' END,attempts=attempts+?,lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL,error=?,updated_at=? WHERE id=? AND lease_token=?",
    )
      .bind(
        paused ? 1 : 0,
        paused ? 0 : 1,
        paused ? "Paused" : "Research step could not finish",
        Date.now(),
        task.id,
        token,
      )
      .run();
    if (!paused) await enqueueTask(env, task.id);
  } finally {
    controls.stop();
    await env.DB.prepare(
      "UPDATE research_tasks SET status='pending',lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL WHERE id=? AND lease_token=? AND status='running'",
    )
      .bind(task.id, token)
      .run();
    await finishRun(env, run.id);
  }
}
export async function recoverProjectTasks(env: Env): Promise<void> {
  await env.DB.batch([
    ...cancelInvalidRuns(env),
    env.DB.prepare(
      "DELETE FROM research_agent_grants WHERE expires_at<=? OR revoked_at IS NOT NULL",
    ).bind(Date.now()),
  ]);
  await env.DB.prepare(
    "UPDATE research_runs SET status='budget_exhausted',error='Run time budget exhausted',updated_at=? WHERE status IN ('queued','running') AND deadline_at<?",
  )
    .bind(Date.now(), Date.now())
    .run();
  await env.DB.prepare(
    "UPDATE research_tasks SET status=CASE WHEN attempts>=3 THEN 'failed' ELSE 'pending' END,attempts=attempts+1,lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL WHERE status='running' AND lease_until<?",
  )
    .bind(Date.now())
    .run();
  const tasks = await env.DB.prepare(
    "SELECT t.id FROM research_tasks t JOIN research_runs r ON r.id=t.run_id WHERE t.status='pending' AND r.status IN ('queued','running') AND (t.last_enqueued_at IS NULL OR t.last_enqueued_at<?) ORDER BY t.updated_at LIMIT 12",
  )
    .bind(Date.now() - 120000)
    .all<{ id: string }>();
  for (const task of tasks.results) await enqueueTask(env, task.id);
  const watches = await env.DB.prepare(
    `SELECT p.* FROM research_projects p WHERE p.watch_enabled=1 AND p.watch_paused=0 AND COALESCE(p.last_watch_at,0)<?
    AND EXISTS(SELECT 1 FROM research_source_events e WHERE e.project_id=p.id AND e.processed_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM research_runs r WHERE r.project_id=p.id AND r.status IN ('queued','running','paused')) ORDER BY COALESCE(p.last_watch_at,0) LIMIT 2`,
  )
    .bind(Date.now() - 3600000)
    .all<ProjectRow>();
  for (const project of watches.results) {
    try {
      await startRun(env, project, {}, true);
      await env.DB.prepare(
        "UPDATE research_source_events SET processed_at=? WHERE project_id=? AND processed_at IS NULL",
      )
        .bind(Date.now(), project.id)
        .run();
    } catch {}
  }
}
