import { dailyReserve } from "./project-budget.js";
import { RetrievalError } from "./response-format.js";
import { safeFetch, publicUrl } from "./transport.js";
import type { Env } from "./types.js";

const SLOT_COUNT = 3;
const LEASE_MS = 45_000;

/** Native quick actions need no account API token. Leases also cover abandoned
 * requests until the bounded remote action has had time to stop. */
export async function renderMarkdown(
  env: Env,
  url: string,
  signal: AbortSignal,
  validateUrl?: (url: string) => Promise<void>,
): Promise<{ markdown: string; finalUrl: string } | null> {
  if (!env.BROWSER && !(env.CF_API_TOKEN && env.CF_ACCOUNT_ID)) return null;
  if (signal.aborted) throw signal.reason;
  const now = Date.now(),
    expires = now + LEASE_MS;
  let slot: string | undefined;
  for (let i = 0; i < SLOT_COUNT; i++) {
    const key = `browser-render-slot:${i}`;
    const claimed = await env.DB.prepare(
      "INSERT INTO limits(key,count,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at WHERE limits.expires_at<? RETURNING key",
    )
      .bind(key, expires, now)
      .first();
    if (claimed) {
      slot = key;
      break;
    }
  }
  const budgetError = (message: string) =>
    new RetrievalError({
      code: "renderer_budget",
      stage: "provider",
      message,
      retryable: true,
    });
  if (!slot) throw budgetError("All public rendering slots are busy");
  const release = () =>
    env.DB.prepare("DELETE FROM limits WHERE key=? AND expires_at=?")
      .bind(slot, expires)
      .run();
  try {
    if (env.BROWSER_DAILY_RENDERS !== undefined) {
      const limit = Number(env.BROWSER_DAILY_RENDERS);
      if (!Number.isSafeInteger(limit) || limit < 0)
        throw budgetError(
          "The public rendering allowance is not configured correctly",
        );
      if (!(await dailyReserve(env, "browser_renders", 1, limit)))
        throw budgetError("The daily public rendering limit has been reached");
    }
    if (signal.aborted) throw signal.reason;
  } catch (error) {
    await release();
    throw error;
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(22_000)]);
  const options: BrowserRunMarkdownOptions = {
    url,
    gotoOptions: { waitUntil: "networkidle2", timeout: 8000 },
    actionTimeout: 12_000,
    bestAttempt: false,
  };
  const work = (async () => {
    try {
      const response = env.BROWSER
        ? await env.BROWSER.quickAction("markdown", options)
        : await safeFetch(
            `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/browser-run/markdown`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${env.CF_API_TOKEN}`,
              },
              body: JSON.stringify(options),
              signal: deadline,
            },
          );
      if (
        !response.ok ||
        response.status === 206 ||
        response.headers.has("content-range")
      ) {
        await response.body?.cancel();
        return null;
      }
      const reader = response.body?.getReader();
      if (!reader) return null;
      const cancelBody = () => {
        void reader.cancel(deadline.reason).catch(() => {});
      };
      deadline.addEventListener("abort", cancelBody, { once: true });
      let bytes = 0,
        text = "";
      const decoder = new TextDecoder();
      try {
        while (true) {
          if (deadline.aborted) throw deadline.reason;
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 5_000_000)
            throw new Error("Rendered response exceeds 5 MB limit");
          text += decoder.decode(part.value, { stream: true });
        }
        const data = JSON.parse(text + decoder.decode());
        if (!data.success || typeof data.result !== "string") return null;
        const status = data.meta?.status;
        const partial =
          status === 206 ||
          typeof data.meta?.headers?.["content-range"] === "string";
        if (
          partial ||
          (typeof status === "number" && (status < 200 || status >= 300))
        )
          throw new RetrievalError({
            code: [401, 403, 451].includes(status)
              ? "access_denied"
              : partial
                ? "partial_response"
                : "http_error",
            stage: "provider",
            message:
              "The rendered source did not return a complete successful response",
            http_status: status,
            retryable: status >= 500,
          });
        const finalUrl =
          typeof data.meta?.finalUrl === "string" ? data.meta.finalUrl : url;
        const chain = data.meta?.redirectChain;
        if (Array.isArray(chain) && chain.length > 5)
          throw new Error("Rendered source has too many redirects");
        const targets = new Set<string>([finalUrl]);
        if (Array.isArray(chain))
          for (const hop of chain)
            if (typeof hop?.url === "string") targets.add(hop.url);
        for (const target of targets) {
          const blocked = publicUrl(target);
          if (blocked)
            throw new RetrievalError({
              code: "blocked_url",
              stage: "policy",
              message: blocked,
              retryable: false,
            });
          await validateUrl?.(target);
        }
        return { markdown: data.result, finalUrl };
      } finally {
        deadline.removeEventListener("abort", cancelBody);
        await reader.cancel().catch(() => {});
      }
    } finally {
      await release();
    }
  })();
  let abort = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(deadline.reason);
        deadline.addEventListener("abort", abort, { once: true });
        if (deadline.aborted) abort();
      }),
    ]);
  } finally {
    deadline.removeEventListener("abort", abort);
  }
}
