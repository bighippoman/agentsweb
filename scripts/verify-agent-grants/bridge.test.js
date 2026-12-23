import {
  env,
  applyD1Migrations,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import worker from "./src/index";
import { processProjectTask } from "./src/project-engine";
import {
  WORKSPACE_ACTIONS,
  WorkspaceClient,
} from "./intercept/build/workspace-client.js";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
const queue = [];
const bindings = {
  ...env,
  AI: undefined,
  REVALIDATE: {
    async send(message) {
      queue.push(message);
    },
  },
};
const notes = "SYNTHETIC_EDITOR_NOTE";
const sources = ["Cedar", "Harbor"].map((name) => ({
  name,
  url: "https://" + name.toLowerCase() + "-workspace.example.org/guide",
}));
const policy = {
  reader: ["get", "evidence"],
  runner: ["get", "evidence", "run", "pause"],
  exporter: ["get", "evidence", "export"],
};
let projectId,
  editorKey,
  viewerKey,
  audit,
  apiCalls,
  sourceCalls,
  grants,
  sensitive;
let editor, viewer;
let fixtureId = 0;
async function localRequest(url, init = {}) {
  const target = new URL(url);
  if (
    target.origin !== "https://agentsweb.org" ||
    !target.pathname.startsWith("/projects")
  )
    throw new Error("Local Worker accepts project routes only");
  apiCalls++;
  const ctx = createExecutionContext();
  const headers = new Headers(init.headers);
  // Simulate two local clients, the provisioning service and the agent.
  const clientAddress = headers.has("X-Agentsweb-Grant")
    ? "198.51.100."
    : "192.0.2.";
  headers.set("CF-Connecting-IP", clientAddress + fixtureId);
  const res = await worker.fetch(
    new Request(target.href, {
      method: init.method,
      headers,
      body: init.body,
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
function localFetch(input, init) {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.origin === "https://agentsweb.org")
    return localRequest(url.href, init);
  const source = sources.find((s) => new URL(s.url).origin === url.origin);
  if (!source || !["/guide", "/robots.txt"].includes(url.pathname))
    throw new Error(
      "Unexpected request outside the fixture. No network allowed.",
    );
  sourceCalls++;
  if (url.pathname === "/robots.txt")
    return new Response("User-agent: *\nAllow: /");
  const { name } = source;
  return new Response(
    "# " +
      name +
      " Standard plan\n\n## Monthly price\n\nThe " +
      name +
      " Standard plan costs $" +
      (name === "Cedar" ? 10 : 20) +
      " per month, billed monthly in USD. " +
      "This is the recurring price for the Standard subscription.\n\n## Project limit\n\nThe " +
      name +
      " Standard plan includes 5 projects. Every included project has its own workspace and " +
      "configuration, and the published limit applies to the Standard plan.\n",
    { headers: { "Content-Type": "text/markdown" } },
  );
}
const legacy = (token) =>
  new WorkspaceClient(() => JSON.stringify({ [projectId]: token }));
const delegated = (grant, project = projectId) =>
  new WorkspaceClient(
    () => JSON.stringify({ [project]: editorKey }),
    JSON.stringify({
      [project]: { profile: grant.profile, token: grant.token },
    }),
  );
const ask = (client, action, options = {}) =>
  client.request({ projectId, action, ...options });
function withoutSecrets(result, allowNotes = false) {
  const text = JSON.stringify(result);
  for (const key of sensitive)
    expect(text.includes(key), "Credential found in ordinary result").toBe(
      false,
    );
  if (!allowNotes)
    expect(
      text.includes(notes),
      "Editor notes found in a restricted result",
    ).toBe(false);
  expect(text.includes("privateCredential")).toBe(false);
}
async function admin(path, method, body) {
  const res = await localRequest(
    "https://agentsweb.org/projects/" + projectId + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + editorKey,
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
  );
  expect(res.ok, "Editor request " + method + " " + path).toBe(true);
  return res.json();
}
async function issue(profile) {
  const grant = await admin("/grants", "POST", { profile, ttl_seconds: 3600 });
  expect(grant.profile).toBe(profile);
  expect(typeof grant.token === "string" && grant.token.length === 64).toBe(
    true,
  );
  sensitive.add(grant.token);
  return grant;
}
async function drain() {
  let count = 0;
  while (queue.length) {
    if (++count > 100) throw new Error("Unexpected task fan-out");
    const message = queue.shift();
    if (message.type) await processProjectTask(bindings, message.task_id);
  }
}
beforeEach(async () => {
  vi.stubGlobal("fetch", localFetch);
  audit = vi.spyOn(console, "info").mockImplementation(() => {});
  // Independent synthetic clients keep the local per-IP limits scoped to one test.
  fixtureId++;
  queue.length = 0;
  sourceCalls = apiCalls = 0;
  const creator = new WorkspaceClient(() => undefined);
  const created = await creator.request({
    action: "create",
    body: {
      question: "Compare Cedar and Harbor for monthly price and project limit",
      preferred_sources: sources.map((s) => s.url),
      budget: { max_sources: 4, max_seconds: 180, max_ai_tokens: 0 },
      notes,
    },
  });
  projectId = created.projectId;
  editorKey = created.privateCredential.token;
  editor = legacy(editorKey);
  await ask(editor, "set_plan", {
    body: {
      entities: sources,
      criteria: [
        {
          name: "Monthly price",
          description: "Standard plan monthly price in USD",
        },
        {
          name: "Project limit",
          description: "Standard plan number of projects",
        },
      ],
    },
  });
  viewerKey = (await ask(editor, "share", { body: {} })).privateCredential
    .token;
  viewer = legacy(viewerKey);
  sensitive = new Set([editorKey, viewerKey]);
  grants = {};
  for (const profile of Object.keys(policy))
    grants[profile] = await issue(profile);
});
afterEach(() => {
  try {
    if (sensitive && audit) withoutSecrets(audit.mock.calls);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("checks all 39 decisions with the compiled client, actual Worker, D1, KV and frozen evidence", async () => {
  await ask(editor, "run", { body: {} });
  await drain();
  const initial = (await ask(editor, "get")).data;
  const evidenceId = initial.cells.flatMap((cell) => cell.evidence_ids)[0];
  expect(sourceCalls).toBeGreaterThan(0);
  expect(evidenceId).toBeTruthy();
  let allowed = 0,
    denied = 0;
  for (const [profile, actions] of Object.entries(policy)) {
    const client = delegated(grants[profile]);
    for (const action of WORKSPACE_ACTIONS) {
      const before = apiCalls;
      const request = ask(
        client,
        action,
        action === "evidence" ? { evidenceId } : {},
      );
      if (!actions.includes(action)) {
        await expect(request).rejects.toThrow("does not allow");
        expect(apiCalls).toBe(before);
        denied++;
        continue;
      }
      const response = await request;
      expect(apiCalls).toBe(before + 1);
      withoutSecrets(response);
      if (action === "get")
        expect(response.data).toMatchObject({
          access: "agent",
          profile,
          id: projectId,
        });
      if (action === "evidence") expect(response.data.available).toBe(true);
      if (action === "export")
        expect(response.data.evidence.length).toBeGreaterThan(0);
      allowed++;
    }
  }
  expect({ allowed, denied }).toEqual({ allowed: 9, denied: 30 });
  for (const format of ["csv", "markdown"]) {
    const result = await ask(delegated(grants.exporter), "export", { format });
    expect(result.data.format).toBe(format);
    expect(result.data.content.length).toBeGreaterThan(0);
    withoutSecrets(result);
  }
});

it("keeps legacy editor and viewer credentials separate from grants and excludes tokens from reads, exports and logs", async () => {
  expect(sensitive.size).toBe(5);
  for (const [role, client, key] of [
    ["editor", editor, editorKey],
    ["viewer", viewer, viewerKey],
  ]) {
    const result = await ask(client, "get");
    expect(result.data.access).toBe(role);
    if (role === "editor") expect(result.data.notes).toBe(notes);
    withoutSecrets(result, role === "editor");
    for (const format of ["json", "csv", "markdown"])
      withoutSecrets(
        await ask(client, "export", { format }),
        role === "editor",
      );
    await expect(
      ask(delegated({ profile: "reader", token: key }), "get"),
    ).rejects.toThrow("Access denied");
  }
  for (const grant of Object.values(grants))
    await expect(ask(legacy(grant.token), "get")).rejects.toThrow(
      "Access denied",
    );
  withoutSecrets(await admin("/grants", "GET"));
});

it("enforces runner ownership, resume and one-run budget through the Worker", async () => {
  const runner = delegated(grants.runner);
  const other = delegated(await issue("runner"));
  const initial = (await ask(runner, "run")).data.run;
  expect(initial.limits).toMatchObject({ max_sources: 4, max_ai_tokens: 0 });
  await expect(ask(other, "pause")).rejects.toThrow("Access denied");
  withoutSecrets(await ask(runner, "pause"));
  await expect(ask(other, "run", { body: { resume: true } })).rejects.toThrow(
    "Access denied",
  );
  const resumed = await ask(runner, "run", { body: { resume: true } });
  withoutSecrets(resumed);
  expect(resumed.data.run.id).toBe(initial.id);
  await drain();
  expect((await ask(runner, "get")).data.run.status).toBe("completed");
  await expect(ask(runner, "run")).rejects.toThrow("conflict");
});

it("rejects mismatched profiles and projects, expired and revoked grants, including queued work", async () => {
  const wrong = delegated({ ...grants.reader, profile: "exporter" });
  await expect(ask(wrong, "export")).rejects.toThrow("Access denied");
  const second = (
    await new WorkspaceClient(() => undefined).request({
      action: "create",
      body: { question: "Compare two unrelated products" },
    })
  ).projectId;
  await expect(
    ask(delegated(grants.reader, second), "get", { projectId: second }),
  ).rejects.toThrow("Access denied");
  const runner = delegated(grants.runner);
  await ask(runner, "run");
  await admin("/grants/" + grants.runner.grant_id, "DELETE");
  await expect(ask(runner, "get")).rejects.toThrow("Access denied");
  await drain();
  expect(sourceCalls).toBe(0);
  expect((await ask(editor, "get")).data.run.status).toBe("cancelled");
  await env.DB.prepare(
    "UPDATE research_agent_grants SET created_at=?, expires_at=? WHERE id=?",
  )
    .bind(Date.now() - 60001, Date.now() - 1, grants.reader.grant_id)
    .run();
  await expect(ask(delegated(grants.reader), "get")).rejects.toThrow(
    "Access denied",
  );
  withoutSecrets(await ask(delegated(grants.exporter), "get"));
});
