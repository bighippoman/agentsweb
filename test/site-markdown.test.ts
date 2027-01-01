import { expect, it } from "vitest";
import { contentProblem } from "../src/content";
import { convertHtmlToMarkdown } from "../src/html-to-md";
import { sitePage } from "../src/site";

async function siteMarkdown(path: string) {
  const page = sitePage(path)!;
  const markdown = convertHtmlToMarkdown(
    await page.text(),
    `https://agentsweb.org${path}`,
  );
  expect(contentProblem(markdown, page.headers.get("content-type"))).toBeNull();
  return markdown;
}

it("includes the home page introduction, workflow and installation options", async () => {
  const markdown = await siteMarkdown("/");
  expect(markdown).toContain("Less noise.");
  expect(markdown).toContain("Read what matters.");
  expect(markdown).toContain("Put it to work.");
  expect(markdown).toContain("[Explore the API](https://agentsweb.org/docs)");
});

it("keeps client setup and both integration articles", async () => {
  const markdown = await siteMarkdown("/integrations");
  expect(markdown).toContain("Connect your client");
  expect(markdown).toContain("Try a useful first request");
  expect(markdown).toContain("Keep a source list");
});

it("retains the API documentation, tables and absolute source links", async () => {
  const markdown = await siteMarkdown("/docs");
  expect(markdown).toContain("Fetch a readable page");
  expect(markdown).toContain("| Parameter | Behavior |");
  expect(markdown).toContain("Limits & errors");
  expect(markdown).toContain("](https://agentsweb.org/security)");
});

it("keeps the publisher article ahead of surrounding material on other sites", () => {
  const markdown = convertHtmlToMarkdown(
    `<html><body><main><p>Promoted links</p>
     <article><h1>The story</h1><p>Read the report.</p></article>
     <article><h2>Related story</h2></article></main></body></html>`,
    "https://example.org/news",
  );
  expect(markdown).toBe("# The story\n\nRead the report.");
});
