import type { Env } from "./types.js";
import type { ProjectRow } from "./project-types.js";
import { capability, iso, parsePlan, projectRow } from "./project-core.js";
import { hash } from "./content.js";
import { ProjectError } from "./project-budget.js";
import {
  cancelInvalidRuns,
  validProfile,
  type AgentGrant,
  type GrantProfile,
} from "./project-grant-policy.js";

// Never log request URLs, request bodies, credentials, project names or user text.
export function auditGrant(
  action:
    | "issue"
    | "revoke"
    | "get"
    | "run"
    | "pause"
    | "evidence"
    | "export"
    | "other",
  result: "allowed" | "denied",
  reason: "policy" | "inactive" | "scope" | "rejected" | "error",
  grant?: Pick<AgentGrant, "id" | "profile">,
) {
  console.info(
    JSON.stringify({
      event: "workspace.grant",
      action,
      result,
      reason,
      ...(grant ? { grant_id: grant.id, profile: grant.profile } : {}),
    }),
  );
}

export async function authenticateGrant(
  env: Env,
  projectId: string,
  authorization: string | null,
  profile: string,
) {
  const token = authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  const denied = () => new ProjectError("Active project grant required", 401);
  if (!token || !validProfile(profile)) throw denied();
  const grant = await env.DB.prepare(
    `SELECT id,profile,expires_at,project_revision FROM research_agent_grants
     WHERE project_id=? AND token_hash=? AND profile=? AND revoked_at IS NULL AND expires_at>?`,
  )
    .bind(projectId, await hash(token), profile, Date.now())
    .first<AgentGrant>();
  if (!grant) throw denied();
  const project = await projectRow(env, projectId);
  if (
    !project ||
    (profile === "runner" && grant.project_revision !== project.revision)
  )
    throw denied();
  return { project, grant, access: "agent" as const };
}

export async function issueGrant(
  env: Env,
  project: ProjectRow,
  input: unknown,
) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (k) =>
        k !== "profile" && k !== "ttl_seconds" && k !== "expected_revision",
    )
  )
    throw new ProjectError("Expected a profile and lifetime in seconds");
  const {
    profile,
    ttl_seconds: ttl,
    expected_revision,
  } = input as Record<string, unknown>;
  if (expected_revision !== undefined && expected_revision !== project.revision)
    throw new ProjectError(
      "Project changed. Check the new plan and budget before granting access",
      409,
    );
  if (
    !validProfile(profile) ||
    typeof ttl !== "number" ||
    !Number.isInteger(ttl) ||
    ttl < 60 ||
    ttl > 86400
  )
    throw new ProjectError(
      "Choose reader, runner or exporter and a lifetime of 60 to 86400 seconds",
    );
  if (profile === "runner" && parsePlan(project).status !== "accepted")
    throw new ProjectError("Accept a plan before granting a run", 409);
  const id = crypto.randomUUID(),
    token = capability(),
    now = Date.now(),
    expires = now + ttl * 1000;
  const row = await env.DB.prepare(
    `INSERT INTO research_agent_grants(id,project_id,token_hash,profile,project_revision,created_at,expires_at)
    SELECT ?,id,?,?,?,?,? FROM research_projects WHERE id=? AND revision=?
    AND (SELECT COUNT(*) FROM research_agent_grants WHERE project_id=? AND revoked_at IS NULL AND expires_at>?) < 10
    RETURNING id`,
  )
    .bind(
      id,
      await hash(token),
      profile,
      project.revision,
      now,
      expires,
      project.id,
      project.revision,
      project.id,
      now,
    )
    .first();
  if (!row)
    throw new ProjectError(
      "Check the project revision and limit of ten active grants",
      409,
    );
  auditGrant("issue", "allowed", "policy", { id, profile });
  return { grant_id: id, profile, expires_at: iso(expires), token };
}

export async function listGrants(env: Env, project: ProjectRow) {
  const rows = await env.DB.prepare(
    `SELECT g.id,g.profile,g.created_at,g.expires_at,g.project_revision,r.status AS run_status
     FROM research_agent_grants g LEFT JOIN research_runs r ON r.agent_grant_id=g.id
     WHERE g.project_id=? AND g.revoked_at IS NULL AND g.expires_at>? ORDER BY g.created_at DESC`,
  )
    .bind(project.id, Date.now())
    .all<AgentGrant & { created_at: number; run_status: string | null }>();
  return {
    grants: rows.results.map((g) => ({
      grant_id: g.id,
      profile: g.profile,
      created_at: iso(g.created_at),
      expires_at: iso(g.expires_at),
      ...(g.profile === "runner"
        ? {
            run_status: g.run_status,
            stale: g.project_revision !== project.revision,
          }
        : {}),
    })),
  };
}
export async function revokeGrant(
  env: Env,
  projectId: string,
  grantId: string,
) {
  const [result] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE research_agent_grants SET revoked_at=? WHERE project_id=? AND id=? AND revoked_at IS NULL RETURNING id,profile",
    ).bind(Date.now(), projectId, grantId),
    ...cancelInvalidRuns(env, projectId),
  ]);
  const row = result.results[0] as
    | { id: string; profile: GrantProfile }
    | undefined;
  if (row) auditGrant("revoke", "allowed", "policy", row);
  return { status: "revoked" };
}
