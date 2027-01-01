import {
  hash,
  passages,
  ftsQuery,
  contentProblem,
  compactPassage,
  queryTerms,
} from "./content.js";
import { normalizeUrl } from "./url-identity.js";
import type { Env, Document, Passage } from "./types.js";
import { observeDocument, watchFailureStatement } from "./watch.js";
import { observeResearchDocument } from "./project-evidence.js";

type DocumentRow = Omit<Document, "markdown"> & { body_key?: string };

export async function removal(env: Env, raw: string): Promise<string | null> {
  const url = normalizeUrl(raw),
    hostname = new URL(url).hostname.replace(/^www\./, "");
  const parts = hostname.split(".");
  const domains = parts
    .map((_, i) => parts.slice(i).join("."))
    .filter((d) => d.includes("."));
  const keys = [url, ...domains.map((d) => `domain:${d}`)];
  const row = await env.DB.prepare(
    `SELECT reason FROM removals WHERE key IN (${keys.map(() => "?").join(",")}) LIMIT 1`,
  )
    .bind(...keys)
    .first<{ reason: string }>();
  if (row) return row.reason;
  // Preserve pre-migration takedowns and opt-outs.
  const oldUrl = legacyIdentity(url);
  const [blocked, removed, oldRemoved] = await Promise.all([
    Promise.all(domains.map((d) => env.CACHE.get(`block:${d}`))).then(
      (values) => values.some(Boolean),
    ),
    env.CACHE.get(`dmca:${await hash(url)}`),
    env.CACHE.get(`dmca:${await hash(oldUrl)}`),
  ]);
  return blocked
    ? "domain opted out"
    : removed || oldRemoved
      ? "removed at owner request"
      : null;
}

export function legacyIdentity(raw: string): string {
  const u = new URL(raw);
  u.protocol = "https:";
  u.hostname = u.hostname.replace(/^www\./, "");
  u.hash = "";
  for (const key of [...u.searchParams.keys()])
    if (/^(utm_|fbclid|gclid|ref|mc_|_ga|msclkid)/i.test(key))
      u.searchParams.delete(key);
  return u.toString().replace(/(?<!:)\/+$/, u.pathname === "/" ? "/" : "");
}

export async function readDocument(
  env: Env,
  raw: string,
): Promise<Document | null> {
  const url = normalizeUrl(raw);
  if (await removal(env, url)) return null;
  const row = await env.DB.prepare(
    "SELECT * FROM documents WHERE url=? AND expires_at>?",
  )
    .bind(url, Date.now())
    .first<DocumentRow>();
  if (row) {
    if (
      row.final_url &&
      row.final_url !== url &&
      (await removal(env, row.final_url))
    )
      return null;
    const markdown = await env.CACHE.get(
      row.body_key || `body:${row.content_hash}`,
    );
    if (markdown) return { ...row, markdown };
  }
  // Legacy timestamps also moved on confirmations; only a new retrieval can
  // publish them under the v2 freshness contract. Their KV data is retained.
  return null;
}

