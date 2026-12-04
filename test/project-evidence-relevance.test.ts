import { describe, expect, it } from "vitest";
import { evidenceRelevant, excerptCandidates } from "../src/project-evidence";
import type { Criterion } from "../src/project-types";

const criterion = (name: string, description = ""): Criterion => ({
  id: "criterion",
  name,
  description,
});
const price = criterion(
  "Pricing",
  "Recurring plans, paid usage and free tiers",
);
const runtime = criterion(
  "Runtime limits",
  "Execution duration, memory and invocation caps",
);
const deployment = criterion(
  "Deployment workflow",
  "Commands, steps and source integrations",
);

describe("criterion-specific evidence relevance", () => {
  it.each([
    "Supports any workload and scales with your needs.",
    "Simple pricing designed for developers.",
    "Our company raised $20 million in new funding.",
    "53% of deployments were created by agents.",
    "[Free plan](https://example.com/pricing)",
  ])(
    "does not turn generic or navigational text into a pricing finding: %s",
    (text) => {
      expect(evidenceRelevant(text, price, { section: "Pricing" })).toBe(false);
    },
  );

  it.each([
    "The Standard plan costs $12 per month, billed monthly.",
    "Requests cost 3 cents per thousand invocations.",
    "The free tier includes 100,000 requests each day.",
    "Contact sales for enterprise pricing.",
    "Usage costs 0.25 USD per million requests.",
  ])("retains concrete pricing facts: %s", (text) => {
    expect(evidenceRelevant(text, price)).toBe(true);
  });

  it.each([
    "Uptime is 99.99% with enterprise reliability.",
    "53% of deployments are now performed by agents.",
    "Functions support Node.js 22 and modern JavaScript.",
    "Fast runtime with generous limits and automatic scaling.",
    "CPU usage costs $0.25 per million milliseconds.",
  ])("rejects non-limit numbers for runtime: %s", (text) => {
    expect(evidenceRelevant(text, runtime)).toBe(false);
  });

  it.each([
    "Each invocation has a maximum CPU duration of 50 ms.",
    "Functions receive 1024 MB of memory.",
    "The maximum concurrency is 1000 invocations per region.",
    "The request body size limit is 6 MB.",
    "| Function duration | 10 seconds | 60 seconds |",
  ])("retains measured runtime quantities: %s", (text) => {
    expect(evidenceRelevant(text, runtime)).toBe(true);
  });

  it.each([
    "53% of deployments are now performed by agents.",
    "Developers love our fast deployments.",
    "More than 1 million deployments last year.",
    "GitHub stars increased 53% while deployments grew.",
  ])("rejects deployment popularity statistics: %s", (text) => {
    expect(evidenceRelevant(text, deployment)).toBe(false);
  });

  it.each([
    "Connect your GitHub repository, then deploy the selected branch.",
    "Run `nimbus deploy` from the terminal.",
    "Build and deploy Docker containers from your repository.",
    "GitLab integration supports automatic builds.",
    "Open the dashboard and click Deploy to publish the application.",
  ])("retains concrete deployment steps and integrations: %s", (text) => {
    expect(evidenceRelevant(text, deployment)).toBe(true);
  });

  it("requires the model's quoted subset and answer to remain relevant", () => {
    const excerpt =
      "Supports any workload. The Standard plan costs $12 per month.";
    expect(evidenceRelevant(excerpt, price)).toBe(true);
    expect(evidenceRelevant("Supports any workload.", price)).toBe(false);
    expect(evidenceRelevant("A scalable, flexible platform.", price)).toBe(
      false,
    );
    expect(evidenceRelevant("The monthly price is $12.", price)).toBe(true);
  });
});

