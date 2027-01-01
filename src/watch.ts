import { hash } from "./content.js";
import type { Env, Document } from "./types.js";

export interface CollectionSource {
  collection_id: string;
  url: string;
  title: string;
  status: string;
  last_checked_at: number | null;
  last_changed_at: number | null;
  change_count: number;
  last_hash: string | null;
  body_key: string | null;
  error: string | null;
}
export const iso = (value?: number | null) =>
  value ? new Date(value).toISOString() : null;

export async function createCollection(env: Env, name: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = [...bytes].map((n) => n.toString(16).padStart(2, "0")).join("");
  const id = crypto.randomUUID(),
    now = Date.now();
  await env.DB.prepare(
    "INSERT INTO collections(id,name,token_hash,created_at,last_accessed_at) VALUES(?,?,?,?,?)",
  )
    .bind(id, name, await hash(token), now, now)
    .run();
  return { collection: { id, name }, token };
}

export async function authorizedCollection(
  env: Env,
  id: string,
  authorization: string | null,
) {
  const token = authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if (!token) return null;
  return env.DB.prepare(
    "SELECT id,name,created_at FROM collections WHERE id=? AND token_hash=?",
  )
    .bind(id, await hash(token))
    .first<{ id: string; name: string; created_at: number }>();
}

/** Paragraph excerpts are literal source text; this produces no generated claims. */
function blocks(markdown: string): string[] {
  return markdown
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}
export function passageDiff(before: string, after: string) {
  const old = blocks(before),
    next = blocks(after),
    oldSet = new Set(old),
    nextSet = new Set(next);
  const addedAll = [...new Set(next.filter((p) => !oldSet.has(p)))];
  const removedAll = [...new Set(old.filter((p) => !nextSet.has(p)))];
  const cut = (p: string) => p.slice(0, 1500);
  return {
    added: addedAll.slice(0, 12).map(cut),
    removed: removedAll.slice(0, 12).map(cut),
    truncated:
      addedAll.length > 12 ||
      removedAll.length > 12 ||
      [...addedAll, ...removedAll].some((p) => p.length > 1500),
  };
}

