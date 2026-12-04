export interface Env {
  CACHE: KVNamespace;
  DB: D1Database;
  REVALIDATE: Queue<import("./project-types.js").ResearchQueueMessage>;
  ADMIN_SECRET: string;
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  BRAVE_API_KEY?: string;
  SEARXNG_URL?: string;
  AI?: {
    run(
      model: string,
      input: any,
      options?: { signal?: AbortSignal },
    ): Promise<any>;
  };
  PROJECT_DAILY_AI_TOKENS?: string;
  PROJECT_MAX_RUN_AI_TOKENS?: string;
  PROJECT_MAX_RUN_SOURCES?: string;
  PROJECT_MAX_RUN_SECONDS?: string;
  PROJECT_DAILY_SOURCES?: string;
  PROJECT_DAILY_RUNS?: string;
}

export interface Document {
  url: string;
  markdown: string;
  source: string;
  source_kind: "live" | "archive" | "metadata";
  completeness: "complete" | "partial";
  retrieved_at: number;
  verified_at: number | null;
  content_hash: string;
  title: string;
  expires_at: number;
  archived_at?: string;
  checked_at?: number;
  origin_etag?: string | null;
  origin_last_modified?: string | null;
  validated_not_modified?: number;
  last_accessed_at?: number | null;
  access_count?: number;
  next_refresh_at?: number;
  last_changed_at?: number;
  refresh_failures?: number;
  body_key?: string;
  body_stored_at?: number;
}

export interface Passage {
  url: string;
  heading: string;
  text: string;
  start: number;
  end: number;
  citation_url: string;
}