describe("requested-product scope and exact excerpts", () => {
  it("does not treat a product subdomain or global navigation as proof of product pricing", () => {
    const markdown =
      "# Nimbus plans\n\n## Pricing\n\nThe Pro CDN plan costs $20 per month.\n\n## Products\n\n[Nimbus Functions](https://functions.nimbus.com/)\n";
    expect(
      excerptCandidates(markdown, price, {
        entityName: "Nimbus Functions",
        entityUrl: "https://functions.nimbus.com/",
        sourceUrl: "https://functions.nimbus.com/plans",
        sourceTitle: "Nimbus plans",
      }),
    ).toEqual([]);
  });

  it("accepts a distinguishing product name in an actual heading or product-specific path", () => {
    const text = "The Standard plan costs $5 per month.";
    expect(
      evidenceRelevant(text, price, {
        entityName: "Nimbus Functions",
        sourceUrl: "https://nimbus.com/plans",
        sourceTitle: "Nimbus Functions pricing",
      }),
    ).toBe(true);
    expect(
      evidenceRelevant(text, price, {
        entityName: "Nimbus Functions",
        sourceUrl: "https://docs.nimbus.com/functions/pricing",
        sourceTitle: "Pricing",
      }),
    ).toBe(true);
    expect(
      evidenceRelevant(text, price, {
        entityName: "Nimbus Functions",
        sourceUrl: "https://nimbus.com/plans",
        sourceTitle: "Nimbus CDN pricing",
      }),
    ).toBe(false);
  });

  it("requires third-party excerpts to identify the requested product", () => {
    const context = {
      entityName: "Nimbus Functions",
      sourceUrl: "https://comparison.example.org/pricing",
      sourceTitle: "Hosting comparison",
    };
    expect(
      evidenceRelevant("Nimbus Functions has a free tier.", price, context),
    ).toBe(true);
    expect(
      evidenceRelevant("The CDN Pro plan costs $20 per month.", price, context),
    ).toBe(false);
  });

  it("preserves heading context and exact offsets for relevant table rows", () => {
    const markdown =
      "# Nimbus Functions\n## Pricing\n| Plan | Monthly cost |\n| --- | --- |\n| Standard | $5/month |\n\n## Runtime limits\nUptime is 99.99%.\n";
    const excerpts = excerptCandidates(markdown, price, {
      entityName: "Nimbus Functions",
      sourceUrl: "https://nimbus.com/product",
      sourceTitle: "Nimbus",
    });
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0].text).toContain("$5/month");
    expect(excerpts[0].section).toBe("Nimbus Functions > Pricing");
    for (const excerpt of excerpts)
      expect(markdown.slice(excerpt.start, excerpt.end)).toBe(excerpt.text);
    expect(excerptCandidates(markdown, runtime)).toEqual([]);
  });

  it("scores the bounded text that is returned, and finds a relevant fact beyond a long generic opening", () => {
    const markdown =
      "# Product\n\n## Pricing\n\n" +
      "Built for everyone with flexible workloads. ".repeat(35) +
      "The Standard plan costs $8 per month, billed monthly.\n";
    const excerpts = excerptCandidates(markdown, price);
    expect(excerpts.length).toBeGreaterThan(0);
    for (const excerpt of excerpts) {
      expect(excerpt.text).toContain("$8 per month");
      expect(excerpt.text.length).toBeLessThanOrEqual(800);
      expect(markdown.slice(excerpt.start, excerpt.end)).toBe(excerpt.text);
    }
  });
});

