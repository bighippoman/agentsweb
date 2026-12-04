import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchDocument, retrieve } from "../src/retrieval";
import { ingest, readDocument, evidence, remove, search } from "../src/store";
import { hash } from "../src/content";
import type { Env, RetrievalFailure } from "../src/types";

afterEach(() => vi.unstubAllGlobals());
const testEnv = { ...env, BROWSER: undefined } as Env;
let sequence = 0;
const urlFor = () => `https://format-${++sequence}.example.org/data`;
const full =
  "# Public source\n\n" +
  "The document explains a public product and its supported use cases. Each example has a clear source and meaningful facts for readers. ".repeat(
    4,
  );
function mockOrigin(
  url: string,
  response: () => Response,
  extra?: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const mock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      if (target.endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /\n");
      if (target === url) return response();
      if (extra) return extra(target, init);
      throw new Error("Unexpected provider request");
    },
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}
async function seed(url: string, finalUrl?: string) {
  return ingest(testEnv, {
    url,
    markdown: full,
    source: "origin",
    source_kind: "live",
    completeness: "complete",
    retrieved_at: Date.now() - 5000,
    verified_at: Date.now() - 5000,
    origin_etag: '"same-local-tag"',
    origin_last_modified: "Thu, 03 Dec 2026 12:00:00 GMT",
    final_url: finalUrl,
    content_type: "text/markdown",
  });
}

describe("native public text formats", () => {
  it.each([
    [
      "application/json; charset=utf-8",
      '  {"id":9007199254740993,"path":"[literal](/path)","escaped":"\\n"}\n',
    ],
    [
      "application/ld+json",
      '{"@context":"https://schema.org","name":"Example"}',
    ],
    ["application/json", "{}"],
    ["text/csv", 'name,value\r\n"A, B","0012"\r\n"multi\nline",true\r\n'],
    ["text/plain", "Price: $10\n"],
    [
      "text/markdown",
      "# A brief public note\n\nThis source is short and meaningful.",
    ],
  ])(
    "preserves %s in the cache and content hash",
    async (contentType, body) => {
      const url = urlFor();
      mockOrigin(
        url,
        () =>
          new Response(body, {
            headers: { "content-type": contentType, etag: '"native"' },
          }),
      );
      const result = await fetchDocument(testEnv, url, { maxAge: 0 });
      expect(result?.doc.markdown).toBe(body);
      expect(result?.doc.content_hash).toBe(await hash(body));
      expect(result?.doc.content_type).toBe(contentType);
      expect(result?.doc.final_url).toBe(url);
      expect(result?.doc.completeness).toBe("complete");
      expect(result?.doc.verified_at).toBeGreaterThan(0);
      const cached = await fetchDocument(testEnv, url);
      expect(cached?.cached).toBe(true);
      expect(cached?.doc.markdown).toBe(body);
      expect(evidence(cached!.doc).content_type).toBe(contentType);
    },
  );

  it("decodes the declared legacy charset without corrupting characters", async () => {
    const url = urlFor();
    mockOrigin(
      url,
      () =>
        new Response(
          new Uint8Array([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x0a]),
          { headers: { "content-type": "text/plain; charset=windows-1252" } },
        ),
    );
    expect((await fetchDocument(testEnv, url))?.doc.markdown).toBe(
      "Café €\n",
    );
  });

  it.each([
    ["application/json", "{broken", "invalid_json"],
    ["application/octet-stream", "binary", "unsupported_type"],
    ["text/plain; charset=unknown-charset", "text", "invalid_text"],
  ])(
    "reports %s conversion failure without a provider or cache substitute",
    async (contentType, body, code) => {
      const url = urlFor(),
        failures: RetrievalFailure[] = [];
      const requests = mockOrigin(
        url,
        () => new Response(body, { headers: { "content-type": contentType } }),
      );
      expect(
        await fetchDocument(testEnv, url, {
          onFailure: (failure) => failures.push(failure),
        }),
      ).toBeNull();
      expect(failures.at(-1)?.code).toBe(code);
      expect(await readDocument(testEnv, url)).toBeNull();
      expect(
        requests.mock.calls.every(([target]) =>
          String(target).startsWith(new URL(url).origin),
        ),
      ).toBe(true);
    },
  );

  it.each([
    ["text/plain", "Public result\u0000binary payload"],
    ["text/csv", "name,value\npublic,\u0001binary\n"],
  ])("rejects binary control bytes declared as %s and retains the complete cache", async (contentType, body) => {
    const url = urlFor(), previous = await seed(url, url), failures: RetrievalFailure[] = [];
    const requests = mockOrigin(url, () => new Response(body, { headers: { "content-type": contentType } }));
    expect(await fetchDocument(testEnv, url, { maxAge: 0, onFailure: failure => failures.push(failure) })).toBeNull();
    expect(failures.at(-1)).toMatchObject({code:"invalid_text",stage:"conversion",retryable:false});
    expect((await readDocument(testEnv, url))?.content_hash).toBe(previous.content_hash);
    expect(requests.mock.calls.every(([target]) => String(target).startsWith(new URL(url).origin))).toBe(true);
  });
});

