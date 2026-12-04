import type { Env } from "./types.js";
import { normalizeUrl } from "./url-identity.js";
import { publicUrl } from "./transport.js";
import { queueRefresh, readDocument, removal } from "./store.js";
import {
  authorizedCollection,
  createCollection,
  sourceView,
  observeDocument,
  collectionEvents,
  changeBriefing,
  iso,
  type CollectionSource,
} from "./watch.js";

type Reply = (data: unknown, status?: number) => Response;

export async function collectionRoute(
  request: Request,
  env: Env,
  reply: Reply,
  readBody: (r: Request) => Promise<any>,
): Promise<Response | null> {
  const u = new URL(request.url),
    path = u.pathname,
    method = request.method;
  if (path === "/collections" && method === "POST") {
    const data = await readBody(request);
    const name = typeof data.name === "string" ? data.name.trim() : "";
    if (!name || name.length > 100 || /[\r\n\x00-\x1f]/.test(name))
      return reply({ error: "name must be 1–100 characters on one line" }, 400);
    return reply(await createCollection(env, name), 201);
  }
  const match = path.match(
    /^\/collections\/([a-f0-9-]{36})(?:\/(sources|refresh|changes|briefing))?$/,
  );
  if (!match)
    return path.startsWith("/collections")
      ? reply({ error: "not found" }, 404)
      : null;
  const [, id, action] = match;
  const collection = await authorizedCollection(
    env,
    id,
    request.headers.get("Authorization"),
  );
  if (!collection)
    return reply({ error: "collection token required or invalid" }, 401);
  await env.DB.prepare("UPDATE collections SET last_accessed_at=? WHERE id=?")
    .bind(Date.now(), id)
    .run();
  if (method === "GET" && !action) {
    const rows = await env.DB.prepare(
      "SELECT * FROM collection_sources WHERE collection_id=? ORDER BY added_at,url",
    )
      .bind(id)
      .all<CollectionSource>();
    const sources = await Promise.all(
      rows.results.map(async (source) => {
        const removed = await removal(env, source.url);
        return removed
          ? {
              ...sourceView(source),
              title: new URL(source.url).hostname,
              status: "unavailable",
              latest_hash: null,
              error: removed,
            }
          : sourceView(source);
      }),
    );
    return reply({
      id,
      name: collection.name,
      created_at: iso(collection.created_at),
      sources,
    });
  }
  if (method === "POST" && action === "sources") {
    const data = await readBody(request);
    if (typeof data.url !== "string" || publicUrl(data.url))
      return reply({ error: "valid public URL required" }, 400);
    const url = normalizeUrl(data.url);
    const removed = await removal(env, url);
    if (removed) return reply({ error: removed }, 451);
    const now = Date.now();
    // The cap and insertion share a statement so concurrent additions cannot
    // exceed the collection's limit. Duplicate additions remain idempotent.
    const added = await env.DB.prepare(
      `INSERT INTO collection_sources(collection_id,url,added_at,title)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM collection_sources WHERE collection_id=?)<30
      ON CONFLICT(collection_id,url) DO NOTHING RETURNING url`,
    )
      .bind(id, url, now, new URL(url).hostname, id)
      .first();
    if (
      !added &&
      !(await env.DB.prepare(
        "SELECT url FROM collection_sources WHERE collection_id=? AND url=?",
      )
        .bind(id, url)
        .first())
    )
      return reply({ error: "collection limit is 30 sources" }, 409);
    const cached = await readDocument(env, url);
    if (cached?.body_key) await observeDocument(env, cached, cached.body_key);
    await env.DB.prepare(
      "UPDATE documents SET next_refresh_at=MIN(COALESCE(next_refresh_at,?),?) WHERE url=?",
    )
      .bind(now, now, url)
      .run();
    const queued = await queueRefresh(env, url);
    return reply({ status: "pending_verification", url, queued }, 202);
  }
  if (method === "DELETE" && action === "sources") {
    const raw = u.searchParams.get("url");
    if (!raw || publicUrl(raw))
      return reply({ error: "valid public URL required" }, 400);
    const url = normalizeUrl(raw);
    await env.DB.batch([
      env.DB.prepare(
        "DELETE FROM collection_changes WHERE collection_id=? AND url=?",
      ).bind(id, url),
      env.DB.prepare(
        "DELETE FROM collection_sources WHERE collection_id=? AND url=?",
      ).bind(id, url),
    ]);
    return reply({ status: "removed", url });
  }
  if (method === "POST" && action === "refresh") {
    const rows = await env.DB.prepare(
      "SELECT url FROM collection_sources WHERE collection_id=?",
    )
      .bind(id)
      .all<{ url: string }>();
    const results = await Promise.all(
      rows.results.map((r) => queueRefresh(env, r.url)),
    );
    return reply(
      {
        status: "pending_verification",
        queued: results.filter(Boolean).length,
        sources: rows.results.length,
      },
      202,
    );
  }
  if (method === "GET" && (action === "changes" || action === "briefing")) {
    const visible = await Promise.all(
      (await collectionEvents(env, id)).map(async (event) =>
        (await removal(env, event.url)) ? null : event,
      ),
    );
    const changes = visible.filter(
      (event): event is NonNullable<typeof event> => !!event,
    );
    if (action === "changes") return reply({ changes });
    return reply({
      briefing: changeBriefing(collection.name, changes),
      sources: [...new Set(changes.map((event) => event.url))],
      generated_at: new Date().toISOString(),
    });
  }
  return reply({ error: "method not allowed" }, 405);
}