describe("claim relations and application intent", () => {
  it.each([
    "Functions now build 14 seconds faster with the new compiler.",
    "The execution benchmark completed in 14 seconds on average.",
    "CPU execution is billed in 10 ms increments.",
    "Our function builds take 14 seconds.",
    "The maximum build duration is 45 minutes.",
  ])(
    "does not label observed performance or billing granularity as a runtime cap: %s",
    (text) => {
      expect(evidenceRelevant(text, runtime)).toBe(false);
    },
  );

  it("does not use a historic release-note limit as the current limit", () => {
    expect(
      evidenceRelevant(
        "The maximum function duration increased to 60 seconds.",
        runtime,
        {
          sourceUrl: "https://example.com/changelog/function-limits",
          sourceTitle: "Release notes",
        },
      ),
    ).toBe(false);
    expect(
      evidenceRelevant(
        "The maximum function duration is 60 seconds.",
        runtime,
        {
          sourceUrl: "https://example.com/docs/functions/limits",
          sourceTitle: "Function limits",
        },
      ),
    ).toBe(true);
  });

  it.each([
    "Schedule cron jobs and integrate queues using your configuration.",
    "Configure scheduled workflows from the dashboard.",
    "Run durable tasks using the CLI and integrate message queues.",
  ])(
    "does not confuse runtime orchestration with deploying an application: %s",
    (text) => {
      expect(evidenceRelevant(text, deployment)).toBe(false);
    },
  );

  it("distinguishes support-addon fees from core platform pricing", () => {
    expect(
      evidenceRelevant("Support plans start at $29 per month.", price),
    ).toBe(false);
    expect(evidenceRelevant("Support starts at $29 per month.", price)).toBe(
      false,
    );
    expect(
      evidenceRelevant("The Standard plan costs $29 per month.", price, {
        section: "Customer support",
      }),
    ).toBe(false);
    expect(
      evidenceRelevant(
        "Support plans start at $29 per month.",
        criterion("Support pricing"),
      ),
    ).toBe(true);
    expect(
      evidenceRelevant(
        "The web service costs $7 per month and includes community support.",
        price,
      ),
    ).toBe(true);
  });

  it("does not infer the named product's pricing from a different product's prerequisite plan", () => {
    const context = {
      entityName: "Nimbus Functions",
      entityUrl: "https://functions.nimbus.com/",
      sourceUrl: "https://docs.nimbus.com/containers/pricing",
      sourceTitle: "Containers pricing",
      section: "Containers > Pricing",
    };
    expect(
      evidenceRelevant(
        "Containers are billed in 10 ms increments and require the Nimbus Functions paid plan, starting at $5 per month.",
        price,
        context,
      ),
    ).toBe(false);
    expect(
      evidenceRelevant(
        "The Nimbus Functions paid plan starts at $5 per month.",
        price,
        {
          ...context,
          sourceUrl: "https://docs.nimbus.com/functions/pricing",
          sourceTitle: "Functions pricing",
          section: "Functions > Pricing",
        },
      ),
    ).toBe(true);
  });

  it("uses the application question to distinguish a vendor's separate workflow service", () => {
    const context = {
      entityName: "Cedar",
      sourceUrl: "https://cedar.com/docs/workflows",
      sourceTitle: "Cedar Workflows",
      section: "Workflows > Limits",
      researchQuestion:
        "Compare platforms for deploying a small public web app",
      requirements: "Simple hosting for a web application",
    };
    expect(
      evidenceRelevant("The workflow plan costs $5 per month.", price, context),
    ).toBe(false);
    expect(
      evidenceRelevant(
        "Each workflow execution has a maximum duration of 60 seconds.",
        runtime,
        context,
      ),
    ).toBe(false);
    expect(
      evidenceRelevant(
        "Deploy your workflow using the CLI.",
        deployment,
        context,
      ),
    ).toBe(false);
    expect(
      evidenceRelevant(
        "Each workflow execution has a maximum duration of 60 seconds.",
        runtime,
        {
          ...context,
          researchQuestion:
            "Compare web-app platforms including their background workflows and durable execution",
        },
      ),
    ).toBe(true);
    expect(
      evidenceRelevant(
        "Connect your GitHub repository and deploy the selected branch.",
        deployment,
        {
          ...context,
          sourceUrl: "https://cedar.com/docs/deploy",
          sourceTitle: "Deployment workflow",
          section: "Git deployment workflow",
        },
      ),
    ).toBe(true);
  });

  it("makes wrong-product and unrelated-number excerpts gaps while preserving an exact current limit", () => {
    const markdown =
      "# Cedar Workflows\n\n## Pricing\n\nThe Standard plan costs $5 per month.\n\n## Limits\n\nMaximum execution duration is 60 seconds.\n";
    const context = {
      entityName: "Cedar",
      sourceUrl: "https://cedar.com/docs/workflows",
      sourceTitle: "Cedar Workflows",
      researchQuestion: "Choose hosting for a web app",
    };
    expect(excerptCandidates(markdown, price, context)).toEqual([]);
    expect(excerptCandidates(markdown, runtime, context)).toEqual([]);
    const supported =
      "# Cedar Functions\n\n## Runtime limits\n\nThe maximum execution duration is 60 seconds.\n";
    const excerpts = excerptCandidates(supported, runtime, {
      ...context,
      sourceUrl: "https://cedar.com/docs/functions",
      sourceTitle: "Cedar Functions",
    });
    expect(excerpts).toHaveLength(1);
    expect(supported.slice(excerpts[0].start, excerpts[0].end)).toBe(
      excerpts[0].text,
    );
  });
});

