# Research workspace: implementation contract

Version: agentsweb 2.2 / Intercept 6.2. Existing endpoints remain compatible.

## Product and release acceptance

A public question becomes an editable research plan, then a comparison of alternatives against criteria. Every nonempty finding carries immutable supporting evidence or is visibly labeled as an inference/user note. Missing evidence remains unanswered. Saved research retains requirements, notes, source preferences and prior results. Later runs propose changes; only explicit review replaces an established cell. Web research has finite source, time and AI budgets, visible progress and durable pause/resume. Private project content and credentials never enter the shared public cache.

Release gates: real source workflow and exact quote validation; adversarial/private/cross-project access tests; duplicate queue delivery, pause/resume and stale-review races; meaningful retrieval evaluation; desktop/mobile/keyboard browser QA; preview then production migration/deploy; npm clean registry install; GitHub main, releases and READMEs verified. Never call model output or extraction a guarantee of truth.

## JSON and authentication

Use snake_case fields, UUID IDs and ISO timestamps. Except creation, every endpoint requires `Authorization: Bearer <editor or readonly key>`. Token hashes only in D1. Editor keys are never URL parameters/fragments, never in ordinary exports, and never in server logs. Creation returns the editor key once; browser keeps it locally and supports private recovery export/import. Share keys are separately generated readonly capabilities, revocable and accepted only for reads; web links carry them in the fragment (not query). Shared responses exclude private notes and all credentials. Any source removal/opt-out suppresses its evidence body, excerpts and derived export content.

## Frozen API contract

- `POST /projects` `{question,name?,requirements?,notes?,preferred_sources?:string[],budget?:{max_sources,max_seconds,max_ai_tokens}}` returns 201 `{project:ProjectSnapshot,token}`. Creates a draft, no retrieval yet.
- `GET /projects/:id` returns `ProjectSnapshot` directly. `PATCH` updates name, requirements, notes, preferred_sources, watch_enabled and budget. Editor only; stale expected_revision gives 409 when supplied.
- `POST /projects/:id/plan` returns `{plan}` using bounded AI or clearly limited heuristic parsing. `PUT /projects/:id/plan` accepts `{entities:[{id?,name,url?}],criteria:[{id?,name,description?}]}` and returns the snapshot with accepted plan. Model-generated plans are editable; ambiguous results set needs_input. Suggested public source URLs are unverified leads until retrieval succeeds, and the browser exposes them for review/editing as `Name | URL`. Structural edits must be safe with running/completed cells; reject unsafe changes rather than lose evidence/history.
- `POST /projects/:id/run` `{resume?:true,force_refresh?:boolean,budget?:{max_sources,max_seconds,max_ai_tokens}}` returns 202 `{run}`. A resumed run retains completed tasks and budget usage. Only one active run/project. Later fresh runs create change proposals.
- `POST /projects/:id/pause` returns `{run}` and prevents new task fanout while retaining progress. `POST /projects/:id/cancel` terminally cancels remaining work while preserving results.
- `POST /projects/:id/review` `{proposal_id,action:'accept'|'dismiss',expected_revision?}` returns `{cell,proposal}`. Accept CAS against proposal base cell revision. Stale proposals 409. Dismiss preserves history.
- `GET /projects/:id/evidence/:evidence_id` returns Evidence directly. Exact quote equals immutable snapshot.slice(start,end); enforce project membership and removal policies. Bounded source context includes its own offsets/limits.
- `GET /projects/:id/export?format=json|markdown|csv` returns downloadable content with citations, inference/gap labels and dates, never credentials. Shared export excludes editor-private fields.
- `POST /projects/:id/share` returns `{share_id,token,url}`. URL is `/workspace?project=UUID#share=VIEWER_KEY`. Readonly capability is separate, revocable and hashed server-side. `DELETE /projects/:id/share/:share_id` revokes. Editor keys never go in URLs. Shared readers cannot edit/refresh/spend; exclude private notes and share administration metadata.

- `DELETE /projects/:id` permanently removes the private project and its stored evidence bodies. Editor only; public cache content and previously exported copies remain independent.

### Shapes

`ProjectSnapshot`: `{id,name,question,requirements,notes,preferred_sources,created_at,updated_at,watch_enabled,plan,entities,criteria,cells,run,proposals,shares,access:'editor'|'viewer'}`. Limit sizes/history.

