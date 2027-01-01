import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { runMaintenance } from "../src/maintenance";
import type { Env } from "../src/types";

const db = env.DB;
const live = Date.now() + 86_400_000;
const bindings = env as Env;

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM chunks"),
    db.prepare("DELETE FROM versions"),
    db.prepare("DELETE FROM documents"),
    db.prepare("UPDATE maintenance_scans SET after_id=0,page_end=0,ceiling=-1"),
  ]);
});

async function count(table: string, condition = "1") {
  return db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${condition}`)
    .first<number>("n");
}

function document(url: string, hash: string, expires: number) {
  return db
    .prepare(
      `INSERT INTO documents
    (url,host,title,content_hash,source,source_kind,completeness,retrieved_at,expires_at)
    VALUES(?,'example.org','test',?,'origin','live','complete',1,?)`,
    )
    .bind(url, hash, expires);
}

function version(url: string, hash: string, retrieved = 1) {
  return db
    .prepare(
      "INSERT INTO versions(url,content_hash,retrieved_at) VALUES(?,?,?)",
    )
    .bind(url, hash, retrieved);
}

function chunks(url: string, hash: string, n: number) {
  return db
    .prepare(
      `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
    INSERT INTO chunks(url,content_hash,ordinal,title,heading,text,start,end,citation_url)
    SELECT ?,?,i,'title','heading',?,0,10,'citation' FROM ids`,
    )
    .bind(n, url, hash, hash);
}

it("bounds work even when many old versions are current and advances past them", async () => {
  await db.batch([
    db
      .prepare(
        `WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<600)
      INSERT INTO documents(url,host,title,content_hash,source,source_kind,completeness,retrieved_at,expires_at)
      SELECT 'live-'||i,'example.org','title','same','origin','live','complete',1,? FROM ids`,
      )
      .bind(live),
    db.prepare(
      "INSERT INTO versions(url,content_hash,retrieved_at) SELECT url,content_hash,retrieved_at FROM documents",
    ),
    version("live-1", "superseded"),
    chunks("live-1", "superseded", 305),
    chunks("live-1", "same", 3),
    version("live-1", "recent", Date.now()),
    chunks("live-1", "recent", 1),
  ]);
  await runMaintenance(bindings);
  expect(await count("versions")).toBe(602);
  expect(await count("chunks")).toBe(309);
  await runMaintenance(bindings);
  expect(await count("versions")).toBe(602);
  expect(await count("chunks", "content_hash='superseded'")).toBe(49);
  await runMaintenance(bindings);
  expect(await count("versions")).toBe(601);
  expect(await count("chunks")).toBe(4);
  expect(await count("chunks_fts", "chunks_fts MATCH 'superseded'")).toBe(0);
  expect(await count("chunks_fts", "chunks_fts MATCH 'same'")).toBe(3);
  expect(await count("chunks_fts", "chunks_fts MATCH 'recent'")).toBe(1);

  // Make a previously live version obsolete after its page has been checked.
  await db
    .prepare("UPDATE documents SET content_hash='recent' WHERE url='live-1'")
    .run();
  await runMaintenance(bindings);
  expect(await count("versions")).toBe(600);
  expect(await count("chunks_fts", "chunks_fts MATCH 'same'")).toBe(0);
});

it("deletes expired document chunks in bounded groups while preserving recent history", async () => {
  await db.batch([
    document("expired", "current", 1),
    version("expired", "current", Date.now()),
    chunks("expired", "current", 130),
    version("expired", "history", Date.now()),
    chunks("expired", "history", 1),
    document("live", "current", live),
    version("live", "current"),
    chunks("live", "current", 2),
  ]);
  await runMaintenance(bindings);
  expect(await count("chunks", "url='expired'")).toBe(3);
  await runMaintenance(bindings);
  expect(await count("chunks", "url='expired'")).toBe(0);
  expect(await count("documents", "url='expired'")).toBe(0);
  expect(await count("versions")).toBe(3);
  expect(await count("chunks_fts", "chunks_fts MATCH 'current'")).toBe(2);
  expect(await count("chunks_fts", "chunks_fts MATCH 'history'")).toBe(0);
});

it("repairs legacy orphans gradually, including gaps in chunk IDs", async () => {
  await db.batch([
    version("kept", "valid", Date.now()),
    chunks("kept", "valid", 1),
    chunks("missing", "orphan", 200),
    document("live", "protected", live),
    chunks("live", "protected", 1),
    db.prepare("DELETE FROM chunks WHERE id BETWEEN 10 AND 20"),
  ]);
  await runMaintenance(bindings);
  expect(await count("chunks")).toBe(64);
  await runMaintenance(bindings);
  expect(await count("chunks")).toBe(2);
  expect(await count("chunks_fts", "chunks_fts MATCH 'protected'")).toBe(1);
  expect(await count("chunks_fts", "chunks_fts MATCH 'orphan'")).toBe(0);
  expect(await count("chunks_fts", "chunks_fts MATCH 'valid'")).toBe(1);
});

it("keeps active jobs and fresh telemetry while expiring old rows in batches", async () => {
  const now = Date.now();
  await db.batch([
    db.prepare(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<265)
      INSERT INTO jobs(url,status,queued_at) SELECT 'done-'||i,'complete',1 FROM ids`),
    db
      .prepare(
        `INSERT INTO jobs(url,status,queued_at,updated_at) VALUES
      ('old','failed',1,2), ('new','failed',1,?), ('pending','pending',1,1),
      ('retry','retrying',1,1), ('recover','recovery_required',1,1)`,
      )
      .bind(now),
    db
      .prepare(
        "INSERT INTO limits(key,count,expires_at) VALUES ('old',1,1), ('fresh',1,?)",
      )
      .bind(live),
    db
      .prepare(
        `INSERT INTO route_metrics(hour,route,method,status_class) VALUES
      (1,'/old','GET',2),(?,'/fresh','GET',2)`,
      )
      .bind(Math.floor(now / 3_600_000)),
    db.prepare("INSERT INTO collections VALUES ('test','test','hash',1,1)"),
    db
      .prepare(
        `INSERT INTO collection_changes(collection_id,url,title,changed_at,added,removed,to_hash,citation_url)
      VALUES ('test','old','t',1,'[]','[]','h','c'), ('test','fresh','t',?,'[]','[]','h','c')`,
      )
      .bind(now),
  ]);
  await runMaintenance(bindings);
  expect(await count("jobs")).toBe(14);
  await runMaintenance(bindings);
  expect(await count("jobs")).toBe(4);
  expect(
    await count("jobs", "url IN ('new','pending','retry','recover')"),
  ).toBe(4);
  expect(await count("limits")).toBe(1);
  expect(await count("route_metrics")).toBe(1);
  expect(await count("collection_changes")).toBe(1);
});

