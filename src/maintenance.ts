import type { Env } from "./types.js";

const DAY = 86_400_000;

// Bound candidates *before* checking for a live document or a matching version.
// A LIMIT after NOT EXISTS can still visit every row when nothing has expired.
function nextPage(table: "versions" | "chunks", size: number) {
  const name = table === "versions" ? "versions" : "legacy_chunks";
  return `UPDATE maintenance_scans SET page_end=COALESCE((
      SELECT MAX(id) FROM (
        SELECT rowid AS id FROM ${table}
        WHERE rowid>maintenance_scans.after_id AND rowid<=maintenance_scans.ceiling
        ORDER BY rowid LIMIT ${size}
      )
    ),ceiling)
    WHERE name='${name}' AND after_id<ceiling`;
}

const expiredDocs = `SELECT rowid FROM documents
  WHERE expires_at<? ORDER BY expires_at LIMIT 64`;

const obsolete = `v.rowid>(SELECT after_id FROM maintenance_scans WHERE name='versions')
  AND v.rowid<=(SELECT page_end FROM maintenance_scans WHERE name='versions')
  AND v.retrieved_at<? AND NOT EXISTS (
    SELECT 1 FROM documents d
    WHERE d.url=v.url AND d.content_hash=v.content_hash AND d.expires_at>?
  )`;

export async function runMaintenance(env: Env): Promise<void> {
  const now = Date.now();
  const cutoff = now - 30 * DAY;
  const db = env.DB;
  // Keep page selection, content checks, FTS-triggered deletes and cursor
  // advancement atomic with respect to concurrent ingest and revalidation.
  await db.batch([
    db
      .prepare(
        `DELETE FROM limits WHERE rowid IN (
      SELECT rowid FROM limits WHERE expires_at<? ORDER BY expires_at LIMIT 1024
    )`,
      )
      .bind(now),
    db
      .prepare(
        `DELETE FROM jobs WHERE rowid IN (
      SELECT rowid FROM jobs INDEXED BY jobs_finished_expiry
      WHERE status IN ('complete','failed') AND COALESCE(updated_at,queued_at)<?
      ORDER BY COALESCE(updated_at,queued_at) LIMIT 256
    )`,
      )
      .bind(now - 7 * DAY),
    db
      .prepare(
        `DELETE FROM route_metrics WHERE rowid IN (
      SELECT rowid FROM route_metrics WHERE hour<? ORDER BY hour LIMIT 256
    )`,
      )
      .bind(Math.floor(cutoff / 3_600_000)),
    db
      .prepare(
        `DELETE FROM collection_changes WHERE id IN (
      SELECT id FROM collection_changes WHERE changed_at<? ORDER BY changed_at LIMIT 256
    )`,
      )
      .bind(cutoff),

    // Drive both deletes from bounded parent sets, never from the full text
    // table. A very large document can take several runs to finish expiring.
    db
      .prepare(
        `DELETE FROM chunks WHERE id IN (
      SELECT c.id FROM documents d CROSS JOIN chunks c ON c.url=d.url
      WHERE d.rowid IN (${expiredDocs}) LIMIT 128
    )`,
      )
      .bind(now),
    db
      .prepare(
        `DELETE FROM documents WHERE rowid IN (${expiredDocs})
      AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.url=documents.url)`,
      )
      .bind(now),

    // Snapshot the end of each pass. New arrivals cannot prevent a wrap.
    // A current version may be older than 30 days after repeated HTTP 304s.
    db.prepare(`UPDATE maintenance_scans SET after_id=0, page_end=0,
      ceiling=COALESCE((SELECT MAX(rowid) FROM versions),0)
      WHERE name='versions' AND after_id>=ceiling`),
    db.prepare(nextPage("versions", 512)),
    db
      .prepare(
        `DELETE FROM chunks WHERE id IN (
      SELECT c.id FROM versions v CROSS JOIN chunks c
      ON c.url=v.url AND c.content_hash=v.content_hash
      WHERE ${obsolete} LIMIT 256
    )`,
      )
      .bind(cutoff, now),
    db
      .prepare(
        `DELETE FROM versions AS v WHERE ${obsolete}
      AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.url=v.url AND c.content_hash=v.content_hash)`,
      )
      .bind(cutoff, now),
    db
      .prepare(
        `UPDATE maintenance_scans SET after_id=page_end
      WHERE name='versions' AND NOT EXISTS (SELECT 1 FROM versions v WHERE ${obsolete})`,
      )
      .bind(cutoff, now),

    // One bounded pass over pre-existing chunks. Subsequent version expiry
    // already removes its own chunks via the (url, content_hash) index above.
    db.prepare(`UPDATE maintenance_scans SET ceiling=COALESCE((SELECT MAX(id) FROM chunks),0)
      WHERE name='legacy_chunks' AND ceiling<0`),
    db.prepare(nextPage("chunks", 128)),
    db.prepare(`DELETE FROM chunks
      WHERE id>(SELECT after_id FROM maintenance_scans WHERE name='legacy_chunks')
      AND id<=(SELECT page_end FROM maintenance_scans WHERE name='legacy_chunks')
      AND NOT EXISTS (SELECT 1 FROM versions v WHERE v.url=chunks.url AND v.content_hash=chunks.content_hash)
      AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.url=chunks.url AND d.content_hash=chunks.content_hash)`),
    db.prepare(`UPDATE maintenance_scans SET after_id=page_end
      WHERE name='legacy_chunks' AND after_id<page_end`),
  ]);
}