export async function ingest(
  env: Env,
  value: Omit<Document, "content_hash" | "expires_at" | "title"> &
    Partial<Pick<Document, "title">>,
): Promise<Document> {
  const url = normalizeUrl(value.url);
  if (await removal(env, url)) throw new Error("content removed");
  const problem = contentProblem(value.markdown, value.content_type);
  if (problem) throw new Error(problem);
  const now = Date.now(),
    contentHash = await hash(value.markdown);
  const prior = await env.DB.prepare(
    "SELECT content_hash,last_changed_at FROM documents WHERE url=?",
  )
    .bind(url)
    .first<{ content_hash: string; last_changed_at: number }>();
  const checkedAt = value.checked_at ?? value.retrieved_at;
  const cadence = await refreshCadence(env, url);
  const doc: Document = {
    ...value,
    url,
    content_hash: contentHash,
    title:
      value.title ||
      value.markdown.match(/^#\s+(.+)/m)?.[1]?.slice(0, 250) ||
      new URL(url).hostname,
    expires_at: now + 7 * 86_400_000,
    checked_at: checkedAt,
    validated_not_modified: 0,
    next_refresh_at: checkedAt + cadence,
    last_changed_at:
      prior?.content_hash === contentHash ? prior.last_changed_at : checkedAt,
    body_stored_at: now,
  };
  // Immutable bodies mean an out-of-date KV replica can miss, never return a
  // different version under the metadata/hash selected transactionally in D1.
  const bodyKey = `body:${contentHash}:${crypto.randomUUID()}`;
  await env.CACHE.put(bodyKey, value.markdown, { expirationTtl: 30 * 86400 });
  const statements = [
    env.DB.prepare(
      `INSERT INTO documents(url,host,title,content_hash,source,source_kind,completeness,retrieved_at,verified_at,expires_at,archived_at,body_key,checked_at,origin_etag,origin_last_modified,validated_not_modified,next_refresh_at,last_changed_at,body_stored_at,final_url,content_type)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(url) DO UPDATE SET body_key=excluded.body_key,title=excluded.title,content_hash=excluded.content_hash,source=excluded.source,source_kind=excluded.source_kind,
      completeness=excluded.completeness,retrieved_at=excluded.retrieved_at,verified_at=excluded.verified_at,expires_at=excluded.expires_at,archived_at=excluded.archived_at,
      checked_at=excluded.checked_at,origin_etag=excluded.origin_etag,origin_last_modified=excluded.origin_last_modified,final_url=excluded.final_url,content_type=excluded.content_type,validated_not_modified=0,next_refresh_at=excluded.next_refresh_at,
      last_changed_at=CASE WHEN documents.content_hash=excluded.content_hash THEN COALESCE(documents.last_changed_at,documents.retrieved_at) ELSE excluded.last_changed_at END,body_stored_at=excluded.body_stored_at,refresh_failures=0
      WHERE excluded.checked_at >= COALESCE(documents.checked_at,documents.retrieved_at)`,
    ).bind(
      url,
      new URL(url).hostname,
      doc.title,
      contentHash,
      doc.source,
      doc.source_kind,
      doc.completeness,
      doc.retrieved_at,
      doc.verified_at,
      doc.expires_at,
      doc.archived_at ?? null,
      bodyKey,
      checkedAt,
      doc.origin_etag ?? null,
      doc.origin_last_modified ?? null,
      0,
      doc.next_refresh_at!,
      doc.last_changed_at!,
      now,
      doc.final_url ?? null,
      doc.content_type ?? null,
    ),
    env.DB.prepare(
      "INSERT INTO versions(url,content_hash,retrieved_at,body_key) VALUES(?,?,?,?) ON CONFLICT(url,content_hash) DO UPDATE SET retrieved_at=MAX(versions.retrieved_at,excluded.retrieved_at),body_key=excluded.body_key",
    ).bind(url, contentHash, checkedAt, bodyKey),
    ...passages(doc.markdown, url).map((p, i) =>
      env.DB.prepare(
        "INSERT INTO chunks(url,content_hash,ordinal,title,heading,text,start,end,citation_url) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(url,content_hash,ordinal) DO UPDATE SET start=excluded.start,end=excluded.end",
      ).bind(
        url,
        contentHash,
        i,
        doc.title,
        p.heading,
        p.text,
        p.start,
        p.end,
        p.citation_url,
      ),
    ),
    env.DB.prepare(
      "INSERT INTO counters(name,value) VALUES('writes',1) ON CONFLICT(name) DO UPDATE SET value=value+1",
    ),
  ];
  await env.DB.batch(statements);
  doc.body_key = bodyKey;
  const current = await env.DB.prepare(
    "SELECT content_hash,checked_at FROM documents WHERE url=?",
  )
    .bind(url)
    .first<{ content_hash: string; checked_at: number }>();
  if (
    current?.content_hash === contentHash &&
    current.checked_at === checkedAt
  ) {
    await observeDocument(env, doc, bodyKey);
    await observeResearchDocument(env, doc);
  }
  return doc;
}

export async function queueRefresh(
  env: Env,
  raw: string,
  delaySeconds = 0,
): Promise<boolean> {
  const url = normalizeUrl(raw);
  const removed = await removal(env, url);
  if (removed) {
    // A removal resolves the recovery decision without sending another fetch.
    await env.DB.prepare(
      "UPDATE jobs SET status='failed',updated_at=?,last_error=? WHERE url=?",
    )
      .bind(Date.now(), `Verification cancelled: ${removed}`, url)
      .run();
    return false;
  }
  const now = Date.now();
  const claimed = await env.DB.prepare(
    `INSERT INTO jobs(url,queued_at,updated_at,status,attempts,first_queued_at,host) VALUES(?,?,?,'pending',0,?,?)
      ON CONFLICT(url) DO UPDATE SET queued_at=excluded.queued_at,updated_at=excluded.updated_at,status='pending',attempts=0,last_error=NULL,
      first_queued_at=CASE WHEN jobs.status IN ('complete','failed') OR jobs.first_queued_at IS NULL THEN excluded.first_queued_at ELSE jobs.first_queued_at END,host=excluded.host
      WHERE jobs.status='recovery_required' OR (jobs.status IN ('complete','failed') AND COALESCE(jobs.updated_at,jobs.queued_at)<?)
      OR (jobs.status IN ('pending','retrying') AND jobs.queued_at<?) RETURNING url`,
  )
    .bind(
      url,
      now,
      now,
      now,
      new URL(url).hostname,
      now - 60_000,
      now - 15 * 60_000,
    )
    .first();
  if (!claimed) return false;
  try {
    await env.DB.prepare(
      "UPDATE documents SET last_refresh_attempt=?,next_refresh_at=? WHERE url=?",
    )
      .bind(now, now + (await refreshCadence(env, url)), url)
      .run();
    await env.REVALIDATE.send({ url, queuedAt: now }, { delaySeconds });
    return true;
  } catch (error) {
    await env.DB.prepare(
      "UPDATE jobs SET status='recovery_required',last_error='Queue delivery could not be confirmed',recovery_reason=COALESCE(recovery_reason,'Queue delivery could not be confirmed'),updated_at=? WHERE url=? AND queued_at=?",
    )
      .bind(Date.now(), url, now)
      .run();
    throw error;
  }
}

export async function rateLimit(
  env: Env,
  ip: string,
  action: "read" | "fetch" | "write",
): Promise<boolean> {
  const minute = Math.floor(Date.now() / 60_000),
    limit = { read: 600, fetch: 30, write: 10 }[action];
  const key = `${action}:${minute}:${(await hash(`${minute}:${ip}`)).slice(0, 32)}`;
  const row = await env.DB.prepare(
    "INSERT INTO limits(key,count,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 WHERE count<? RETURNING count",
  )
    .bind(key, (minute + 2) * 60_000, limit)
    .first();
  return !!row;
}

export async function count(env: Env, name: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO counters(name,value) VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=value+1",
  )
    .bind(name)
    .run();
}