describe("generic documentation criteria", () => {
  it("keeps the direct MDN callback result in the top two using the description's linked heading", () => {
    const markdown =
      "# Array.prototype.map()\n\n## Parameters\n\nA value to use as `this` when executing `callbackFn`. See iterative methods.\n\n## [Return value](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map#return_value)\n\nA new array with each element being the result of the callback function.\n\n## Examples\n\nThis example shows how to iterate through a collection of objects collected by `querySelectorAll()`, returning an array containing the values of all the selected `option` elements. Because `querySelectorAll()` returns a `NodeList`, which is an array-like object without the `map()` method, we use `Array.prototype.map.call()`, passing `elems` as the `this` value and the callback as the second argument.\n";
    const excerpts = excerptCandidates(
      markdown,
      criterion(
        "Callback meaning",
        "How the callback return value affects the resulting array.",
      ),
    );
    const direct =
      "A new array with each element being the result of the callback function.";
    expect(
      excerpts.slice(0, 2).some((excerpt) => excerpt.text === direct),
    ).toBe(true);
    expect(excerpts[0].text).toBe(direct);
    expect(markdown.slice(excerpts[0].start, excerpts[0].end)).toBe(direct);
    expect(
      excerpts.some((excerpt) => excerpt.section.endsWith("Examples")),
    ).toBe(true);
  });
  it.each(["Description", "Examples", "Return policy"])(
    "does not give a description-heading bonus to generic or partially matched heading %s",
    (heading) => {
      const body =
        "The callback function produces a value for an array element.";
      const requested = criterion(
        "Callback meaning",
        "Description and examples of how the callback return value affects the resulting array.",
      );
      const baseline = excerptCandidates(
        "# Array.map\n\n" + body,
        requested,
      )[0];
      const candidate = excerptCandidates(
        "# Array.map\n\n## " + heading + "\n\n" + body,
        requested,
      )[0];
      // An incidental heading may match one normal query term, but it must not
      // receive the stronger bonus intended for a complete specific heading.
      expect(candidate.score - baseline.score).toBeLessThan(8);
    },
  );
  it("ranks the matching Return value heading above incidental callback keywords", () => {
    const markdown =
      "# Array.prototype.map()\n\n## Parameters\n\nThe callback function receives a value and may return a value for each item. This return value is passed to the surrounding method.\n\n## Return value\n\nA new array containing the transformed elements.\n";
    const excerpts = excerptCandidates(markdown, criterion("Return value"));
    expect(excerpts.length).toBeGreaterThan(1);
    expect(excerpts[0].section).toBe("Array.prototype.map() > Return value");
    expect(excerpts[0].text).toBe(
      "A new array containing the transformed elements.",
    );
    expect(markdown.slice(excerpts[0].start, excerpts[0].end)).toBe(
      excerpts[0].text,
    );
  });
  it("uses the nearest criterion heading to retain an exact answer without repeated label words", () => {
    const markdown =
      "# Array.prototype.map()\n\n## Return value\n\nA new array with each element being the result of the callback function.\n\n## Other notes\n\nSee the related examples below.\n";
    const excerpts = excerptCandidates(markdown, criterion("Return value"), {
      entityName: "Array.map",
      sourceUrl:
        "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map",
      sourceTitle: "Array.prototype.map()",
    });
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0].text).toBe(
      "A new array with each element being the result of the callback function.",
    );
    expect(markdown.slice(excerpts[0].start, excerpts[0].end)).toBe(
      excerpts[0].text,
    );
    expect(
      evidenceRelevant("Go back", criterion("Return value"), {
        section: "Return value",
      }),
    ).toBe(false);
  });

  it("recognizes the words in documented camelCase callback identifiers", () => {
    expect(
      evidenceRelevant(
        "The callbackFn is called once for each assigned array index.",
        criterion("Callback meaning"),
      ),
    ).toBe(true);
  });
});

