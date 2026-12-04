import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { retrieve } from "../src/retrieval";
import type { Env } from "../src/types";

afterEach(() => vi.unstubAllGlobals());

it("resolves native Markdown links against the final redirected source", async () => {
  const original = "https://redirected-product.example.org/";
  const destination = "https://official-docs.example.net/product/overview.md";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /\n");
      if (url === original)
        return new Response(null, {
          status: 302,
          headers: { Location: destination },
        });
      if (url === destination)
        return new Response(
          "# Product documentation\n\nThe product has a dedicated documentation site with public reference pages for its runtime, deployment process and usage allowances. Follow the linked reference for exact source information.\n\nRead [runtime limits](./limits.md) or [pricing](/product/pricing.md).\n",
          { headers: { "Content-Type": "text/markdown" } },
        );
      throw new Error("Unexpected retrieval target");
    }),
  );
  const result = await retrieve(env as Env, original);
  expect(result?.source).toBe("native-markdown");
  expect(result?.markdown).toContain(
    "https://official-docs.example.net/product/limits.md",
  );
  expect(result?.markdown).toContain(
    "https://official-docs.example.net/product/pricing.md",
  );
  expect(result?.markdown).not.toContain(
    "redirected-product.example.org/product",
  );
});
