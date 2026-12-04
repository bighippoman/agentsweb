import { cleanMarkdown } from "./content.js";
import { convertHtmlToMarkdown } from "./html-to-md.js";
import { dailyReserve } from "./project-budget.js";
import type { Env, RetrievalFailure } from "./types.js";

export class RetrievalError extends Error {
  constructor(
    readonly failure: RetrievalFailure,
    readonly terminal = true,
  ) {
    super(failure.message);
  }
}

function fail(
  code: RetrievalFailure["code"],
  message: string,
  contentType: string,
): never {
  throw new RetrievalError({
    code,
    message,
    stage: "conversion",
    retryable: false,
    content_type: contentType,
  });
}

/** Parse only declared public formats; never silently decode arbitrary binaries. */
export async function responseFormat(
  env: Env,
  response: Response,
  signal: AbortSignal,
) {
  let contentType = response.headers.get("content-type") ?? "";
  let mime = contentType.split(";", 1)[0].trim().toLowerCase();
  const bytes = await response.arrayBuffer();
  if (signal.aborted) throw signal.reason;
  // Fetch can expose an already-decoded body, so compare only identity transfers.
  const encoding = response.headers.get("content-encoding");
  const contentLength = response.headers.get("content-length");
  if (
    (!encoding || encoding.trim().toLowerCase() === "identity") &&
    contentLength !== null &&
    /^\d+$/.test(contentLength) &&
    Number(contentLength) !== bytes.byteLength
  ) {
    throw new RetrievalError({
      code: "partial_response",
      stage: "origin",
      message: "The origin returned a body whose length does not match Content-Length",
      retryable: true,
      http_status: response.status,
      content_type: contentType,
    });
  }
  // Public download services often use a generic type for PDF attachments.
  // Recognize only the unambiguous PDF header; never sniff HTML or text into PDF.
  if (
    ["", "application/octet-stream", "binary/octet-stream"].includes(mime) &&
    new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-"
  ) {
    mime = contentType = "application/pdf";
  }
  if (mime === "application/pdf") {
    if (!env.AI?.toMarkdown)
      fail(
        "pdf_unavailable",
        "PDF text extraction is not configured",
        contentType,
      );
    if (new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-")
      fail(
        "conversion_failed",
        "The response is not a PDF document",
        contentType,
      );
    const configured = Number(env.PDF_DAILY_CONVERSIONS ?? 100);
    const limit = Number.isFinite(configured)
      ? Math.min(200, Math.max(0, Math.floor(configured)))
      : 100;
    if (!(await dailyReserve(env, "pdf_conversions", 1, limit)))
      fail(
        "conversion_budget",
        "The daily PDF text extraction limit has been reached",
        contentType,
      );
    // Cloudflare's PDF parser extracts text/structure. Do not invoke its image
    // conversion models or an OCR fallback: scanned images remain unavailable.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    let abort: () => void = () => {};
    try {
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(deadline.reason);
        deadline.addEventListener("abort", abort, { once: true });
        if (deadline.aborted) abort();
      });
      const result = await Promise.race([
        env.AI.toMarkdown(
          {
            name: "source.pdf",
            blob: new Blob([bytes], { type: "application/pdf" }),
          },
          {
            conversionOptions: {
              pdf: {
                metadata: false,
                images: { convert: false, maxConvertedImages: 0 },
              },
              output: { format: "text" },
            },
          },
        ),
        cancelled,
      ]);
      const item = Array.isArray(result) ? result[0] : result;
      if (
        !item ||
        item.format !== "text" ||
        typeof item.data !== "string" ||
        !/[\p{L}\p{N}]/u.test(item.data)
      )
        fail(
          "conversion_failed",
          "No readable PDF text layer was extracted",
          contentType,
        );
      return {
        markdown: item.data,
        source: "pdf-text",
        content_type: contentType,
        completeness: "partial" as const,
        extraction_note:
          "PDF text layer only; images, scanned pages, layout and reading order may be missing. No OCR was performed.",
      };
    } catch (error) {
      if (error instanceof RetrievalError) throw error;
      fail(
        "conversion_failed",
        "PDF text extraction failed or exceeded its deadline",
        contentType,
      );
    } finally {
      deadline.removeEventListener("abort", abort);
    }
  }
  const json = /^application\/(?:[\w.+-]*\+)?json$/.test(mime);
  if (
    !json &&
    ![
      "text/html",
      "application/xhtml+xml",
      "text/markdown",
      "text/plain",
      "text/csv",
      "text/tab-separated-values",
    ].includes(mime)
  )
    fail(
      "unsupported_type",
      "This response format is not supported",
      contentType,
    );
  const charset =
    contentType.match(/charset\s*=\s*["']?([^;\s"']+)/i)?.[1] ?? "utf-8";
  let text: string;
  try {
    text = new TextDecoder(charset, { fatal: true }).decode(bytes);
  } catch {
    fail(
      "invalid_text",
      "The declared text encoding could not be decoded",
      contentType,
    );
  }
  if (
    ["text/plain", "text/csv"].includes(mime) &&
    /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)
  ) {
    fail(
      "invalid_text",
      "The declared text response contains binary control bytes",
      contentType,
    );
  }
  if (json) {
    try {
      JSON.parse(text);
    } catch {
      fail("invalid_json", "The response is not valid JSON", contentType);
    }
  }
  const markdown = /html/.test(mime)
    ? convertHtmlToMarkdown(text, response.url)
    : mime === "text/markdown"
      ? cleanMarkdown(text, response.url)
      : text;
  return {
    markdown,
    source: mime === "text/markdown" ? "native-markdown" : "origin",
    content_type: contentType,
    completeness: "complete" as const,
  };
}