describe("base prices and named feature charges", () => {
  it("does not treat custom environment packs as the platform's base hosting price", () => {
    const context = {
      entityName: "Vercel",
      sourceUrl: "https://vercel.com/docs/deployments/environments",
      sourceTitle: "Environments",
      section: "Environments > Pricing",
    };
    const text =
      "Custom environments cost $50 per month for each pack of five.";
    expect(evidenceRelevant(text, price, context)).toBe(false);
    expect(
      evidenceRelevant(text, criterion("Custom environment pricing"), context),
    ).toBe(true);
  });

  it("does not treat build-pipeline CPU charges as the base application hosting price", () => {
    const context = {
      entityName: "Render",
      sourceUrl: "https://render.com/docs/build-pipeline",
      sourceTitle: "Build pipeline",
      section: "Build pipeline > Pricing",
    };
    const text = "Build pipeline usage is billed at $0.12 per CPU hour.";
    expect(evidenceRelevant(text, price, context)).toBe(false);
    expect(
      evidenceRelevant(text, criterion("Build pipeline pricing"), context),
    ).toBe(true);
  });

  it("rejects a fictional ancillary feature while preserving explicit feature questions", () => {
    const context = {
      entityName: "Cedar",
      sourceUrl: "https://cedar.com/docs/audit-trails",
      sourceTitle: "Cedar Audit Trails",
      section: "Audit trails > Monthly price",
    };
    const text = "Audit trails cost $4 per month.";
    expect(evidenceRelevant(text, price, context)).toBe(false);
    expect(
      evidenceRelevant(text, criterion("Audit trail pricing"), context),
    ).toBe(true);
    expect(
      evidenceRelevant(text, price, {
        ...context,
        sourceTitle: "Cedar Pricing",
        section: "Pricing > Audit trails",
      }),
    ).toBe(false);
  });

  it("keeps ordinary service references and base-plan pricing eligible", () => {
    const text = "The Standard plan costs $10 per month.";
    for (const title of [
      "Cedar Standard plan",
      "Cedar service reference",
      "Pricing",
      "Cedar web services",
    ]) {
      expect(
        evidenceRelevant(text, price, {
          entityName: "Cedar",
          sourceUrl: "https://cedar.com/guide",
          sourceTitle: title,
          section: "Monthly price",
        }),
      ).toBe(true);
    }
  });
});

