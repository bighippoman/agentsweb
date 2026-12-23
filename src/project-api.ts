import {
  allowed,
  delegatedAction,
  grantHeader,
} from "./project-grant-policy.js";
import {
  authenticateGrant,
  auditGrant,
  issueGrant,
  listGrants,
  revokeGrant,
} from "./project-grants.js";
import type { Env } from "./types.js";
import { ProjectError, projectRateLimit } from "./project-budget.js";
import {
  authorizeProject,
  createProject,
  updateProject,
  projectRow,
  projectSnapshot,
  savePlan,
  capability,
  reviewProposal,
} from "./project-core.js";
import { draftPlan } from "./project-model.js";
import { readEvidence } from "./project-evidence.js";
import { startRun, stopRun } from "./project-engine.js";
import { hash } from "./content.js";

type Reply = (
  data: unknown,
  status?: number,
  extra?: Record<string, string>,
) => Response;
function csv(value: unknown): string {
  let text = String(value ?? "");
  if (/^[\s\x00-\x1f]*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
const md = (value: unknown) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_{}\[\]()#+\-.!|]/g, "\\$&");
const citation = (url: string) =>
  `<${url.replace(/[\s<>]/g, (character) => encodeURIComponent(character))}>`;
async function exportProject(
  env: Env,
  snapshot: Awaited<ReturnType<typeof projectSnapshot>>,
  format: string,
  reply: Reply,
): Promise<Response> {
  if (!["json", "markdown", "csv"].includes(format))
    throw new ProjectError("Export format must be json, markdown or csv");
  const ids = [
    ...new Set(snapshot.cells.flatMap((c) => c.evidence_ids as string[])),
  ];
  const evidence = (
    await Promise.all(
      ids.map((id) => readEvidence(env, snapshot.id, id, false)),
    )
  ).filter((e): e is NonNullable<typeof e> => !!e);
  const { shares: _, ...view } = snapshot;
  const attachment = {
    "Content-Disposition": `attachment; filename="research-${snapshot.id}.${format === "markdown" ? "md" : format}"`,
  };
  if (format === "json") return reply({ ...view, evidence }, 200, attachment);
  let body: string;
  if (format === "csv") {
    const rows = [
      [
        "Alternative",
        "Criterion",
        "Finding",
        "Status",
        "Method",
        "Sources",
        "Retrieved at",
        "Checked at",
      ],
    ];
    for (const cell of snapshot.cells) {
      const cited = evidence.filter(
        (e) => cell.evidence_ids.includes(e.id) && e.available,
      );
      rows.push([
        snapshot.entities.find((e) => e.id === cell.entity_id)?.name ?? "",
        snapshot.criteria.find((c) => c.id === cell.criterion_id)?.name ?? "",
        cell.value || "Unanswered",
        cell.status,
        cell.method,
        cited.map((e) => e.citation_url).join("\n"),
        cited.map((e) => e.retrieved_at).join("\n"),
        cited.map((e) => e.checked_at).join("\n"),
      ]);
    }
    body = rows.map((row) => row.map(csv).join(",")).join("\r\n");
  } else {
    const lines = [
      `# ${md(snapshot.name)}`,
      md(snapshot.question),
      "",
      `Requirements: ${md(snapshot.requirements)}`,
      "",
    ];
    if ("notes" in snapshot && snapshot.notes)
      lines.push(`Private notes: ${md(snapshot.notes)}`, "");
    for (const entity of snapshot.entities) {
      lines.push(`## ${md(entity.name)}`, "");
      for (const criterion of snapshot.criteria) {
        const cell = snapshot.cells.find(
          (c) => c.entity_id === entity.id && c.criterion_id === criterion.id,
        );
        if (!cell) continue;
        lines.push(
          `### ${md(criterion.name)}`,
          `${cell.status} · ${cell.method}`,
          md(
            cell.value ||
              "Unanswered: supporting evidence is unavailable or has not been found.",
          ),
          "",
        );
        for (const item of evidence.filter(
          (e) => cell.evidence_ids.includes(e.id) && e.available,
        ))
          lines.push(
            `Source: ${citation(item.citation_url)}`,
            `Retrieved: ${item.retrieved_at}; checked: ${item.checked_at}`,
            ...item.quote.split("\n").map((line) => "> " + md(line)),
            "",
          );
      }
    }
    lines.push("## Pending review", "");
    for (const proposal of snapshot.proposals.filter(
      (p) => p.status === "pending",
    ))
      lines.push(
        `Before: ${md(proposal.old_value)}`,
        `Proposed: ${md(proposal.new_value)}`,
        md(proposal.reason),
        "",
      );
    body = lines.join("\n");
  }
  const response = reply(null);
  return new Response(body, {
    headers: {
      ...Object.fromEntries(response.headers),
      ...attachment,
      "Content-Type":
        format === "csv"
          ? "text/csv; charset=utf-8"
          : "text/markdown; charset=utf-8",
    },
  });
}
export async function projectRoute(
  request: Request,
  env: Env,
  reply: Reply,
  readBody: (r: Request) => Promise<any>,
): Promise<Response | null> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method,
    ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!path.startsWith("/projects")) return null;
  const delegated = request.headers.get(grantHeader);
  if (delegated !== null && path === "/projects") {
    auditGrant("other", "denied", "scope");
    return reply({ error: "A project grant cannot provision projects" }, 403);
  }
  try {
    if (path === "/projects" && method === "POST") {
      if (!(await projectRateLimit(env, ip, "create", 5)))
        throw new ProjectError(
          "Project creation limit reached; try later",
          429,
        );
      return reply(await createProject(env, await readBody(request)), 201);
    }
    const match = path.match(
      /^\/projects\/([a-f0-9-]{36})(?:\/(plan|run|pause|cancel|review|evidence|export|share|grants)(?:\/([a-f0-9-]{36}))?)?$/,
    );
    if (!match) throw new ProjectError("Project endpoint not found", 404);
    const [, id, action, itemId] = match;
    const auth = request.headers.get("Authorization");
    if (delegated !== null) {
      const op = delegatedAction(method, action, itemId);
      let principal: Awaited<ReturnType<typeof authenticateGrant>>;
      try {
        principal = await authenticateGrant(env, id, auth, delegated);
      } catch (error) {
        auditGrant(op, "denied", "inactive");
        throw error;
      }
      const { project, grant } = principal;
      if (!allowed(grant.profile, op)) {
        auditGrant(op, "denied", "scope", grant);
        throw new ProjectError("Action not permitted by this grant", 403);
      }
      // No fall-through into the editor or viewer routes. Mark successful
      // responses so clients can detect a missing or incompatible policy.
      const respond: Reply = (data, status, extra) =>
        reply(data, status, { ...extra, [grantHeader]: grant.profile });
      try {
        let response: Response;
        switch (op) {
          case "get":
            response = respond({
              ...(await projectSnapshot(env, project, "agent")),
              profile: grant.profile,
            });
            break;
          case "evidence": {
            const evidence = await readEvidence(env, id, itemId!);
            if (!evidence) throw new ProjectError("Evidence not found", 404);
            response = respond(evidence);
            break;
          }
          case "export":
            response = await exportProject(
              env,
              await projectSnapshot(env, project, "agent"),
              url.searchParams.get("format") ?? "json",
              respond,
            );
            break;
          case "pause":
          case "run": {
            const input = request.body ? await readBody(request) : {};
            if (
              !input ||
              typeof input !== "object" ||
              Array.isArray(input) ||
              Object.keys(input).some(
                (k) => op !== "run" || k !== "resume" || input.resume !== true,
              )
            )
              throw new ProjectError(
                "Only an approved run or resume is permitted",
                400,
              );
            if (op === "pause")
              response = respond(await stopRun(env, project, false, grant));
            else {
              if (!(await projectRateLimit(env, ip, "run", 10)))
                throw new ProjectError(
                  "Research run limit reached; try later",
                  429,
                );
              response = respond(
                { run: await startRun(env, project, input, false, grant) },
                202,
              );
            }
            break;
          }
          default:
            throw new ProjectError("Action not permitted", 403);
        }
        auditGrant(op, "allowed", "policy", grant);
        return response;
      } catch (error) {
        auditGrant(
          op,
          "denied",
          error instanceof ProjectError ? "rejected" : "error",
          grant,
        );
        throw error;
      }
    }
    const { project, access } = await authorizeProject(env, id, auth);
    if (access !== "editor" && (method !== "GET" || action === "grants"))
      throw new ProjectError(
        "Readonly access cannot modify or run research",
        403,
      );
    if (action === "grants") {
      if (method === "GET" && !itemId)
        return reply(await listGrants(env, project));
      if (method === "POST" && !itemId) {
        if (env.PROJECT_GRANT_ISSUANCE !== "enabled")
          throw new ProjectError("New grants are temporarily unavailable", 503);
        if (!(await projectRateLimit(env, ip, "grant", 20)))
          throw new ProjectError("Grant creation limit reached", 429);
        return reply(
          await issueGrant(env, project, await readBody(request)),
          201,
        );
      }
      if (method === "DELETE" && itemId)
        return reply(await revokeGrant(env, id, itemId));
      throw new ProjectError("Method not allowed", 405);
    }
    if (method === "GET" && !action)
      return reply(await projectSnapshot(env, project, access));
    if (method === "PATCH" && !action)
      return reply(await updateProject(env, project, await readBody(request)));
    if (method === "DELETE" && !action) {
      const bodies = await env.DB.prepare(
        "SELECT body_key FROM research_snapshots WHERE project_id=?",
      )
        .bind(id)
        .all<{ body_key: string }>();
      await env.DB.prepare("DELETE FROM research_projects WHERE id=?")
        .bind(id)
        .run();
      await Promise.all(
        bodies.results.map((row) => env.CACHE.delete(row.body_key)),
      );
      return reply({ status: "deleted" });
    }
    if (action === "plan" && method === "POST") {
      if (!(await projectRateLimit(env, ip, "plan", 10)))
        throw new ProjectError("Planning limit reached; try later", 429);
      const plan = await draftPlan(env, project);
      return reply({ plan: await savePlan(env, project, plan, false) });
    }
    if (action === "plan" && method === "PUT") {
      await savePlan(env, project, await readBody(request), true);
      return reply(
        await projectSnapshot(env, (await projectRow(env, id))!, "editor"),
      );
    }
    if (action === "run" && method === "POST") {
      if (!(await projectRateLimit(env, ip, "run", 10)))
        throw new ProjectError("Research run limit reached; try later", 429);
      const data = request.body ? await readBody(request) : {};
      return reply({ run: await startRun(env, project, data) }, 202);
    }
    if ((action === "pause" || action === "cancel") && method === "POST")
      return reply(await stopRun(env, project, action === "cancel"));
    if (action === "review" && method === "POST")
      return reply(await reviewProposal(env, project, await readBody(request)));
    if (action === "evidence" && itemId && method === "GET") {
      const evidence = await readEvidence(env, id, itemId);
      if (!evidence) throw new ProjectError("Evidence not found", 404);
      return reply(evidence);
    }
    if (action === "export" && method === "GET")
      return exportProject(
        env,
        await projectSnapshot(env, project, access),
        url.searchParams.get("format") ?? "json",
        reply,
      );
    if (action === "share" && method === "POST") {
      const token = capability(),
        shareId = crypto.randomUUID();
      const added = await env.DB.prepare(
        "INSERT INTO research_shares(id,project_id,token_hash,created_at) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM research_shares WHERE project_id=? AND revoked_at IS NULL)<10 RETURNING id",
      )
        .bind(shareId, id, await hash(token), Date.now(), id)
        .first();
      if (!added)
        throw new ProjectError(
          "Revoke an existing share before creating another",
          409,
        );
      return reply(
        {
          share_id: shareId,
          token,
          url: `${url.origin}/workspace?project=${id}#share=${token}`,
        },
        201,
      );
    }
    if (action === "share" && itemId && method === "DELETE") {
      await env.DB.prepare(
        "UPDATE research_shares SET revoked_at=? WHERE id=? AND project_id=? AND revoked_at IS NULL",
      )
        .bind(Date.now(), itemId, id)
        .run();
      return reply({ status: "revoked", share_id: itemId });
    }
    throw new ProjectError("Method not allowed", 405);
  } catch (error) {
    if (error instanceof ProjectError)
      return reply({ error: error.message }, error.status);
    throw error;
  }
}
