import type { Env, Document } from "./types.js";
import type {
  SnapshotRow,
  EvidenceRow,
  Evidence,
  ProjectRow,
  CellRow,
  Criterion,
} from "./project-types.js";
import { hash, queryTerms } from "./content.js";
import { removal } from "./store.js";
import { ProjectError } from "./project-budget.js";

export const normalizeQuote = (value: string) =>
  value.trim().replace(/\s+/g, " ");
export async function stableId(value: string): Promise<string> {
  const h = await hash(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export async function saveSnapshot(
  env: Env,
  projectId: string,
  doc: Document,
): Promise<SnapshotRow> {
  if (await removal(env, doc.url))
    throw new ProjectError("Source is unavailable", 451);
  if ((await hash(doc.markdown)) !== doc.content_hash)
    throw new ProjectError("Source integrity check failed", 502);
  const existing = await env.DB.prepare(
    "SELECT * FROM research_snapshots WHERE project_id=? AND url=? AND content_hash=?",
  )
    .bind(projectId, doc.url, doc.content_hash)
    .first<SnapshotRow>();
  if (existing) return existing;
  const id = crypto.randomUUID(),
    key = `research:${projectId}:${id}`;
  // Private evidence copies have no TTL; project deletion removes them. A hard
  // per-project snapshot cap keeps repeated runs from growing storage forever.
  await env.CACHE.put(key, doc.markdown);
  const inserted = await env.DB.prepare(
    `INSERT INTO research_snapshots(id,project_id,url,title,content_hash,body_key,retrieved_at,checked_at,source,source_kind,completeness,created_at)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM research_snapshots WHERE project_id=?)<96
    ON CONFLICT(project_id,url,content_hash) DO NOTHING RETURNING id`,
  )
    .bind(
      id,
      projectId,
      doc.url,
      doc.title,
      doc.content_hash,
      key,
      doc.retrieved_at,
      doc.checked_at ?? doc.retrieved_at,
      doc.source,
      doc.source_kind,
      doc.completeness,
      Date.now(),
      projectId,
    )
    .first();
  if (!inserted) {
    await env.CACHE.delete(key);
    const winner = await env.DB.prepare(
      "SELECT * FROM research_snapshots WHERE project_id=? AND url=? AND content_hash=?",
    )
      .bind(projectId, doc.url, doc.content_hash)
      .first<SnapshotRow>();
    if (winner) return winner;
    throw new ProjectError("Project evidence storage limit reached", 409);
  }
  return (await env.DB.prepare("SELECT * FROM research_snapshots WHERE id=?")
    .bind(id)
    .first<SnapshotRow>())!;
}
export async function saveEvidence(
  env: Env,
  snapshot: SnapshotRow,
  markdown: string,
  start: number,
  end: number,
  section = "",
): Promise<EvidenceRow> {
  const quote = markdown.slice(start, end);
  if (
    start < 0 ||
    end <= start ||
    end > markdown.length ||
    quote.length > 1600 ||
    (await hash(markdown)) !== snapshot.content_hash
  )
    throw new ProjectError("Evidence did not match the immutable source", 422);
  const id = await stableId(
    `${snapshot.project_id}:${snapshot.id}:${start}:${end}`,
  );
  const citation = `${snapshot.url.split("#")[0]}#:~:text=${encodeURIComponent(quote.replace(/\s+/g, " ").slice(0, 100))}`;
  await env.DB.prepare(
    "INSERT INTO research_evidence(id,project_id,snapshot_id,quote,start,end,citation_url,section,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
  )
    .bind(
      id,
      snapshot.project_id,
      snapshot.id,
      quote,
      start,
      end,
      citation,
      section.slice(0, 200),
      Date.now(),
    )
    .run();
  return {
    id,
    project_id: snapshot.project_id,
    snapshot_id: snapshot.id,
    quote,
    start,
    end,
    citation_url: citation,
    section,
    created_at: Date.now(),
  };
}
export async function readEvidence(
  env: Env,
  projectId: string,
  id: string,
  withContext = true,
): Promise<Evidence | null> {
  const row = await env.DB.prepare(
    `SELECT e.*,s.url,s.title,s.content_hash,s.body_key,s.retrieved_at,s.checked_at,s.source,s.source_kind,s.completeness
    FROM research_evidence e JOIN research_snapshots s ON s.id=e.snapshot_id WHERE e.id=? AND e.project_id=? AND s.project_id=?`,
  )
    .bind(id, projectId, projectId)
    .first<EvidenceRow & SnapshotRow>();
  if (!row) return null;
  const removed = await removal(env, row.url);
  const markdown = removed ? null : await env.CACHE.get(row.body_key);
  const available =
    !!markdown &&
    markdown.slice(row.start, row.end) === row.quote &&
    (await hash(markdown)) === row.content_hash;
  const start = Math.max(0, row.start - 600),
    end = Math.min(markdown?.length ?? 0, row.end + 600);
  return {
    id: row.id,
    url: row.url,
    title: available ? row.title : new URL(row.url).hostname,
    quote: available ? row.quote : "",
    start: row.start,
    end: row.end,
    content_hash: row.content_hash,
    snapshot_id: row.snapshot_id,
    retrieved_at: new Date(row.retrieved_at).toISOString(),
    checked_at: new Date(row.checked_at).toISOString(),
    source: row.source,
    source_kind: row.source_kind,
    completeness: row.completeness,
    citation_url: available ? row.citation_url : row.url,
    available,
    ...(available && withContext
      ? {
          context: markdown!.slice(start, end),
          context_start: start,
          context_end: end,
          section: row.section,
        }
      : {}),
  };
}
export async function evidenceIsAvailable(
  env: Env,
  projectId: string,
  ids: string[],
): Promise<boolean> {
  if (!ids.length) return true;
  const values = await Promise.all(
    ids.slice(0, 6).map((id) => readEvidence(env, projectId, id, false)),
  );
  return (
    values.length === ids.length && values.every((value) => value?.available)
  );
}
export function criterionTerms(criterion: Criterion): string[] {
  const terms = queryTerms(`${criterion.name} ${criterion.description}`);
  if (/pric|cost|budget/i.test(criterion.name))
    terms.push(
      "price",
      "cost",
      "monthly",
      "month",
      "annual",
      "year",
      "free",
      "usd",
      "$",
      "€",
      "£",
    );
  if (/feature|capabilit/i.test(criterion.name))
    terms.push("supports", "includes", "features");
  if (/secur|privacy/i.test(criterion.name))
    terms.push(
      "encrypt",
      "encrypted",
      "encryption",
      "security",
      "privacy",
      "soc",
      "gdpr",
    );
  return [...new Set(terms)];
}

export interface EvidenceContext {
  entityName?: string;
  sourceUrl?: string;
  sourceTitle?: string;
  entityUrl?: string;
  section?: string;
  researchQuestion?: string;
  requirements?: string;
}

const words = (text: string) =>
  text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
const stem = (word: string) =>
  word.length > 4 && word.endsWith("s") && !word.endsWith("ss")
    ? word.slice(0, -1)
    : word;
function containsTerm(text: string, term: string): boolean {
  if (/^[$€£]$/.test(term)) return text.includes(term);
  const haystack = new Set(words(text).map(stem));
  return words(term).every((word) => haystack.has(stem(word)));
}

function sourceTopic(context?: EvidenceContext): string {
  let path = "";
  try {
    path = decodeURIComponent(
      new URL(context?.sourceUrl ?? "").pathname,
    ).replace(/[-_/]+/g, " ");
  } catch {}
  return `${context?.sourceTitle ?? ""} ${context?.section ?? ""} ${path}`;
}

const withoutGenericWorkflow = (value: string) =>
  value.replace(
    /\b(?:deployment|development|git|ci\/cd|build|release)\s+workflows?\b/gi,
    "",
  );
const requestedProducts = (context?: EvidenceContext) =>
  withoutGenericWorkflow(
    `${context?.researchQuestion ?? ""} ${context?.entityName ?? ""} ${context?.entityUrl ?? ""}`,
  );

/** A shared vendor does not make every product answer the user's application task. */
function taskScope(context?: EvidenceContext): boolean {
  if (!context) return true;
  const intent = `${context.researchQuestion ?? ""} ${context.requirements ?? ""}`;
  if (
    !/\b(?:web\s*apps?|web\s*applications?|websites?|hosting)\b|\bdeploy\w*\b.{0,60}\b(?:apps?|applications?|sites?)\b/i.test(
      intent,
    )
  )
    return true;
  const topic = withoutGenericWorkflow(sourceTopic(context));
  // Requirements often say "keep separate workflow products distinct". Their
  // mere mention is a constraint, never permission to broaden product scope.
  const requested = requestedProducts(context);
  // Product families, not provider names. An explicitly requested family stays
  // eligible; otherwise a workflow/database service is not a web-hosting answer.
  for (const family of [
    /\b(?:workflows?|task orchestration|durable execution)\b/i,
    /\b(?:databases?|postgres(?:ql)?|mysql|redis)\b/i,
    /\b(?:object storage|blob storage|message queues?|email delivery)\b/i,
  ])
    if (family.test(topic) && !family.test(requested)) return false;
  return true;
}

function nestedModuleScope(
  context: EvidenceContext | undefined,
  criterion: Criterion,
): boolean {
  const entity = context?.entityName ?? "";
  if (
    words(entity).length < 2 ||
    !/\b(?:workers?|functions?|serverless\s+runtime)\b/i.test(entity)
  )
    return true;
  const requested = requestedProducts(context);
  const modules = [
    /\bcontainers?\b/i,
    /\b(?:workflows?|task orchestration|durable execution)\b/i,
    /\bmessage queues?\b/i,
    /\b(?:object storage|blob storage)\b/i,
    /\bdatabases?\b/i,
  ];
  // A parent page may cover several billable modules. The closest explicitly
  // named module outweighs the shared Workers/Functions page title and URL.
  for (const heading of (context?.section?.split(" > ") ?? []).reverse()) {
    const label = heading.replace(
      /\b(?:deployment|development|git|ci\/cd|build|release)\s+workflows?\b/gi,
      "",
    );
    for (const module of modules)
      if (module.test(label)) return module.test(requested);
  }
  return true;
}

/** A vendor's hostname alone cannot establish which of its products a price describes. */
function productScope(text: string, context?: EvidenceContext): boolean {
  if (!taskScope(context)) return false;
  if (!context?.entityName) return true;
  const names = words(context.entityName).filter(
    (word) => !["com", "io", "org", "net", "co"].includes(word),
  );
  if (!names.length) return false;
  let path = "",
    vendor = "";
  try {
    const url = new URL(context.sourceUrl ?? ""),
      host = url.hostname.split(".");
    vendor = host.at(-2) ?? "";
    if (
      ["co", "com", "org", "net"].includes(vendor) &&
      host.at(-1)?.length === 2
    )
      vendor = host.at(-3) ?? vendor;
    path = decodeURIComponent(url.pathname).replace(/[-_/]+/g, " ");
  } catch {
    return false;
  }
  // Do not scan the rest of the document: global navigation often names every
  // product. In particular, a product subdomain may redirect to vendor pricing.
  const primary = `${context.sourceTitle ?? ""} ${context.section ?? ""} ${path}`;
  const product = names.filter((name) => !containsTerm(vendor, name));
  if (!product.length) return true;
  // On the vendor's own site, the product must be the page/section's subject.
  // "Containers require a paid Functions plan" does not price Functions itself.
  const vendorNamed = names.some((name) => containsTerm(vendor, name));
  if (
    vendorNamed &&
    !product.some((name) =>
      containsTerm(
        `${context.sourceTitle ?? ""} ${context.section ?? ""}`,
        name,
      ),
    )
  ) {
    // A URL such as /functions/pricing may contain many unrelated modules.
    // Only a generic page/section can inherit product identity from the URL;
    // a named subsection must establish its own product subject.
    const generic = new Set([
      "pricing",
      "price",
      "prices",
      "overview",
      "introduction",
      "documentation",
      "docs",
      "limits",
      "limit",
      "quotas",
      "quota",
      "plans",
      "plan",
      "rates",
      "rate",
      "billing",
      "usage",
      "costs",
      "cost",
      "reference",
      "platform",
      "guide",
    ]);
    const sections = words(context.section || context.sourceTitle || "").filter(
      (word) => !containsTerm(vendor, word),
    );
    if (sections.some((word) => !generic.has(word))) return false;
  }
  const local = vendorNamed ? primary : `${primary} ${text}`;
  return product.every((name) => containsTerm(local, name));
}

function pricingTopicScope(
  criterion: Criterion,
  context?: EvidenceContext,
): boolean {
  if (!context) return true;
  const generic = new Set(
    words(
      "pricing price cost budget billing rate plan monthly annual yearly hourly daily subscription usage free paid standard starter pro premium enterprise business tier basic platform service web application app hosting compute runtime function worker container virtual machine vps instance serverless request cpu time duration memory allocation overview introduction documentation docs guide reference api comparison account project quota limit customer technical custom additional extra how it works the a an of for and per on",
    ).map(stem),
  );
  const entity = new Set(words(context.entityName ?? "").map(stem));
  const explicit = new Set(
    words(`${criterion.name} ${requestedProducts(context)}`).map(stem),
  );
  // A named feature's billing is not the base platform price. Generic service
  // references remain eligible; an explicitly feature-specific criterion can
  // authorize its topic without depending on a provider-name exception list.
  return [
    context.sourceTitle ?? "",
    context.section?.split(" > ").at(-1) ?? "",
  ].every((topic) =>
    words(topic)
      .map(stem)
      .filter(
        (word) =>
          !entity.has(word) && !generic.has(word) && !/^\d+$/.test(word),
      )
      .every((word) => explicit.has(word)),
  );
}

/** Conservative relevance check, separate from exact quotation and numeric validation. */
export function evidenceRelevant(
  text: string,
  criterion: Criterion,
  context?: EvidenceContext,
): boolean {
  if (
    !text.trim() ||
    !productScope(text, context) ||
    !nestedModuleScope(context, criterion)
  )
    return false;
  if (/^(?:\s*[-*•]?\s*!?\[[^\]]*\]\([^)]*\)\s*[|,]?\s*)+$/.test(text))
    return false;
  const name = criterion.name.toLowerCase();
  if (/pric|cost|budget|billing/.test(name)) {
    if (!pricingTopicScope(criterion, context)) return false;
    const requested = `${name} ${criterion.description}`;
    if (
      !/\bsupport\b/i.test(requested) &&
      (/\bsupport\b/i.test(sourceTopic(context)) ||
        /\bsupport\s+(?:plans?|tiers?|subscriptions?|packages?|fees?)\b|^(?:our\s+)?(?:(?:customer|technical|premium)\s+)?support\b/i.test(
          text,
        ))
    )
      return false;
    if (
      !/\badd[ -]?ons?\b/i.test(requested) &&
      /\b(?:add[ -]?ons?|optional services?)\b/i.test(sourceTopic(context))
    )
      return false;
    const money =
      /(?:[$€£]\s*\d|\b\d+(?:[.,]\d+)*\s*(?:usd|eur|gbp|dollars?|euros?|pounds?|cents?|pence)\b)/i.test(
        text,
      );
    const billing =
      /\b(?:pric\w*|cost\w*|billed|billing|monthly|annually|yearly|subscription|plans?|tiers?|paid|pay|fees?)\b|\bper\s+(?:month|year|hour|day|user|seat|request|million|thousand|gb|cpu)\b|\/(?:mo|month|yr|year|hour|user)\b/i;
    const unrelatedMoney =
      /\b(?:fundrais\w*|raised|funding|valuation|revenue|investment)\b/i.test(
        text,
      );
    if (
      money &&
      !unrelatedMoney &&
      (billing.test(text) || billing.test(context?.section ?? ""))
    )
      return true;
    return /\bfree\s+(?:plan|tier)\b|\b(?:plan|tier)\s+(?:is\s+)?free\b|\bfree of charge\b|\b(?:enterprise|custom)\s+pric\w*\b.{0,70}\b(?:contact|sales|quote)\b|\b(?:contact|ask)\s+(?:our\s+)?sales\b.{0,70}\b(?:pricing|quote|enterprise|plan)\b/i.test(
      text,
    );
  }
  const runtime =
    /\b(?:runtime|execution|function|resource|usage)\w*\b.{0,45}\b(?:limit|cap|quota)\w*\b|\b(?:limit|cap|quota)\w*\b.{0,45}\b(?:runtime|execution|function|resource)\w*\b|\b(?:timeout|concurrency|execution duration|cpu limit|memory limit)/i.test(
      `${name} ${criterion.description}`,
    );
  if (runtime) {
    if (
      /\b(?:changelog|release notes?|benchmarks?|case studies|example pricing|example use case)\b/i.test(
        sourceTopic(context),
      ) &&
      !/\b(?:histor|change|improvement)\w*\b/i.test(
        `${name} ${criterion.description}`,
      )
    )
      return false;
    const resource =
      /\b(?:cpu|duration|execution|runtime|timeout|wall[ -]?clock|memory|ram|concurren\w*|invocations?|requests?|payload|response|body|bundle|script|process|functions?|size|connections?)\b/i;
    const quantity =
      /\b\d+(?:[.,]\d+)*\s*(?:ms|milliseconds?|s|secs?|seconds?|mins?|minutes?|hours?|kib|mib|gib|kb|mb|gb|tb|bytes?|vcpus?)\b|\b\d+(?:[.,]\d+)*\s+(?:concurrent\s+)?(?:invocations?|requests?|connections?|processes|functions?)\b|\b(?:concurrency|concurrent\s+(?:invocations?|requests?|connections?)|(?:invocation|request)\s+limit)\b[^\n.]{0,40}\b\d+/i;
    const limit =
      /\b(?:max(?:imum)?|limit\w*|cap\w*|quota|timeout|up to|no more than|not exceed|allocated?|receives?|allows?|includes?|default|concurrency)\b/i;
    // Test the relationship in the same sentence/row. A duration in an unrelated
    // changelog or billing increment is not a resource allocation or upper bound.
    return text.split(/\n|(?<=[.!?])\s+(?=[A-Z])/).some((claim) => {
      if (
        /\b(?:faster|slower|speedup|speed up|benchmark|average|median|latency|billed|billing|increments?|charged)\b/i.test(
          claim,
        )
      )
        return false;
      if (
        /\bbuild(?:s|ing)?\b/i.test(claim) &&
        !/\bbuild(?:s|ing)?\b/i.test(`${name} ${criterion.description}`)
      )
        return false;
      return (
        resource.test(claim) &&
        quantity.test(claim) &&
        (limit.test(claim) ||
          /\|[^|]+\|/.test(claim) ||
          /\b(?:limits?|quotas?|maximum)\b/i.test(context?.section ?? ""))
      );
    });
  }
  if (/deploy|workflow|ci\s*\/\s*cd|release process/.test(name)) {
    const action =
      "(?:deploy(?:ing)?|build(?:ing)?|publish(?:ing)?|launch|connect|import|push|commit|run|install|configure|integrat(?:e|es|ion)|supports?)";
    const mechanism =
      "(?:git(?:hub|lab)?|bitbucket|repositories|repository|repo|cli|command|terminal|docker|containers?|pipeline|ci/cd|branch|dashboard|console|configuration)";
    const publishing =
      /\b(?:deploy(?:s|ing|ment|ments)?|publish(?:es|ing)?|release|build(?:s|ing)?)\b/i.test(
        text,
      );
    const sourceIntegration =
      /\b(?:git(?:hub|lab)?|bitbucket|repositories|repository|repo)\b/i.test(
        text,
      ) &&
      /\b(?:connect|import|push|commit|integrat(?:e|es|ion))\b/i.test(text);
    return (
      (publishing || sourceIntegration) &&
      (new RegExp(
        `\\b${action}\\b[^\\n.!?]{0,100}\\b${mechanism}\\b|\\b${mechanism}\\b[^\\n.!?]{0,100}\\b${action}\\b`,
        "i",
      ).test(text) ||
        /`[^`\n]*\b(?:deploy|publish|push)\b[^`\n]*`/i.test(text))
    );
  }
  if (/^(overview|description|summary)$/.test(name)) return true;
  const primary = criterionTerms({ ...criterion, description: "" }).filter(
    (term) =>
      !["limit", "limits", "number", "maximum", "minimum"].includes(term),
  );
  const heading = context?.section?.split(" > ").at(-1) ?? "";
  const meaningfulBody =
    words(text).length >= 4 ||
    /`[^`]+`/.test(text) ||
    /^(?:null|undefined|true|false|NaN)$/i.test(text.trim());
  return (
    primary.some((term) => containsTerm(text, term)) ||
    (meaningfulBody &&
      primary.length > 0 &&
      primary.every((term) => containsTerm(heading, term)))
  );
}

export function excerptCandidates(
  markdown: string,
  criterion: Criterion,
  context?: EvidenceContext,
): Array<{
  text: string;
  start: number;
  end: number;
  section: string;
  score: number;
}> {
  const result: Array<{
    text: string;
    start: number;
    end: number;
    section: string;
    score: number;
  }> = [];
  const headings: string[] = [];
  const terms = criterionTerms(criterion);
  let blockStart = -1,
    blockEnd = 0;
  const flush = () => {
    if (blockStart < 0) return;
    const section = headings.filter(Boolean).join(" > ");
    while (blockStart < blockEnd) {
      while (blockStart < blockEnd && /\s/.test(markdown[blockStart]))
        blockStart++;
      let end = Math.min(blockStart + 800, blockEnd);
      if (end < blockEnd) {
        const prefix = markdown.slice(blockStart, end),
          boundary = Math.max(
            prefix.lastIndexOf("\n"),
            prefix.lastIndexOf(". "),
          );
        if (boundary > 200) end = blockStart + boundary + 1;
      }
      while (end > blockStart && /\s/.test(markdown[end - 1])) end--;
      const text = markdown.slice(blockStart, end);
      const scoped = { ...context, section };
      if (evidenceRelevant(text, criterion, scoped)) {
        const score = terms.reduce(
          (sum, term) =>
            sum +
            (containsTerm(text, term)
              ? 2
              : containsTerm(section, term)
                ? 1
                : 0),
          0,
        );
        const headingTerms = queryTerms(criterion.name),
          nearestHeading = headings.filter(Boolean).at(-1) ?? "";
        const visibleHeading = nearestHeading.replace(
          /\[([^\]]+)\]\([^)]+\)/g,
          "$1",
        );
        const descriptionHeadingTerms = queryTerms(visibleHeading).filter(
          (term) =>
            !/^(?:overview|description|examples?|notes?|details?|introduction|reference)$/.test(
              term,
            ),
        );
        const directDescriptionHeading =
          descriptionHeadingTerms.length >= 2 &&
          descriptionHeadingTerms.every((term) =>
            containsTerm(criterion.description, term),
          );
        const directGenericHeading =
          !/pric|cost|budget|billing|runtime|execution|cpu|memory|concurrency|timeout|deploy|workflow/i.test(
            criterion.name,
          ) &&
          headingTerms.length > 0 &&
          headingTerms.every((term) => containsTerm(nearestHeading, term));
        result.push({
          text,
          start: blockStart,
          end,
          section,
          score:
            score + (directGenericHeading || directDescriptionHeading ? 8 : 0),
        });
      }
      blockStart = Math.max(end, blockStart + 1);
    }
    blockStart = -1;
  };
  for (const line of markdown.matchAll(/[^\n]+(?:\n|$)|\n/g)) {
    const heading = line[0].match(/^\s{0,3}(#{1,6})\s+(.+?)\s*\n?$/);
    if (heading) {
      flush();
      headings.length = heading[1].length;
      headings[heading[1].length - 1] = heading[2];
    } else if (!line[0].trim()) flush();
    else {
      if (blockStart < 0) blockStart = line.index!;
      blockEnd = line.index! + line[0].length;
    }
  }
  flush();
  return result
    .sort((a, b) => b.score - a.score || a.start - b.start)
    .slice(0, 4);
}
export function numericClaimsSupported(
  value: string,
  quotes: string[],
): boolean {
  // Numeric, currency, percentage and date assertions must occur in the cited
  // excerpts. Exact quotations alone do not establish general entailment.
  const source = quotes.join(" ").toLowerCase().replace(/\s+/g, " ");
  const claims =
    value.match(
      /(?<![\p{L}\p{N}.,+-])(?:[$€£]\s*)?[+-]?\d+(?:[.,]\d+)*(?:\s*(?:%|[\p{L}]+))?/giu,
    ) ?? [];
  if (
    !claims.every((claim) =>
      new RegExp(
        `(?<![\\p{L}\\p{N}.,+\\-])${claim
          .toLowerCase()
          .replace(/\s+/g, " ")
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}]|[.,]\\d)`,
        "u",
      ).test(source),
    )
  )
    return false;
  for (const date of value.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [])
    if (!source.includes(date)) return false;
  for (const [pattern, aliases] of [
    [
      /\b(?:yearly|annually)|\/year|per year/i,
      /\b(?:yearly|annually)|\/year|per year/i,
    ],
    [/\bmonthly|\/month|per month/i, /\bmonthly|\/month|per month/i],
  ] as const)
    if (pattern.test(value) && !aliases.test(source)) return false;
  return true;
}
export async function observeResearchDocument(
  env: Env,
  doc: Document,
): Promise<void> {
  const refs = await env.DB.prepare(
    `SELECT DISTINCT p.id,e.quote FROM research_projects p JOIN research_cells c ON c.project_id=p.id
    JOIN json_each(c.evidence_ids) j JOIN research_evidence e ON e.id=j.value JOIN research_snapshots s ON s.id=e.snapshot_id
    WHERE p.watch_enabled=1 AND p.watch_paused=0 AND s.url=? AND s.content_hash<>? LIMIT 120`,
  )
    .bind(doc.url, doc.content_hash)
    .all<{ id: string; quote: string }>();
  const changed = new Set(
    refs.results
      .filter((row) => !doc.markdown.includes(row.quote))
      .map((row) => row.id),
  );
  for (const projectId of changed)
    await env.DB.prepare(
      "INSERT INTO research_source_events(project_id,url,content_hash,observed_at) VALUES(?,?,?,?) ON CONFLICT(project_id,url,content_hash) DO NOTHING",
    )
      .bind(projectId, doc.url, doc.content_hash, Date.now())
      .run();
}