describe("nested billable modules on a runtime pricing page", () => {
  it("does not turn the Containers subsection of Workers pricing into base-runtime pricing", () => {
    const markdown =
      "# Workers Pricing\n\n## Standard pricing\n\nThe Workers Paid plan starts at $5 per month.\n\n## Containers\n\nContainers are billed in 10 ms increments and are included in the $5 Workers Paid plan.\n";
    const context = {
      entityName: "Cloudflare Workers",
      sourceUrl: "https://developers.cloudflare.com/workers/platform/pricing",
      sourceTitle: "Workers Pricing",
      researchQuestion: "Compare platforms for hosting a small web app",
    };
    const excerpts = excerptCandidates(markdown, price, context);
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0].text).toBe(
      "The Workers Paid plan starts at $5 per month.",
    );
    expect(markdown.slice(excerpts[0].start, excerpts[0].end)).toBe(
      excerpts[0].text,
    );
    expect(
      evidenceRelevant(
        "Containers are billed in 10 ms increments and included in the $5 Workers Paid plan.",
        price,
        { ...context, section: "Workers Pricing > Containers > Billing" },
      ),
    ).toBe(false);
  });

  it("generalizes to named function products and permits an explicitly requested container module", () => {
    const text =
      "Containers cost $0.10 per hour and require the Acme Functions paid plan.";
    const context = {
      entityName: "Acme Functions",
      sourceUrl: "https://docs.acme.com/functions/pricing",
      sourceTitle: "Functions pricing",
      section: "Functions > Containers > Rates",
    };
    expect(evidenceRelevant(text, price, context)).toBe(false);
    expect(
      evidenceRelevant(text, price, {
        ...context,
        researchQuestion:
          "Compare Functions including the cost of running containers",
      }),
    ).toBe(true);
    expect(
      evidenceRelevant(text, criterion("Container pricing"), context),
    ).toBe(false);
    expect(
      evidenceRelevant("Message queues cost $5 per month.", price, {
        ...context,
        section: "Functions > Message queues",
        requirements: "Include database costs",
      }),
    ).toBe(false);
  });

  it("does not exclude container-based core hosting from a VPS or broad hosting entity", () => {
    expect(
      evidenceRelevant(
        "Container hosting costs $3 per month for the shared instance.",
        price,
        {
          entityName: "Fly.io",
          sourceUrl: "https://fly.io/docs/about/pricing",
          sourceTitle: "Fly.io pricing",
          section: "Pricing > Containers",
          researchQuestion: "Choose a host for a small web app",
        },
      ),
    ).toBe(true);
    expect(
      evidenceRelevant("Container hosting costs $7 per month.", price, {
        entityName: "Acme Hosting",
        sourceUrl: "https://acme.com/pricing",
        sourceTitle: "Acme Hosting",
        section: "Pricing > Containers",
      }),
    ).toBe(true);
  });
});

describe("constraints do not authorize unrelated products", () => {
  it("does not interpret a deployment-workflow criterion or separation requirement as a Workflows-product request", () => {
    const context = {
      entityName: "Nimbus Functions",
      sourceUrl: "https://nimbus.com/functions/pricing",
      sourceTitle: "Pricing",
      section: "Pricing > Workflows",
      researchQuestion:
        "Compare hosting providers on pricing, deployment workflow and runtime limits",
      requirements:
        "Keep paid support and separate workflow products distinct.",
    };
    expect(
      evidenceRelevant("The workflow plan costs $5 per month.", price, context),
    ).toBe(false);
    expect(
      evidenceRelevant("The workflow plan costs $5 per month.", price, {
        ...context,
        entityName: "Nimbus",
        sourceUrl: "https://nimbus.com/workflows",
        sourceTitle: "Nimbus Workflows",
      }),
    ).toBe(false);
    expect(
      evidenceRelevant("The workflow plan costs $5 per month.", price, {
        ...context,
        sourceTitle: "Functions Workflows",
        researchQuestion:
          "Compare hosting providers including their separate Workflows service pricing",
      }),
    ).toBe(true);
  });

  it("cannot inherit product scope from a pricing-page URL for an unrelated named subsection", () => {
    const context = {
      entityName: "Nimbus Functions",
      sourceUrl: "https://nimbus.com/functions/pricing",
      sourceTitle: "Pricing",
    };
    const text =
      "The Free plan includes 5 GB; additional database storage costs $0.75 per GB per month.";
    expect(
      evidenceRelevant(text, price, {
        ...context,
        section: "Pricing > LedgerDB",
      }),
    ).toBe(false);
    expect(
      evidenceRelevant(text, price, { ...context, section: "Pricing > D1" }),
    ).toBe(false);
    expect(
      evidenceRelevant("The paid plan costs $5 per month.", price, {
        ...context,
        section: "Pricing",
      }),
    ).toBe(true);
    expect(
      evidenceRelevant("The paid plan costs $5 per month.", price, {
        ...context,
        section: "Pricing > Functions",
      }),
    ).toBe(true);
  });

  it("does not use example-pricing workload timings as runtime caps", () => {
    expect(
      evidenceRelevant("| CPU time | 7 ms per request |", runtime, {
        section: "Pricing > Functions > Example pricing > Example 1",
      }),
    ).toBe(false);
  });
});
