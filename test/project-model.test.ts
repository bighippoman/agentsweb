import { env } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
import type { Env } from "../src/types";
import { createProject, projectRow } from "../src/project-core";
import { draftPlan, modelObject } from "../src/project-model";

describe("research model response boundaries", () => {
  it("accepts object and serialized JSON responses and rejects malformed data", () => {
    expect(modelObject({ response: { findings: [] } })).toEqual({
      findings: [],
    });
    expect(modelObject({ response: '{"findings":[]}' })).toEqual({
      findings: [],
    });
    expect(modelObject({ response: "{broken" })).toBeNull();
    expect(modelObject({ response: [] })).toBeNull();
  });

  it("drops credentialed source URLs and malformed or duplicate model suggestions", async () => {
    const run = vi.fn(async () => ({
      response: {
        entities: [
          null,
          { name: "Cedar", url: "https://cedar.example.org/pricing" },
          { name: "Cedar" },
          { name: "Harbor", url: "https://private.example.org/?token=secret" },
        ],
        criteria: [
          null,
          { name: "Price", description: "Monthly cost" },
          { name: "Price" },
        ],
      },
      usage: { prompt_tokens: 120, completion_tokens: 80 },
    }));
    const bindings = { ...env, AI: { run } } as Env;
    const created = await createProject(bindings, {
      question: "Compare Cedar and Harbor for monthly cost",
      preferred_sources: ["https://cedar.example.org/pricing"],
    });
    const project = (await projectRow(bindings, created.project.id))!;
    const plan = await draftPlan(bindings, project);
    expect(plan.method).toBe("model");
    expect(plan.entities.map((e) => e.name)).toEqual(["Cedar", "Harbor"]);
    expect(plan.entities[0].url).toBe("https://cedar.example.org/pricing");
    expect(plan.entities[1].url).toBeUndefined();
    expect(plan.criteria).toHaveLength(1);
    const input = run.mock.calls[0] as unknown as [string, any];
    expect(input[1].response_format.type).toBe("json_schema");
    expect(input[1].response_format.json_schema.required).toEqual([
      "entities",
      "criteria",
    ]);
  });

  it("falls back honestly after the unusable plan shape observed from the live provider", async () => {
    const run = vi.fn(async () => ({
      response: { entities: ":[{" },
      usage: { prompt_tokens: 179, completion_tokens: 6 },
    }));
    const bindings = { ...env, AI: { run } } as Env;
    const created = await createProject(bindings, {
      question: "Compare Cedar and Harbor for hosting",
    });
    const plan = await draftPlan(
      bindings,
      (await projectRow(bindings, created.project.id))!,
    );
    expect(plan.method).toBe("heuristic");
    expect(plan.status).toBe("draft");
    expect(plan.entities.map((e) => e.name)).toEqual(["Cedar", "Harbor"]);
    expect(plan.limitations.length).toBeGreaterThan(0);
  });

  it("does not start model work when its entire reservation exceeds the project cap", async () => {
    const run = vi.fn();
    const bindings = { ...env, AI: { run } } as Env;
    const created = await createProject(bindings, {
      question: "Compare Cedar and Harbor",
      budget: { max_ai_tokens: 1 },
    });
    const plan = await draftPlan(
      bindings,
      (await projectRow(bindings, created.project.id))!,
    );
    expect(run).not.toHaveBeenCalled();
    expect(plan.method).toBe("heuristic");
  });
});