export async function search(
  env: Env,
  query: string,
  limit = 5,
  url?: string,
): Promise<
  Array<
    Passage & {
      title: string;
      content_hash: string;
      retrieved_at: string;
      checked_at: string;
      verified_at: string | null;
      source: string;
      source_kind: string;
      completeness: string;
      relevance: number;
      match_type: "exact" | "relaxed";
    }
  >
> {
  const match = ftsQuery(query);
  if (!match) return [];
  limit = Math.max(1, Math.min(20, limit));
  const run = async (expression: string) =>
    (
      await env.DB.prepare(
        `SELECT c.*,d.source,d.source_kind,d.completeness,d.retrieved_at,d.checked_at,d.verified_at,d.final_url,bm25(chunks_fts,8,5,1) AS rank
    FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.rowid JOIN documents d ON d.url=c.url AND d.content_hash=c.content_hash
    WHERE chunks_fts MATCH ? AND d.expires_at>? ${url ? "AND d.url=?" : ""} ORDER BY rank LIMIT 80`,
      )
        .bind(
          ...(url
            ? [expression, Date.now(), normalizeUrl(url)]
            : [expression, Date.now()]),
        )
        .all<any>()
    ).results;
  let rows = await run(match),
    relaxed = false;
  if (!rows.length && queryTerms(query).length > 1) {
    rows = await run(ftsQuery(query, true));
    relaxed = true;
  }
  const removed = new Map<string, boolean>();
  const seenExcerpts = new Set<string>();
  const candidates = [];
  for (const row of rows) {
    if (!removed.has(row.url))
      removed.set(row.url, !!(await removal(env, row.url)));
    if (removed.get(row.url)) continue;
    if (row.final_url && row.final_url !== row.url) {
      if (!removed.has(row.final_url))
        removed.set(row.final_url, !!(await removal(env, row.final_url)));
      if (removed.get(row.final_url)) continue;
    }
    const compact = compactPassage(
      {
        url: row.url,
        heading: row.heading,
        text: row.text,
        start: row.start,
        end: row.end,
        citation_url: row.citation_url,
      },
      query,
    );
    const key = row.url + "\n" + compact.text;
    if (seenExcerpts.has(key)) continue;
    seenExcerpts.add(key);
    candidates.push({
      ...compact,
      title: row.title,
      content_hash: row.content_hash,
      retrieved_at: new Date(row.retrieved_at).toISOString(),
      checked_at: new Date(row.checked_at ?? row.retrieved_at).toISOString(),
      verified_at: row.verified_at
        ? new Date(row.verified_at).toISOString()
        : null,
      source: row.source,
      source_kind: row.source_kind,
      completeness: row.completeness,
      relevance: -row.rank,
      match_type: relaxed ? ("relaxed" as const) : ("exact" as const),
    });
  }
  // Round one gives every source a chance. Round two adds one more useful
  // passage per source; URL-restricted requests can return more from that page.
  const results: typeof candidates = [],
    sourceCounts = new Map<string, number>();
  for (
    let round = 0;
    round < (url ? limit : 2) && results.length < limit;
    round++
  ) {
    for (const result of candidates) {
      if (
        results.includes(result) ||
        (sourceCounts.get(result.url) ?? 0) !== round
      )
        continue;
      results.push(result);
      sourceCounts.set(result.url, round + 1);
      if (results.length >= limit) break;
    }
  }
  await Promise.all(
    [...new Set(results.map((r) => r.url))].map((source) =>
      touchDocument(env, source),
    ),
  );
  return results;
}

