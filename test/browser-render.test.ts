import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderMarkdown } from "../src/browser-render";
import { fetchDocument, retrieve } from "../src/retrieval";
import { readDocument } from "../src/store";
import type { Env } from "../src/types";

beforeEach(async () => {
  await env.DB.prepare(
    "DELETE FROM limits WHERE key LIKE 'browser-render-slot:%'",
  ).run();
  await env.DB.prepare(
    "DELETE FROM research_daily_budget WHERE kind='browser_renders'",
  ).run();
});
afterEach(() => vi.unstubAllGlobals());
const shell =
  "# Public station observations\n\n" +
  "Read the public observation, measurement time, station name and unit below. This is a fictional verification record with clearly identified test data. ".repeat(
    2,
  ) +
  "\n\nLoading public observations...";
const rendered = shell.replace(
  "Loading public observations...",
  "Station ALPHA reported 23.5 degrees Celsius.",
);

it("uses the token-free browser binding after a verified public shell and retains the complete cache on a later mismatch", async () => {
  const url = "https://native-browser-fixture.example.org/station";
  const quickAction = vi.fn(async () =>
    Response.json({ success: true, result: rendered }),
  );
  const bindings = {
    ...env,
    CF_API_TOKEN: undefined,
    CF_ACCOUNT_ID: undefined,
    BROWSER: { quickAction },
  } as unknown as Env;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input) =>
      String(input).endsWith("/robots.txt")
        ? new Response("User-agent: *\nAllow: /\n")
        : new Response(shell, { headers: { "Content-Type": "text/markdown" } }),
    ),
  );
  const first = await fetchDocument(bindings, url, {
    expectedText: "Station ALPHA reported",
  });
  expect(first?.doc.markdown).toBe(rendered);
  expect(first?.doc.source).toBe("browser-run");
  const [action, options] = quickAction.mock.calls[0] as unknown as [
    string,
    Record<string, unknown>,
  ];
  expect(action).toBe("markdown");
  expect(options).toMatchObject({
    url,
    gotoOptions: { waitUntil: "networkidle2", timeout: 8000 },
    actionTimeout: 12000,
    bestAttempt: false,
  });
  expect(JSON.stringify(options)).not.toContain("Station ALPHA");
  expect(
    await fetchDocument(bindings, url, { expectedText: "STATION_NOT_PRESENT" }),
  ).toBeNull();
  expect((await readDocument(bindings, url))?.markdown).toBe(rendered);
});

it.each(["denied", "robots", "unreachable"])(
  "does not render a %s origin",
  async (mode) => {
    const url = `https://browser-${mode}.example.org/page`,
      quickAction = vi.fn();
    const bindings = { ...env, BROWSER: { quickAction } } as unknown as Env;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) => {
        if (String(input).endsWith("/robots.txt"))
          return new Response(
            `User-agent: *\n${mode === "robots" ? "Disallow" : "Allow"}: /\n`,
          );
        if (mode === "unreachable") throw new Error("Origin connection failed");
        return new Response("Access denied", { status: 403 });
      }),
    );
    expect(
      await retrieve(bindings, url, { expectedText: "private record" }),
    ).toBeNull();
    expect(quickAction).not.toHaveBeenCalled();
  },
);

it("limits concurrent browser work to three global slots and releases completed work", async () => {
  const release: Array<() => void> = [];
  const quickAction = vi.fn(
    () =>
      new Promise<Response>((resolve) =>
        release.push(() =>
          resolve(Response.json({ success: true, result: rendered })),
        ),
      ),
  );
  const bindings = { ...env, BROWSER: { quickAction } } as unknown as Env;
  const running = Array.from({ length: 3 }, () =>
    renderMarkdown(
      bindings,
      "https://example.org",
      new AbortController().signal,
    ),
  );
  for (let i = 0; i < 100 && release.length < 3; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(release).toHaveLength(3);
  await expect(
    renderMarkdown(
      bindings,
      "https://example.org",
      new AbortController().signal,
    ),
  ).rejects.toThrow("slots are busy");
  release.forEach((done) => done());
  await Promise.all(running);
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM limits WHERE key LIKE 'browser-render-slot:%'",
      ).first<{ n: number }>()
    )?.n,
  ).toBe(0);
});

