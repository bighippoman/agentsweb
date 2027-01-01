export interface Entity {
  id: string;
  name: string;
  url?: string;
}
export interface Criterion {
  id: string;
  name: string;
  description: string;
}
export interface ResearchPlan {
  entities: Entity[];
  criteria: Criterion[];
  status: "draft" | "needs_input" | "accepted";
  method: "model" | "heuristic" | "user";
  limitations: string[];
}
export interface ResearchBudget {
  max_sources: number;
  max_seconds: number;
  max_ai_tokens: number;
}
export type CellStatus =
  "empty" | "supported" | "inference" | "conflicting" | "unavailable";
export type CellMethod = "none" | "extractive" | "model" | "user";
export type RunStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "budget_exhausted";
export type ProposalStatus = "pending" | "accepted" | "dismissed";
export interface ProjectRow {
  id: string;
  name: string;
  question: string;
  requirements: string;
  notes: string;
  preferred_sources: string;
  token_hash: string;
  plan: string;
  budget: string;
  revision: number;
  plan_revision: number;
  watch_enabled: number;
  watch_paused: number;
  last_watch_at: number | null;
  created_at: number;
  updated_at: number;
}
export interface RunRow {
  agent_grant_id: string | null;
  id: string;
  project_id: string;
  plan_revision: number;
  status: RunStatus;
  limits: string;
  force_refresh: number;
  fetches_used: number;
  searches_used: number;
  model_tokens_used: number;
  actual_input_tokens: number;
  actual_output_tokens: number;
  elapsed_ms: number;
  active_since: number | null;
  deadline_at: number | null;
  error: string | null;
  started_at: number;
  updated_at: number;
}
export interface TaskRow {
  id: string;
  run_id: string;
  entity_id: string;
  status: string;
  phase: string;
  state: string;
  attempts: number;
  lease_token: string | null;
  lease_until: number | null;
  last_enqueued_at: number | null;
  error: string | null;
  updated_at: number;
}
export interface CellRow {
  id: string;
  project_id: string;
  entity_id: string;
  criterion_id: string;
  value: string;
  status: CellStatus;
  method: CellMethod;
  evidence_ids: string;
  revision: number;
  last_review_id: string | null;
  last_checked_at: number | null;
  updated_at: number;
}
export interface ProposalRow {
  id: string;
  project_id: string;
  cell_id: string;
  status: ProposalStatus;
  base_revision: number;
  old_value: string;
  new_value: string;
  old_evidence_ids: string;
  new_evidence_ids: string;
  new_status: CellStatus;
  new_method: CellMethod;
  reason: string;
  created_at: number;
  reviewed_at: number | null;
}
export interface SnapshotRow {
  id: string;
  project_id: string;
  url: string;
  title: string;
  content_hash: string;
  body_key: string;
  retrieved_at: number;
  checked_at: number;
  source: string;
  source_kind: string;
  completeness: string;
  created_at: number;
}
export interface EvidenceRow {
  id: string;
  project_id: string;
  snapshot_id: string;
  quote: string;
  start: number;
  end: number;
  citation_url: string;
  section: string;
  created_at: number;
}
export interface Evidence {
  id: string;
  url: string;
  title: string;
  quote: string;
  start: number;
  end: number;
  content_hash: string;
  snapshot_id: string;
  retrieved_at: string;
  checked_at: string;
  source: string;
  source_kind: string;
  completeness: string;
  citation_url: string;
  available: boolean;
  context?: string;
  context_start?: number;
  context_end?: number;
  section?: string;
}
export type ResearchQueueMessage =
  | { url: string; queuedAt?: number }
  | { type: "project_task"; task_id: string };
