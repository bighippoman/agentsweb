export interface Env {
  CACHE: KVNamespace;
  GITHUB_REPOSITORIES?: DurableObjectNamespace;
  GITHUB_PUBLIC_CLIENT?: string;
  PUBLIC_SITE_ORIGINS?: string;
  DB: D1Database;
  REVALIDATE: Queue<import("./project-types.js").ResearchQueueMessage>;
  REVALIDATE_DLQ?: Pick<Queue, "metrics">;
  ADMIN_SECRET: string;
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  BRAVE_API_KEY?: string;
  SEARXNG_URL?: string;
  BROWSER?: Pick<BrowserRun, "quickAction">;
  BROWSER_DAILY_RENDERS?: string;
  AI?: {
    toMarkdown?(
      file: { name: string; blob: Blob },
      options?: {
        conversionOptions?: {
          pdf?: {
            metadata?: boolean;
            images?: { convert: false; maxConvertedImages: 0 };
          };
          output?: { format: "text" };
        };
      },
    ): Promise<
      | { format: string; data?: string; error?: string }
      | { format: string; data?: string; error?: string }[]
    >;
    run(
      model: string,
      input: any,
      options?: { signal?: AbortSignal },
    ): Promise<any>;
  };
  PROJECT_GRANT_ISSUANCE?: string;
  PROJECT_DAILY_AI_TOKENS?: string;
  PROJECT_MAX_RUN_AI_TOKENS?: string;
  PROJECT_MAX_RUN_SOURCES?: string;
  PROJECT_MAX_RUN_SECONDS?: string;
  PROJECT_DAILY_SOURCES?: string;
  PROJECT_DAILY_RUNS?: string;
  PDF_DAILY_CONVERSIONS?: string;
}

export interface RetrievalFailure {
  code:
    | "blocked_url"
    | "removed"
    | "robots_denied"
    | "access_denied"
    | "rate_limited"
    | "http_error"
    | "partial_response"
    | "unsupported_type"
    | "invalid_text"
    | "invalid_json"
    | "pdf_unavailable"
    | "conversion_budget"
    | "conversion_failed"
    | "content_not_ready"
    | "renderer_budget"
    | "unavailable";
  stage: "policy" | "origin" | "conversion" | "provider";
  message: string;
  retryable: boolean;
  http_status?: number;
  retry_after_seconds?: number;
  content_type?: string;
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
  /** Validators identify this final, policy-checked URL, never the redirect alias. */
  final_url?: string | null;
  content_type?: string | null;
  extraction_note?: string;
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