export async function observeDocument(
  env: Env,
  doc: Document,
  bodyKey: string,
): Promise<void> {
  const sources = await env.DB.prepare(
    "SELECT * FROM collection_sources WHERE url=?",
  )
    .bind(doc.url)
    .all<CollectionSource>();
  const checkedAt = doc.checked_at ?? doc.retrieved_at;
  for (const source of sources.results) {
    // Repeated queue delivery and simultaneous fetches must not repeat an event.
    if (source.last_checked_at && source.last_checked_at > checkedAt) continue;
    if (source.last_hash === doc.content_hash) {
      await env.DB.prepare(
        "UPDATE collection_sources SET title=?,status='ready',last_checked_at=?,body_key=?,error=NULL WHERE collection_id=? AND url=? AND last_hash=? AND COALESCE(last_checked_at,0)<=?",
      )
        .bind(
          doc.title,
          checkedAt,
          bodyKey,
          source.collection_id,
          doc.url,
          doc.content_hash,
          checkedAt,
        )
        .run();
      continue;
    }
    const previous = source.body_key
      ? await env.CACHE.get(source.body_key)
      : null;
    const initial = !source.last_hash || previous === null;
    const diff = passageDiff(previous ?? "", doc.markdown);
    // Whitespace between paragraphs is not a source change. Advance the
    // baseline hash so later comparisons still use the current body.
    if (!initial && !diff.added.length && !diff.removed.length) {
      await env.DB.prepare(
        `UPDATE collection_sources SET title=?,status='ready',last_checked_at=?,last_hash=?,body_key=?,error=NULL
        WHERE collection_id=? AND url=? AND last_hash IS ? AND COALESCE(last_checked_at,0)<=?
        AND EXISTS(SELECT 1 FROM documents WHERE url=? AND content_hash=? AND COALESCE(checked_at,retrieved_at)<=?)`,
      )
        .bind(
          doc.title,
          checkedAt,
          doc.content_hash,
          bodyKey,
          source.collection_id,
          doc.url,
          source.last_hash,
          checkedAt,
          doc.url,
          doc.content_hash,
          checkedAt,
        )
        .run();
      continue;
    }
    const excerpt = diff.added[0]?.replace(/\s+/g, " ").slice(0, 100);
    const citation = excerpt
      ? `${doc.url.split("#")[0]}#:~:text=${encodeURIComponent(excerpt)}`
      : doc.url;
    // Both statements run in one D1 transaction, guarded by the observed prior
    // hash/time. A second writer can neither duplicate the event nor regress it.
    const guard =
      "collection_id=? AND url=? AND last_hash IS ? AND COALESCE(last_checked_at,0)<=?";
    const args = [source.collection_id, doc.url, source.last_hash, checkedAt];
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO collection_changes(collection_id,url,title,changed_at,added,removed,from_hash,to_hash,citation_url,initial_snapshot,truncated)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM collection_sources WHERE ${guard})
        AND EXISTS(SELECT 1 FROM documents WHERE url=? AND content_hash=? AND COALESCE(checked_at,retrieved_at)<=?)`,
      ).bind(
        source.collection_id,
        doc.url,
        doc.title,
        checkedAt,
        JSON.stringify(diff.added),
        JSON.stringify(diff.removed),
        initial ? null : source.last_hash,
        doc.content_hash,
        citation,
        initial ? 1 : 0,
        diff.truncated ? 1 : 0,
        ...args,
        doc.url,
        doc.content_hash,
        checkedAt,
      ),
      env.DB.prepare(
        `UPDATE collection_sources SET title=?,status=?,last_checked_at=?,last_changed_at=?,change_count=change_count+?,last_hash=?,body_key=?,error=NULL WHERE ${guard}
        AND EXISTS(SELECT 1 FROM documents WHERE url=? AND content_hash=? AND COALESCE(checked_at,retrieved_at)<=?)`,
      ).bind(
        doc.title,
        initial ? "ready" : "changed",
        checkedAt,
        initial ? null : checkedAt,
        initial ? 0 : 1,
        doc.content_hash,
        bodyKey,
        ...args,
        doc.url,
        doc.content_hash,
        checkedAt,
      ),
    ]);
  }
}

export async function watchFailure(
  env: Env,
  url: string,
  reason = "No readable public content was retrieved",
  attemptedAt = Date.now(),
): Promise<void> {
  await watchFailureStatement(env, url, reason, attemptedAt).run();
}

export function watchFailureStatement(
  env: Env,
  url: string,
  reason = "No readable public content was retrieved",
  attemptedAt = Date.now(),
  queuedAt?: number,
) {
  // A slow failed attempt must never erase a newer successful observation.
  const guard =
    queuedAt === undefined
      ? ""
      : " AND EXISTS(SELECT 1 FROM jobs WHERE url=? AND queued_at=? AND status IN ('pending','retrying'))";
  return env.DB.prepare(
    `UPDATE collection_sources SET status='unavailable',last_checked_at=?,error=? WHERE url=?
    AND COALESCE(last_checked_at,0)<=? AND NOT EXISTS(SELECT 1 FROM documents WHERE url=? AND COALESCE(checked_at,retrieved_at)>?)${guard}`,
  ).bind(
    attemptedAt,
    reason,
    url,
    attemptedAt,
    url,
    attemptedAt,
    ...(queuedAt === undefined ? [] : [url, queuedAt]),
  );
}

export function sourceView(source: CollectionSource) {
  return {
    url: source.url,
    title: source.title,
    status: source.status,
    last_checked_at: iso(source.last_checked_at),
    last_changed_at: iso(source.last_changed_at),
    change_count: source.change_count,
    latest_hash: source.last_hash,
    ...(source.error ? { error: source.error } : {}),
  };
}

export async function collectionEvents(env: Env, id: string) {
  const rows = await env.DB.prepare(
    `SELECT c.* FROM collection_changes c JOIN collection_sources s ON s.collection_id=c.collection_id AND s.url=c.url
    WHERE c.collection_id=? AND c.changed_at>? ORDER BY c.changed_at DESC,c.id DESC LIMIT 10`,
  )
    .bind(id, Date.now() - 30 * 86400_000)
    .all<any>();
  return rows.results.map((r) => ({
    url: r.url,
    title: r.title,
    changed_at: iso(r.changed_at),
    added: JSON.parse(r.added) as string[],
    removed: JSON.parse(r.removed) as string[],
    from_hash: r.from_hash as string | null,
    to_hash: r.to_hash as string,
    citation_url: r.citation_url,
    initial_snapshot: !!r.initial_snapshot,
    truncated: !!r.truncated,
  }));
}

export function changeBriefing(
  name: string,
  events: Awaited<ReturnType<typeof collectionEvents>>,
) {
  const lines = [
    `# ${name}: source changes`,
    "",
    "Verbatim source excerpts. Initial snapshots are baselines, not detected changes.",
    "",
  ];
  if (!events.length)
    lines.push("No source changes have been recorded in the last 30 days.");
  for (const event of events) {
    lines.push(
      `## ${event.title}`,
      event.url,
      `${event.initial_snapshot ? "Initial snapshot" : "Changed"}: ${event.changed_at}`,
      "",
    );
    for (const text of event.added.slice(0, 3))
      lines.push(
        `${event.initial_snapshot ? "Baseline" : "Added"}:`,
        ...text.split("\n").map((line) => `> ${line}`),
        "",
      );
    for (const text of event.removed.slice(0, 3))
      lines.push(
        "Removed:",
        ...text.split("\n").map((line) => `> ${line}`),
        "",
      );
    if (event.truncated || event.added.length > 3 || event.removed.length > 3)
      lines.push(
        "Selected excerpts shown; inspect the source and change record for context.",
        "",
      );
    lines.push(`Source: ${event.citation_url}`, "");
  }
  return lines.join("\n");
}