describe("complete representation and redirect validation", () => {
  it.each([undefined, "identity"])("rejects a Content-Length mismatch with %s encoding before replacing cached content", async encoding => {
    const url = urlFor(), previous = await seed(url, url), failures: RetrievalFailure[] = [];
    const body = "A damaged new representation.\n";
    const headers = new Headers({"content-type":"text/plain","content-length":String(new TextEncoder().encode(body).length + (encoding ? -4 : 20))});
    if (encoding) headers.set("content-encoding",encoding);
    const requests = mockOrigin(url, () => new Response(body,{headers}));
    expect(await fetchDocument(testEnv, url, { maxAge:0,onFailure:failure => failures.push(failure) })).toBeNull();
    expect(failures.at(-1)).toMatchObject({code:"partial_response",stage:"origin",retryable:true,http_status:200});
    const cached = await readDocument(testEnv, url);
    expect(cached?.content_hash).toBe(previous.content_hash);
    expect(cached?.markdown).toBe(full);
    expect(cached?.checked_at).toBe(previous.checked_at);
    expect(requests.mock.calls.every(([target]) => String(target).startsWith(new URL(url).origin))).toBe(true);
  });

  it("measures identity Content-Length in bytes rather than decoded characters", async () => {
    const url = urlFor(), body = "Café costs £5.\n";
    mockOrigin(url, () => new Response(body,{headers:{"content-type":"text/plain","content-length":String(new TextEncoder().encode(body).length)}}));
    const result = await fetchDocument(testEnv,url,{maxAge:0});
    expect(result?.doc.markdown).toBe(body);
    expect(result?.doc.completeness).toBe("complete");
  });

  it("accepts a decoded compressed body whose wire Content-Length differs", async () => {
    const url = urlFor(), body = "A complete decoded public response.\n";
    mockOrigin(url, () => new Response(body,{headers:{"content-type":"text/plain","content-encoding":"gzip","content-length":"10"}}));
    const result = await fetchDocument(testEnv,url,{maxAge:0});
    expect(result?.doc.markdown).toBe(body);
    expect(result?.doc.completeness).toBe("complete");
  });

  it("rejects a length-mismatched PDF before sending it for conversion", async () => {
    const url = urlFor(), failures: RetrievalFailure[] = [];
    const convert = vi.fn(async () => ({format:"text",data:"Converted text"}));
    mockOrigin(url, () => new Response("%PDF-1.7 short fixture",{headers:{"content-type":"application/pdf","content-length":"200"}}));
    const bindings = {...testEnv,AI:{run:vi.fn(),toMarkdown:convert}} as Env;
    expect(await fetchDocument(bindings,url,{onFailure:failure => failures.push(failure)})).toBeNull();
    expect(failures.at(-1)?.code).toBe("partial_response");
    expect(convert).not.toHaveBeenCalled();
  });

  it("honors a later removal of the stored redirect destination on cache reads", async () => {
    const url = urlFor(),
      destination = `https://removed-destination-${sequence}.example.org/report`;
    await seed(url, destination);
    expect(await readDocument(testEnv, url)).not.toBeNull();
    expect(await search(testEnv, "public product", 5, url)).not.toHaveLength(
      0,
    );
    await remove(testEnv, destination, "Owner removed this source");
    expect(await readDocument(testEnv, url)).toBeNull();
    expect(await search(testEnv, "public product", 5, url)).toHaveLength(0);
  });
  it.each([206, 200])(
    "does not promote ranged content with HTTP %s or replace a complete document",
    async (status) => {
      const url = urlFor(),
        previous = await seed(url, url),
        failures: RetrievalFailure[] = [];
      const requests = mockOrigin(
        url,
        () =>
          new Response(full + "Partial suffix", {
            status,
            headers: {
              "content-type": "text/plain",
              "content-range": "bytes 0-500/10000",
            },
          }),
      );
      expect(
        await fetchDocument(testEnv, url, {
          maxAge: 0,
          onFailure: (failure) => failures.push(failure),
        }),
      ).toBeNull();
      expect(failures.at(-1)?.code).toBe("partial_response");
      expect((await readDocument(testEnv, url))?.content_hash).toBe(
        previous.content_hash,
      );
      expect((await readDocument(testEnv, url))?.checked_at).toBe(
        previous.checked_at,
      );
      expect(
        requests.mock.calls.some(([target]) => String(target).includes("jina")),
      ).toBe(false);
    },
  );

  it("does not reuse legacy unbound validators", async () => {
    const url = urlFor();
    await seed(url);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, init) => {
        if (String(input).endsWith("/robots.txt"))
          return new Response("User-agent: *\nAllow: /\n");
        expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
        expect(new Headers(init?.headers).has("if-modified-since")).toBe(false);
        return new Response(full + " Fresh body.", {
          headers: { "content-type": "text/markdown", etag: '"new"' },
        });
      }),
    );
    const result = await fetchDocument(testEnv, url, { maxAge: 0 });
    expect(result?.doc.final_url).toBe(url);
    expect(result?.doc.markdown).toContain("Fresh body.");
  });

  it("sends validators only to the previously checked final resource and preserves timestamps on 304", async () => {
    const url = urlFor(),
      final = url + "/current",
      previous = await seed(url, final);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, init) => {
        const target = String(input),
          headers = new Headers(init?.headers);
        if (target.endsWith("/robots.txt"))
          return new Response("User-agent: *\nAllow: /\n");
        if (target === url) {
          expect(headers.has("if-none-match")).toBe(false);
          return new Response(null, {
            status: 302,
            headers: { location: final },
          });
        }
        expect(target).toBe(final);
        expect(headers.get("if-none-match")).toBe('"same-local-tag"');
        return new Response(null, { status: 304 });
      }),
    );
    const result = await fetchDocument(testEnv, url, { maxAge: 0 });
    expect(result?.doc.validated_not_modified).toBe(1);
    expect(result?.doc.retrieved_at).toBe(previous.retrieved_at);
    const versions = await env.DB.prepare(
      "SELECT retrieved_at FROM versions WHERE url=?",
    )
      .bind(url)
      .all<{ retrieved_at: number }>();
    expect(versions.results[0].retrieved_at).toBe(previous.retrieved_at);
  });

  it("does not carry a resource-local validator onto a changed redirect target", async () => {
    const url = urlFor(),
      old = url + "/old",
      next = url + "/new";
    await seed(url, old);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, init) => {
        const target = String(input);
        if (target.endsWith("/robots.txt"))
          return new Response("User-agent: *\nAllow: /\n");
        expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
        if (target === url)
          return new Response(null, {
            status: 302,
            headers: { location: next },
          });
        expect(target).toBe(next);
        return new Response("A different public resource.\n", {
          headers: { "content-type": "text/plain", etag: '"same-local-tag"' },
        });
      }),
    );
    const result = await fetchDocument(testEnv, url, { maxAge: 0 });
    expect(result?.doc.markdown).toBe("A different public resource.\n");
    expect(result?.doc.final_url).toBe(next);
    expect(result?.doc.validated_not_modified).toBe(0);
  });

  it("checks redirect destination robots policy before fetching the page", async () => {
    const url = urlFor(),
      final = `https://blocked-redirect-${sequence}.example.org/private`,
      failures: RetrievalFailure[] = [];
    const requests = vi.fn(async (input) => {
      const target = String(input);
      if (target === new URL("/robots.txt", final).href)
        return new Response("User-agent: *\nDisallow: /private\n");
      if (target.endsWith("/robots.txt"))
        return new Response("User-agent: *\nAllow: /\n");
      if (target === url)
        return new Response(null, {
          status: 302,
          headers: { location: final },
        });
      throw new Error("Forbidden follow-up request");
    });
    vi.stubGlobal("fetch", requests);
    expect(
      await retrieve(testEnv, url, {
        onFailure: (failure) => failures.push(failure),
      }),
    ).toBeNull();
    expect(failures.at(-1)?.code).toBe("robots_denied");
    expect(
      requests.mock.calls.some(([target]) => String(target) === final),
    ).toBe(false);
  });

  it("rejects a private redirect without a hosted follow-up", async () => {
    const url = urlFor(),
      failures: RetrievalFailure[] = [];
    const requests = mockOrigin(
      url,
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/private" },
        }),
    );
    expect(
      await retrieve(testEnv, url, {
        onFailure: (failure) => failures.push(failure),
      }),
    ).toBeNull();
    expect(failures.at(-1)?.code).toBe("blocked_url");
    expect(requests.mock.calls).toHaveLength(2);
  });

  it("checks robots even after repeated origin failures", async () => {
    const url = urlFor(),
      blocked = new URL("/restricted", url).href,
      failures: RetrievalFailure[] = [];
    const requests = vi.fn(async (input) => {
      const target = String(input);
      if (target.endsWith("/robots.txt"))
        return new Response("User-agent: *\nDisallow: /restricted\n");
      throw new Error("Network failed");
    });
    vi.stubGlobal("fetch", requests);
    for (let i = 0; i < 3; i++) await retrieve(testEnv, url);
    const before = requests.mock.calls.length;
    expect(
      await retrieve(testEnv, blocked, {
        onFailure: (failure) => failures.push(failure),
      }),
    ).toBeNull();
    expect(failures.at(-1)?.code).toBe("robots_denied");
    expect(requests.mock.calls.length).toBe(before);
  });

  it("treats a short access wall as terminal before checking the requested phrase", async () => {
    const url = urlFor(),
      failures: RetrievalFailure[] = [];
    const requests = mockOrigin(
      url,
      () =>
        new Response("<main><h1>Access denied</h1></main>", {
          headers: { "content-type": "text/html" },
        }),
    );
    expect(
      await retrieve(testEnv, url, {
        expectedText: "private earnings",
        onFailure: (failure) => failures.push(failure),
      }),
    ).toBeNull();
    expect(failures.at(-1)?.code).toBe("access_denied");
    expect(requests.mock.calls).toHaveLength(2);
  });

  it("does not cool down a healthy source after caller-specific phrase mismatches", async () => {
    const url = urlFor();
    const requests = mockOrigin(
      url,
      () =>
        new Response(full, { headers: { "content-type": "text/markdown" } }),
      () =>
        new Response(full, { headers: { "content-type": "text/markdown" } }),
    );
    for (let i = 0; i < 3; i++)
      expect(
        await retrieve(testEnv, url, {
          expectedText: "phrase absent from this document",
        }),
      ).toBeNull();
    expect((await retrieve(testEnv, url))?.source).toBe("native-markdown");
    expect(
      requests.mock.calls.filter(([target]) => String(target) === url),
    ).toHaveLength(4);
  });

  it("does not revalidate a cached body that fails the required phrase", async () => {
    const url = urlFor();
    await seed(url, url);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input, init) => {
        if (String(input).endsWith("/robots.txt"))
          return new Response("User-agent: *\nAllow: /\n");
        expect(new Headers(init?.headers).has("if-none-match")).toBe(false);
        return new Response(full + " Target record is now available.", {
          headers: { "content-type": "text/markdown" },
        });
      }),
    );
    const result = await fetchDocument(testEnv, url, {
      expectedText: "Target record",
    });
    expect(result?.cached).toBe(false);
    expect(result?.doc.markdown).toContain("Target record");
  });

  it.each([401, 403, 451])(
    "does not escalate an origin access denial (%s) to another provider",
    async (status) => {
      const url = urlFor(),
        failures: RetrievalFailure[] = [];
      const requests = mockOrigin(
        url,
        () => new Response("Access denied", { status }),
      );
      expect(
        await retrieve(testEnv, url, {
          allowArchive: true,
          onFailure: (failure) => failures.push(failure),
        }),
      ).toBeNull();
      expect(failures.at(-1)?.code).toBe("access_denied");
      expect(requests.mock.calls).toHaveLength(2);
    },
  );
});

