// Explicit live integration check. Credentials stay in memory and never enter reports.
// Synthetic source mutation is allowed only against an isolated preview deployment.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
const base = new URL(process.env.AGENTSWEB_BASE_URL || 'https://agentsweb.org');
const fixture = process.env.FIXTURE_BASE_URL ? new URL(process.env.FIXTURE_BASE_URL) : null;
const fixtureConfig = process.env.WORKSPACE_FIXTURE_CONFIG;
if (fixture && !base.hostname.endsWith('.workers.dev')) throw new Error('Synthetic fixture checks require an isolated workers.dev preview');
if (![base, ...(fixture ? [fixture] : [])].every(u => u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash)) throw new Error('Use plain HTTPS base URLs');
const output = resolve(process.argv[2] || 'workspace-live-results.json');
const checks = [];
const rateLimitWaits = [];
let key, projectId, shareId, viewerKey;
const prefix = () => `/projects/${projectId}`;
async function request(path, options = {}) {
  for (let attempt = 0; ; attempt++) {
  const response = await fetch(new URL(path, base), {
    method: options.method || 'GET',
    headers: { Accept: 'application/json', ...(options.auth === null ? {} : { Authorization: `Bearer ${options.auth || key}` }), ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(45000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  const retryAfter = Number(response.headers.get('Retry-After'));
  // A complete access/review test deliberately performs more than ten writes.
  // Honor the live minute gate without bypassing it or retrying daily/hourly caps.
  if (response.status === 429 && data?.error === 'rate limited; retry after the current minute'
    && retryAfter > 0 && retryAfter <= 60 && attempt < 2 && !options.expect?.includes(429)) {
    const delay = retryAfter * 1000 + 250;
    rateLimitWaits.push({ method: options.method || 'GET', wait_ms: delay });
    await new Promise(resolve => setTimeout(resolve, delay));
    continue;
  }
  if (!(options.expect || [200]).includes(response.status)) throw new Error(`${options.method || 'GET'} ${path.split('?')[0]} returned HTTP ${response.status}${response.status === 429 && typeof data?.error === 'string' ? ': ' + data.error : ''}`);
  return { data, text, status: response.status };
  }
}
function assert(condition, message) { if (!condition) throw new Error(message); }
async function check(name, run) {
  const start = Date.now();
  try { const details = await run(); checks.push({ name, status: 'pass', duration_ms: Date.now() - start, ...(details ? { details } : {}) }); }
  catch (error) { checks.push({ name, status: 'fail', duration_ms: Date.now() - start, reason: error.message }); throw error; }
}
async function completedRun() {
  const deadline = Date.now() + 300000;
  let snapshot;
  while (Date.now() < deadline) {
    snapshot = (await request(prefix())).data;
    if (snapshot.run && ['completed', 'failed', 'cancelled', 'budget_exhausted'].includes(snapshot.run.status)) {
      assert(snapshot.run.status === 'completed', `Run ended as ${snapshot.run.status}`);
      return snapshot;
    }
    await new Promise(resolve => setTimeout(resolve, 2500));
  }
  throw new Error('Run did not complete within the integration deadline');
}
const sources = fixture ? [new URL('/cedar', fixture).href, new URL('/harbor', fixture).href] : [
  'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/map',
  'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/filter',
];
const names = fixture ? ['Cedar', 'Harbor'] : ['Array.map', 'Array.filter'];
const criteria = fixture ? [
  { id: crypto.randomUUID(), name: 'Monthly price', description: 'The Standard plan monthly price in USD and billing interval.' },
  { id: crypto.randomUUID(), name: 'Project limit', description: 'Number of projects included in the Standard plan.' },
] : [
  { id: crypto.randomUUID(), name: 'Return value', description: 'What array the method returns.' },
  { id: crypto.randomUUID(), name: 'Callback meaning', description: 'How the callback return value affects the resulting array.' },
];
let initial, oldEvidence;
let researchDiagnostics;
try {
  if (fixture && fixtureConfig) {
    await check('Reset the controlled origin to its declared baseline', async () => {
      await execFileAsync('npx', ['wrangler', 'deploy', '--config', resolve(fixtureConfig), '--var', 'FIXTURE_VERSION:1'], { maxBuffer: 2_000_000 });
      const response = await fetch(sources[0], { signal: AbortSignal.timeout(15000) });
      assert(response.ok && (await response.text()).includes('$10 per month'), 'Controlled origin did not return the baseline price');
    });
  }
  await check('Create a private draft and reject unauthenticated access', async () => {
    const created = (await request('/projects', { method: 'POST', auth: null, expect: [201], body: { name: 'Release verification', question: `Compare ${names.join(' and ')} for ${criteria.map(c => c.name).join(' and ')} using the supplied sources.`, requirements: 'Use exact source evidence and show gaps.', notes: 'Private integration check note: do not include in shared views.', preferred_sources: sources, budget: { max_sources: 6, max_seconds: 180, max_ai_tokens: 16000 } } })).data;
    projectId = created.project?.id; key = created.token;
    assert(typeof projectId === 'string' && typeof key === 'string' && key.length >= 32, 'Missing project identity or private capability');
    await request(prefix(), { auth: null, expect: [401] });
    await request(prefix(), { auth: crypto.randomUUID(), expect: [401] });
    return { project_id: projectId };
  });
  await check('Generate and accept an editable research plan', async () => {
    const generated = (await request(`${prefix()}/plan`, { method: 'POST', body: {} })).data.plan;
    assert(generated && Array.isArray(generated.entities) && Array.isArray(generated.criteria), 'Missing editable plan');
    const entities = names.map((name, i) => ({ id: crypto.randomUUID(), name, url: sources[i] }));
    const accepted = (await request(`${prefix()}/plan`, { method: 'PUT', body: { entities, criteria } })).data;
    assert(accepted.entities?.length === 2 && accepted.criteria?.length === 2, 'Accepted plan shape differs');
    return { planning_method: generated.method, entities: 2, criteria: 2 };
  });
  await check('Pause and resume a bounded research run', async () => {
    // Resetting the fixture origin does not invalidate a prior shared snapshot.
    // Validate the baseline against the origin before testing a later change.
    const started = (await request(`${prefix()}/run`, { method: 'POST', expect: [202], body: { force_refresh: true } })).data.run;
    const paused = (await request(`${prefix()}/pause`, { method: 'POST', body: {} })).data.run;
    assert(paused?.status === 'paused', 'Run did not pause');
    const resumed = (await request(`${prefix()}/run`, { method: 'POST', expect: [202], body: { resume: true } })).data.run;
    assert(started.id === resumed.id, 'Resume replaced the original run and its budget');
    initial = await completedRun();
    researchDiagnostics = {
      run_status: initial.run.status,
      model_tokens_used: initial.run.model_tokens_used,
      cells: (initial.cells || []).map(cell => ({
        entity: initial.entities.find(entity => entity.id === cell.entity_id)?.name,
        criterion: initial.criteria.find(criterion => criterion.id === cell.criterion_id)?.name,
        status: cell.status,
        method: cell.method,
        evidence_count: cell.evidence_ids?.length || 0,
      })),
    };
    assert(initial.cells?.length === 4, 'Comparison must contain all four cells');
    assert(initial.cells.every(c => c.evidence_ids?.length > 0 && c.value && !['empty', 'unavailable'].includes(c.status)), 'A controlled comparison cell lacks evidence: ' + researchDiagnostics.cells.filter(cell => !cell.evidence_count).map(cell => `${cell.entity}/${cell.criterion} (${cell.status}, ${cell.method})`).join('; '));
    if (fixture) {
      const cedar = initial.entities.find(entity => entity.name === 'Cedar');
      const price = initial.criteria.find(criterion => criterion.name === 'Monthly price');
      const cell = initial.cells.find(cell => cell.entity_id === cedar?.id && cell.criterion_id === price?.id);
      assert(cell && /\b10\b/.test(cell.value) && !/\b12\b/.test(cell.value), 'Initial Cedar price does not match the freshly retrieved $10 baseline');
    }
    return { completed_cells: initial.run.completed_cells, total_cells: initial.run.total_cells, model_tokens_used: initial.run.model_tokens_used };
  });
  await check('Inspect exact evidence and reject cross-project evidence access', async () => {
    const evidenceId = initial.cells[0].evidence_ids[0];
    oldEvidence = (await request(`${prefix()}/evidence/${evidenceId}`)).data;
    assert(oldEvidence.quote && oldEvidence.start >= 0 && oldEvidence.end > oldEvidence.start && oldEvidence.content_hash, 'Incomplete evidence');
    const doc = (await request('/?url=' + encodeURIComponent(oldEvidence.url), { auth: null })).data;
    assert(doc.content_hash === oldEvidence.content_hash && doc.markdown.slice(oldEvidence.start, oldEvidence.end) === oldEvidence.quote, 'Quote offsets do not match the source snapshot');
    await request(`/projects/${crypto.randomUUID()}/evidence/${evidenceId}`, { expect: [401, 404] });
    return { source_kind: oldEvidence.source_kind, exact_quote: true };
  });
  await check('Readonly sharing excludes notes and rejects writes', async () => {
    const share = (await request(`${prefix()}/share`, { method: 'POST', body: {}, expect: [200, 201] })).data;
    shareId = share.share_id; viewerKey = share.token;
    assert(shareId && viewerKey && !share.url.includes(key), 'Invalid readonly share');
    const view = (await request(prefix(), { auth: viewerKey })).data;
    assert(view.access === 'viewer' && !view.notes && !view.shares?.length, 'Readonly view leaked editor fields');
    await request(`${prefix()}/run`, { method: 'POST', auth: viewerKey, body: {}, expect: [401, 403] });
    await request(prefix(), { method: 'PATCH', auth: viewerKey, body: { notes: 'forbidden' }, expect: [401, 403] });
  });
  await check('Exports preserve citations and exclude credentials', async () => {
    for (const format of ['json', 'markdown', 'csv']) {
      const exported = await request(`${prefix()}/export?format=${format}`);
      assert(exported.text.length > 50 && !exported.text.includes(key) && !exported.text.includes(viewerKey), `Invalid or credential-bearing ${format} export`);
    }
    const shared = await request(`${prefix()}/export?format=json`, { auth: viewerKey });
    assert(!shared.text.includes('Private integration check note'), 'Shared export leaked private note');
  });
  if (fixture && fixtureConfig) {
    await check('A real source edit proposes a change without replacing the saved result', async () => {
      await execFileAsync('npx', ['wrangler', 'deploy', '--config', resolve(fixtureConfig), '--var', 'FIXTURE_VERSION:2'], { maxBuffer: 2_000_000 });
      await request(`${prefix()}/run`, { method: 'POST', body: { force_refresh: true }, expect: [202] });
      const next = await completedRun();
      const cedar = next.entities.find(e => e.name === 'Cedar'), harbor = next.entities.find(e => e.name === 'Harbor');
      const price = next.criteria.find(c => c.name === 'Monthly price');
      const cedarCell = next.cells.find(c => c.entity_id === cedar.id && c.criterion_id === price.id);
      const harborCell = next.cells.find(c => c.entity_id === harbor.id && c.criterion_id === price.id);
      const originalCell = initial.cells.find(c => c.id === cedarCell.id);
      const proposal = next.proposals.find(p => p.cell_id === cedarCell.id && p.status === 'pending');
      assert(proposal && proposal.new_value.includes('12'), 'Changed price did not create an evidence-backed proposal');
      assert(cedarCell.value === originalCell.value && cedarCell.revision === originalCell.revision, 'Refresh silently replaced the saved price');
      assert(!next.proposals.some(p => p.cell_id === harborCell.id && p.status === 'pending'), 'Footer-only change created an unrelated price proposal');
      const retained = (await request(`${prefix()}/evidence/${oldEvidence.id}`)).data;
      assert(retained.quote === oldEvidence.quote && retained.content_hash === oldEvidence.content_hash, 'Prior evidence snapshot changed');
      await request(`${prefix()}/review`, { method: 'POST', body: { proposal_id: proposal.id, action: 'accept', expected_revision: cedarCell.revision } });
      const accepted = (await request(prefix())).data.cells.find(c => c.id === cedarCell.id);
      assert(accepted.value.includes('12') && accepted.revision > cedarCell.revision, 'Accept did not update the reviewed cell');
      return { immutable_old_evidence: true, explicit_review: true, unrelated_change_suppressed: true };
    });
  }
  await check('Revocation immediately removes shared access', async () => {
    await request(`${prefix()}/share/${shareId}`, { method: 'DELETE', expect: [200, 204] });
    await request(prefix(), { auth: viewerKey, expect: [401, 403] });
    shareId = null;
  });
  await check('Deleting a private project removes access and retained evidence', async () => {
    await request(prefix(), { method: 'DELETE' });
    await request(prefix(), { expect: [401, 404] });
    await request(`${prefix()}/evidence/${oldEvidence.id}`, { expect: [401, 404] });
    key = null;
  });
} catch (error) {
  if (!checks.some(c => c.status === 'fail')) checks.push({ name: 'Integration setup', status: 'fail', reason: error.message });
} finally {
  if (key && projectId) {
    await request(prefix(), { method: 'PATCH', body: { watch_enabled: false } }).catch(() => {});
    if (shareId) await request(`${prefix()}/share/${shareId}`, { method: 'DELETE', expect: [200, 204] }).catch(() => {});
    await request(`${prefix()}/pause`, { method: 'POST', body: {}, expect: [200, 409] }).catch(() => {});
    await request(prefix(), { method: 'DELETE' }).catch(() => {});
  }
  const report = { checked_at: new Date().toISOString(), base_url: base.origin, source_mode: fixture ? 'controlled synthetic preview fixtures' : 'live public documentation', passed: checks.filter(c => c.status === 'pass').length, total: checks.length, rate_limit_waits: rateLimitWaits, research_diagnostics: researchDiagnostics, checks };
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = checks.some(c => c.status !== 'pass') ? 1 : 0;
}
