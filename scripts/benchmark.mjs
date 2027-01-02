import { readRepository } from './repository-probe.mjs';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const base = new URL(process.env.AGENTSWEB_BASE_URL || 'https://agentsweb.org');
if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Use a plain HTTP(S) benchmark base URL');
const output = resolve(process.argv[2] || 'benchmark-results.json');
const checks = [];
const quotaWaits = [];
let repositoryAttempts = 0;
const fixtures = [
  { name: 'React state reference', url: 'https://react.dev/reference/react/useState', query: 'What does React useState do?', term: 'useState' },
  { name: 'Python control flow', url: 'https://docs.python.org/3/tutorial/controlflow.html', query: 'How do Python for loops work?', term: 'for' },
  { name: 'MDN Array.map', url: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map', query: 'How does Array map work?', term: 'map' },
];
async function request(path, params = {}, { inspectStatus = false, includeHeaders = false } = {}) {
  const url = new URL(path, base);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
  const response = await fetch(url, { signal: AbortSignal.timeout(40000), headers: { Accept: 'application/json' } });
  if (!response.ok && !inspectStatus) {
    // Keep the structured reason in CI without logging response bodies or URLs.
    const failure = (await response.json().catch(() => null))?.failure;
    const details = [`HTTP ${response.status}`];
    if (/^[a-z_]{1,40}$/.test(failure?.code || '') && /^(policy|origin|conversion|provider)$/.test(failure?.stage || '')) {
      details.push(`${failure.stage}/${failure.code}`);
      if (Number.isInteger(failure.http_status)) details.push(`upstream HTTP ${failure.http_status}`);
      if (Number.isInteger(failure.retry_after_seconds)) details.push(`retry after ${failure.retry_after_seconds}s`);
    }
    throw Object.assign(new Error(details.join(', ')), {
      http_status: response.status, code: failure?.code, retry_after_seconds: failure?.retry_after_seconds,
    });
  }
  const data = await response.json();
  if (includeHeaders) return { data, headers: response.headers };
  return inspectStatus ? { http_status: response.status, data } : data;
}
async function check(name, run) {
  const start = Date.now();
  try {
    const assertions = await run();
    checks.push({ name, status: Object.values(assertions).every(Boolean) ? 'pass' : 'fail', latency_ms: Date.now() - start, assertions });
  } catch (error) { checks.push({ name, status: 'unavailable', latency_ms: Date.now() - start, ...(error.http_status ? { http_status: error.http_status } : {}), reason: error.http_status ? error.message : 'Public API request failed or exceeded its deadline' }); }
}
await check('Real dependency health', async () => {
  const { http_status, data } = await request('/health', {}, { inspectStatus: true });
  return { httpOk: http_status === 200, healthy: data.status === 'ok', d1: data.dependencies?.d1?.ok === true, kv: data.dependencies?.kv?.ok === true, queue: data.dependencies?.queue?.ok === true };
});
await check('Fresh retrieval of this deployment’s public docs', async () => {
  const url = new URL('/docs', base).href;
  const phrase = 'Read cached content';
  const data = await request('/fetch', { url, refresh: 'true', expected_text: phrase });
  return {
    currentPage: data.url === url && data.final_url === url,
    freshOrigin: data.source === 'origin' && data.source_kind === 'live' && data.cached === false,
    readable: data.completeness === 'complete' && data.markdown?.includes(phrase) === true,
    evidence: !!data.content_hash && !!data.verified_at && !!data.checked_at,
  };
});
for (const fixture of fixtures) {
  await check(`${fixture.name}: retrieval`, async () => {
    const data = await request('/fetch', { url: fixture.url });
    return { readable: data.markdown?.length > 1000, expectedContent: data.markdown?.toLowerCase().includes(fixture.term.toLowerCase()) === true, evidence: !!data.content_hash && !!data.retrieved_at && !!data.checked_at, live: data.source_kind === 'live' };
  });
  await check(`${fixture.name}: natural question and citations`, async () => {
    const data = await request('/ask', { q: fixture.query, count: 5 });
    const results = data.results || [];
    const source = results.find(r => r.url === fixture.url && r.text?.toLowerCase().includes(fixture.term.toLowerCase()));
    let exact = false;
    if (source) {
      const doc = await request('/', { url: source.url });
      exact = doc.markdown?.slice(source.start, source.end) === source.text;
    }
    return { nonempty: results.length > 0, relevantSource: !!source, exactCitation: exact, compact: results.every(r => r.text?.length <= 1600), diversePassages: new Set(results.map(r => `${r.url}:${r.start}:${r.end}`)).size === results.length };
  });
}
await check('Public repository JSON preserves its fields', async () => {
  const { data, headers } = await readRepository(
    () => {
      repositoryAttempts++;
      return request('/fetch', { url: 'https://api.github.com/repos/bighippoman/agentsweb', refresh: 'true', expected_text: 'bighippoman/agentsweb' }, { includeHeaders: true });
    },
    {
      waitForReset: process.env.GITHUB_ACTIONS !== 'true' && process.env.AGENTSWEB_WAIT_FOR_GITHUB === 'true',
      onWait(seconds) {
        quotaWaits.push({ first_status: 502, code: 'rate_limited', retry_after_seconds: seconds });
        console.log(`GitHub rate limited the first repository read. Waiting ${seconds + 1}s before one fresh attempt.`);
      },
    },
  );
  let repository;
  try { repository = JSON.parse(data.markdown); } catch { return { parseable: false }; }
  const requireApp = process.env.AGENTSWEB_REQUIRE_GITHUB_APP === 'true';
  return {
    correctRepository: repository.full_name === 'bighippoman/agentsweb',
    publicRepository: repository.private === false && repository.visibility === 'public',
    complete: data.completeness === 'complete',
    live: data.source_kind === 'live',
    freshOrigin: data.source === 'origin' && data.cached === false,
    verified: !!data.content_hash && !!data.verified_at && !!data.checked_at,
    ...(requireApp ? { dedicatedApp: headers.get('x-agentsweb-github-auth') === 'oauth-app' } : {}),
    ...(process.env.GITHUB_ACTIONS === 'true' ? { singleAttempt: repositoryAttempts === 1 && quotaWaits.length === 0 } : {}),
  };
});
await check('Operational metrics', async () => {
  const data = await request('/status-data');
  return { timestamp: !!data.checked_at, requests: Number.isFinite(data.metrics?.requests), errors: Number.isFinite(data.metrics?.errors), latency: Number.isFinite(data.metrics?.avg_latency_ms), queue: Number.isFinite(data.metrics?.pending_jobs) };
});
const passed = checks.filter(c => c.status === 'pass').length;
const report = { checked_at: new Date().toISOString(), base_url: base.origin, sample: 'Public documentation, repository JSON and operational probes; small sample, not a universal quality claim', passed, total: checks.length, repository_attempts: repositoryAttempts, quota_waits: quotaWaits, checks };
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
const quotaNote = quotaWaits.length
  ? `\n\nThe first repository request returned HTTP 502 (rate limited). One fresh attempt followed the ${quotaWaits[0].retry_after_seconds}s cooldown. The reported time includes the wait.`
  : `\n\nThe GitHub repository check made ${repositoryAttempts} request${repositoryAttempts === 1 ? '' : 's'} without waiting for a quota reset.`;
const summary = `## Public API benchmark\n\n${passed}/${checks.length} checks passed against ${base.origin}. This dated sample measures expected content, natural questions, exact citations and dependency health.${quotaNote}\n\n| Check | Result | Latency |\n|---|---|---|\n${checks.map(c => `| ${c.name} | ${c.reason ? `${c.status} (${c.reason})` : c.status} | ${c.latency_ms} ms |`).join('\n')}\n`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
process.exitCode = passed === checks.length ? 0 : 1;