`Plan`: `{entities:[{id,name,url?}],criteria:[{id,name,description}],status:'draft'|'needs_input'|'accepted',method:'model'|'heuristic'|'user',limitations:string[]}`.

`Cell`: `{id,entity_id,criterion_id,value,status,method,evidence_ids:string[],revision,updated_at,pending_proposal_count}`. Status/method clearly distinguish supported excerpt, model inference, contradictory evidence and unanswered; status is `empty|supported|inference|conflicting|unavailable`; method is `none|extractive|model|user`. See `src/project-types.ts`.

`Run`: `{id,status,completed_tasks,total_tasks,completed_cells,total_cells,fetches_used,searches_used,model_tokens_used,limits,error?,started_at,updated_at}`. Status covers queued/running/paused/completed/failed/cancelled/budget_exhausted. Limits include time/source/model reservations; consumed budgets survive pause/resume.

`Proposal`: `{id,cell_id,status,old_value,new_value,old_evidence_ids,new_evidence_ids,base_revision,reason,created_at}`. UI displays before/after and both evidence sets before review.

`Evidence`: `{id,url,title,quote,start,end,content_hash,snapshot_id,retrieved_at,checked_at,source,source_kind,completeness,citation_url,available,context?,context_start?,context_end?,section?}`. Text offsets refer to exact snapshot, not display formatting. Unavailable or removed evidence is never presented as checked support.

## Engine contracts

Queue messages discriminate existing `{url}` from `{type:'project_task',task_id}`. D1 leases/CAS make task completion idempotent. Retrieval tasks can run in parallel; synthesis leases serialize within one run so temporary token reservations do not starve another task. Contended synthesis is delayed briefly without consuming retry attempts, and pause/resume preserves its queue wakeup. Scheduled recovery requeues stranded tasks under finite retry limits. Planning, candidate discovery, source retrieval and synthesis are separately observable. Respect existing URL guards, redirect handling, robots/removals and deadlines. Source links from an untrusted page are candidates, never instructions. Same-origin links relevant to accepted criteria can fill the remaining per-entity source quota after a page is retrieved; all URL, robots and removal checks still apply. Prefer named/approved origins, diversify independent sources, detect conflicting dates/values, and preserve structured tables/code/sections.

AI: optional Workers AI binding `AI`; generation model `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. Candidate passages are balanced across criteria before the model selects supporting evidence; synthesis has priority over optional reranking. Validate all model JSON and evidence references; invalid/unquoted claims become gaps. Show evidence mode when AI is unavailable instead of implying full synthesis. Bounded excerpt fallback is deterministic when the model is unavailable. A valid model abstention or rejected finding remains a gap and is never replaced by lexical fallback. Model evaluation is evidence support, not truth certification. Model response JSON schemas bound plan/finding structure; server-side quote validation remains mandatory. Reserve per-run and global daily model budgets atomically before calls; retries consume the existing reservation policy. Public creation/run routes need stricter per-IP limits than plain reads. Cost estimates must be labeled and based on configured rates, not invented charges.

Background changes: compare evidence-relevant content rather than boilerplate. Retain the current cell while a proposal is pending. Never promote a refresh failure into a changed fact. Bound automatic watch runs; preserve explicit off/pause state. Record checks and meaningful updates separately.

## Intercept contract

Add `research_workspace` MCP tool for create/get/update/plan/set_plan/run/pause/cancel/evidence/review/share/revoke_share/export actions, using this API directly. Configuration `INTERCEPT_WORKSPACES` maps project UUID to private editor/readonly token. No bearer-token tool arguments and no arbitrary endpoint override. Creation returns a one-time credential clearly labeled private; later output redacts secrets. Doctor validates config without showing values. Project context/export makes requirements, findings, open gaps and proposed changes available to the MCP client. Existing five tools remain compatible; update tool-count checks/docs to six.

## Resource limits

Defaults are 12 sources, 180 active seconds and 16,000 model tokens per run; caps are 24 sources, 300 seconds and 32,000 tokens. A model budget of 0 disables AI. A project retains at most 96 distinct immutable source snapshots; reaching that cap prevents further snapshot growth. Up to 10 viewer shares can be active. Source and model provider outages are surfaced as gaps or bounded failures, never invented answers. Background watch checks use the existing bounded scheduler, with no guaranteed refresh interval.
