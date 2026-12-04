import type { Passage } from "./types.js";

export async function hash(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** Quality heuristics are not a prompt-injection security boundary. */
export function contentProblem(markdown: string, mediaType?: string | null): string | null {
  const nativeText = !!mediaType && /^(?:text\/(?:plain|csv|tab-separated-values|markdown)|application\/(?:[\w.+-]*\+)?json|application\/pdf)(?:;|$)/i.test(mediaType);
  if (markdown.length > 1_000_000) return "document exceeds 1 MB text limit";
  const head = markdown.slice(0, 1800);
  if (
    /(?:complete|solve|enter|verify).{0,30}captcha|checking your browser|please verify you are human|enable javascript and cookies|^\s*(?:#{1,6}\s*)?access denied\s*$/im.test(
      head,
    )
  )
    return "challenge page";
  if (
    /sign in to continue|log in to continue|subscribe to (read|continue)/i.test(
      head,
    )
  )
    return "access wall";
  const nativeJson = !!mediaType && /^application\/(?:[\w.+-]*\+)?json(?:;|$)/i.test(mediaType);
  if (nativeJson ? !markdown.trim() : nativeText ? !/[\p{L}\p{N}]/u.test(markdown) : markdown.length < 200)
    return "insufficient readable content";
  const words = markdown.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  if (words.length > 200 && new Set(words).size / words.length < 0.03)
    return "repetitive content";
  return null;
}

export function passages(markdown: string, url: string): Passage[] {
  const result: Passage[] = [];
  let start = 0;
  let heading = markdown.match(/^#\s+(.+)/m)?.[1] ?? new URL(url).hostname;
  while (start < markdown.length) {
    let end = Math.min(start + 6000, markdown.length);
    if (end < markdown.length) {
      const boundary = markdown.lastIndexOf("\n\n", end);
      if (boundary > start + 2000) end = boundary;
    }
    const window = markdown.slice(start, end);
    const text = window.trim();
    const textStart = start + window.length - window.trimStart().length;
    const headings = [...text.matchAll(/^#{1,6}\s+(.+)/gm)];
    if (headings.length) heading = headings[0][1];
    const quote = text
      .replace(/^#+\s+/gm, "")
      .replace(/[*`_\[\]]/g, "")
      .replace(/\s+/g, " ")
      .slice(0, 100);
    if (text.length > 40)
      result.push({
        url,
        heading,
        text,
        start: textStart,
        end: textStart + text.length,
        citation_url: `${url.split("#")[0]}#:~:text=${encodeURIComponent(quote)}`,
      });
    start = end === markdown.length ? end : end - 180;
  }
  return result;
}

const QUERY_STOPWORDS = new Set(
  "a an and are as at be been by can could did do does for from had has have how i in into is it its me my of on or our should so than that the their them then there these they this those to use using was we were what when where which who why will with would you your please explain tell about".split(
    " ",
  ),
);

export function queryTerms(query: string): string[] {
  // Question wording is not necessarily source wording. Keep meaningful work
  // queries ("the future of work"), but discard the final verb in "How ... work?".
  const asksHowItWorks = /^\s*how\b[\s\S]*\bworks?(?:\s+(?:in|with|on)\s+[\p{L}\p{N}_.+#-]+(?:\s+[\p{L}\p{N}_.+#-]+){0,2})?\s*[?!.]*\s*$/iu.test(query);
  const technical = new Set<string>();
  for (const match of query.toLowerCase().matchAll(/\b(for)\s+(?:loops?|statements?|each|comprehensions?)\b|\b(in|is|and|or|not)\s+operators?\b|\b(with|from|return|import)\s+(?:statements?|clauses?|keywords?)\b/g)) {
    technical.add(match[1] ?? match[2] ?? match[3]);
  }
  for (const match of query.matchAll(/`([^`]+)`/g)) {
    for (const word of match[1].toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []) technical.add(word);
  }
  const words = [
    ...new Set(
      (query.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? []).slice(0, 32),
    ),
  ];
  return words.filter((word) =>
    (technical.has(word) || !QUERY_STOPWORDS.has(word)) &&
    !(asksHowItWorks && /^(work|works)$/.test(word))
  ).slice(0, 12);
}

// The existing unicode61 index does not stem plurals. Expand query-side only,
// keeping exact token matching ("loop" must not match "loopback").
function termVariants(term: string): string[] {
  let singular = term;
  if (term.length > 4 && term.endsWith('ies')) singular = term.slice(0, -3) + 'y';
  else if (term.length > 4 && /(?:ches|shes|xes|zes|sses)$/.test(term)) singular = term.slice(0, -2);
  else if (term.length > 4 && term.endsWith('s') && !/(?:ss|us|is)$/.test(term)) singular = term.slice(0, -1);
  return singular === term ? [term] : [term, singular];
}

export function ftsQuery(query: string, relaxed = false): string {
  return queryTerms(query)
    .map((word) => {
      const variants = termVariants(word).map((value) => `"${value}"`);
      return variants.length === 1 ? variants[0] : `(${variants.join(' OR ')})`;
    })
    .join(relaxed ? " OR " : " AND ");
}

/** Select one compact exact substring around the densest query evidence. */
export function compactPassage(
  passage: Passage,
  query: string,
  budget = 900,
): Passage {
  const text = passage.text;
  if (text.length <= budget) return passage;
  const terms = queryTerms(query).map(termVariants);
  const lower = text.toLowerCase();
  const candidates = new Set<number>([0]);
  for (const term of terms.flat()) {
    let at = lower.indexOf(term),
      count = 0;
    while (at >= 0 && count++ < 32) {
      candidates.add(Math.max(0, at - 160));
      at = lower.indexOf(term, at + term.length);
    }
  }
  let best = 0,
    score = -1;
  for (const start of candidates) {
    const window = lower.slice(start, start + budget);
    const covered = terms.filter((variants) => variants.some(term => window.includes(term))).length;
    const hits = terms.reduce(
      (sum, variants) => sum + Math.min(5, Math.max(...variants.map(term => window.split(term).length - 1))),
      0,
    );
    const value = covered * 20 + hits;
    if (value > score) {
      best = start;
      score = value;
    }
  }
  let start = best,
    end = Math.min(text.length, best + budget);
  if (start > 0) {
    const boundary = text.indexOf(" ", start);
    if (boundary >= start && boundary < start + 60) start = boundary + 1;
  }
  if (end < text.length) {
    const boundary = text.lastIndexOf(" ", end);
    if (boundary > end - 80) end = boundary;
  }
  const window = text.slice(start, end);
  const excerpt = window.trim();
  start += window.length - window.trimStart().length;
  const exactStart = passage.start + start;
  const quote = excerpt
    .replace(/^#+\s+/gm, "")
    .replace(/[*`_\[\]]/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 100);
  return {
    ...passage,
    text: excerpt,
    start: exactStart,
    end: exactStart + excerpt.length,
    citation_url: `${passage.url.split("#")[0]}#:~:text=${encodeURIComponent(quote)}`,
  };
}

export function selectSection(markdown: string, query: string): string | null {
  const headings = [...markdown.matchAll(/^(#{1,6})\s+(.+)$/gm)];
  const index = headings.findIndex((h) =>
    h[2].toLowerCase().includes(query.toLowerCase()),
  );
  if (index < 0) return null;
  const next = headings
    .slice(index + 1)
    .find((h) => h[1].length <= headings[index][1].length);
  return markdown
    .slice(headings[index].index, next?.index ?? markdown.length)
    .trim();
}

/** Readable MDX/native Markdown; preserve code and resolve relative source links. */
export function cleanMarkdown(text: string, url: string): string {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const title = frontmatter?.[1].match(/^title:\s*["']?(.+?)["']?$/m)?.[1];
  if (frontmatter) text = text.slice(frontmatter[0].length);
  let fenced = false;
  text = text
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      if (/^\s*<\/?[A-Z][A-Za-z]*(?:\s[^>]*)?\s*\/?>\s*$/.test(line)) return "";
      return line
        .replace(
          /<\/?(?:Intro|CodeStep|DeepDive|YouWillLearn|Recap|InlineToc|Sandpack|Recipes|Solution|Pitfall)\b[^>]*>/g,
          "",
        )
        .replace(/\s*\{\/\*.*?\*\/\}/g, "")
        .replace(/\]\(([^)\s]+)\)/g, (all, href) => {
          try {
            return "](" + new URL(href, url).href + ")";
          } catch {
            return all;
          }
        });
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (title && !/^# /m.test(text)) text = `# ${title}\n\n${text}`;
  return text;
}
