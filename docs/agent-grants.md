# Temporary access for research agents

In the workspace, open a project as its editor, choose **Manage access**, then **Give an AI agent temporary access**. Start with **Read only**. Choose a lifetime and create the key. Copy the one-time private JSON to the secret environment value `INTERCEPT_AGENT_GRANTS` of a dedicated Intercept process. Restart that process. Keep the value out of prompts, shell history, git, screenshots and project descriptions. Clear the clipboard after transferring the value. Closing the panel discards the UI’s copy. A lost value needs revocation and replacement.

Use Agentsweb 2.4.0 and Intercept MCP 6.4.0 or newer. Verify that `intercept-mcp doctor --offline` reports delegated mode before connecting. An older Intercept build might ignore the new setting. Never give that process editor credentials.

## Which permissions to grant

| Profile | Permitted workspace actions | Limits |
| --- | --- | --- |
| reader | get, evidence | Shared project fields, findings and evidence |
| runner | get, evidence, run, pause | One accepted plan at the saved project revision, using the saved budget |
| exporter | get, evidence, export | Shared results as JSON, CSV or Markdown |

All three profiles see the question, requirements, preferred sources, plan, results, evidence, proposals and run progress. They cannot see the private notes, editor keys, viewer keys or grant list. Do not put sensitive text in shared fields. Preventing a bulk export still lets a reader copy the data it can see.

Each key is a bearer credential for a single project. Whoever has it can act within its permissions until revocation or expiry. The model does not decide permissions. The application sends the credential only to the workspace API, where the Worker checks the project, credential digest, profile and expiry. Grant mode cannot fall back to an editor or viewer key. Creating an unrelated new project is a separate public API operation. The delegated client denies it and the Worker refuses provisioning requests bearing the grant header.

## API contract

| Editor operation | Request | Result |
| --- | --- | --- |
| Issue | POST /projects/:id/grants with JSON `{"profile":"reader","ttl_seconds":3600}` | 201 with grant_id, profile, expires_at and one-time token |
| List | GET /projects/:id/grants | Unexpired, unrevoked metadata, including stale runner state. No keys |
| Revoke | DELETE /projects/:id/grants/:grant_id | Idempotent 200, including when already revoked |

When issuing a runner from a previously loaded plan, include the numeric snapshot revision as `expected_revision` so a concurrent edit causes a conflict. The workspace does this automatically. Use the editor bearer key in the Authorization header for management. Lifetimes are integers from 60 to 86,400 seconds. Ten unexpired, unrevoked keys per project are allowed. Revoke invalidated runners to free their slots. Each delegated request uses the existing project endpoint with the grant bearer key and an `X-Agentsweb-Grant` header matching its profile. Successful responses echo the profile. The project snapshot also returns `access` equal to `agent` and the matching `profile`. The name of a profile never authenticates a request on its own.

A runner can submit an empty object or `{"resume":true}` to /run and an empty object to /pause. It cannot set resource limits, force a refresh, alter the plan, manage watchers, start a second run or control another grant’s run. Repeated starts during the same active run return its status. A single transaction checks the approved revision and daily quota, inserts a unique grant-bound run, accounts for the run and creates its tasks. A failed admission consumes no research run slot. Normal API rate limits still apply.

Changing the project revision, including a saved notes change, invalidates an outstanding runner. Revocation cancels the grant’s unfinished run and releases its tasks. Expiry and revision changes are checked at request time, task boundaries, resource reservations and result writes. Scheduled recovery reaps stale or expired runs, including paused runs, and removes revoked or expired records. A previously dispatched request may finish or incur cost. Existing results and copies already downloaded cannot be recalled.

Grant audit events use the fixed event name `workspace.grant`, a bounded action, decision and reason, and the grant ID and profile when known. They contain no bearer keys, notes, request bodies, URLs or user identity. Keep log access restricted. The application emits events to the Worker console. Retention and alerting depend on the environment.

## Verify and release

Run `npm run check` for type checking, the local Worker suite and simulated browser tests. With dependencies installed in both repositories, run the [isolated integration check](../scripts/verify-agent-grants/README.md) from the Agentsweb root.

```sh
node scripts/verify-agent-grants/verify.mjs . ../intercept
```

Use a local or preview database for rehearsal. Apply migration `0008_agent_grants.sql` before switching the Worker and queue consumer. On the first upgrade deploy with `--var PROJECT_GRANT_ISSUANCE:paused`. Only the explicit value `enabled` permits creation. Verify the new version serves all traffic, including the only consumer on the queue. Redeploy with the checked-in settings to enable issuance. Check a normal read, a refused share, a successful revocation and a denied follow-up read with a synthetic project. Check that the original editor and a separate reader still work. Then roll out the compatible Intercept client.

Before rolling back to a consumer that lacks grant checks, deploy the grant-aware version with `--var PROJECT_GRANT_ISSUANCE:paused` and revoke all active grants. Verify that no grant-owned runs remain queued, running or paused. Leave the additive migration in place. An old consumer must never resume delegated work after the new checks have been removed.