describe("bounded PDF text-layer conversion", () => {
  it("recognizes a PDF header on an extensionless generic binary response", async () => {
    const url = urlFor();
    mockOrigin(
      url,
      () =>
        new Response("%PDF-1.7 fixture", {
          headers: { "content-type": "application/octet-stream" },
        }),
    );
    const bindings = {
      ...env,
      AI: {
        run: vi.fn(),
        toMarkdown: async () => ({ format: "text", data: "Native sample PDF" }),
      },
    } as Env;
    const result = await fetchDocument(bindings, url);
    expect(result?.doc.markdown).toBe("Native sample PDF");
    expect(result?.doc.content_type).toBe("application/pdf");
    expect(result?.doc.completeness).toBe("partial");
  });
  it("returns exact short extracted text with partial metadata and leaves a complete cached body unchanged", async () => {
    const url = urlFor(),
      previous = await seed(url, url),
      text = "Annual report\nRevenue: $10 million.\n";
    mockOrigin(
      url,
      () =>
        new Response("%PDF-1.7 fixture", {
          headers: { "content-type": "application/pdf" },
        }),
    );
    const convert = vi.fn(async () => ({ format: "text", data: text }));
    const bindings = {
      ...env,
      AI: { run: vi.fn(), toMarkdown: convert },
    } as Env;
    const result = await fetchDocument(bindings, url, { maxAge: 0 });
    expect(result?.doc.markdown).toBe(text);
    expect(result?.doc.content_hash).toBe(await hash(text));
    expect(result?.doc.completeness).toBe("partial");
    expect(result?.doc.source).toBe("pdf-text");
    expect(result?.doc.extraction_note).toContain("No OCR");
    expect(convert.mock.calls[0][1]).toEqual({
      conversionOptions: {
        pdf: {
          metadata: false,
          images: { convert: false, maxConvertedImages: 0 },
        },
        output: { format: "text" },
      },
    });
    expect((await readDocument(bindings, url))?.content_hash).toBe(
      previous.content_hash,
    );
  });

  it.each(["missing", "empty", "error", "quota"])(
    "reports an unavailable PDF for %s without an image/OCR/provider fallback",
    async (mode) => {
      const url = urlFor(),
        failures: RetrievalFailure[] = [];
      const requests = mockOrigin(
        url,
        () =>
          new Response("%PDF-1.7 fixture", {
            headers: { "content-type": "application/pdf" },
          }),
      );
      const convert = vi.fn(async () =>
        mode === "error"
          ? { format: "error", error: "parse failure" }
          : { format: "text", data: " \n" },
      );
      const bindings = {
        ...env,
        PDF_DAILY_CONVERSIONS: mode === "quota" ? "0" : "100",
        AI:
          mode === "missing"
            ? undefined
            : { run: vi.fn(), toMarkdown: convert },
      } as Env;
      expect(
        await fetchDocument(bindings, url, {
          onFailure: (failure) => failures.push(failure),
        }),
      ).toBeNull();
      expect(failures.at(-1)?.code).toBe(
        mode === "missing"
          ? "pdf_unavailable"
          : mode === "quota"
            ? "conversion_budget"
            : "conversion_failed",
      );
      if (mode === "quota" || mode === "missing")
        expect(convert).not.toHaveBeenCalled();
      expect(
        requests.mock.calls.some(([target]) => String(target).includes("jina")),
      ).toBe(false);
      expect(await readDocument(bindings, url)).toBeNull();
    },
  );

  it("bounds concurrent PDF conversions with an atomic global daily reservation", async () => {
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(
      "INSERT INTO research_daily_budget(day,kind,used) VALUES(?,'pdf_conversions',199) ON CONFLICT(day,kind) DO UPDATE SET used=199",
    )
      .bind(day)
      .run();
    const urls = [urlFor(), urlFor()];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) =>
        String(input).endsWith("/robots.txt")
          ? new Response("User-agent: *\nAllow: /\n")
          : new Response("%PDF-1.7 fixture", {
              headers: { "content-type": "application/pdf" },
            }),
      ),
    );
    const convert = vi.fn(async () => ({
      format: "text",
      data: "A readable public PDF text layer.",
    }));
    const bindings = {
      ...env,
      PDF_DAILY_CONVERSIONS: "999999",
      AI: { run: vi.fn(), toMarkdown: convert },
    } as Env;
    const results = await Promise.all(
      urls.map((url) => retrieve(bindings, url)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(
      (
        await env.DB.prepare(
          "SELECT used FROM research_daily_budget WHERE day=? AND kind='pdf_conversions'",
        )
          .bind(day)
          .first<{ used: number }>()
      )?.used,
    ).toBe(200);
    await env.DB.prepare(
      "DELETE FROM research_daily_budget WHERE day=? AND kind='pdf_conversions'",
    )
      .bind(day)
      .run();
  });

  it("stops waiting for a PDF converter when the caller cancels", async () => {
    const url = urlFor(),
      controller = new AbortController(),
      failures: RetrievalFailure[] = [];
    mockOrigin(
      url,
      () =>
        new Response("%PDF-1.7 fixture", {
          headers: { "content-type": "application/pdf" },
        }),
    );
    const bindings = {
      ...env,
      AI: {
        run: vi.fn(),
        toMarkdown: () => {
          controller.abort();
          return new Promise(() => {});
        },
      },
    } as Env;
    expect(
      await retrieve(bindings, url, {
        signal: controller.signal,
        onFailure: (failure) => failures.push(failure),
      }),
    ).toBeNull();
    expect(failures.at(-1)?.code).toBe("conversion_failed");
  });

  it("rejects oversized PDF input before invoking the converter", async () => {
    const url = urlFor(),
      convert = vi.fn();
    const bytes = new Uint8Array(5_000_001);
    bytes.set(new TextEncoder().encode("%PDF-1.7"));
    mockOrigin(
      url,
      () =>
        new Response(bytes, { headers: { "content-type": "application/pdf" } }),
    );
    const bindings = {
      ...env,
      AI: { run: vi.fn(), toMarkdown: convert },
    } as Env;
    expect(await retrieve(bindings, url)).toBeNull();
    expect(convert).not.toHaveBeenCalled();
    expect(await readDocument(bindings, url)).toBeNull();
  });
});
