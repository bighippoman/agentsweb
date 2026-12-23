import {
  env,
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import type { ResearchQueueMessage } from "../src/project-types";
import {
  processProjectTask,
  recoverProjectTasks,
  relevantSourceLinks,
  startRun,
} from "../src/project-engine";
import { projectRow, savePlan } from "../src/project-core";
import { dailyReserve } from "../src/project-budget";
import { settleUsage } from "../src/project-model";
import { numericClaimsSupported } from "../src/project-evidence";
import { ingest, remove } from "../src/store";

const messages: ResearchQueueMessage[] = [];
let sequence = 0,
  version = 1;
const bindings = {
  ...env,
  AI: undefined,
  REVALIDATE: {
    send: async (message: ResearchQueueMessage) => {
      messages.push(message);
    },
    metrics: async () => ({
      backlogCount: messages.length,
      backlogBytes: messages.length * 80,
      oldestMessageTimestamp: new Date(),
    }),
  },
} as Env;
const source = (name: string) =>
  `https://${name.toLowerCase()}-workspace.example.org/guide`;
function markdown(name: string) {
  return `# ${name} Standard plan\n\n## Monthly price\n\nThe ${name} Standard plan costs $${name === "Cedar" ? (version === 1 ? 10 : 12) : 20} per month, billed monthly in USD. This is the recurring price for the Standard subscription.\n\n## Project limit\n\nThe ${name} Standard plan includes ${name === "Cedar" ? 5 : 10} projects. Every included project has its own workspace and configuration, and the published limit applies to the Standard plan.\n\n## Footer\n\nCopyright ${version === 1 ? "2026" : "2027"}. Documentation layout updated for visitors.\n`;
}
async function request(
  path: string,
  method = "GET",
  data?: any,
  token?: string,
  custom: Env = bindings,
  grantProfile?: string,
) {
  const headers = new Headers({
    "CF-Connecting-IP": `projects-test-${++sequence}`,
  });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (grantProfile !== undefined)
    headers.set("X-Agentsweb-Grant", grantProfile);
  const ctx = createExecutionContext(),
    response = await worker.fetch(
      new Request("https://agentsweb.org" + path, {
        method,
        headers,
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      }),
      custom,
      ctx,
    );
  await waitOnExecutionContext(ctx);
  return response;
}
async function create(
  custom: Env = bindings,
  budget: any = { max_sources: 4, max_seconds: 180, max_ai_tokens: 0 },
) {
  const response = await request(
    "/projects",
    "POST",
    {
      question: "Compare Cedar and Harbor for monthly price and project limit",
      notes: "EDITOR PRIVATE NOTE",
      preferred_sources: [source("Cedar"), source("Harbor")],
      budget,
    },
    undefined,
    custom,
  );
  expect(response.status).toBe(201);
  const data = await response.json<any>();
  return { id: data.project.id, token: data.token };
}
async function plan(project: any, custom: Env = bindings) {
  const response = await request(
    `/projects/${project.id}/plan`,
    "PUT",
    {
      entities: ["Cedar", "Harbor"].map((name) => ({
        name,
        url: source(name),
      })),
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
    project.token,
    custom,
  );
  expect(response.status).toBe(200);
  return response.json<any>();
}
async function snapshot(project: any, custom: Env = bindings) {
  return (
    await request(
      `/projects/${project.id}`,
      "GET",
      undefined,
      project.token,
      custom,
    )
  ).json<any>();
}
async function drain(custom: Env = bindings) {
  let steps = 0;
  while (messages.length) {
    if (++steps > 100) throw new Error("Task fanout did not terminate");
    const message = messages.shift()!;
    if ("type" in message) await processProjectTask(custom, message.task_id);
  }
  return steps;
}
async function run(project: any, options: any = {}, custom: Env = bindings) {
  const response = await request(
    `/projects/${project.id}/run`,
    "POST",
    options,
    project.token,
    custom,
  );
  expect(response.status).toBe(202);
  await drain(custom);
  return snapshot(project, custom);
}
beforeEach(() => {
  messages.length = 0;
  version = 1;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /");
      return new Response(
        markdown(url.includes("cedar") ? "Cedar" : "Harbor"),
        { headers: { "Content-Type": "text/markdown" } },
      );
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("private research workspace", () => {
  it("rolls back the run when initial task creation fails, allowing a clean retry", async () => {
    const project = await create();
    await plan(project);
    const row = (await projectRow(bindings, project.id))!;
    const broken = {
      ...bindings,
      DB: {
        prepare: (sql: string) => env.DB.prepare(sql),
        batch: (statements: D1PreparedStatement[]) =>
          env.DB.batch([
            ...statements,
            env.DB.prepare(
              "INSERT INTO missing_research_test_table(value) VALUES(1)",
            ),
          ]),
      },
    } as Env;
    await expect(startRun(broken, row, {})).rejects.toThrow(
      "Run could not be created",
    );
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM research_runs WHERE project_id=?",
        )
          .bind(project.id)
          .first<any>()
      ).n,
    ).toBe(0);
    expect(messages).toHaveLength(0);
    const retried = await startRun(bindings, row, {});
    expect(retried?.total_tasks).toBe(2);
    await drain();
    expect((await snapshot(project)).run.status).toBe("completed");
  });
  it("keeps plan acceptance atomic with the comparison grid when a run races it", async () => {
    const project = await create();
    await plan(project);
    const original = (await projectRow(bindings, project.id))!;
    await Promise.allSettled([
      savePlan(
        bindings,
        original,
        {
          entities: [{ name: "New alternative", url: source("Cedar") }],
          criteria: [{ name: "New criterion", description: "" }],
        },
        true,
      ),
      startRun(bindings, original, {}),
    ]);
    const current = (await projectRow(bindings, project.id))!,
      currentPlan = JSON.parse(current.plan);
    const cells = await env.DB.prepare(
      "SELECT entity_id,criterion_id FROM research_cells WHERE project_id=?",
    )
      .bind(project.id)
      .all<any>();
    expect(cells.results).toHaveLength(
      currentPlan.entities.length * currentPlan.criteria.length,
    );
    expect(
      cells.results.every(
        (c) =>
          currentPlan.entities.some((e: any) => e.id === c.entity_id) &&
          currentPlan.criteria.some((r: any) => r.id === c.criterion_id),
      ),
    ).toBe(true);
    const active = await env.DB.prepare(
      "SELECT plan_revision FROM research_runs WHERE project_id=? AND status IN ('queued','running','paused')",
    )
      .bind(project.id)
      .first<any>();
    if (active) expect(active.plan_revision).toBe(current.plan_revision);
    await request(`/projects/${project.id}/cancel`, "POST", {}, project.token);
  });
  it("retains the current retrieval cursor when pause wins during an in-flight fetch", async () => {
    const project = await create();
    await plan(project);
    await request(
      `/projects/${project.id}/run`,
      "POST",
      { force_refresh: true },
      project.token,
    );
    const first = messages.shift()!;
    if (!("type" in first)) throw new Error("Expected project task");
    await processProjectTask(bindings, first.task_id);
    let paused = false;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /");
      if (!paused) {
        paused = true;
        await request(
          `/projects/${project.id}/pause`,
          "POST",
          {},
          project.token,
        );
      }
      return new Response(
        markdown(url.includes("cedar") ? "Cedar" : "Harbor"),
        { headers: { "Content-Type": "text/markdown" } },
      );
    });
    await processProjectTask(bindings, first.task_id);
    const task = await env.DB.prepare(
      "SELECT phase,state,status FROM research_tasks WHERE id=?",
    )
      .bind(first.task_id)
      .first<any>();
    expect(task.phase).toBe("retrieval");
    expect(JSON.parse(task.state).cursor).toBe(0);
    expect(task.status).toBe("pending");
    const pausedRun = await snapshot(project);
    expect(pausedRun.run.fetches_used).toBe(1);
    expect(pausedRun.cells.every((c: any) => !c.value)).toBe(true);
    await request(
      `/projects/${project.id}/run`,
      "POST",
      { resume: true },
      project.token,
    );
    await drain();
    const resumed = await snapshot(project);
    expect(resumed.run.status).toBe("completed");
    expect(resumed.run.fetches_used).toBe(3);
    expect(resumed.cells.every((c: any) => c.value)).toBe(true);
  });
  it("does not mark synthesis complete if pause wins before the cell transaction", async () => {
    const project = await create();
    await plan(project);
    await request(
      `/projects/${project.id}/run`,
      "POST",
      { force_refresh: true },
      project.token,
    );
    const first = messages.shift()!;
    if (!("type" in first)) throw new Error("Expected task");
    await processProjectTask(bindings, first.task_id);
    await processProjectTask(bindings, first.task_id);
    let paused = false;
    const racing = {
      ...bindings,
      DB: {
        prepare: (sql: string) => env.DB.prepare(sql),
        batch: async (statements: D1PreparedStatement[]) => {
          if (!paused) {
            paused = true;
            await request(
              `/projects/${project.id}/pause`,
              "POST",
              {},
              project.token,
            );
          }
          return env.DB.batch(statements);
        },
      },
    } as Env;
    await processProjectTask(racing, first.task_id);
    const task = await env.DB.prepare(
      "SELECT phase,status FROM research_tasks WHERE id=?",
    )
      .bind(first.task_id)
      .first<any>();
    expect(task).toEqual({ phase: "synthesis", status: "pending" });
    expect((await snapshot(project)).cells.every((c: any) => !c.value)).toBe(
      true,
    );
    await request(
      `/projects/${project.id}/run`,
      "POST",
      { resume: true },
      project.token,
    );
    await drain();
    expect((await snapshot(project)).cells.every((c: any) => c.value)).toBe(
      true,
    );
  });
  it("follows only bounded same-origin links relevant to accepted criteria", () => {
    const links = relevantSourceLinks(
      "[Pricing](/pricing) [Limits](/limits) [Remote pricing](https://evil.example/pricing) [Logout pricing](/logout) [Signed pricing](/pricing?token=secret) [Unrelated](/gallery)",
      "https://cedar.example/",
      [{ id: "p", name: "Price and runtime limits", description: "" }],
    );
    expect(links.sort()).toEqual([
      "https://cedar.example/limits",
      "https://cedar.example/pricing",
    ]);
  });
  it("allows official documentation siblings while preserving product scope and tenant boundaries", () => {
    const criteria = [
      { id: "p", name: "Pricing and runtime limits", description: "" },
    ];
    const links = relevantSourceLinks(
      "[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) [Workers runtime limits](https://developers.cloudflare.com/workers/platform/limits/) [Corporate plans](/plans.md) [Other product pricing](https://developers.cloudflare.com/r2/pricing/) [Outside pricing](https://docs.cloudflare.com.evil.example/workers/pricing/) [Untrusted sibling Workers pricing](https://customer.cloudflare.com/workers/pricing/) [Insecure Workers pricing](http://developers.cloudflare.com/workers/pricing/)",
      "https://workers.cloudflare.com/",
      criteria,
      {
        id: "workers",
        name: "Cloudflare Workers",
        url: "https://workers.cloudflare.com/",
      },
    );
    expect(links.sort()).toEqual([
      "https://developers.cloudflare.com/workers/platform/limits/",
      "https://developers.cloudflare.com/workers/platform/pricing/",
    ]);
    expect(
      relevantSourceLinks(
        "[Pricing](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/) [Runtime limits](https://docs.netlify.com/functions/overview/)",
        "https://www.netlify.com/",
        criteria,
        { id: "netlify", name: "Netlify" },
      ),
    ).toHaveLength(2);
    expect(
      relevantSourceLinks(
        "[Pricing](https://docs.workers.dev/pricing)",
        "https://customer.workers.dev/",
        criteria,
        { id: "workers", name: "Workers" },
      ),
    ).toEqual([]);
    expect(
      relevantSourceLinks(
        "[Pricing](https://docs.co.uk/pricing)",
        "https://customer.co.uk/",
        criteria,
        { id: "co", name: "Co" },
      ),
    ).toEqual([]);
  });
  it("reaches pricing and limits from verified home pages without exceeding source budgets", async () => {
    const project = await create(bindings, {
      max_sources: 6,
      max_seconds: 180,
      max_ai_tokens: 0,
    });
    await plan(project);
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/robots.txt")
        return new Response("User-agent: *\nAllow: /");
      const name = url.hostname.includes("cedar") ? "Cedar" : "Harbor";
      const homepage = `# ${name}\n\nWelcome to ${name}. This product homepage introduces our public documentation and directs readers to the published pricing and runtime details. Consult the linked documentation for specific plan facts; this introduction makes no pricing or limit claims.\n\n[Pricing](/pricing) [Runtime limits](/limits) [More pricing](/pricing-extra) [Untrusted pricing](https://other.example/pricing)`;
      return new Response(
        url.pathname === "/guide" ? homepage : markdown(name),
        { headers: { "Content-Type": "text/markdown" } },
      );
    });
    const result = await run(project, { force_refresh: true });
    expect(result.run.status).toBe("completed");
    expect(result.run.fetches_used).toBe(6);
    expect(
      result.cells.every((cell: any) => cell.value && cell.evidence_ids.length),
    ).toBe(true);
    const urls = vi
      .mocked(fetch)
      .mock.calls.map((call) => String(call[0]))
      .filter((url) => !url.endsWith("/robots.txt"));
    expect(urls).toHaveLength(6);
    expect(urls.some((url) => url.endsWith("/pricing"))).toBe(true);
    expect(urls.some((url) => url.endsWith("/limits"))).toBe(true);
    expect(
      urls.some(
        (url) => url.includes("pricing-extra") || url.includes("other.example"),
      ),
    ).toBe(false);
  });
  it("uses the latest task phase when a duplicate delivery acquires a later lease", async () => {
    const project = await create();
    await plan(project);
    await request(
      `/projects/${project.id}/run`,
      "POST",
      { force_refresh: true },
      project.token,
    );
    const first = messages.shift()!;
    if (!("type" in first)) throw new Error("Expected task");
    let release!: () => void, reached!: () => void;
    const wait = new Promise<void>((resolve) => {
        release = resolve;
      }),
      atClaim = new Promise<void>((resolve) => {
        reached = resolve;
      });
    const delayed = {
      ...bindings,
      DB: {
        prepare: (sql: string) => {
          if (!sql.startsWith("UPDATE research_tasks SET status='running'"))
            return env.DB.prepare(sql);
          return {
            bind: (...args: any[]) => {
              const statement = env.DB.prepare(sql).bind(...args);
              return {
                first: async () => {
                  reached();
                  await wait;
                  return statement.first();
                },
              };
            },
          } as D1PreparedStatement;
        },
        batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
      },
    } as Env;
    const duplicate = processProjectTask(delayed, first.task_id);
    await atClaim;
    await processProjectTask(bindings, first.task_id);
    release();
    await duplicate;
    const row = await env.DB.prepare(
      "SELECT phase,state FROM research_tasks WHERE id=?",
    )
      .bind(first.task_id)
      .first<any>();
    expect(row.phase).toBe("synthesis");
    expect(JSON.parse(row.state).snapshot_ids).toHaveLength(1);
    await drain();
    expect((await snapshot(project)).run.fetches_used).toBe(2);
  });
  it("rejects changed signs, thousands prefixes and mismatched units in model claims", () => {
    for (const [claim, quote] of [
      ["$12 per month", "$12,000 per month"],
      ["$12", "$12.50"],
      ["-12%", "12%"],
      ["20 TB", "20 MB"],
      ["12%", "-12%"],
      ["2026-12-04", "2026-11-04"],
    ])
      expect(numericClaimsSupported(claim, [quote])).toBe(false);
    expect(
      numericClaimsSupported("$12,000 per month", [
        "The price is $12,000 per month.",
      ]),
    ).toBe(true);
    for (const text of [
      "Includes 5 projects.",
      "Maximum duration is 60 seconds.",
      "Memory is 128 MB.",
      "Costs $12.",
      "Uses 10.5 seconds.",
    ])
      expect(numericClaimsSupported(text, [text])).toBe(true);
  });
  it("creates an editable draft without researching and enforces capability boundaries", async () => {
    const a = await create(),
      b = await create();
    expect(messages).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    expect((await request(`/projects/${a.id}`)).status).toBe(401);
    expect(
      (await request(`/projects/${a.id}`, "GET", undefined, b.token)).status,
    ).toBe(401);
    const row = await env.DB.prepare(
      "SELECT token_hash FROM research_projects WHERE id=?",
    )
      .bind(a.id)
      .first<any>();
    expect(row.token_hash).not.toBe(a.token);
    expect(
      (await request(`/projects/${a.id}/run`, "POST", {}, a.token)).status,
    ).toBe(409);
    const generated = await (
      await request(`/projects/${a.id}/plan`, "POST", {}, a.token)
    ).json<any>();
    expect(generated.plan.method).toBe("heuristic");
    expect(generated.plan.limitations.length).toBeGreaterThan(0);
    expect(
      (
        await request(
          `/projects/${a.id}/plan`,
          "PUT",
          {
            entities: [{ name: "Private", url: "http://127.0.0.1/" }],
            criteria: [{ name: "Price" }],
          },
          a.token,
        )
      ).status,
    ).toBe(400);
  });
  it("prioritizes canonical deployment documentation over separate workflow products and narrow transfer guides", () => {
    const links = relevantSourceLinks(
      "[Workflows](https://nimbus.example.org/docs/workflows)\n[Claim deployments](https://nimbus.example.org/docs/deployments/claim-deployments)\n[Deployments](https://nimbus.example.org/docs/deployments)\n[Pricing](https://nimbus.example.org/docs/pricing)\n[Limits](https://nimbus.example.org/docs/limits)",
      "https://nimbus.example.org/docs",
      [
        {
          id: "deployment",
          name: "Deployment workflow",
          description: "How to deploy a web app",
        },
        { id: "price", name: "Pricing", description: "" },
        { id: "limits", name: "Runtime limits", description: "" },
      ],
      { id: "nimbus", name: "Nimbus" },
    );
    expect(links).not.toContain("https://nimbus.example.org/docs/workflows");
    expect(
      links.indexOf("https://nimbus.example.org/docs/deployments"),
    ).toBeLessThan(
      links.indexOf(
        "https://nimbus.example.org/docs/deployments/claim-deployments",
      ),
    );
    expect(links.slice(0, 3)).toEqual(
      expect.arrayContaining([
        "https://nimbus.example.org/docs/deployments",
        "https://nimbus.example.org/docs/pricing",
        "https://nimbus.example.org/docs/limits",
      ]),
    );
  });
  it("produces useful no-model findings backed by immutable exact evidence", async () => {
    const project = await create();
    await plan(project);
    const result = await run(project, { force_refresh: true });
    expect(result.run.status).toBe("completed");
    expect(result.cells).toHaveLength(4);
    expect(result.run.fetches_used).toBe(2);
    expect(result.run.model_tokens_used).toBe(0);
    expect(
      result.cells.every(
        (c: any) =>
          c.value &&
          c.status === "supported" &&
          c.method === "extractive" &&
          c.evidence_ids.length,
      ),
    ).toBe(true);
    for (const cell of result.cells) {
      const evidence = await (
        await request(
          `/projects/${project.id}/evidence/${cell.evidence_ids[0]}`,
          "GET",
          undefined,
          project.token,
        )
      ).json<any>();
      expect(evidence.available).toBe(true);
      expect(
        markdown(evidence.url.includes("cedar") ? "Cedar" : "Harbor").slice(
          evidence.start,
          evidence.end,
        ),
      ).toBe(evidence.quote);
      expect(
        evidence.context.slice(
          evidence.start - evidence.context_start,
          evidence.end - evidence.context_start,
        ),
      ).toBe(evidence.quote);
    }
    expect(
      (
        await request(
          `/projects/${project.id}/plan`,
          "PUT",
          { entities: [{ name: "Different" }], criteria: [{ name: "Other" }] },
          project.token,
        )
      ).status,
    ).toBe(409);
  });
  it("preserves run identity, completed work and spent budgets on pause/resume and rejects duplicate delivery", async () => {
    const project = await create();
    await plan(project);
    const started = await (
      await request(
        `/projects/${project.id}/run`,
        "POST",
        { force_refresh: true },
        project.token,
      )
    ).json<any>();
    const first = messages.shift()!;
    expect("type" in first).toBe(true);
    if ("type" in first)
      await Promise.all([
        processProjectTask(bindings, first.task_id),
        processProjectTask(bindings, first.task_id),
      ]);
    await request(`/projects/${project.id}/pause`, "POST", {}, project.token);
    await drain();
    const paused = await snapshot(project);
    expect(paused.run.status).toBe("paused");
    const resumed = await (
      await request(
        `/projects/${project.id}/run`,
        "POST",
        { resume: true },
        project.token,
      )
    ).json<any>();
    expect(resumed.run.id).toBe(started.run.id);
    await drain();
    const done = await snapshot(project);
    expect(done.run.status).toBe("completed");
    expect(done.run.fetches_used).toBe(2);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM research_tasks WHERE run_id=?",
    )
      .bind(started.run.id)
      .first<any>();
    expect(count.n).toBe(2);
  });
  it("proposes a real price edit, ignores unrelated footer edits and accepts through revision CAS", async () => {
    const project = await create();
    await plan(project);
    const first = await run(project, { force_refresh: true });
    const cedar = first.entities.find((e: any) => e.name === "Cedar"),
      harbor = first.entities.find((e: any) => e.name === "Harbor"),
      price = first.criteria.find((c: any) => c.name === "Monthly price");
    const oldCell = first.cells.find(
      (c: any) => c.entity_id === cedar.id && c.criterion_id === price.id,
    );
    const oldEvidence = await (
      await request(
        `/projects/${project.id}/evidence/${oldCell.evidence_ids[0]}`,
        "GET",
        undefined,
        project.token,
      )
    ).json<any>();
    version = 2;
    const next = await run(project, { force_refresh: true });
    const proposal = next.proposals.find(
      (p: any) => p.cell_id === oldCell.id && p.status === "pending",
    );
    expect(proposal.new_value).toContain("$12");
    expect(next.cells.find((c: any) => c.id === oldCell.id).value).toBe(
      oldCell.value,
    );
    expect(
      next.proposals.some(
        (p: any) =>
          p.cell_id ===
          next.cells.find(
            (c: any) =>
              c.entity_id === harbor.id && c.criterion_id === price.id,
          ).id,
      ),
    ).toBe(false);
    const preserved = await (
      await request(
        `/projects/${project.id}/evidence/${oldEvidence.id}`,
        "GET",
        undefined,
        project.token,
      )
    ).json<any>();
    expect(preserved.quote).toBe(oldEvidence.quote);
    expect(preserved.content_hash).toBe(oldEvidence.content_hash);
    expect(
      (
        await request(
          `/projects/${project.id}/review`,
          "POST",
          { proposal_id: proposal.id, action: "accept", expected_revision: 99 },
          project.token,
        )
      ).status,
    ).toBe(409);
    const reviews = await Promise.all([
      request(
        `/projects/${project.id}/review`,
        "POST",
        {
          proposal_id: proposal.id,
          action: "accept",
          expected_revision: oldCell.revision,
        },
        project.token,
      ),
      request(
        `/projects/${project.id}/review`,
        "POST",
        {
          proposal_id: proposal.id,
          action: "accept",
          expected_revision: oldCell.revision,
        },
        project.token,
      ),
    ]);
    expect(reviews.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      (await snapshot(project)).cells.find((c: any) => c.id === oldCell.id)
        .value,
    ).toContain("$12");
  });
  it("keeps readonly sharing separate, revokes immediately and redacts private notes from shared exports", async () => {
    const project = await create();
    await plan(project);
    await run(project);
    const share = await (
      await request(`/projects/${project.id}/share`, "POST", {}, project.token)
    ).json<any>();
    expect(share.token).not.toBe(project.token);
    expect(share.url).toContain("#share=");
    expect(share.url).not.toContain(project.token);
    const view = await (
      await request(`/projects/${project.id}`, "GET", undefined, share.token)
    ).json<any>();
    expect(view.notes).toBeUndefined();
    expect(view.shares).toBeUndefined();
    for (const action of ["run", "plan", "share", "review"])
      expect(
        (
          await request(
            `/projects/${project.id}/${action}`,
            "POST",
            {},
            share.token,
          )
        ).status,
      ).toBe(403);
    expect(
      (
        await request(
          `/projects/${project.id}`,
          "PATCH",
          { notes: "forbidden" },
          share.token,
        )
      ).status,
    ).toBe(403);
    for (const format of ["json", "markdown", "csv"]) {
      const text = await (
        await request(
          `/projects/${project.id}/export?format=${format}`,
          "GET",
          undefined,
          share.token,
        )
      ).text();
      expect(text).not.toContain("EDITOR PRIVATE NOTE");
      expect(text).not.toContain(project.token);
      expect(text).not.toContain(share.token);
      expect(text).toContain("https://");
    }
    await request(
      `/projects/${project.id}/share/${share.share_id}`,
      "DELETE",
      undefined,
      project.token,
    );
    expect(
      (await request(`/projects/${project.id}`, "GET", undefined, share.token))
        .status,
    ).toBe(401);
  });
  it("suppresses removed source evidence and derived findings, and neutralizes CSV formulas", async () => {
    const project = await create();
    await plan(project);
    const result = await run(project, { force_refresh: true });
    const cedar = result.entities.find((e: any) => e.name === "Cedar"),
      cell = result.cells.find((c: any) => c.entity_id === cedar.id);
    await env.DB.prepare("UPDATE research_cells SET value='=1+1' WHERE id=?")
      .bind(cell.id)
      .run();
    expect(
      await (
        await request(
          `/projects/${project.id}/export?format=csv`,
          "GET",
          undefined,
          project.token,
        )
      ).text(),
    ).toContain("'=1+1");
    await env.DB.prepare("UPDATE research_cells SET value=? WHERE id=?")
      .bind(
        "![remote](https://tracker.example/pixel)\n# Heading\n[link](https://tracker.example)",
        cell.id,
      )
      .run();
    const exportedMarkdown = await (
      await request(
        `/projects/${project.id}/export?format=markdown`,
        "GET",
        undefined,
        project.token,
      )
    ).text();
    expect(exportedMarkdown).not.toContain("![remote](");
    expect(exportedMarkdown).toContain("\\!\\[remote\\]\\(");
    expect(exportedMarkdown).toContain("\\# Heading");
    expect(exportedMarkdown).not.toContain("[link](");
    const other = await create();
    expect(
      (
        await request(
          `/projects/${other.id}/evidence/${cell.evidence_ids[0]}`,
          "GET",
          undefined,
          other.token,
        )
      ).status,
    ).toBe(404);
    await remove(bindings, source("Cedar"), "test owner removal");
    const redacted = await snapshot(project);
    expect(
      redacted.cells
        .filter((c: any) => c.entity_id === cedar.id)
        .every((c: any) => c.value === "" && c.status === "unavailable"),
    ).toBe(true);
    const evidence = await (
      await request(
        `/projects/${project.id}/evidence/${cell.evidence_ids[0]}`,
        "GET",
        undefined,
        project.token,
      )
    ).json<any>();
    expect(evidence.available).toBe(false);
    expect(evidence.quote).toBe("");
    expect(evidence.context).toBeUndefined();
    for (const format of ["json", "markdown", "csv"])
      expect(
        await (
          await request(
            `/projects/${project.id}/export?format=${format}`,
            "GET",
            undefined,
            project.token,
          )
        ).text(),
      ).not.toContain("=1+1");
    await env.DB.prepare("DELETE FROM removals WHERE key=?")
      .bind(source("Cedar"))
      .run();
  });
  it("reserves daily budgets atomically and reconciles reported AI usage only once", async () => {
    const reserves = await Promise.all(
      Array.from({ length: 8 }, () =>
        dailyReserve(bindings, "test-atomic-" + sequence, 1, 3),
      ),
    );
    expect(reserves.filter(Boolean)).toHaveLength(3);
    const mock = vi.fn(async () => ({
      response: {
        entities: [{ name: "Cedar" }, { name: "Harbor" }],
        criteria: [{ name: "Price", description: "Monthly price" }],
      },
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));
    const ai = { ...bindings, AI: { run: mock } } as Env,
      project = await create(ai, {
        max_sources: 4,
        max_seconds: 180,
        max_ai_tokens: 16000,
      });
    const response = await request(
      `/projects/${project.id}/plan`,
      "POST",
      {},
      project.token,
      ai,
    );
    expect(response.status).toBe(200);
    expect((await response.json<any>()).plan.method).toBe("model");
    expect(mock).toHaveBeenCalledOnce();
    const reservation = await env.DB.prepare(
      "SELECT * FROM research_ai_reservations WHERE project_id=?",
    )
      .bind(project.id)
      .first<any>();
    expect(reservation.settled).toBe(1);
    expect(reservation.reserved).toBeGreaterThan(150);
    const before = await env.DB.prepare(
      "SELECT used FROM research_daily_budget WHERE kind='model_tokens'",
    ).first<any>();
    await settleUsage(ai, reservation.id, {
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    });
    expect(
      await env.DB.prepare(
        "SELECT used FROM research_daily_budget WHERE kind='model_tokens'",
      ).first(),
    ).toEqual(before);
    expect(
      numericClaimsSupported("Costs $120 per year", ["Costs $12 per month"]),
    ).toBe(false);
    expect(
      numericClaimsSupported("Costs $12 per year", ["Costs $12 per month"]),
    ).toBe(false);
    expect(
      numericClaimsSupported("Costs $12 per month", ["Costs $12 per month"]),
    ).toBe(true);
  });
  it("accepts a realistic positive two-by-two model comparison with exact evidence", async () => {
    let synthesisCalls = 0;
    const ai = {
      ...bindings,
      AI: {
        run: async (_model: string, input: any) => {
          synthesisCalls++;
          const data = JSON.parse(input.messages[1].content);
          const price = data.entity === "Cedar" ? 10 : 20;
          const projects = data.entity === "Cedar" ? 5 : 10;
          const response = {
            findings: data.criteria.map((criterion: any) => {
              const candidate = data.candidates.find(
                (c: any) => c.criterion_id === criterion.id,
              );
              const quote = candidate.quote.slice(
                0,
                candidate.quote.indexOf(".") + 1,
              );
              return {
                criterion_id: criterion.id,
                value:
                  criterion.name === "Monthly price"
                    ? `The Standard subscription costs $${price} per month.`
                    : `The Standard subscription includes ${projects} projects.`,
                quotes: [{ candidate_id: candidate.candidate_id, quote }],
              };
            }),
          };
          return {
            response:
              data.entity === "Cedar" ? response : JSON.stringify(response),
            usage: { prompt_tokens: 180, completion_tokens: 120 },
          };
        },
      },
    } as Env;
    const project = await create(ai, {
      max_sources: 4,
      max_seconds: 180,
      max_ai_tokens: 16000,
    });
    await plan(project, ai);
    const result = await run(project, { force_refresh: true }, ai);
    expect(synthesisCalls).toBe(2);
    expect(result.run.status).toBe("completed");
    expect(result.cells).toHaveLength(4);
    expect(result.cells.map((cell: any) => cell.value).sort()).toEqual(
      [
        "The Standard subscription costs $10 per month.",
        "The Standard subscription costs $20 per month.",
        "The Standard subscription includes 5 projects.",
        "The Standard subscription includes 10 projects.",
      ].sort(),
    );
    for (const cell of result.cells) {
      expect(cell.status).toBe("inference");
      expect(cell.method).toBe("model");
      expect(cell.evidence_ids).toHaveLength(1);
      const evidence = await (
        await request(
          `/projects/${project.id}/evidence/${cell.evidence_ids[0]}`,
          "GET",
          undefined,
          project.token,
          ai,
        )
      ).json<any>();
      expect(evidence.available).toBe(true);
      const original = markdown(
        evidence.url.includes("cedar") ? "Cedar" : "Harbor",
      );
      expect(original.slice(evidence.start, evidence.end)).toBe(evidence.quote);
      expect(evidence.quote.endsWith(".")).toBe(true);
    }
  });
  it("accepts an MDN-style return-value paraphrase using its verified source heading", async () => {
    const base =
      "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/";
    const quotes = {
      map: "A new array with each element being the result of the callback function.",
      filter:
        "A shallow copy of the given array containing just the elements that pass the test.",
    };
    const summaries = {
      map: "A new array containing the callback results.",
      filter: "A shallow copy containing the elements that pass the test.",
    };
    const body = (method: "map" | "filter") =>
      `# Array.prototype.${method}()\n\n## Return value\n\n${quotes[method]}\n\n## Description\n\nThe callback is called for each assigned array index. This method creates a separate array and leaves the original array available to the caller. Empty slots are skipped when invoking the callback function.\n`;
    vi.mocked(fetch).mockImplementation(async (input) =>
      String(input).endsWith("/robots.txt")
        ? new Response("User-agent: *\nAllow: /")
        : new Response(
            body(String(input).endsWith("/filter") ? "filter" : "map"),
            { headers: { "Content-Type": "text/markdown" } },
          ),
    );
    const ai = {
      ...bindings,
      AI: {
        run: async (_model: string, input: any) => {
          const data = JSON.parse(input.messages[1].content);
          const method = data.entity === "Array.map" ? "map" : "filter";
          const candidate = data.candidates.find(
            (c: any) => c.criterion_id === data.criteria[0].id,
          );
          return {
            response: {
              findings: [
                {
                  criterion_id: data.criteria[0].id,
                  value: summaries[method],
                  quotes: [
                    {
                      candidate_id: candidate.candidate_id,
                      quote: quotes[method],
                    },
                  ],
                },
              ],
            },
            usage: { prompt_tokens: 180, completion_tokens: 80 },
          };
        },
      },
    } as Env;
    const created = await (
      await request(
        "/projects",
        "POST",
        {
          question: "Compare Array.map and Array.filter return values",
          budget: { max_sources: 4, max_seconds: 180, max_ai_tokens: 16000 },
        },
        undefined,
        ai,
      )
    ).json<any>();
    const project = { id: created.project.id, token: created.token };
    expect(
      (
        await request(
          `/projects/${project.id}/plan`,
          "PUT",
          {
            entities: [
              { name: "Array.map", url: base + "map" },
              { name: "Array.filter", url: base + "filter" },
            ],
            criteria: [
              {
                name: "Return value",
                description: "What does the method produce?",
              },
            ],
          },
          project.token,
          ai,
        )
      ).status,
    ).toBe(200);
    const result = await run(project, { force_refresh: true }, ai);
    expect(result.run.status).toBe("completed");
    expect(result.cells.map((c: any) => c.value).sort()).toEqual(
      Object.values(summaries).sort(),
    );
    for (const cell of result.cells) {
      expect(cell.method).toBe("model");
      expect(cell.status).toBe("inference");
      expect(cell.evidence_ids).toHaveLength(1);
      const evidence = await (
        await request(
          `/projects/${project.id}/evidence/${cell.evidence_ids[0]}`,
          "GET",
          undefined,
          project.token,
          ai,
        )
      ).json<any>();
      const method = evidence.url.endsWith("/filter") ? "filter" : "map";
      expect(evidence.available).toBe(true);
      expect(evidence.quote).toBe(quotes[method]);
      expect(body(method).slice(evidence.start, evidence.end)).toBe(
        evidence.quote,
      );
      expect(evidence.section).toContain("Return value");
    }
  });
  it("rejects model values and quoted subsets that do not answer the criterion", async () => {
    let synthesisCalls = 0;
    const ai = {
      ...bindings,
      AI: {
        run: async (_model: string, input: any) => {
          const usage = { prompt_tokens: 100, completion_tokens: 50 };
          if (input.contexts) return { response: [], usage };
          synthesisCalls++;
          const data = JSON.parse(input.messages[1].content);
          const price = data.criteria.find(
            (criterion: any) => criterion.name === "Monthly price",
          );
          const candidate = data.candidates.find(
            (item: any) => item.criterion_id === price.id,
          );
          return {
            usage,
            response: {
              findings: [
                {
                  criterion_id: price.id,
                  value:
                    data.entity === "Cedar"
                      ? "Scalable and affordable."
                      : "Contact sales for enterprise pricing.",
                  quotes: [
                    {
                      candidate_id: candidate.candidate_id,
                      quote:
                        data.entity === "Cedar"
                          ? candidate.quote
                          : "This is the recurring price for the Standard subscription.",
                    },
                  ],
                },
              ],
            },
          };
        },
      },
    } as Env;
    const project = await create(ai, {
      max_sources: 4,
      max_seconds: 180,
      max_ai_tokens: 16000,
    });
    await plan(project, ai);
    const result = await run(project, { force_refresh: true }, ai);
    expect(synthesisCalls).toBe(2);
    const price = result.plan.criteria.find(
      (criterion: any) => criterion.name === "Monthly price",
    );
    const cells = result.cells.filter(
      (cell: any) => cell.criterion_id === price.id,
    );
    expect(cells).toHaveLength(2);
    for (const cell of cells) {
      expect(cell.method).toBe("none");
      expect(cell.status).toBe("empty");
      expect(cell.value).toBe("");
      expect(cell.evidence_ids).toHaveLength(0);
    }
  });
  it("preserves explicit model abstention and sends the research context without a prior rerank", async () => {
    const calls: any[] = [];
    const ai = {
      ...bindings,
      AI: {
        run: async (_model: string, input: any) => {
          calls.push(input);
          return {
            response: { findings: [] },
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          };
        },
      },
    } as Env;
    const project = await create(ai, {
      max_sources: 4,
      max_seconds: 180,
      max_ai_tokens: 16000,
    });
    await request(
      `/projects/${project.id}`,
      "PATCH",
      { requirements: "Use the core subscription, not paid support" },
      project.token,
      ai,
    );
    await plan(project, ai);
    const result = await run(project, { force_refresh: true }, ai);
    expect(result.run.status).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(calls.every((input) => input.messages && !input.contexts)).toBe(
      true,
    );
    for (const input of calls) {
      const data = JSON.parse(input.messages[1].content);
      expect(data.question).toContain("monthly price and project limit");
      expect(data.requirements).toContain("not paid support");
      expect(
        new Set(data.candidates.slice(0, 2).map((c: any) => c.criterion_id))
          .size,
      ).toBe(2);
    }
    expect(
      result.cells.every(
        (cell: any) =>
          cell.status === "empty" && !cell.value && !cell.evidence_ids.length,
      ),
    ).toBe(true);
  });
  it("serializes synthesis per run without blocking retrieval or losing a contended queue delivery", async () => {
    let release!: () => void,
      reached!: () => void,
      calls = 0;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstSynthesis = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const delays: number[] = [];
    const ai = {
      ...bindings,
      REVALIDATE: {
        ...bindings.REVALIDATE,
        send: async (
          message: ResearchQueueMessage,
          options?: { delaySeconds?: number },
        ) => {
          messages.push(message);
          delays.push(options?.delaySeconds ?? 0);
        },
      },
      AI: {
        run: async () => {
          calls++;
          if (calls === 1) {
            reached();
            await waiting;
          }
          return {
            response: { findings: [] },
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          };
        },
      },
    } as Env;
    const project = await create(ai, {
      max_sources: 4,
      max_seconds: 180,
      max_ai_tokens: 16000,
    });
    await plan(project, ai);
    const started = await request(
      `/projects/${project.id}/run`,
      "POST",
      { force_refresh: true },
      project.token,
      ai,
    );
    const runId = (await started.json<any>()).run.id;
    const tasks = (
      await env.DB.prepare(
        "SELECT id FROM research_tasks WHERE run_id=? ORDER BY id",
      )
        .bind(runId)
        .all<{ id: string }>()
    ).results;
    await processProjectTask(ai, tasks[0].id);
    await processProjectTask(ai, tasks[1].id);
    await processProjectTask(ai, tasks[0].id);
    messages.length = 0;
    delays.length = 0;
    const active = processProjectTask(ai, tasks[0].id);
    await firstSynthesis;
    await processProjectTask(ai, tasks[0].id);
    expect(messages).toHaveLength(0); // A duplicate of the active lease needs no wakeup.
    await processProjectTask(ai, tasks[1].id); // Retrieval still proceeds in parallel.
    expect((await snapshot(project, ai)).run.fetches_used).toBe(2);
    messages.length = 0;
    delays.length = 0;
    await processProjectTask(ai, tasks[1].id);
    expect(calls).toBe(1);
    expect(delays).toEqual([5]);
    const pending = await env.DB.prepare(
      "SELECT status,phase,attempts,lease_token FROM research_tasks WHERE id=?",
    )
      .bind(tasks[1].id)
      .first<any>();
    expect(pending).toEqual({
      status: "pending",
      phase: "synthesis",
      attempts: 0,
      lease_token: null,
    });
    const retry = vi.fn(),
      ack = vi.fn();
    const unavailable = {
      ...ai,
      REVALIDATE: {
        ...ai.REVALIDATE,
        send: async () => {
          throw new Error("Queue temporarily unavailable");
        },
      },
    } as Env;
    messages.length = 0;
    await worker.queue(
      {
        messages: [
          { body: { type: "project_task", task_id: tasks[1].id }, ack, retry },
        ],
      } as unknown as MessageBatch<ResearchQueueMessage>,
      unavailable,
    );
    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(
      (
        await env.DB.prepare("SELECT attempts FROM research_tasks WHERE id=?")
          .bind(tasks[1].id)
          .first<any>()
      ).attempts,
    ).toBe(0);
    await processProjectTask(ai, tasks[1].id);
    release();
    await active;
    await drain(ai);
    expect(calls).toBe(2);
    const finished = await snapshot(project, ai);
    expect(finished.run.status).toBe("completed");
    expect(finished.run.model_tokens_used).toBe(220);
  });
  it("preserves an immediate resume wakeup when pausing during synthesis contention", async () => {
    const project = await create();
    await plan(project);
    const started = await request(
      `/projects/${project.id}/run`,
      "POST",
      {},
      project.token,
    );
    const runId = (await started.json<any>()).run.id;
    const tasks = (
      await env.DB.prepare(
        "SELECT id FROM research_tasks WHERE run_id=? ORDER BY id",
      )
        .bind(runId)
        .all<{ id: string }>()
    ).results;
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE research_runs SET status='running',active_since=?,deadline_at=? WHERE id=?",
      ).bind(now, now + 180000, runId),
      env.DB.prepare(
        "UPDATE research_tasks SET status='running',phase='synthesis',lease_token='busy',lease_until=? WHERE id=?",
      ).bind(now + 60000, tasks[0].id),
      env.DB.prepare(
        "UPDATE research_tasks SET phase='synthesis',last_enqueued_at=? WHERE id=?",
      ).bind(now, tasks[1].id),
    ]);
    messages.length = 0;
    const pausedDuringDeferral = {
      ...bindings,
      DB: {
        prepare: (sql: string) => {
          if (
            !sql.startsWith(
              "UPDATE research_tasks SET status='pending',lease_token=NULL,lease_until=NULL,last_enqueued_at=NULL",
            )
          )
            return env.DB.prepare(sql);
          return {
            bind: (...args: any[]) => {
              const statement = env.DB.prepare(sql).bind(...args);
              return {
                first: async () => {
                  // Pause has changed run state, but its pending-task cleanup has
                  // not happened yet. The contention handler must remain safe.
                  await env.DB.prepare(
                    "UPDATE research_runs SET status='paused' WHERE id=?",
                  )
                    .bind(runId)
                    .run();
                  return statement.first();
                },
              };
            },
          } as D1PreparedStatement;
        },
        batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
      },
    } as Env;
    await processProjectTask(pausedDuringDeferral, tasks[1].id);
    expect(messages).toHaveLength(0);
    const pending = await env.DB.prepare(
      "SELECT status,last_enqueued_at,attempts FROM research_tasks WHERE id=?",
    )
      .bind(tasks[1].id)
      .first<any>();
    expect(pending).toEqual({
      status: "pending",
      last_enqueued_at: null,
      attempts: 0,
    });
    await startRun(bindings, (await projectRow(bindings, project.id))!, {
      resume: true,
    });
    expect(messages).toEqual([{ type: "project_task", task_id: tasks[1].id }]);
  });
  it("recovers a stranded task lease, preserves cancellation, and watches only meaningful evidence changes", async () => {
    const project = await create();
    await plan(project);
    const first = await run(project, { force_refresh: true });
    await request(
      `/projects/${project.id}`,
      "PATCH",
      { watch_enabled: true },
      project.token,
    );
    const now = Date.now();
    await ingest(bindings, {
      url: source("Harbor"),
      markdown: markdown("Harbor") + "\nExtra footer line",
      source: "origin",
      source_kind: "live",
      completeness: "complete",
      retrieved_at: now,
      verified_at: now,
    });
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM research_source_events WHERE project_id=?",
        )
          .bind(project.id)
          .first<any>()
      ).n,
    ).toBe(0);
    version = 2;
    await ingest(bindings, {
      url: source("Cedar"),
      markdown: markdown("Cedar"),
      source: "origin",
      source_kind: "live",
      completeness: "complete",
      retrieved_at: Date.now(),
      verified_at: Date.now(),
    });
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM research_source_events WHERE project_id=?",
        )
          .bind(project.id)
          .first<any>()
      ).n,
    ).toBe(1);
    await request(`/projects/${project.id}/run`, "POST", {}, project.token);
    messages.length = 0;
    const active = await snapshot(project),
      task = await env.DB.prepare(
        "SELECT id FROM research_tasks WHERE run_id=? LIMIT 1",
      )
        .bind(active.run.id)
        .first<any>();
    await env.DB.prepare(
      "UPDATE research_tasks SET status='running',lease_until=?,last_enqueued_at=? WHERE id=?",
    )
      .bind(now - 1000, now - 300000, task.id)
      .run();
    await recoverProjectTasks(bindings);
    expect(messages.some((m) => "type" in m && m.task_id === task.id)).toBe(
      true,
    );
    await request(`/projects/${project.id}/cancel`, "POST", {}, project.token);
    await drain();
    const cancelled = await snapshot(project);
    expect(cancelled.run.status).toBe("cancelled");
    expect(cancelled.cells.map((c: any) => c.value)).toEqual(
      first.cells.map((c: any) => c.value),
    );
  });
});