it("uses indexed ranges for every cleanup statement", async () => {
  const sql: string[] = [];
  const tracked = {
    prepare(statement: string) {
      sql.push(statement);
      return db.prepare(statement);
    },
    batch: db.batch.bind(db),
  };
  await runMaintenance({ DB: tracked } as unknown as Env);
  const plans = await db.batch<{ detail: string }>(
    sql.map((statement) => {
      const explain = db.prepare("EXPLAIN QUERY PLAN " + statement);
      const params = Array.from(statement.matchAll(/\?/g), () => Date.now());
      return params.length ? explain.bind(...params) : explain;
    }),
  );
  const details = plans
    .flatMap((plan) => plan.results.map((row) => row.detail))
    .join("\n");
  expect(details).toMatch(
    /SEARCH versions USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/,
  );
  expect(details).toMatch(
    /SEARCH chunks USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/,
  );
  expect(details).toMatch(
    /SEARCH c USING COVERING INDEX chunks_document \(url=\? AND content_hash=\?\)/,
  );
  expect(details).toContain("jobs_finished_expiry");
  expect(details).toContain("collection_changes_expiry");
  expect(details).not.toContain("USE TEMP B-TREE");
  expect(details).not.toMatch(
    /SCAN (?:versions|chunks|documents|jobs|limits|route_metrics|collection_changes|[cdv])\b/i,
  );
});