export async function remove(
  env: Env,
  key: string,
  reason: string,
): Promise<void> {
  const domain = key.startsWith("domain:");
  const where = domain ? "(host=? OR host LIKE ?)" : "url=?";
  const args = domain
    ? [key.slice(7), `%.${key.slice(7)}`]
    : [normalizeUrl(key)];
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO removals(key,reason,created_at) VALUES(?,?,?)",
    ).bind(key, reason, Date.now()),
    env.DB.prepare(
      `DELETE FROM chunks WHERE url IN (SELECT url FROM documents WHERE ${where})`,
    ).bind(...args),
    env.DB.prepare(
      `DELETE FROM versions WHERE url IN (SELECT url FROM documents WHERE ${where})`,
    ).bind(...args),
    env.DB.prepare(`DELETE FROM documents WHERE ${where}`).bind(...args),
  ]);
}

export function evidence(doc: Document) {
  return {
    url: doc.url,
    title: doc.title,
    source: doc.source,
    source_kind: doc.source_kind,
    completeness: doc.completeness,
    ...(doc.content_type ? { content_type: doc.content_type } : {}),
    ...(doc.final_url ? { final_url: doc.final_url } : {}),
    ...(doc.extraction_note ? { extraction_note: doc.extraction_note } : {}),
    content_hash: doc.content_hash,
    retrieved_at: new Date(doc.retrieved_at).toISOString(),
    verified_at: doc.verified_at
      ? new Date(doc.verified_at).toISOString()
      : null,
    checked_at: new Date(doc.checked_at ?? doc.retrieved_at).toISOString(),
    validation: doc.validated_not_modified ? "not_modified" : "retrieved",
    age_seconds: Math.max(
      0,
      Math.floor((Date.now() - (doc.checked_at ?? doc.retrieved_at)) / 1000),
    ),
    body_age_seconds: Math.max(
      0,
      Math.floor((Date.now() - doc.retrieved_at) / 1000),
    ),
    trust_level: doc.verified_at ? 2 : 1,
    ...(doc.archived_at ? { archived_at: doc.archived_at } : {}),
  };
}

