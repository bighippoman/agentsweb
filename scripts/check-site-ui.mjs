/** Exercise the shipped browser script in a DOM without network or real credentials. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseHTML } from "linkedom";
import { playground, watch, status } from "../src/site-panels.ts";

// Native Node TS imports preserve this plain-JS browser payload. Resolve its two
// imports explicitly, without writing generated files into the source checkout.
const source = readFileSync(new URL("../src/site-client.ts", import.meta.url), "utf8")
  .replace('"./site-client-watch.js"', JSON.stringify(new URL("../src/site-client-watch.ts", import.meta.url).href))
  .replace('"./site-client-status.js"', JSON.stringify(new URL("../src/site-client-status.ts", import.meta.url).href));
const { siteScript } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
new vm.Script(siteScript);

function browser(html, fetcher) {
  const { window } = parseHTML("<html><body>" + html + "</body></html>");
  const store = new Map();
  const clipboard = [];
  const context = {
    document: window.document,
    window,
    navigator: { clipboard: { writeText: async (text) => clipboard.push(text) } },
    URL,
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
  };
  context.globalThis = context;
  vm.createContext(context);
  // linkedom does not implement the browser's mutable select value property.
  for (const select of window.document.querySelectorAll("select")) {
    Object.defineProperty(select, "value", { value: "", writable: true });
  }
  return { context, window, store, clipboard, document: window.document };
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
    queue: { ok: true, probe_ok: true, backlog_count: 0, backlog_bytes: 0, oldest_message_age_seconds: 0, recovery_pending: 337, warning: "Legacy verification records await recovery" },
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