describe("delegated project capabilities", () => {
  let owner: { id: string; token: string };
  let root: string;
  type Grant = {
    token: string;
    profile: string;
    grant_id: string;
    expires_at: string;
  };
  const issue = async (profile: string) => {
    const response = await request(
      root + "/grants",
      "POST",
      { profile, ttl_seconds: 3600 },
      owner.token,
    );
    expect(response.status).toBe(201);
    return response.json<Grant>();
  };
  const act = (grant: Grant, path = "", method = "GET", data?: unknown) =>
    request(root + path, method, data, grant.token, bindings, grant.profile);
  const revoke = (grant: Grant) =>
    request(
      root + "/grants/" + grant.grant_id,
      "DELETE",
      undefined,
      owner.token,
    );
  const usage = () =>
    env.DB.prepare(
      "SELECT COALESCE(SUM(used),0) AS n FROM research_daily_budget WHERE kind='runs'",
    ).first<number>("n");
  const expire = async (grant: Grant) => {
    await env.DB.prepare(
      "UPDATE research_agent_grants SET created_at=?,expires_at=? WHERE id=?",
    )
      .bind(Date.now() - 60001, Date.now() - 1, grant.grant_id)
      .run();
  };
  beforeEach(async () => {
    // These fixtures share a local D1 across the file. Give each case a fresh daily run budget.
    await env.DB.prepare(
      "DELETE FROM research_daily_budget WHERE kind='runs'",
    ).run();
    vi.stubGlobal("console", { ...console, info: vi.fn() });
    owner = await create();
    root = "/projects/" + owner.id;
    await plan(owner);
  });

  it("can suspend issuance without preventing revocation or editor access", async () => {
    const grant = await issue("reader");
    for (const value of [undefined, "paused"]) {
      const paused = { ...bindings, PROJECT_GRANT_ISSUANCE: value };
      const response = await request(
        root + "/grants", "POST", { profile: "runner", ttl_seconds: 600 }, owner.token, paused,
      );
      expect(response.status).toBe(503);
      expect((await request(root, "GET", undefined, owner.token, paused)).status).toBe(200);
      expect((await request(root + "/grants", "GET", undefined, owner.token, paused)).status).toBe(200);
      expect((await request(
        root + "/grants/" + grant.grant_id, "DELETE", undefined, owner.token, paused,
      )).status).toBe(200);
    }
    expect((await act(grant)).status).toBe(401);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["reader", "runner", "exporter"])(
    "checks each workspace operation for %s",
    async (profile) => {
      const initial = await run(owner);
      const evidence = initial.cells.find((c: any) => c.evidence_ids.length)
        ?.evidence_ids[0];
      expect(evidence).toBeTruthy();
      const g = await issue(profile);
      const before = await usage();
      const write = profile === "runner";
      const rows: [string, string, string, number][] = [
        ["create", "POST", "/projects", 403],
        ["get", "GET", root, 200],
        ["update", "PATCH", root, 403],
        ["plan", "POST", root + "/plan", 403],
        ["set_plan", "PUT", root + "/plan", 403],
        ["run", "POST", root + "/run", write ? 202 : 403],
        ["pause", "POST", root + "/pause", write ? 200 : 403],
        ["cancel", "POST", root + "/cancel", 403],
        ["evidence", "GET", root + "/evidence/" + evidence, 200],
        ["review", "POST", root + "/review", 403],
        ["share", "POST", root + "/share", 403],
        ["revoke_share", "DELETE", root + "/share/" + crypto.randomUUID(), 403],
        ["export", "GET", root + "/export", profile === "exporter" ? 200 : 403],
      ];
      for (const [name, method, url, status] of rows) {
        const res = await request(
          url,
          method,
          undefined,
          g.token,
          bindings,
          g.profile,
        );
        expect(res.status, name).toBe(status);
        const content = await res.text();
        expect(content).not.toContain("EDITOR PRIVATE NOTE");
        expect(content).not.toContain(owner.token);
        expect(content).not.toContain(g.token);
        if (status < 300)
          expect(res.headers.get("X-Agentsweb-Grant")).toBe(profile);
        if (name === "get")
          expect(JSON.parse(content)).toMatchObject({
            access: "agent",
            profile,
            id: owner.id,
          });
      }
      for (const format of ["csv", "markdown"]) {
        const response = await act(g, "/export?format=" + format);
        expect(response.status).toBe(profile === "exporter" ? 200 : 403);
        if (profile === "exporter")
          expect(response.headers.get("X-Agentsweb-Grant")).toBe(profile);
        expect(await response.text()).not.toContain("EDITOR PRIVATE NOTE");
      }
      expect(await usage()).toBe(before + (write ? 1 : 0));
      expect((await snapshot(owner)).notes).toBe("EDITOR PRIVATE NOTE");
      expect((await act(g, "", "DELETE")).status).toBe(403);
      expect((await act(g, "/grants")).status).toBe(403);
      expect((await act(g, "/grants", "POST", {})).status).toBe(403);
      expect((await act(g, "/grants/" + g.grant_id, "DELETE")).status).toBe(
        403,
      );
      expect((await act(g, "/unrecognised")).status).toBe(404);
      expect((await act(g, "/run/" + crypto.randomUUID(), "POST")).status).toBe(
        403,
      );
    },
  );
  it("binds keys to the correct project, credential class and profile and never exports a secret", async () => {
    const g = await issue("reader");
    const other = await create();
    const viewer = await (
      await request(root + "/share", "POST", undefined, owner.token)
    ).json<any>();
    expect(
      (
        await request(
          "/projects/" + other.id,
          "GET",
          undefined,
          g.token,
          bindings,
          g.profile,
        )
      ).status,
    ).toBe(401);
    expect((await request(root, "GET", undefined, g.token)).status).toBe(401);
    expect((await act({ ...g, profile: "exporter" }, "/export")).status).toBe(
      401,
    );
    for (const token of [owner.token, viewer.token])
      expect((await act({ ...g, token })).status).toBe(401);
    expect(
      (await request(root + "/grants", "GET", undefined, viewer.token)).status,
    ).toBe(403);
    const listing = await (
      await request(root + "/grants", "GET", undefined, owner.token)
    ).text();
    expect(listing).toContain(g.grant_id);
    const stored = await env.DB.prepare(
      "SELECT * FROM research_agent_grants WHERE id=?",
    )
      .bind(g.grant_id)
      .first();
    const logs = vi.mocked(console.info).mock.calls.flat().join("\n");
    expect(logs).toContain('"result":"denied"');
    for (const value of [
      owner.token,
      g.token,
      viewer.token,
      "EDITOR PRIVATE NOTE",
      owner.id + "/",
    ])
      expect(logs + listing + JSON.stringify(stored)).not.toContain(value);
    const second = await issue("reader");
    expect((await revoke(g)).status).toBe(200);
    expect((await act(g)).status).toBe(401);
    expect((await act(second)).status).toBe(200);
    expect((await snapshot(owner)).access).toBe("editor");
    await expire(second);
    expect((await act(second)).status).toBe(401);
  });
  it("prevents invalid grants, unapproved plans and excessive active grants", async () => {
    for (const body of [
      null,
      [],
      { profile: "admin", ttl_seconds: 3600 },
      { profile: "reader", ttl_seconds: 1 },
      { profile: "reader", ttl_seconds: 86401 },
      { profile: "reader", ttl_seconds: 60, private: true },
    ])
      expect(
        (await request(root + "/grants", "POST", body, owner.token)).status,
      ).toBe(400);
    const draft = await create();
    expect(
      (
        await request(
          "/projects/" + draft.id + "/grants",
          "POST",
          { profile: "runner", ttl_seconds: 3600 },
          draft.token,
        )
      ).status,
    ).toBe(409);
    const first = await issue("reader");
    for (let i = 1; i < 10; i++) await issue("reader");
    expect(
      (
        await request(
          root + "/grants",
          "POST",
          { profile: "reader", ttl_seconds: 60 },
          owner.token,
        )
      ).status,
    ).toBe(409);
    await revoke(first);
    await issue("reader");
  });
  it("permits just one budgeted run, keeps watch settings intact and isolates runner controls", async () => {
    const g = await issue("runner"),
      other = await issue("runner");
    const before = await usage();
    for (const body of [
      { force_refresh: true },
      { budget: { max_ai_tokens: 123 } },
      { resume: false },
      null,
      [],
    ])
      expect((await act(g, "/run", "POST", body)).status).toBe(400);
    expect(await usage()).toBe(before);
    const results = await Promise.all([
      act(g, "/run", "POST", {}),
      act(g, "/run", "POST", {}),
    ]);
    const [a, b] = await Promise.all(results.map((r) => r.json<any>()));
    expect(a.run.id).toBe(b.run.id);
    expect(a.run.limits).toMatchObject({ max_ai_tokens: 0, max_sources: 4 });
    expect((await act(other, "/pause", "POST")).status).toBe(403);
    expect((await act(g, "/pause", "POST")).status).toBe(200);
    expect((await snapshot(owner)).watch_paused).toBe(false);
    expect((await act(other, "/run", "POST", { resume: true })).status).toBe(
      403,
    );
    expect((await act(g, "/run", "POST", { resume: true })).status).toBe(202);
    await drain();
    expect((await snapshot(owner)).run.status).toBe("completed");
    expect((await act(g, "/run", "POST")).status).toBe(409);
    expect(await usage()).toBe(before + 1);
    expect((await request(root + "/run", "POST", {}, owner.token)).status).toBe(
      202,
    );
    expect((await act(other, "/pause", "POST")).status).toBe(403);
    expect((await snapshot(owner)).run.status).toBe("queued");
  });
  it.each(["revoke", "expire", "revision"])(
    "stops queued work after %s",
    async (change) => {
      const g = await issue("runner");
      expect((await act(g, "/run", "POST")).status).toBe(202);
      if (change === "revoke") await revoke(g);
      if (change === "expire") await expire(g);
      if (change === "revision")
        await request(
          root,
          "PATCH",
          { budget: { max_sources: 12 } },
          owner.token,
        );
      expect((await act(g)).status).toBe(401);
      await drain();
      expect(fetch).not.toHaveBeenCalled();
      expect((await snapshot(owner)).run).toMatchObject({
        status: "cancelled",
        fetches_used: 0,
      });
    },
  );
  it("rejects stale grant requests and does not debit a full daily quota", async () => {
    const revision = (await snapshot(owner)).revision;
    const changes = await request(
      root,
      "PATCH",
      { budget: { max_sources: 9 } },
      owner.token,
    );
    expect(changes.status).toBe(200);
    expect(
      (
        await request(
          root + "/grants",
          "POST",
          { profile: "runner", ttl_seconds: 3600, expected_revision: revision },
          owner.token,
        )
      ).status,
    ).toBe(409);
    const g = await issue("runner");
    const lowLimit = { ...bindings, PROJECT_DAILY_RUNS: "1" } as Env;
    expect(await dailyReserve(lowLimit, "runs", 1, 1)).toBe(true);
    const response = await request(
      root + "/run",
      "POST",
      {},
      g.token,
      lowLimit,
      "runner",
    );
    expect(response.status).toBe(429);
    expect(await usage()).toBe(1);
    expect((await snapshot(owner)).run).toBeNull();
    expect(messages).toHaveLength(0);
  });
  it("stops a delegated run while the first source is in flight", async () => {
    // Use a distinct, uncached fixture to exercise an actual outbound wait.
    const accepted = await request(
      root + "/plan",
      "PUT",
      {
        entities: [
          { name: "Cedar", url: "https://cedar-revocation.example.org/guide" },
        ],
        criteria: [{ name: "Monthly price", description: "Price per month" }],
      },
      owner.token,
    );
    expect(accepted.status).toBe(200);
    const g = await issue("runner");
    const response = await act(g, "/run", "POST", {});
    expect(response.status).toBe(202);
    let revocations = 0;
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /");
      if (!revocations++) await revoke(g);
      return new Response(markdown("Cedar"), {
        headers: { "Content-Type": "text/markdown" },
      });
    });
    await drain();
    const state = await snapshot(owner);
    expect(revocations).toBe(1);
    expect(state.run.status).toBe("cancelled");
    expect(state.cells.every((c: any) => c.revision === 0 && !c.value)).toBe(
      true,
    );
  });
  it("reclaims expired paused runs at recovery and retains history", async () => {
    const g = await issue("runner");
    await act(g, "/run", "POST");
    await act(g, "/pause", "POST");
    await expire(g);
    await recoverProjectTasks(bindings);
    expect((await snapshot(owner)).run.status).toBe("cancelled");
    expect((await request(root + "/run", "POST", {}, owner.token)).status).toBe(
      202,
    );
  });
});