export async function refreshCadence(env: Env, url: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT (EXISTS(SELECT 1 FROM collection_sources WHERE url=?) OR EXISTS(SELECT 1 FROM research_snapshots s JOIN research_projects p ON p.id=s.project_id WHERE s.url=? AND p.watch_enabled=1 AND p.watch_paused=0)) AS watched,
    (SELECT last_accessed_at FROM documents WHERE url=?) AS accessed`,
  )
    .bind(url, url, url)
    .first<{ watched: number; accessed: number | null }>();
  return row?.watched ||
    (row?.accessed && row.accessed > Date.now() - 86400_000)
    ? 3600_000
    : 86400_000;
}

export async function touchDocument(env: Env, raw: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE documents SET last_accessed_at=?,access_count=access_count+1,
    next_refresh_at=MIN(COALESCE(next_refresh_at,?),COALESCE(checked_at,retrieved_at)+3600000)
    WHERE url=? AND COALESCE(last_accessed_at,0)<?`,
  )
    .bind(now, now, normalizeUrl(raw), now - 60_000)
    .run();
}

export async function revalidateDocument(
  env: Env,
  cached: Document,
  checkedAt: number,
  validators: { etag?: string | null; lastModified?: string | null },
): Promise<Document | null> {
  if (await removal(env, cached.url)) return null;
  let bodyKey = cached.body_key || `body:${cached.content_hash}`;
  let bodyStored = cached.body_stored_at ?? cached.retrieved_at;
  if (Date.now() - bodyStored > 7 * 86400_000) {
    bodyKey = `body:${cached.content_hash}:${crypto.randomUUID()}`;
    await env.CACHE.put(bodyKey, cached.markdown, {
      expirationTtl: 30 * 86400,
    });
    bodyStored = Date.now();
  }
  const next = checkedAt + (await refreshCadence(env, cached.url));
  // A 304 can arrive after expiry, partway through bounded chunk removal.
  // Require a full retrieval to restore any expired search index.
  const now = Date.now();
  const result = await env.DB.prepare(
    `UPDATE documents SET checked_at=?,validated_not_modified=1,origin_etag=?,origin_last_modified=?,expires_at=?,next_refresh_at=?,refresh_failures=0,body_key=?,body_stored_at=?
    WHERE url=? AND content_hash=? AND COALESCE(checked_at,retrieved_at)<=? AND expires_at>? RETURNING url`,
  )
    .bind(
      checkedAt,
      validators.etag ?? cached.origin_etag ?? null,
      validators.lastModified ?? cached.origin_last_modified ?? null,
      now + 7 * 86400_000,
      next,
      bodyKey,
      bodyStored,
      cached.url,
      cached.content_hash,
      checkedAt,
      now,
    )
    .first();
  if (!result) return readDocument(env, cached.url);
  await env.DB.prepare(
    "UPDATE versions SET body_key=? WHERE url=? AND content_hash=?",
  )
    .bind(bodyKey, cached.url, cached.content_hash)
    .run();
  const doc = {
    ...cached,
    checked_at: checkedAt,
    validated_not_modified: 1,
    next_refresh_at: next,
    body_key: bodyKey,
    body_stored_at: bodyStored,
  };
  await observeDocument(env, doc, bodyKey);
  await count(env, "origin_not_modified");
  return doc;
}

