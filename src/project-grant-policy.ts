import type { Env } from "./types.js";

export type GrantProfile = "reader" | "runner" | "exporter";
export interface AgentGrant {
  id: string;
  profile: GrantProfile;
  project_revision: number;
  expires_at: number;
}
export const grantHeader = "X-Agentsweb-Grant";
export function validProfile(value: unknown): value is GrantProfile {
  return value === "reader" || value === "runner" || value === "exporter";
}

// Match the full request shape. New endpoints must explicitly opt in.
export function delegatedAction(
  method: string,
  action?: string,
  itemId?: string,
) {
  if (method === "GET" && !action && !itemId) return "get";
  if (method === "GET" && action === "evidence" && itemId) return "evidence";
  if (method === "GET" && action === "export" && !itemId) return "export";
  if (method === "POST" && !itemId && (action === "run" || action === "pause"))
    return action;
  return "other";
}
export function allowed(
  profile: GrantProfile,
  action: ReturnType<typeof delegatedAction>,
) {
  switch (action) {
    case "get":
    case "evidence":
      return true;
    case "export":
      return profile === "exporter";
    case "run":
    case "pause":
      return profile === "runner";
    default:
      return false;
  }
}

// Alias is a source constant. Always check the saved revision as well as the
// deadline so that changing the project cannot silently widen a runner's scope.
export const liveRunGrant = (alias: "r" | "research_runs") =>
  `(${alias}.agent_grant_id IS NULL OR EXISTS (
    SELECT 1 FROM research_agent_grants g JOIN research_projects p ON p.id=g.project_id
    WHERE g.id=${alias}.agent_grant_id AND g.project_id=${alias}.project_id
    AND g.profile='runner' AND g.project_revision=p.revision
    AND g.revoked_at IS NULL AND g.expires_at>?
  ))`;

export function cancelInvalidRuns(env: Env, projectId?: string) {
  const now = Date.now();
  const scope = projectId ? " AND project_id=?" : "";
  const ids = projectId ? [projectId] : [];
  return [
    env.DB.prepare(
      `UPDATE research_runs SET status='cancelled',error='Agent grant no longer active',
        active_since=NULL,deadline_at=NULL,updated_at=?
       WHERE status IN ('queued','running','paused') AND agent_grant_id IS NOT NULL
       AND NOT ${liveRunGrant("research_runs")}${scope}`,
    ).bind(now, now, ...ids),
    env.DB.prepare(
      `UPDATE research_tasks SET status='cancelled',lease_token=NULL,lease_until=NULL,updated_at=?
       WHERE status IN ('pending','running') AND run_id IN
       (SELECT id FROM research_runs WHERE status='cancelled' AND agent_grant_id IS NOT NULL${scope})`,
    ).bind(now, ...ids),
  ];
}
