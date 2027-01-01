/** Exercise the shipped browser script in a DOM without network or real credentials. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { playground, watch, status } from "../src/site-panels.ts";
import { workspacePage } from "../src/site-workspace.ts";

// Native Node TS imports preserve this plain-JS browser payload. Resolve its two
// imports explicitly, without writing generated files into the source checkout.
const source = readFileSync(new URL("../src/site-client.ts", import.meta.url), "utf8")
  .replace('"./site-client-watch.js"', JSON.stringify(new URL("../src/site-client-watch.ts", import.meta.url).href))
  .replace('"./site-client-status.js"', JSON.stringify(new URL("../src/site-client-status.ts", import.meta.url).href))
  .replace('"./site-client-workspace.js"', JSON.stringify(new URL("../src/site-client-workspace.ts", import.meta.url).href));
const { siteScript } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
new vm.Script(siteScript);

function browser(html, fetcher) {
  const { window } = parseHTML("<html><body>" + html + "</body></html>");
  const store = new Map();
  const clipboard = [];
  const session = new Map();
  const historyWrites = [];
  const downloads = [], blobs = [];
  class BrowserURL extends URL {
    static createObjectURL(blob) { blobs.push(blob); return "blob:fixture-" + blobs.length; }
    static revokeObjectURL() {}
  }
  const context = {
    document: window.document,
    window,
    navigator: { clipboard: { writeText: async (text) => clipboard.push(text) } },
    URL: BrowserURL,
    URLSearchParams,
    Blob,
    AbortController,
    fetch: fetcher,
    performance,
    location: new URL("https://agentsweb.org/"),
    setTimeout: (...args) => { const timer = setTimeout(...args); timer.unref(); return timer; },
    clearTimeout,
    localStorage: { getItem: (key) => store.get(key), setItem: (key, value) => store.set(key, value) },
    Event: window.Event,
    matchMedia: () => ({ matches: true }),
    sessionStorage: { getItem: (key) => session.get(key), setItem: (key, value) => session.set(key, value), removeItem: (key) => session.delete(key) },
  };
  context.history = { state: null, replaceState: (state, _title, path) => { context.history.state = state; historyWrites.push(path); context.location = new URL(path, context.location); } };
  Object.defineProperty(window.document, "activeElement", { configurable: true, writable: true, value: window.document.body });
  const focusable = (element) => { element.focus = () => { window.document.activeElement = element; }; return element; };
  for (const element of window.document.querySelectorAll("button,input,textarea,select")) focusable(element);
  const createElement = window.document.createElement.bind(window.document);
  window.document.createElement = (...args) => {
    const element = focusable(createElement(...args));
    if (element.tagName === "A") element.addEventListener("click", () => { if (element.download) downloads.push({ name: element.download, href: element.href }); });
    return element;
  };
  window.confirm = () => true;
  for (const input of window.document.querySelectorAll("input")) input.select = () => {};
  for (const form of window.document.querySelectorAll("form")) form.reportValidity = () => true;
  for (const dialog of window.document.querySelectorAll("dialog")) {
    dialog.showModal = () => { dialog.open = true; dialog.setAttribute("open", ""); };
    dialog.close = () => { dialog.open = false; dialog.removeAttribute("open"); dialog.dispatchEvent(new window.Event("close")); };
  }
  context.globalThis = context;
  vm.createContext(context);
  // linkedom does not implement the browser's mutable select value property.
  for (const select of window.document.querySelectorAll("select")) {
    Object.defineProperty(select, "value", { value: "", writable: true });
  }
  return { context, window, store, clipboard, session, historyWrites, downloads, blobs, document: window.document };
}
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
const submit = (app, id) => app.document.getElementById(id).dispatchEvent(new app.window.Event("submit", { cancelable: true }));
const json = (value) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

const empty = browser("", async () => {});
vm.runInContext(siteScript.replace(
  "document.querySelectorAll('.copy-command')",
  "globalThis.helpers={markdown,sourceCard};document.querySelectorAll('.copy-command')",
), empty.context);
const target = empty.document.createElement("div");
empty.context.helpers.markdown(target, [
  "# Heading", "", "- one", "- two", "", "| Col A | Col B |", "| --- | --- |", "| alpha | beta |", "",
  "<script>alert(1)</script>", "", "[bad](javascript:alert) [safe](https://example.org)", "", "```js", "let x = 2;", "```",
].join("\n"));
assert.equal(target.querySelectorAll("li").length, 2);
assert.equal(target.querySelectorAll("table").length, 1);
assert.equal(target.querySelectorAll("td").length, 2);
assert.equal(target.querySelectorAll("script").length, 0);
assert.equal(target.querySelectorAll("a").length, 1);
assert.equal(target.querySelector("a").href, "https://example.org/");
assert.equal(target.querySelector("pre code").textContent, "let x = 2;");
const card = empty.context.helpers.sourceCard({
  title: "Test", url: "https://example.org", markdown: "Hello", completeness: "partial",
  retrieved_at: "2026-12-01T00:00:00Z", checked_at: "2026-12-03T00:00:00Z", validation: "not_modified",
});
assert.match(card.textContent, /Retrieved/);
assert.match(card.textContent, /Checked/);
assert.match(card.textContent, /unchanged/);
assert.equal(card.querySelector(".badge").textContent, "partial");

const fixture = {
  url: "https://example.org", title: "Fixture source", markdown: "# Heading\n\n| A | B |\n| --- | --- |\n| 1 | 2 |",
  completeness: "complete", retrieved_at: "2026-12-03T00:00:00Z",
};
const requests = [];
const play = browser(playground, async (url) => { requests.push(url); return json(fixture); });
vm.runInContext(siteScript, play.context);
submit(play, "request-form");
await settle();
assert.equal(play.document.querySelectorAll("#output table").length, 1);
assert.equal(play.document.getElementById("copy-output").disabled, false);
assert.match(requests[0], /^\/fetch\?url=/);
assert.equal(play.document.querySelector("#output .badge").textContent, "complete");
play.document.getElementById("request-input").dispatchEvent(new play.window.Event("input"));
assert.equal(play.document.getElementById("copy-output").disabled, true);
assert.equal(play.document.querySelectorAll("#output table").length, 0);

const passages = [
  { url: "https://example.org/react", citation_url: "https://example.org/react#:~:text=first", heading: "Updating state", text: "Read the [state variable](https://example.org/state) and update it.", completeness: "complete" },
  { url: "https://example.org/react", citation_url: "https://example.org/react#:~:text=second", heading: "Updater functions", text: "Use an updater function.", completeness: "complete" },
];
play.context.fetch = async () => json({ results: passages, search_source: "cached-index" });
play.document.querySelector("[data-mode=ask]").click();
submit(play, "request-form");
await settle();
assert.deepEqual([...play.document.querySelectorAll("#evidence .badge")].map((n) => n.textContent), ["2 passages", "1 source"]);
const resultCards = [...play.document.querySelectorAll("#output .source-card")];
assert.equal(resultCards.length, 2);
for (const resultCard of resultCards) {
  assert.equal(resultCard.querySelector(".source-meta .badge").textContent, "Excerpt");
  assert.match(resultCard.textContent, /complete source/);
  assert.match(resultCard.textContent, /selected excerpt, not the whole page/);
}
assert.equal(resultCards[0].querySelector(".source-preview").textContent, "Read the state variable and update it.");
assert.equal(passages[0].text, "Read the [state variable](https://example.org/state) and update it.");
play.document.getElementById("copy-output").click();
await settle();
assert.match(play.clipboard.at(-1), /Response: selected excerpt\nSource completeness: complete/);
assert.match(play.clipboard.at(-1), /\[state variable\]\(https:\/\/example.org\/state\)/);
play.context.fetch = async () => json({ results: [...passages, { ...passages[1], url: "https://example.org/python" }] });
submit(play, "request-form");
await settle();
assert.deepEqual([...play.document.querySelectorAll("#evidence .badge")].map((n) => n.textContent), ["3 passages", "2 sources"]);
console.log("PASS: unique source counts, excerpt labels, clean previews and accurate Markdown exports.");

const key = "a".repeat(64);
const id = "collection-fixture";
const calls = [];
const observed = [{ url: "https://example.org/notes", title: "Notes", status: "ready", last_checked_at: "2026-12-03T00:00:00Z", last_changed_at: null, change_count: 0, latest_hash: "hash" }];
const events = [{ url: observed[0].url, title: "Notes", changed_at: "2026-12-03T00:00:00Z", added: ["Baseline paragraph"], removed: [], initial_snapshot: true, citation_url: observed[0].url }];
const workspace = browser(watch, async (url, options = {}) => {
  calls.push({ url, options });
  if (url === "/collections") return json({ collection: { id, name: "Fixture" }, token: key });
  if (url.endsWith("/changes")) return json({ changes: events });
  if (url.endsWith("/briefing")) return json({ briefing: "# Notes\n\nBaseline content", generated_at: "2026-12-03T00:00:00Z" });
  return json({ id, name: "Fixture", sources: observed });
});
vm.runInContext(siteScript, workspace.context);
workspace.document.getElementById("collection-name").value = "Fixture";
submit(workspace, "create-collection-form");
await settle();
assert.equal(workspace.document.getElementById("collection-content").hidden, false);
assert.match(workspace.document.getElementById("watched-sources").textContent, /Notes/);
assert.match(workspace.document.getElementById("collection-changes").textContent, /Baseline, not a detected change/);
assert.match(workspace.document.getElementById("watch-status").textContent, /Export your recovery file/);
assert.equal(JSON.parse(workspace.store.get("agentsweb.collections.v1"))[0].token, key);
assert.equal(calls.filter((c) => c.url.startsWith("/collections/")).every((c) => c.options.headers.Authorization === "Bearer " + key), true);
assert.equal(calls.some((c) => c.url.includes(key)), false);
workspace.document.getElementById("generate-briefing").click();
await settle();
assert.equal(workspace.document.getElementById("download-briefing").disabled, false);
assert.match(workspace.document.getElementById("collection-briefing").textContent, /Baseline content/);

const dashboard = browser(status, async () => json({
  status: "degraded", checked_at: "2026-12-03T00:00:00Z", version: "2.1.0",
  dependencies: { d1: { ok: true, latency_ms: 1 }, kv: { ok: false, error: "Dependency failed" }, queue: { ok: true } },
  metrics: { requests: 10, errors: 1 },
  providers: [{ route: "native", status_class: 2, requests: 3 }, { route: "native", status_class: 5, requests: 1 }],
}));
vm.runInContext(siteScript, dashboard.context);
await settle();
assert.match(dashboard.document.getElementById("service-status-title").textContent, /degraded/);
assert.equal(dashboard.document.querySelectorAll("#dependency-status article").length, 3);
assert.match(dashboard.document.getElementById("provider-status").textContent, /4 attempts · 1 failed/);
const recoveryStatus = {
  status: "ok", checked_at: "2026-12-03T00:00:00Z",
  dependencies: {
    d1: { ok: true }, kv: { ok: true },
    queue: { ok: true, probe_ok: true, backlog_count: 0, backlog_bytes: 0, oldest_message_age_seconds: 0, recovery_pending: 337, dead_letter_count: 2, warning: "Legacy verification records await recovery" },
  },
  metrics: { pending_jobs: 0, oldest_job_age_seconds: 0, recovery_jobs: 337, legacy_recovery_jobs: 337, oldest_recovery_age_seconds: 900000, failed_jobs: 0 },
};
dashboard.context.fetch = async () => json(recoveryStatus);
dashboard.document.getElementById("refresh-status").click();
await settle();
assert.equal(dashboard.document.getElementById("service-status-title").textContent, "Core service responding");
assert.deepEqual([...dashboard.document.querySelectorAll("#queue-live-metrics dd")].map((n) => n.textContent), ["0", "0", "0"]);
const recordValues = Object.fromEntries([...dashboard.document.querySelectorAll("#verification-metrics > div")].map((group) => [group.querySelector("dt").textContent, group.querySelector("dd").textContent]));
assert.equal(recordValues["Active verification records"], "0");
assert.equal(recordValues["Failed deliveries retained for review"], "2");
assert.equal(recordValues["Records awaiting recovery"], "337");
assert.equal(recordValues["Legacy records within recovery"], "337");
assert.match(dashboard.document.getElementById("queue-recovery-note").textContent, /337 records still need recovery/);
assert.match(dashboard.document.getElementById("queue-recovery-note").textContent, /not live queue delay/);
assert.match(dashboard.document.getElementById("dependency-status").textContent, /Responding · recovery pending/);
dashboard.context.fetch = async () => json({ ...recoveryStatus, status: "degraded", dependencies: { ...recoveryStatus.dependencies, queue: { ...recoveryStatus.dependencies.queue, ok: false, probe_ok: false } } });
dashboard.document.getElementById("refresh-status").click();
await settle();
assert.deepEqual([...dashboard.document.querySelectorAll("#queue-live-metrics dd")].map((n) => n.textContent), ["Unknown", "Unknown", "Unknown"]);
assert.match(dashboard.document.getElementById("queue-probe-note").textContent, /Unknown values are not zero/);
dashboard.context.fetch = async () => { throw new Error("Network unavailable"); };
dashboard.document.getElementById("refresh-status").click();
await settle();
assert.equal(dashboard.document.querySelectorAll("#queue-live-metrics dd").length, 0);
assert.equal(dashboard.document.querySelectorAll("#verification-metrics dd").length, 0);
console.log("PASS: live queue depth is separate from recovery records; unknown probes and failed refreshes retain no misleading values.");
console.log("PASS: private collection auth, recovery storage, baseline distinction, briefing and degraded status.");
console.log("PASS: browser script syntax, safe Markdown rendering, timestamps and stale-result invalidation.");

// Workspace fixtures exercise the real browser event handlers. They are never
// visible sample content in the product and make no outbound network requests.
const projectId = "11111111-1111-4111-8111-111111111111";
const editorKey = "b".repeat(64), viewerKey = "c".repeat(64);
const projectCalls = [];
let deleteStatus = 500, serverDeleted = false;
const csvFixture = 'Option,Criterion,Finding,Source\nPlatform,Pricing,Quoted finding,https://example.org/pricing\n';
const planFixture = {
  entities: ["Cloudflare Workers", "Vercel", "Netlify", "Render", "Fly.io"].map((name, i) => ({ id: "entity-" + i, name, ...(i === 0 ? { url: "https://example.org/old-platform" } : {}) })),
  criteria: ["Pricing", "Deployment", "Runtime limits"].map((name, i) => ({ id: "criterion-" + i, name, description: i === 0 ? "Pricing and billing" : "" })),
  status: "draft", method: "heuristic", limitations: ["Check each option and criterion."],
};
const projectFixture = {
  id: projectId, name: "Hosting decision", question: "Compare five hosting options", requirements: "Small team", notes: "Private reasoning",
  preferred_sources: [], budget: { max_sources: 12, max_seconds: 180, max_ai_tokens: 16000 }, revision: 0,
  plan: { entities: [], criteria: [], status: "draft", method: "heuristic", limitations: [] },
  entities: [], criteria: [], cells: [], proposals: [], shares: [], access: "editor", watch_enabled: false, run: null,
};
const quote = "A literal <script>alert('source')</script> passage.\nWith its original line break.";
const evidenceFixture = {
  id: "evidence-1", url: "https://example.org/pricing", title: "Pricing reference", quote,
  start: 25, end: 25 + quote.length, content_hash: "sha256-fixture", snapshot_id: "snapshot-1",
  retrieved_at: "2026-12-03T00:00:00Z", checked_at: "2026-12-03T01:00:00Z", source: "native-markdown", source_kind: "live",
  completeness: "partial", citation_url: "https://example.org/pricing#:~:text=A%20literal", available: true,
  context: "Before\n" + quote + "\nAfter", context_start: 18, context_end: 25 + quote.length + 6,
};
const grantId = "33333333-3333-4333-8333-333333333333";
const grantToken = "d".repeat(64);
const grants = [];
const projectFetcher = async (url, options = {}) => {
  const method = options.method || "GET";
  const input = options.body ? JSON.parse(options.body) : {};
  projectCalls.push({ url, method, input, authorization: options.headers?.Authorization });
  if (url === "/projects") return json({ project: projectFixture, token: editorKey });
  assert.equal(options.headers?.Authorization, "Bearer " + editorKey);
  if (url === "/projects/" + projectId && method === "DELETE") {
    if (deleteStatus !== 200) return new Response(JSON.stringify({ error: "Temporary deletion failure" }), { status: deleteStatus });
    serverDeleted = true;
    return json({ status: "deleted" });
  }
  if (url.endsWith("/export?format=csv")) return new Response(csvFixture, { headers: { "Content-Type": "text/csv" } });
  if (url.endsWith("/plan") && method === "POST") { projectFixture.plan = structuredClone(planFixture); projectFixture.revision++; return json({ plan: projectFixture.plan }); }
  if (url === "/projects/" + projectId && method === "PATCH") {
    if (input.expected_revision != null) assert.equal(input.expected_revision, projectFixture.revision);
    Object.assign(projectFixture, input); delete projectFixture.expected_revision; projectFixture.revision++;
    return json(projectFixture);
  }
  if (url.endsWith("/plan") && method === "PUT") {
    input.entities = input.entities.map((item, i) => ({ ...item, id: item.id || "renamed-entity-" + i }));
    input.criteria = input.criteria.map((item, i) => ({ ...item, id: item.id || "renamed-criterion-" + i, description: item.description || "" }));
    projectFixture.plan = { ...input, method: "user", status: "accepted", limitations: [] };
    projectFixture.entities = input.entities; projectFixture.criteria = input.criteria;
    projectFixture.cells = input.entities.flatMap((entity) => input.criteria.map((criterion) => projectFixture.cells.find((cell) => cell.entity_id === entity.id && cell.criterion_id === criterion.id) || ({
      id: entity.id + ":" + criterion.id, entity_id: entity.id, criterion_id: criterion.id,
      value: "", status: "empty", method: "none", evidence_ids: [], revision: 0, pending_proposal_count: 0,
    })));
    projectFixture.revision++;
    return json(projectFixture);
  }
  if (url.endsWith("/run") && method === "POST") {
    if (input.resume) projectFixture.run.status = "running";
    else projectFixture.run = { id: "run-1", status: "queued", completed_tasks: 0, total_tasks: 5, completed_cells: 0, total_cells: 15, fetches_used: 2, searches_used: 1, model_tokens_used: 100, limits: projectFixture.budget };
    return json({ run: projectFixture.run });
  }
  if (url.endsWith("/pause")) { projectFixture.run.status = "paused"; return json({ run: projectFixture.run }); }
  if (url.includes("/evidence/")) return json(evidenceFixture);
  if (url.endsWith("/review")) {
    const proposal = projectFixture.proposals.find((item) => item.id === input.proposal_id);
    const cell = projectFixture.cells.find((item) => item.id === proposal.cell_id);
    assert.equal(input.expected_revision, cell.revision);
    proposal.status = input.action === "accept" ? "accepted" : "dismissed";
    if (input.action === "accept") { cell.value = proposal.new_value; cell.revision++; }
    cell.pending_proposal_count = 0;
    return json({ cell, proposal });
  }
  if (url.endsWith("/grants") && method === "POST") {
    assert.deepEqual(input, {profile:"reader",ttl_seconds:3600});
    const grant = {grant_id:grantId,profile:"reader",expires_at:"2027-01-01T00:00:00Z"};
    grants.push(grant);
    return json({...grant,token:grantToken});
  }
  if (url.endsWith("/grants") && method === "GET") return json({grants});
  if (url.endsWith("/grants/"+grantId) && method === "DELETE") {
    grants.pop();
    return json({status:"revoked"});
  }
  if (url.endsWith("/share") && method === "POST") {
    projectFixture.shares.push({ id: "share-1", created_at: "2026-12-03T00:00:00Z", revoked_at: null });
    return json({ share_id: "share-1", token: viewerKey, url: "/workspace?project=" + projectId + "#share=" + viewerKey });
  }
  if (url.endsWith("/share/share-1") && method === "DELETE") { projectFixture.shares[0].revoked_at = "2026-12-03T02:00:00Z"; return json({ revoked: true }); }
  return json(projectFixture);
};
const research = browser(workspacePage, projectFetcher);
research.context.location = new URL("https://agentsweb.org/workspace");
vm.runInContext(siteScript.replace("function schedulePoll()", "globalThis.pollWorkspace = () => refreshProject(true); function schedulePoll()"), research.context);
research.document.querySelector('[data-question-template="hosting"]').click();
assert.match(research.document.querySelector('[data-question-template="hosting"]').textContent, /Choose a serverless runtime/);
assert.equal(research.document.getElementById("project-question").value, "Compare Cloudflare Workers and Vercel Functions for a small team deploying an HTTP API. Compare pricing, deployment workflow and runtime limits.");
assert.equal(projectCalls.length, 0);
submit(research, "project-question-form");
await settle();
assert.deepEqual(projectCalls.find((call) => call.url === "/projects").input.budget, { max_sources: 12, max_seconds: 180, max_ai_tokens: 16000 });
assert.equal(research.document.getElementById("project-plan").hidden, false);
assert.equal(research.document.getElementById("project-entities").value.split("\n").length, 5);
assert.match(research.document.getElementById("project-plan-method").textContent, /limited draft/);
assert.equal(projectCalls.filter((call) => call.url.endsWith("/run")).length, 0);
assert.equal(JSON.parse(research.store.get("agentsweb.projects.v1"))[0].token, editorKey);
assert.equal(research.historyWrites.some((path) => path.includes(editorKey)), false);
assert.match(research.document.getElementById("project-entities").value, /Cloudflare Workers \| https:\/\/example.org\/old-platform/);
assert.match(research.document.getElementById("entities-help").textContent, /Suggested URLs are unverified until retrieval/);
submit(research, "project-plan-form");
assert.equal(research.document.getElementById("project-entities").disabled, true);
await settle();
assert.equal(research.document.getElementById("project-entities").disabled, false);
assert.equal(projectFixture.entities[0].url, "https://example.org/old-platform");
assert.match(research.document.getElementById("project-entities").value, /Cloudflare Workers \| https:\/\/example.org\/old-platform/);
research.document.getElementById("project-plan").scrollIntoView = () => {};
async function editFirstOption(line) {
  research.document.getElementById("project-edit-plan").click();
  const options = research.document.getElementById("project-entities");
  options.value = [line, ...options.value.split("\n").slice(1)].join("\n");
  submit(research, "project-plan-form");
  await settle();
}
await editFirstOption("Cloudflare Workers | https://example.org/new-source");
assert.equal(projectFixture.entities[0].url, "https://example.org/new-source");
assert.match(research.document.getElementById("project-entities").value, /https:\/\/example.org\/new-source/);
await editFirstOption("Cloudflare Workers");
assert.equal(projectFixture.entities[0].url, undefined);
assert.equal(research.document.getElementById("project-entities").value.split("\n")[0], "Cloudflare Workers");
const successfulPlans = projectCalls.filter((call) => call.url.endsWith("/plan") && call.method === "PUT").length;
await editFirstOption("Cloudflare Workers | https://user:secret@example.org/private");
assert.equal(projectCalls.filter((call) => call.url.endsWith("/plan") && call.method === "PUT").length, successfulPlans);
assert.match(research.document.getElementById("workspace-status").textContent, /without credentials/);
await editFirstOption("Cloudflare Workers | https://example.org/explicit-source");
research.document.getElementById("project-edit-plan").click();
research.document.getElementById("project-entities").value = ["Custom platform", ...research.document.getElementById("project-entities").value.split("\n").slice(1)].join("\n");
research.document.getElementById("project-criteria").value = research.document.getElementById("project-criteria").value.replace("Pricing", "Security");
submit(research, "project-plan-form");
await settle();
assert.equal(projectFixture.plan.status, "accepted");
assert.equal(projectFixture.entities[0].name, "Custom platform");
assert.equal(projectFixture.entities[0].url, undefined);
assert.equal(projectFixture.criteria[0].description, "");
console.log("PASS: visible suggested URLs, editable URL round trips, explicit URL removal, credential rejection and no metadata carryover on rename.");
assert.equal(research.document.querySelectorAll("#comparison-table tbody tr").length, 3);
assert.equal(research.document.querySelectorAll("#comparison-cards .comparison-entity").length, 5);
assert.match(research.document.getElementById("project-coverage").textContent, /15 comparison cells · 0 direct excerpts · 0 model inferences · 0 conflicts · 15 gaps/);
research.document.getElementById("project-run").click();
await settle();
assert.equal(projectFixture.run.status, "queued");
assert.match(research.document.getElementById("project-progress-detail").textContent, /2 \/ 12 source fetches/);
assert.match(research.document.getElementById("workspace-status").textContent, /Research queued/);
for (const [state, expected] of [["completed", /Research complete/], ["failed", /Research stopped with an error/], ["cancelled", /Run stopped/], ["budget_exhausted", /research budget was reached/]]) {
  projectFixture.run.status = state;
  await research.context.pollWorkspace();
  await settle();
  assert.match(research.document.getElementById("workspace-status").textContent, expected);
  assert.doesNotMatch(research.document.getElementById("workspace-status").textContent, /queued/);
  research.document.getElementById("project-refresh").click();
  await settle();
  assert.match(research.document.getElementById("workspace-status").textContent, /A new run is queued/);
}
for (const action of ["notes", "export", "error"]) {
  if (action === "notes") submit(research, "project-memory-form");
  if (action === "export") research.document.getElementById("project-recovery-export").click();
  if (action === "error") {
    research.context.fetch = async () => { throw new Error("Temporary refresh failure; try again."); };
    await research.context.pollWorkspace();
    research.context.fetch = projectFetcher;
  }
  await settle();
  const notice = research.document.getElementById("workspace-status").textContent;
  assert.match(notice, action === "notes" ? /private notes saved/ : action === "export" ? /Private recovery file exported/ : /Temporary refresh failure/);
  projectFixture.run.status = "completed";
  await research.context.pollWorkspace();
  await settle();
  assert.equal(research.document.getElementById("workspace-status").textContent, notice);
  research.document.getElementById("project-refresh").click();
  await settle();
}
console.log("PASS: terminal polling replaces stale queued notices and preserves later notes, exports and errors.");
research.document.getElementById("project-pause").click();
await settle();
assert.equal(projectFixture.run.status, "paused");
assert.equal(research.document.getElementById("project-resume").hidden, false);
research.document.getElementById("project-resume").click();
await settle();
assert.equal(projectFixture.run.status, "running");
assert.equal(projectFixture.run.fetches_used, 2);
assert.equal(projectCalls.filter((call) => call.url.endsWith("/run")).at(-1).input.resume, true);

Object.assign(projectFixture.cells[0], { value: quote, status: "supported", method: "extractive", evidence_ids: ["evidence-1"], revision: 1, pending_proposal_count: 1 });
Object.assign(projectFixture.cells[1], { value: "A model-assisted interpretation.", status: "inference", method: "model", evidence_ids: ["evidence-1"] });
Object.assign(projectFixture.cells[2], { value: "Sources disagree on this criterion.", status: "conflicting", method: "model", evidence_ids: ["evidence-1"] });
projectFixture.run.status = "completed";
projectFixture.run.model_tokens_reserved = 250;
projectFixture.proposals = [{ id: "proposal-1", cell_id: projectFixture.cells[0].id, status: "pending", old_value: quote, new_value: "A changed quoted finding.", old_evidence_ids: ["evidence-1"], new_evidence_ids: ["evidence-1"], base_revision: 1, reason: "A later source passage differs.", created_at: "2026-12-03T02:00:00Z" }];
projectFixture.proposals.push({ id: "proposal-2", cell_id: projectFixture.cells[1].id, status: "pending", old_value: projectFixture.cells[1].value, new_value: "Another proposed interpretation.", old_evidence_ids: ["evidence-1"], new_evidence_ids: ["evidence-1"], base_revision: projectFixture.cells[1].revision, reason: "Another source passage differs.", created_at: "2026-12-03T02:00:00Z" });
research.document.getElementById("project-reload").click();
await settle();
assert.match(research.document.getElementById("project-coverage").textContent, /15 comparison cells · 1 direct excerpt · 1 model inference · 1 conflict · 12 gaps/);
const coverageText = research.document.getElementById("project-coverage").textContent;
assert.match(coverageText, /1 cited source/);
assert.match(research.document.getElementById("project-progress-detail").textContent, /250 reserved or unreported model tokens/);
assert.doesNotMatch(research.document.getElementById("project-progress-detail").textContent, /pending calls/);
assert.doesNotMatch(coverageText, /inspected sources|cells supported/);
const coverageCounts = [...coverageText.matchAll(/(\d+) (?:direct excerpt|model inference|conflict|gap)/g)].map((match) => Number(match[1]));
assert.equal(coverageCounts.reduce((sum, count) => sum + count, 0), 15);
assert.match(research.document.getElementById("project-evidence-legend").textContent, /Model inference/);
assert.equal(research.document.querySelectorAll("#comparison-table .cell-state.inference").length, 1);
assert.equal(research.document.querySelectorAll("#comparison-table script").length, 0);
const focusedCell = research.document.querySelector("#comparison-table .matrix-cell");
focusedCell.focus();
const stableCellKey = focusedCell.dataset.cellKey;
research.document.getElementById("project-reload").click();
await settle();
assert.equal(research.document.activeElement.dataset.cellKey, stableCellKey);
assert.notEqual(research.document.activeElement, focusedCell);
research.document.activeElement.click();
await settle();
assert.equal(research.document.getElementById("evidence-dialog").open, true);
assert.equal(research.document.querySelector("#evidence-dialog-body blockquote").textContent, quote);
assert.equal(research.document.querySelectorAll("#evidence-dialog script").length, 0);
assert.match(research.document.getElementById("evidence-dialog-body").textContent, /Exact snapshot offsets/);
assert.match(research.document.getElementById("evidence-dialog-body").textContent, /extraction is partial/);
research.document.getElementById("project-reload").click();
await settle();
research.document.getElementById("evidence-dialog-close").click();
assert.equal(research.document.activeElement.dataset.cellKey, stableCellKey);
function pressTabKey(app, id, key) {
  const event = new app.window.Event("keydown", { cancelable: true });
  Object.defineProperty(event, "key", { value: key });
  app.document.getElementById(id).dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
}
pressTabKey(research, "project-tab-comparison", "ArrowRight");
assert.equal(research.document.activeElement.id, "project-tab-changes");
assert.equal(research.document.getElementById("project-view-changes").hidden, false);
pressTabKey(research, "project-tab-changes", "End");
assert.equal(research.document.activeElement.id, "project-tab-memory");
assert.equal(research.document.getElementById("project-view-memory").hidden, false);
pressTabKey(research, "project-tab-memory", "Home");
assert.equal(research.document.activeElement.id, "project-tab-comparison");
assert.equal([...research.document.querySelectorAll("[data-project-view]")].filter((button) => button.getAttribute("tabindex") === "0").length, 1);
research.document.getElementById("project-tab-sources").click();
await settle();
const sourceControl = research.document.querySelector("#project-sources button");
sourceControl.focus();
const sourceFocusKey = sourceControl.dataset.focusKey;
research.document.getElementById("project-reload").click();
await settle();
assert.equal(research.document.activeElement.dataset.focusKey, sourceFocusKey);
assert.notEqual(research.document.activeElement, sourceControl);
research.document.activeElement.click();
await settle();
research.document.getElementById("project-reload").click();
await settle();
research.document.getElementById("evidence-dialog-close").click();
assert.equal(research.document.activeElement.dataset.focusKey, sourceFocusKey);
research.document.getElementById("project-tab-changes").click();
assert.equal(research.document.getElementById("project-view-changes").hidden, false);
const reviewControl = research.document.querySelector("#project-proposals .review-evidence button");
reviewControl.focus();
const reviewFocusKey = reviewControl.dataset.focusKey;
research.document.getElementById("project-reload").click();
await settle();
assert.equal(research.document.activeElement.dataset.focusKey, reviewFocusKey);
research.document.activeElement.click();
await settle();
research.document.getElementById("project-reload").click();
await settle();
research.document.getElementById("evidence-dialog-close").click();
assert.equal(research.document.activeElement.dataset.focusKey, reviewFocusKey);
assert.equal(projectFixture.cells[0].value, quote);
research.document.querySelector("#project-proposals .primary").click();
await settle();
assert.equal(projectFixture.cells[0].value, "A changed quoted finding.");
assert.equal(projectFixture.proposals[0].status, "accepted");
const nextDismiss = research.document.querySelector('#project-proposals [data-review-action="dismiss"]');
assert.ok(nextDismiss);
assert.equal(nextDismiss.disabled, false);
const priorInference = projectFixture.cells[1].value;
nextDismiss.click();
await settle();
assert.equal(projectFixture.proposals[1].status, "dismissed");
assert.equal(projectFixture.cells[1].value, priorInference);
console.log("PASS: keyboard tabs, source/review focus across refresh, modal return focus and consecutive proposal review actions.");
research.document.getElementById("project-tab-memory").click();
research.document.getElementById("project-notes").value = "Private decision rationale";
submit(research, "project-memory-form");
assert.equal(research.document.getElementById("project-notes").disabled, true);
await settle();
assert.equal(research.document.getElementById("project-notes").disabled, false);
assert.equal(projectFixture.notes, "Private decision rationale");
research.document.getElementById("project-export-csv").click();
await settle();
assert.match(research.downloads.at(-1).name, /\.csv$/);
assert.equal(research.blobs.at(-1).type, "text/csv;charset=utf-8");
assert.equal(await research.blobs.at(-1).text(), csvFixture);
assert.equal(projectCalls.filter((call) => call.url.endsWith("/export?format=csv")).at(-1).authorization, "Bearer " + editorKey);
research.document.getElementById("project-share").click();
research.document.getElementById("project-share-create").click();
await settle();
const generatedShare = research.document.getElementById("project-share-url").value;
assert.equal(new URL(generatedShare).hash, "#share=" + viewerKey);
assert.equal(generatedShare.includes(editorKey), false);
assert.equal(research.document.getElementById("project-share-revoke").hidden, false);
research.document.getElementById("project-share-revoke").click();
await settle();
assert.equal(research.document.getElementById("project-share-revoke").hidden, true);
assert.equal(projectCalls.some((call) => call.url.includes(editorKey) || call.url.includes(viewerKey)), false);

const panel = research.document.getElementById("grant-panel");
panel.open=true;
panel.dispatchEvent(new research.window.Event("toggle"));
await settle();
research.document.getElementById("grant-create").click();
await settle();
assert.equal(grants.length,1);
assert.equal(research.document.getElementById("grant-result").hidden,false);
research.document.getElementById("grant-copy").click();
await settle();
assert.deepEqual(JSON.parse(research.clipboard.at(-1)),{[projectId]:{profile:"reader",token:grantToken}});
assert.ok(!research.document.toString().includes(grantToken));
assert.ok(!JSON.stringify([...research.store,...research.session,...research.historyWrites,...projectCalls]).includes(grantToken));
research.document.getElementById("share-dialog-close").click();
assert.equal(research.document.getElementById("grant-result").hidden,true);
const copies=research.clipboard.length;
research.document.getElementById("grant-copy").click();
await settle();
assert.equal(research.clipboard.length,copies);
research.document.getElementById("project-share").click();
panel.open=true;
panel.dispatchEvent(new research.window.Event("toggle"));
await settle();
research.document.querySelector("#grant-list button").click();
await settle();
assert.equal(grants.length,0);
assert.equal(research.document.querySelector("#grant-list button"),null);
research.document.getElementById("share-dialog-close").click();
console.log("PASS: temporary agent access, one-time private configuration and revocation.");

const viewerCalls = [];
let sharedAccessRevoked = false;
let sharedAccessStatus = 403;
const viewerOnlyFetch = async (url, options = {}) => {
  viewerCalls.push({ url, method: options.method || "GET", authorization: options.headers.Authorization });
  assert.equal(options.headers.Authorization, "Bearer " + viewerKey);
  if (sharedAccessRevoked) return new Response(JSON.stringify({ error: "Project capability required" }), { status: sharedAccessStatus });
  if (url.endsWith("/export?format=json")) return json({ id: projectId, name: projectFixture.name, cells: projectFixture.cells });
  if (url.includes("/evidence/")) return json(evidenceFixture);
  return json({ ...projectFixture, access: "viewer", shares: undefined });
};
const viewer = browser(workspacePage, viewerOnlyFetch);
const recoveryRows = JSON.parse(research.store.get("agentsweb.projects.v1"));
recoveryRows[0].admin_metadata = "not-an-export-field";
recoveryRows[0].shares = [{ token: viewerKey }];
viewer.store.set("agentsweb.projects.v1", JSON.stringify(recoveryRows));
viewer.context.location = new URL(generatedShare);
vm.runInContext(siteScript, viewer.context);
await settle();
assert.equal(viewer.context.location.hash, "");
assert.equal(viewer.document.getElementById("project-picker").value, "");
assert.equal(viewer.document.getElementById("project-plan").hidden, true);
assert.equal(viewer.document.getElementById("project-share").hidden, true);
assert.equal(viewer.document.getElementById("project-memory-save").hidden, true);
assert.equal(viewer.document.getElementById("project-delete-section").hidden, true);
assert.equal(viewer.document.getElementById("project-delete").disabled, true);
assert.equal(viewer.document.getElementById("project-notes").value, "");
assert.equal(viewer.document.getElementById("project-notes").readOnly, true);
viewer.document.getElementById("project-run").click();
viewer.document.getElementById("project-delete").click();
await settle();
assert.equal(viewerCalls.every((call) => call.method === "GET"), true);
assert.equal(viewerCalls.some((call) => call.url.includes(viewerKey)), false);
viewer.document.getElementById("project-recovery-export").click();
await settle();
const recoveryExport = JSON.parse(await viewer.blobs.at(-1).text());
assert.deepEqual(Object.keys(recoveryExport).sort(), ["projects", "type", "version"]);
assert.deepEqual(Object.keys(recoveryExport.projects[0]).sort(), ["id", "name", "token"]);
assert.equal(recoveryExport.projects[0].token, editorKey);
assert.equal(JSON.stringify(recoveryExport).includes(viewerKey), false);
assert.equal(JSON.stringify(recoveryExport).includes("not-an-export-field"), false);
viewer.document.getElementById("project-export-json").click();
await settle();
const sharedExport = await viewer.blobs.at(-1).text();
assert.equal(sharedExport.includes(editorKey), false);
assert.equal(sharedExport.includes(viewerKey), false);
assert.equal(sharedExport.includes("not-an-export-field"), false);
assert.equal(sharedExport.includes("Private decision rationale"), false);
assert.equal(JSON.parse(sharedExport).notes, undefined);
console.log("PASS: private recovery contains only saved editor recovery fields; viewer capability/admin metadata stay out, and ordinary shared exports contain no keys or private notes.");
const reloadSharedView = () => {
  const next = browser(workspacePage, viewerOnlyFetch);
  next.store.set("agentsweb.projects.v1", viewer.store.get("agentsweb.projects.v1"));
  for (const [key, value] of viewer.session) next.session.set(key, value);
  next.context.location = new URL(viewer.context.location.href);
  next.context.history.state = { ...viewer.context.history.state };
  vm.runInContext(siteScript, next.context);
  return next;
};
const reloadedViewer = reloadSharedView();
await settle();
assert.equal(reloadedViewer.document.getElementById("project-access-label").textContent, "READ-ONLY SHARED PROJECT");
assert.equal(reloadedViewer.document.getElementById("project-notes").value, "");
assert.equal(reloadedViewer.document.getElementById("project-share").hidden, true);
assert.equal(reloadedViewer.document.getElementById("project-picker").value, "");
sharedAccessRevoked = true;
const deniedViewer = reloadSharedView();
await settle();
assert.equal(deniedViewer.document.getElementById("project-editor").hidden, true);
assert.equal(deniedViewer.document.getElementById("workspace-status").textContent, "This shared link is no longer available. Ask the owner for a new link.");
assert.equal(deniedViewer.session.get("agentsweb.viewer." + projectId), viewerKey);
assert.equal(deniedViewer.document.getElementById("project-picker").value, "");
sharedAccessStatus = 401;
const unauthorizedViewer = reloadSharedView();
await settle();
assert.equal(unauthorizedViewer.document.getElementById("workspace-status").textContent, "This shared link is no longer available. Ask the owner for a new link.");
assert.equal(unauthorizedViewer.document.getElementById("project-editor").hidden, true);
sharedAccessStatus = 403;
assert.equal(viewerCalls.every((call) => call.authorization === "Bearer " + viewerKey), true);
const deniedEditor = browser(workspacePage, async (url, options = {}) => {
  assert.equal(options.headers.Authorization, "Bearer " + editorKey);
  return new Response(JSON.stringify({ error: "Project capability required" }), { status: 401 });
});
deniedEditor.store.set("agentsweb.projects.v1", research.store.get("agentsweb.projects.v1"));
deniedEditor.context.location = new URL("https://agentsweb.org/workspace?project=" + projectId);
vm.runInContext(siteScript, deniedEditor.context);
await settle();
assert.equal(deniedEditor.document.getElementById("project-editor").hidden, true);
assert.match(deniedEditor.document.getElementById("workspace-status").textContent, /Import a private recovery file with a valid editor key/);
assert.equal(JSON.parse(deniedEditor.store.get("agentsweb.projects.v1"))[0].token, editorKey);
const noSession = browser(workspacePage, async () => { throw new Error("A lost viewer session must not send the editor key automatically"); });
noSession.store.set("agentsweb.projects.v1", viewer.store.get("agentsweb.projects.v1"));
noSession.context.location = new URL(viewer.context.location.href);
noSession.context.history.state = { ...viewer.context.history.state };
vm.runInContext(siteScript, noSession.context);
await settle();
assert.equal(noSession.document.getElementById("project-editor").hidden, true);
assert.match(noSession.document.getElementById("workspace-status").textContent, /No valid shared access key/);
const explicitEditorCalls = [];
deniedViewer.context.fetch = async (url, options = {}) => {
  explicitEditorCalls.push(options.headers.Authorization);
  assert.equal(options.headers.Authorization, "Bearer " + editorKey);
  if (url.includes("/evidence/")) return json(evidenceFixture);
  return json(projectFixture);
};
deniedViewer.document.getElementById("project-picker").value = projectId;
deniedViewer.document.getElementById("project-picker").dispatchEvent(new deniedViewer.window.Event("change"));
await settle();
assert.equal(deniedViewer.session.has("agentsweb.viewer." + projectId), false);
assert.equal(deniedViewer.context.history.state.workspace_access, "editor");
assert.equal(deniedViewer.document.getElementById("project-access-label").textContent, "PRIVATE RESEARCH PROJECT");
assert.equal(deniedViewer.document.getElementById("project-notes").value, "Private decision rationale");
assert.ok(explicitEditorCalls.length > 0);
console.log("PASS: explicit shared sessions stay read-only after reload with a saved editor key; revoked or lost viewer access never falls back until explicit editor selection.");
console.log("PASS: workspace plan review, five-option matrix/mobile cards, pause/resume budgets, exact safe quotes, explicit proposal review, memory and revocable read-only sharing.");

let deleteConfirmation = "";
research.window.confirm = (text) => { deleteConfirmation = text; return false; };
research.document.getElementById("project-delete").click();
await settle();
assert.equal(projectCalls.filter((call) => call.method === "DELETE" && call.url === "/projects/" + projectId).length, 0);
assert.match(deleteConfirmation, /server-stored research, evidence snapshots, notes and shared links/);
assert.match(deleteConfirmation, /not just forgetting a key/);
research.window.confirm = () => true;
research.document.getElementById("project-delete").click();
await settle();
assert.equal(serverDeleted, false);
assert.equal(JSON.parse(research.store.get("agentsweb.projects.v1"))[0].id, projectId);
assert.match(research.document.getElementById("workspace-status").textContent, /Deletion was not confirmed/);
deleteStatus = 200;
research.document.getElementById("project-delete").click();
await settle();
assert.equal(serverDeleted, true);
assert.deepEqual(JSON.parse(research.store.get("agentsweb.projects.v1")), []);
assert.equal(research.document.getElementById("project-editor").hidden, true);
assert.equal(research.document.getElementById("project-welcome").hidden, false);
assert.equal(research.document.getElementById("project-recovery-export").disabled, true);
assert.equal(research.document.getElementById("project-notes").value, "");
assert.equal(research.document.querySelectorAll("#comparison-table .matrix-cell").length, 0);
assert.match(research.document.getElementById("workspace-status").textContent, /Project deleted from the server/);
const deletes = projectCalls.filter((call) => call.method === "DELETE" && call.url === "/projects/" + projectId);
assert.equal(deletes.length, 2);
assert.equal(deletes.every((call) => call.authorization === "Bearer " + editorKey), true);
console.log("PASS: authenticated CSV export, viewer deletion exclusion, explicit deletion confirmation, failed-deletion key retention and successful local cleanup.");