export async function refreshFailed(
  env: Env,
  url: string,
  terminal: boolean,
  attemptedAt = Date.now(),
  queuedAt?: number,
): Promise<void> {
  const now = Date.now();
  const key = normalizeUrl(url);
  // Commit failure bookkeeping together. A failed statement must leave the
  // lease recoverable, including on the last delivery. Older messages had no ID.
  const active = "url=? AND queued_at=? AND status IN ('pending','retrying')";
  const guard =
    queuedAt === undefined
      ? ""
      : ` AND EXISTS(SELECT 1 FROM jobs WHERE ${active})`;
  const lease = queuedAt === undefined ? [] : [key, queuedAt];
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE documents SET refresh_failures=refresh_failures+1,next_refresh_at=?+MIN(86400000,3600000*(refresh_failures+1))
       WHERE url=? AND COALESCE(checked_at,retrieved_at)<=?${guard}`,
    ).bind(now, key, attemptedAt, ...lease),
    watchFailureStatement(env, key, undefined, attemptedAt, queuedAt),
    env.DB.prepare(
      `INSERT INTO counters(name,value) SELECT 'revalidation_failures',1 WHERE 1${guard}
       ON CONFLICT(name) DO UPDATE SET value=value+1`,
    ).bind(...lease),
    env.DB.prepare(
      `UPDATE jobs SET status=?,attempts=attempts+1,updated_at=?,last_error='No readable public content was retrieved'
       WHERE ${queuedAt === undefined ? "url=?" : active}`,
    ).bind(
      terminal ? "failed" : "retrying",
      now,
      ...(queuedAt === undefined ? [key] : lease),
    ),
  ]);
}

export async function scheduleRefresh(env: Env): Promise<number> {
  const now = Date.now();
  // Also catches legacy leases which were still recent when migration ran.
  // Never reclassify new pending jobs: they have an updated_at timestamp.
  await env.DB.prepare(
    `UPDATE jobs SET status='recovery_required',last_error='Legacy verification lease expired; delivery outcome unknown',
    recovery_reason='Legacy verification lease expired; delivery outcome unknown',legacy_queued_at=queued_at,first_queued_at=NULL
    WHERE status='pending' AND updated_at IS NULL AND queued_at<?`,
  )
    .bind(now - 15 * 60_000)
    .run();
  const [docs, missing, leases] = await Promise.all([
    env.DB.prepare(
      `SELECT url,due FROM (SELECT url,COALESCE(next_refresh_at,checked_at+86400000,retrieved_at+86400000) AS due,
      ROW_NUMBER() OVER(PARTITION BY host ORDER BY COALESCE(next_refresh_at,checked_at+86400000,retrieved_at+86400000)) AS host_rank
      FROM documents WHERE COALESCE(next_refresh_at,checked_at+86400000,retrieved_at+86400000)<? AND expires_at>?)
      WHERE host_rank<=4 ORDER BY due LIMIT 160`,
    )
      .bind(now, now)
      .all<{ url: string; due: number }>(),
    env.DB.prepare(
      `SELECT s.url,MIN(COALESCE(s.last_checked_at+3600000,s.added_at)) AS due FROM collection_sources s
      WHERE NOT EXISTS(SELECT 1 FROM documents d WHERE d.url=s.url AND d.expires_at>?) GROUP BY s.url HAVING due<? ORDER BY due LIMIT 80`,
    )
      .bind(now, now)
      .all<{ url: string; due: number }>(),
    env.DB.prepare(
      `SELECT url,due FROM (SELECT url,COALESCE(legacy_queued_at,first_queued_at,queued_at) AS due,
        ROW_NUMBER() OVER(PARTITION BY COALESCE(host,substr(url,instr(url,'://')+3,instr(substr(url,instr(url,'://')+3),'/')-1)) ORDER BY COALESCE(legacy_queued_at,first_queued_at,queued_at)) AS host_rank
        FROM jobs WHERE status='recovery_required' OR (status IN ('pending','retrying') AND queued_at<?))
        WHERE host_rank<=4 ORDER BY due LIMIT 160`,
    )
      .bind(now - 15 * 60_000)
      .all<{ url: string; due: number }>(),
  ]);
  // An overdue message can have disappeared from the live queue. Reserve
  // up to half a run for those leases, then share the rest by due time.
  const candidates = [
    ...leases.results.slice(0, 20),
    ...[...docs.results, ...missing.results, ...leases.results.slice(20)].sort(
      (a, b) => a.due - b.due,
    ),
  ];
  const seen = new Set<string>(),
    hosts = new Map<string, number>();
  let queued = 0;
  for (const candidate of candidates) {
    if (queued >= 40) break;
    const host = new URL(candidate.url).hostname;
    if (seen.has(candidate.url) || (hosts.get(host) ?? 0) >= 4) continue;
    seen.add(candidate.url);
    // Spread scheduled deliveries over 78s. Interactive sends stay immediate.
    if (await queueRefresh(env, candidate.url, queued * 2)) {
      queued++;
      hosts.set(host, (hosts.get(host) ?? 0) + 1);
    }
  }
  return queued;
}