it("enforces the daily render cap before launching and releases its lease", async () => {
  const quickAction = vi.fn(),
    bindings = {
      ...env,
      BROWSER_DAILY_RENDERS: "0",
      BROWSER: { quickAction },
    } as unknown as Env;
  await expect(
    renderMarkdown(
      bindings,
      "https://example.org",
      new AbortController().signal,
    ),
  ).rejects.toThrow("daily public rendering limit");
  expect(quickAction).not.toHaveBeenCalled();
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM limits WHERE key LIKE 'browser-render-slot:%'",
      ).first<{ n: number }>()
    )?.n,
  ).toBe(0);
});

it.each([undefined, "350"])(
  "preserves existing rendering capacity with optional allowance %s",
  async (allowance) => {
    await env.DB.prepare(
      "INSERT INTO research_daily_budget(day,kind,used) VALUES(?,'browser_renders',315)",
    )
      .bind(new Date().toISOString().slice(0, 10))
      .run();
    const quickAction = vi.fn(async () =>
      Response.json({ success: true, result: rendered }),
    );
    const bindings = {
      ...env,
      BROWSER_DAILY_RENDERS: allowance,
      BROWSER: { quickAction },
    } as unknown as Env;
    expect(
      (
        await renderMarkdown(
          bindings,
          "https://example.org",
          new AbortController().signal,
        )
      )?.markdown,
    ).toBe(rendered);
    expect(quickAction).toHaveBeenCalledTimes(1);
  },
);

it.each([403, 206, 200])(
  "rejects renderer success envelopes for an underlying HTTP %s source",
  async (status) => {
    const quickAction = vi.fn(async () =>
      Response.json({
        success: true,
        result: rendered,
        meta: {
          status,
          finalUrl: "https://example.org/page",
          ...(status === 200
            ? { headers: { "content-range": "bytes 0-10/100" } }
            : {}),
        },
      }),
    );
    const bindings = { ...env, BROWSER: { quickAction } } as unknown as Env;
    await expect(
      renderMarkdown(
        bindings,
        "https://example.org/page",
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      failure: { code: status === 403 ? "access_denied" : "partial_response" },
    });
  },
);

it("checks browser-only final URLs and redirect hops before accepting text", async () => {
  const quickAction = vi.fn(async () =>
    Response.json({
      success: true,
      result: rendered,
      meta: {
        status: 200,
        finalUrl: "https://example.org/final",
        redirectChain: [{ url: "https://example.org/redirect", status: 302 }],
      },
    }),
  );
  const bindings = { ...env, BROWSER: { quickAction } } as unknown as Env;
  const checked = vi.fn(async (url: string) => {
    if (url.endsWith("/redirect"))
      throw new Error("Owner removed intermediate URL");
  });
  await expect(
    renderMarkdown(
      bindings,
      "https://example.org/page",
      new AbortController().signal,
      checked,
    ),
  ).rejects.toThrow("Owner removed");
  expect(checked.mock.calls.map(([url]) => url)).toEqual([
    "https://example.org/final",
    "https://example.org/redirect",
  ]);
});

it("keeps an abandoned binding call leased until the remote operation settles", async () => {
  let finish!: () => void;
  const controller = new AbortController();
  const quickAction = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = () =>
          resolve(Response.json({ success: true, result: rendered }));
        controller.abort();
      }),
  );
  const bindings = { ...env, BROWSER: { quickAction } } as unknown as Env;
  await expect(
    renderMarkdown(bindings, "https://example.org", controller.signal),
  ).rejects.toBeDefined();
  expect(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM limits WHERE key LIKE 'browser-render-slot:%'",
      ).first<{ n: number }>()
    )?.n,
  ).toBe(1);
  finish();
  for (let i = 0; i < 100; i++) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM limits WHERE key LIKE 'browser-render-slot:%'",
    ).first<{ n: number }>();
    if (row?.n === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Finished browser lease was not released");
});
