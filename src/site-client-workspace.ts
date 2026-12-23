export const workspaceScript = String.raw`
if ($('research-workspace')) {
  const storageKey = 'agentsweb.projects.v1';
  const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
  const token = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
  const validSaved = value => value && uuid(value.id) && token(value.token) && typeof value.name === 'string' && value.name.length <= 200;
  let saved = [], credential = null, project = null, generation = 0, busy = false, poll = null, pollBusy = null, planDirty = false, memoryDirty = false, draftPlan = null, view = 'comparison', evidence = new Map(), evidenceRequest = 0, snapshotRequest = 0, sharedUrl = '', dialogReturn = null;
  const defaults = {max_sources:12,max_seconds:180,max_ai_tokens:16000};
  let queuedRunNotice = null;
  const say = (text,error = false,queued = false) => { queuedRunNotice = queued ? project?.run?.id : null; message($('workspace-status'),text,error); };
  function updateQueuedNotice() {
    if (!queuedRunNotice || queuedRunNotice !== project?.run?.id) return;
    const notices = {completed:'Research complete. Inspect the comparison and review any proposed changes.',failed:'Research stopped with an error. Completed results and evidence are preserved; check the run details.',cancelled:'Run stopped. Completed results and evidence are preserved.',budget_exhausted:'The research budget was reached. Completed results and evidence are preserved.'};
    if (notices[project.run.status]) say(notices[project.run.status],project.run.status === 'failed');
  }
  const readableError = error => error.name === 'AbortError' ? 'The request timed out. Your saved project and completed evidence are preserved. Update the view to try again.' : error.message;
  try { const value = JSON.parse(localStorage.getItem(storageKey) || '[]'); if (Array.isArray(value)) saved = value.filter(validSaved).slice(0,50); } catch { say('Browser storage is unavailable. Export your private recovery file before leaving this session.',true); }
  const persist = () => { try { localStorage.setItem(storageKey,JSON.stringify(saved)); return true; } catch { return false; } };
  const editor = () => credential && credential.access !== 'viewer' && project?.access !== 'viewer';
  const endpoint = suffix => '/projects/' + encodeURIComponent(credential.id) + suffix;
  const authorized = (suffix = '', options = {}) => { if (!credential) return Promise.reject(new Error('Open a project first.')); return api(endpoint(suffix),{...options,headers:{'Authorization':'Bearer '+credential.token,...(options.body ? {'Content-Type':'application/json'} : {}),...(options.headers || {})}}); };
  const emptyState = (title,text) => { const box = node('div',null,'project-empty'); box.append(node('h3',title),node('p',text)); return box; };
  const lock = value => { busy = value; ['project-run','project-plan-save','project-pause','project-resume','project-cancel','project-refresh','project-memory-save','project-share-create','project-share-revoke','project-delete'].forEach(id => $(id).disabled = value || !editor()); $('project-question-form').querySelector('button').disabled = value; $('project-picker').disabled = value; $('project-new').disabled = value; $('project-recovery-import').disabled = value; document.querySelectorAll('[data-review-action]').forEach(button => { button.disabled = value || !editor(); }); $('project-question').disabled = value; document.querySelectorAll('#project-plan-form input,#project-plan-form textarea,#project-plan-form select,#project-memory-form textarea').forEach(field => { field.disabled = value; }); };
  const updatePicker = () => { const picker = $('project-picker'); picker.replaceChildren(); const blank = node('option',credential?.access === 'viewer' ? 'Open a saved editor project' : 'Choose a saved project'); blank.value = ''; picker.append(blank); saved.forEach(item => { const option = node('option',item.name); option.value = item.id; picker.append(option); }); picker.value = credential?.access !== 'viewer' && saved.some(item => item.id === credential?.id) ? credential.id : ''; $('project-picker-wrap').hidden = !saved.length; $('project-recovery-export').disabled = !saved.length; };
  const closeDialog = id => { const dialog = $(id); if (dialog.open) dialog.close(); };
  const openDialog = id => { dialogReturn = document.activeElement; const dialog = $(id); if (!dialog.open) dialog.showModal(); dialog.querySelector('button')?.focus(); };
  ['evidence-dialog','project-share-dialog'].forEach(id => { $(id).addEventListener('close',() => { if (dialogReturn?.isConnected) dialogReturn.focus(); else $('project-tab-'+view)?.focus(); }); $(id).addEventListener('click',event => { if (event.target === $(id)) { const rect = $(id).getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) closeDialog(id); } }); });
  $('evidence-dialog-close').addEventListener('click',() => closeDialog('evidence-dialog'));
  $('share-dialog-close').addEventListener('click',() => closeDialog('project-share-dialog'));
  function chooseView(next,focus = false,load = true) { view = next; document.querySelectorAll('[data-project-view]').forEach(button => { const active = button.dataset.projectView === next; button.setAttribute('aria-selected',String(active)); button.tabIndex = active ? 0 : -1; $('project-view-'+button.dataset.projectView).hidden = !active; if (active && focus) button.focus(); }); if (next === 'sources' && project && load) loadSources(true); }
  document.querySelectorAll('[data-project-view]').forEach(button => { button.addEventListener('click',() => chooseView(button.dataset.projectView)); button.addEventListener('keydown',event => { const keys = ['comparison','changes','sources','memory']; let index = keys.indexOf(view); if (event.key === 'ArrowRight') index = (index+1)%keys.length; else if (event.key === 'ArrowLeft') index = (index+keys.length-1)%keys.length; else if (event.key === 'Home') index = 0; else if (event.key === 'End') index = keys.length-1; else return; event.preventDefault(); chooseView(keys[index],true); }); });
  function showWelcome() { generation++; clearTimeout(poll); credential = null; project = null; draftPlan = null; evidence = new Map(); planDirty = memoryDirty = false; closeDialog('evidence-dialog'); closeDialog('project-share-dialog'); $('project-editor').hidden = true; $('project-welcome').hidden = false; say(''); history.replaceState({},'',location.pathname); updatePicker(); $('project-question').focus(); }
  async function openProject(key,explicitEditor = false) { if (explicitEditor && key.access !== 'viewer') { try { sessionStorage.removeItem('agentsweb.viewer.'+key.id); } catch {} } generation++; clearTimeout(poll); credential = {...key}; project = null; draftPlan = null; evidence = new Map(); planDirty = memoryDirty = false; sharedUrl = ''; evidenceRequest++; closeDialog('evidence-dialog'); closeDialog('project-share-dialog'); $('project-welcome').hidden = true; $('project-editor').hidden = true; say('Opening your research project…'); history.replaceState({workspace_access:key.access === 'viewer' ? 'viewer' : 'editor',workspace_project:key.id},'',location.pathname+'?project='+encodeURIComponent(key.id)); updatePicker(); await refreshProject(false,true); }
  async function refreshProject(quiet = false,force = false) {
    if (!credential || (pollBusy !== null && !force)) return;
    const current = generation, read = ++snapshotRequest; pollBusy = read;
    if (!quiet) say('Updating the project…');
    try {
      const data = await authorized(); if (current !== generation || read !== snapshotRequest) return;
      project = data; draftPlan = data.plan || null;
      const stored = saved.find(item => item.id === data.id);
      if (stored && stored.name !== data.name) { stored.name = data.name; persist(); updatePicker(); }
      renderProject(); loadSources(false); updateQueuedNotice();
      if (!quiet) say(data.access === 'viewer' ? 'Read-only shared project. Private notes and editing controls are excluded.' : 'Project updated. Every supported finding has evidence you can inspect.');
    } catch(error) {
      if (current !== generation || read !== snapshotRequest) return;
      const denied = error.status === 401 || error.status === 403;
      say(denied ? credential.access === 'viewer' ? 'This shared link is no longer available. Ask the owner for a new link.' : 'This saved key cannot open the project. Import a private recovery file with a valid editor key, or choose another saved project.' : readableError(error),true); if (!project) $('project-welcome').hidden = false;
    } finally {
      if (pollBusy === read) pollBusy = null;
      if (current === generation && read === snapshotRequest) schedulePoll();
    }
  }
  function schedulePoll() { clearTimeout(poll); if (!project || !['queued','running'].includes(project.run?.status)) return; poll = setTimeout(() => { if (document.visibilityState === 'visible' && !busy) refreshProject(true); else schedulePoll(); },4000); }
  function budget() { return {max_sources:Number($('project-budget').value),max_seconds:Number($('project-time-budget').value),max_ai_tokens:Number($('project-ai-budget').value)}; }
  function setSelectValue(id,value) { const select = $(id); if (![...select.options].some(option => option.value === String(value))) { const option = node('option',String(value)); option.value = String(value); select.append(option); } select.value = String(value); }
  function fillPlan() { const plan = draftPlan || project.plan || {}; const limits = project.budget || project.run?.limits || defaults; $('project-name').value = project.name || ''; $('project-plan-question').value = project.question || ''; $('project-entities').value = (plan.entities || project.entities || []).map(item => item.name+(item.url ? ' | '+item.url : '')).join('\n'); $('project-criteria').value = (plan.criteria || project.criteria || []).map(item => item.name).join('\n'); $('project-requirements').value = project.requirements || ''; $('project-preferred-sources').value = (project.preferred_sources || []).join('\n'); $('project-watch-enabled').checked = !!project.watch_enabled; Object.entries({max_sources:'project-budget',max_seconds:'project-time-budget',max_ai_tokens:'project-ai-budget'}).forEach(([key,id]) => setSelectValue(id,limits[key] ?? defaults[key])); const notes = Array.isArray(plan.limitations) ? plan.limitations : []; const description = plan.method === 'heuristic' ? 'Evidence mode: this is a limited draft parsed without model synthesis. Check the options and criteria before accepting it.' : plan.method === 'model' ? 'Model-assisted draft. Review and edit the plan before any research begins.' : plan.status === 'accepted' ? 'Your accepted research plan.' : 'Draft plan.'; $('project-plan-method').hidden = !plan.method; $('project-plan-method').textContent = description+(plan.status === 'needs_input' ? ' More detail is needed before research can start.' : '')+(notes.length ? ' '+notes.join(' ') : ''); }
  function renderProject() {
    if (!project) return;
    $('project-welcome').hidden = true; $('project-editor').hidden = false; $('project-heading').textContent = project.name || 'Untitled research'; $('project-question-display').textContent = project.question || ''; $('project-access-label').textContent = editor() ? 'PRIVATE RESEARCH PROJECT' : 'READ-ONLY SHARED PROJECT'; $('project-share-banner').hidden = editor(); $('project-share-banner').textContent = 'Read-only view: question, requirements, source preferences and evidence are shared. Private notes and editing access are excluded.'; (project.cells || []).filter(cell => cell.status === 'unavailable').forEach(cell => (cell.evidence_ids || []).forEach(id => { if (evidence.has(id)) evidence.set(id,{...evidence.get(id),available:false,quote:'',context:''}); }));
    const accepted = (draftPlan || project.plan)?.status === 'accepted' || (project.entities?.length && project.criteria?.length && project.plan?.status !== 'draft' && project.plan?.status !== 'needs_input');
    $('project-plan').hidden = !editor() || (accepted && !planDirty); $('project-plan-collapse').hidden = !accepted; $('project-board').hidden = !accepted && !(project.cells || []).length;
    if (!planDirty) fillPlan();
    if (!memoryDirty) { $('project-memory-requirements').value = project.requirements || ''; $('project-notes').value = editor() ? project.notes || '' : ''; }
    $('project-memory-requirements').readOnly = !editor(); $('project-notes').readOnly = !editor(); $('project-notes').placeholder = editor() ? 'What have you ruled out? What still needs verification? Record your reasoning here.' : 'Private project notes are not included in a shared view.';
    ['project-share','project-edit-plan','project-refresh','project-memory-save','project-delete-section'].forEach(id => $(id).hidden = !editor());
    renderRun(); renderComparison(); renderProposals(); renderSources(); chooseView(view,false,false); lock(busy);
  }
  function renderRun() { const run = project.run; $('project-progress').hidden = !run; if (!run) return; const states = {queued:'Queued for research',running:'Gathering source evidence',paused:'Research paused',completed:'Research complete',failed:'Research stopped with an error',cancelled:'Run stopped; evidence preserved',budget_exhausted:'Budget reached; evidence preserved'}; $('project-run-state').textContent = String(run.status || 'unknown').replaceAll('_',' ').toUpperCase(); $('project-progress-title').textContent = states[run.status] || 'Research status'; const limits = run.limits || defaults; const parts = [(run.completed_tasks || 0)+' of '+(run.total_tasks || 0)+' tasks completed', (run.completed_cells || 0)+' of '+(run.total_cells || 0)+' comparison cells processed', (run.fetches_used || 0)+' / '+limits.max_sources+' source fetches', (run.model_tokens_used || 0)+' / '+limits.max_ai_tokens+' model tokens', limits.max_seconds+'s time cap']; if (run.searches_used != null) parts.push(run.searches_used+' / '+(limits.max_searches || 6)+' searches'); if (run.model_tokens_reserved) parts.push(run.model_tokens_reserved+' reserved or unreported model tokens'); if (Number.isFinite(run.estimated_model_cost_usd)) parts.push('Estimated generation cost $'+run.estimated_model_cost_usd.toFixed(6)+(run.cost_note ? ' — '+run.cost_note : ' (not a bill)')); if (run.error) parts.push(run.error); if (run.status === 'budget_exhausted') parts.push('Adjust the plan budget and start a new run to explore further.'); if (Number(limits.max_ai_tokens) === 0) parts.push('Evidence-only mode; no model synthesis.'); $('project-progress-detail').textContent = parts.join(' · '); const bar = $('project-progress-bar'); bar.max = Math.max(1,run.total_tasks || 1); if (run.total_tasks > 0) bar.value = Math.min(run.completed_tasks || 0,run.total_tasks); else bar.removeAttribute('value'); $('project-pause').hidden = !editor() || !['queued','running'].includes(run.status); $('project-resume').hidden = !editor() || run.status !== 'paused'; $('project-cancel').hidden = !editor() || !['queued','running','paused'].includes(run.status); }
  const cellFor = (entity,criterion) => (project.cells || []).find(cell => cell.entity_id === entity.id && cell.criterion_id === criterion.id);
  const statusLabel = cell => {
    if (!cell || cell.status === 'empty') return 'Evidence gap';
    if (cell.status === 'unavailable') return 'Evidence unavailable';
    if (cell.method === 'user') return 'User note';
    if (cell.status === 'conflicting') return 'Conflicting evidence';
    if (cell.status === 'inference') return 'Model inference';
    if (cell.status === 'supported' && cell.evidence_ids?.length) return cell.method === 'model' ? 'Model inference' : cell.method === 'extractive' ? 'Source excerpt' : 'Evidence gap';
    return 'Evidence gap';
  };
  function cellButton(cell,entity,criterion,scope = 'table') { const button = node('button',null,'matrix-cell'); button.dataset.cellKey = scope+'|'+entity.id+'|'+criterion.id; button.type = 'button'; const label = statusLabel(cell); button.setAttribute('aria-label',entity.name+' · '+criterion.name+' · '+label+'. Inspect evidence'); button.append(node('span',label,'cell-state '+(!cell || ['empty','unavailable'].includes(cell.status) ? 'gap' : cell.status === 'conflicting' || cell.pending_proposal_count ? 'pending' : label === 'Model inference' ? 'inference' : ''))); if (cell?.value && cell.status !== 'unavailable' && label !== 'Evidence gap') button.append(node('span',cell.value,'cell-quote')); else button.append(node('span',cell?.status === 'unavailable' ? 'Supporting content is currently unavailable.' : 'No supported answer yet. This remains an open question.','cell-gap')); const ids = cell?.evidence_ids || []; const pending = cell?.pending_proposal_count || 0; button.append(node('span',ids.length ? ids.length+' evidence '+(ids.length === 1 ? 'passage' : 'passages')+(pending ? ' · '+pending+' awaiting review' : '') : 'Open to inspect this gap','cell-evidence-meta')); button.addEventListener('click',() => inspectEvidence(ids,entity.name+' / '+criterion.name,cell)); return button; }
  function renderComparison() { const focusedKey = document.activeElement?.dataset?.cellKey; const returnKey = dialogReturn?.dataset?.cellKey; const entities = project.entities || [], criteria = project.criteria || [], cells = project.cells || []; const counts = {excerpts:0,inferences:0,conflicts:0,gaps:0,notes:0};
    const citedIds = new Set();
    entities.forEach(entity => criteria.forEach(criterion => {
      const cell = cellFor(entity,criterion), label = statusLabel(cell);
      if (label === 'Source excerpt') counts.excerpts++;
      else if (label === 'Model inference') counts.inferences++;
      else if (label === 'Conflicting evidence') counts.conflicts++;
      else if (label === 'User note') counts.notes++;
      else counts.gaps++;
      (cell?.evidence_ids || []).forEach(id => citedIds.add(id));
    }));
    const pending = (project.proposals || []).filter(item => item.status === 'pending').length;
    const total = entities.length*criteria.length;
    const sources = new Set([...evidence.values()].filter(item => citedIds.has(item.id) && item.available !== false).map(item => item.url).filter(Boolean));
    const countLabel = (amount,singular,plural = singular+'s') => amount+' '+(amount === 1 ? singular : plural);
    const coverage = [countLabel(total,'comparison cell'),countLabel(counts.excerpts,'direct excerpt'),countLabel(counts.inferences,'model inference'),countLabel(counts.conflicts,'conflict'),countLabel(counts.gaps,'gap')];
    if (counts.notes) coverage.push(countLabel(counts.notes,'user note'));
    if (sources.size) coverage.push(countLabel(sources.size,'cited source'));
    if (pending) coverage.push(countLabel(pending,'change')+' to review');
    $('project-coverage').textContent = coverage.join(' · ')+'. Open any cell to inspect its evidence.';
    $('project-review-count').textContent = String(pending); const tableWrap = $('comparison-table'); const cards = $('comparison-cards'); tableWrap.replaceChildren(); cards.replaceChildren(); if (!entities.length || !criteria.length) { const text = 'Accept a plan with options and criteria to create the comparison.'; tableWrap.append(emptyState('Your comparison starts with a plan.',text)); cards.append(emptyState('Your comparison starts with a plan.',text)); return; } const table = node('table',null,'comparison-table'); const caption = node('caption','Comparison of '+entities.map(item => item.name).join(', '),'visually-hidden'); table.append(caption); const head = node('thead'), row = node('tr'); row.append(node('th','What matters')); entities.forEach(entity => { const th = node('th',entity.name); th.scope = 'col'; row.append(th); }); head.append(row); table.append(head); const body = node('tbody'); criteria.forEach(criterion => { const tr = node('tr'); const th = node('th',criterion.name); th.scope = 'row'; tr.append(th); entities.forEach(entity => { const td = node('td'); td.append(cellButton(cellFor(entity,criterion),entity,criterion)); tr.append(td); }); body.append(tr); }); table.append(body); tableWrap.append(table); entities.forEach(entity => { const card = node('article',null,'comparison-entity'); card.append(node('h3',entity.name)); criteria.forEach(criterion => { const block = node('div',null,'comparison-criterion'); block.append(node('h4',criterion.name),cellButton(cellFor(entity,criterion),entity,criterion,'mobile')); card.append(block); }); cards.append(card); }); const buttons = [...tableWrap.querySelectorAll('.matrix-cell'),...cards.querySelectorAll('.matrix-cell')]; if (returnKey) dialogReturn = buttons.find(button => button.dataset.cellKey === returnKey) || null; if (focusedKey) (buttons.find(button => button.dataset.cellKey === focusedKey) || $('project-tab-comparison')).focus(); }
  function evidenceFields(item,target) { const dl = node('dl'); const fields = [['Retrieved',date(item.retrieved_at)],['Checked',date(item.checked_at)],['Source type',item.source_kind || 'Unknown'],['Extraction',item.completeness || 'Unknown'],['Exact snapshot offsets',Number.isInteger(item.start) && Number.isInteger(item.end) ? item.start+'–'+item.end : 'Not supplied'],['Content hash',item.content_hash || 'Not supplied']]; fields.forEach(([label,value]) => { const block = node('div'); block.append(node('dt',label),node('dd',value)); dl.append(block); }); target.append(dl); }
  async function inspectEvidence(ids,title,cell = null) { const requestId = ++evidenceRequest; const current = generation; $('evidence-dialog-title').textContent = title; const body = $('evidence-dialog-body'); body.replaceChildren(); if (cell) { body.append(node('p',statusLabel(cell)+(cell.method === 'model' ? ' · model-assisted synthesis' : ''),'field-help')); if (statusLabel(cell) === 'Model inference') body.append(node('p','This is an inference drawn from sources. It is not a direct statement made by a publisher.','inspector-limits')); if (cell.status === 'conflicting') body.append(node('p','These sources may disagree. Compare dates, definitions and scope before making a decision.','inspector-limits')); } openDialog('evidence-dialog'); if (!ids.length) { body.append(emptyState('The gap is visible.','No supporting passage is attached. Refine the plan, add a preferred public source, or research again.')); return; } const loading = node('p','Loading the immutable source passages…','quiet'); body.append(loading); const results = await Promise.allSettled(ids.slice(0,12).map(id => authorized('/evidence/'+encodeURIComponent(id)))); if (requestId !== evidenceRequest || current !== generation) return; loading.remove(); results.forEach((result,index) => { if (result.status === 'rejected') { body.append(node('p','Evidence '+(index+1)+' could not be loaded. '+readableError(result.reason),'inspector-limits')); return; } const item = result.value; evidence.set(item.id,item); const article = node('article',null,'inspector-evidence'); article.append(node('h3',item.title || item.url || 'Source')); if (item.available === false) { article.append(node('p','This evidence is unavailable or has been removed. Its text is not being displayed as support.','inspector-limits')); body.append(article); return; } article.append(sourceLink('Open the original source',item.citation_url || item.url)); article.append(node('blockquote',item.quote || 'No quote was supplied.')); evidenceFields(item,article); if (item.source) article.append(node('p','Retrieved via '+item.source,'field-help')); if (item.completeness !== 'complete' || item.source_kind === 'archive') article.append(node('p','Limits: '+(item.source_kind === 'archive' ? 'historical archived content; ' : '')+(item.completeness !== 'complete' ? 'the extraction is '+(item.completeness || 'of unknown completeness')+'. ' : '')+'Inspect the original source for context.','inspector-limits')); article.append(node('p','The quote is exact source text from a stored snapshot. It establishes what the page said, not whether the statement is true.','field-help')); if (item.context) { const details = node('details'); details.append(node('summary','Read bounded source context')); details.append(node('blockquote',item.context)); if (Number.isInteger(item.context_start)) details.append(node('p','Context offsets '+item.context_start+'–'+item.context_end,'field-help')); article.append(details); } body.append(article); }); }
  function retainPanelFocus(target) {
    const focused = target.contains(document.activeElement) ? document.activeElement?.dataset?.focusKey : null;
    const returned = target.contains(dialogReturn) ? dialogReturn?.dataset?.focusKey : null;
    return () => {
      const controls = [...target.querySelectorAll('[data-focus-key]')];
      if (returned) dialogReturn = controls.find(control => control.dataset.focusKey === returned) || null;
      if (focused) (controls.find(control => control.dataset.focusKey === focused) || $('project-tab-'+view)).focus();
    };
  }
  function renderSources() { const target = $('project-sources'); const restoreFocus = retainPanelFocus(target); target.replaceChildren(); const groups = new Map(); [...evidence.values()].forEach(item => { const key = item.url || item.id; const existing = groups.get(key); if (!existing) groups.set(key,{item,ids:[item.id]}); else existing.ids.push(item.id); }); if (!groups.size) { const referenced = (project.cells || []).some(cell => cell.evidence_ids?.length); target.append(emptyState(referenced ? 'Sources are ready to inspect.' : 'No source evidence yet.',referenced ? 'Open a comparison cell or select Sources to load citation details.' : 'Start research after accepting your plan. Sources appear only after real retrieval.')); restoreFocus(); return; } groups.forEach(({item,ids}) => { const article = node('article',null,'evidence-source'); const title = node('h3'); const link = sourceLink(item.title || item.url || 'Source',item.url); link.dataset.focusKey = 'source-link:'+(item.url || item.id); title.append(link); article.append(title); if (item.available === false) { article.append(node('p','Unavailable or removed. Source text is not displayed as support.','error')); } else { const meta = node('div',null,'source-meta'); meta.append(badge(item.completeness || 'Unknown',item.completeness),node('span','Retrieved '+date(item.retrieved_at)),node('span','Checked '+date(item.checked_at))); article.append(meta); const inspect = node('button','Inspect '+ids.length+' '+(ids.length === 1 ? 'passage' : 'passages'),'text-button'); inspect.dataset.focusKey = 'source-inspect:'+(item.url || item.id); inspect.addEventListener('click',() => inspectEvidence(ids,item.title || item.url)); article.append(inspect); } target.append(article); }); restoreFocus(); }
  let sourceLoad = null;
  async function loadSources(force = false) { if (!credential || !project || sourceLoad === generation) return; const current = generation; const ids = [...new Set((project.cells || []).flatMap(cell => cell.evidence_ids || []))].slice(0,108).filter(id => force || !evidence.has(id)); if (!ids.length) return; sourceLoad = current; let index = 0, failures = 0; const worker = async () => { while (index < ids.length && current === generation) { const id = ids[index++]; try { const item = await authorized('/evidence/'+encodeURIComponent(id)); if (current === generation) evidence.set(id,item); } catch { failures++; } } }; await Promise.all([worker(),worker(),worker()]); if (sourceLoad === current) sourceLoad = null; if (current !== generation) return; renderSources(); renderComparison(); if (failures && view === 'sources') $('project-sources').prepend(node('p',failures+' evidence records could not be loaded. Select Sources again to retry.','notice error')); }
  function renderProposals() { const target = $('project-proposals'); const restoreFocus = retainPanelFocus(target); const historyOpen = target.querySelector('.review-history')?.open; target.replaceChildren(); const proposals = project.proposals || []; const pending = proposals.filter(proposal => proposal.status === 'pending'); if (!pending.length) target.append(emptyState('Nothing waiting for review.',proposals.length ? 'Your previous reviews are recorded below. New findings will appear here for a deliberate decision.' : 'A later research run can propose updates. Established findings stay in place until you accept a change.')); pending.forEach(proposal => { const cell = (project.cells || []).find(item => item.id === proposal.cell_id); const entity = (project.entities || []).find(item => item.id === cell?.entity_id); const criterion = (project.criteria || []).find(item => item.id === cell?.criterion_id); const title = [entity?.name,criterion?.name].filter(Boolean).join(' / ') || 'Proposed finding'; const article = node('article',null,'review-card'); const header = node('header'); const heading = node('div'); heading.append(node('span','REVIEW BEFORE UPDATING','eyebrow'),node('h3',title)); header.append(heading,node('span',date(proposal.created_at),'quiet')); article.append(header); if (proposal.reason) article.append(node('p',proposal.reason)); const comparison = node('div',null,'review-evidence'); [['Current finding',proposal.old_value,proposal.old_evidence_ids],['Proposed finding',proposal.new_value,proposal.new_evidence_ids]].forEach(([label,value,ids]) => { const block = node('div'); block.append(node('h4',label),node('p',value || 'No available finding')); if (ids?.length) { const button = node('button','Inspect evidence','text-button'); button.dataset.focusKey = 'proposal:'+proposal.id+':'+label; button.addEventListener('click',() => inspectEvidence(ids,title+' · '+label)); block.append(button); } else block.append(node('p','No supporting evidence attached.','field-help')); comparison.append(block); }); article.append(comparison); if (editor()) { const actions = node('div',null,'action-row'); const accept = node('button','Accept this update','button primary'); const dismiss = node('button','Keep current finding','button secondary'); accept.dataset.focusKey = 'proposal:'+proposal.id+':accept'; dismiss.dataset.focusKey = 'proposal:'+proposal.id+':dismiss'; accept.dataset.reviewAction = 'accept'; dismiss.dataset.reviewAction = 'dismiss'; accept.disabled = dismiss.disabled = busy; accept.addEventListener('click',() => reviewProposal(proposal,cell,'accept')); dismiss.addEventListener('click',() => reviewProposal(proposal,cell,'dismiss')); actions.append(accept,dismiss); article.append(actions); } else article.append(node('p','Only the project editor can accept or dismiss this proposal.','field-help')); target.append(article); }); const history = proposals.filter(proposal => proposal.status !== 'pending'); if (history.length) { const details = node('details',null,'review-history'); details.open = !!historyOpen; const summary = node('summary',history.length+' previous '+(history.length === 1 ? 'review' : 'reviews')); summary.dataset.focusKey = 'review-history'; details.append(summary); history.forEach(proposal => { const row = node('p',proposal.status+' · '+date(proposal.created_at)+(proposal.reason ? ' · '+proposal.reason : ''),'field-help'); details.append(row); }); target.append(details); } restoreFocus(); }
  async function operation(task,success,queued = false) { if (busy || !editor()) return false; const current = generation; snapshotRequest++; lock(true); say('Saving…'); try { await task(); if (current !== generation) return false; await refreshProject(true,true); if (success) { say(success,false,queued); updateQueuedNotice(); } return true; } catch(error) { if (current === generation) { say(readableError(error),true); if (/revision|changed|stale|conflict/i.test(error.message)) await refreshProject(true,true); } return false; } finally { if (current === generation) lock(false); } }
  async function reviewProposal(proposal,cell,action) { await operation(() => authorized('/review',{method:'POST',body:JSON.stringify({proposal_id:proposal.id,action,...(Number.isInteger(cell?.revision) ? {expected_revision:cell.revision} : {})})}),action === 'accept' ? 'Update accepted. The previous finding remains in review history.' : 'Proposal dismissed. The current finding is unchanged.'); }
  function lines(value) { return value.split('\n').map(item => item.trim()).filter(Boolean); }
  function formPlan() {
    const entities = lines($('project-entities').value).map(line => {
      const divider = line.indexOf('|');
      const name = (divider < 0 ? line : line.slice(0,divider)).trim();
      const source = divider < 0 ? '' : line.slice(divider+1).trim();
      if (!name || name.length > 100) throw new Error('Each option needs a name of 1–100 characters, before any | source URL.');
      return {name,...(source ? {url:publicInput(source)} : {})};
    });
    const criteria = lines($('project-criteria').value);
    if (!entities.length || !criteria.length || entities.length > 6 || criteria.length > 6) throw new Error('Use one to six options and one to six criteria, each on its own line.');
    if (new Set(entities.map(item => item.name.toLowerCase())).size !== entities.length || new Set(criteria.map(name => name.toLowerCase())).size !== criteria.length) throw new Error('Give each option and criterion a distinct name.');
    const previous = draftPlan || project.plan || {};
    return {
      entities:entities.map(item => {
        const match = (previous.entities || project.entities || []).find(old => old.name === item.name);
        return {...item,...(match?.id ? {id:match.id} : {})};
      }),
      criteria:criteria.map(name => {
        const match = (previous.criteria || project.criteria || []).find(old => old.name === name);
        return {name,...(match?.id ? {id:match.id} : {}),...(match?.description ? {description:match.description} : {})};
      })
    };
  }
  async function savePlan() { if (!$('project-plan-form').reportValidity()) throw new Error('Complete the plan fields before continuing.'); if (!$('project-name').value.trim()) throw new Error('Give this project a name before saving.'); const plan = formPlan(); const preferred = lines($('project-preferred-sources').value).map(publicInput); if (preferred.length > 24) throw new Error('Use up to 24 preferred public source URLs.'); await authorized('',{method:'PATCH',body:JSON.stringify({name:$('project-name').value.trim(),requirements:$('project-requirements').value,preferred_sources:preferred,watch_enabled:$('project-watch-enabled').checked,budget:budget(),...(Number.isInteger(project.revision) ? {expected_revision:project.revision} : {})})}); const updated = await authorized('/plan',{method:'PUT',body:JSON.stringify(plan)}); project = updated; draftPlan = updated.plan; planDirty = false; }
  $('project-plan-form').addEventListener('input',() => { planDirty = true; });
  $('project-plan-form').addEventListener('change',() => { planDirty = true; });
  $('project-plan-form').addEventListener('submit',event => { event.preventDefault(); operation(savePlan,'Plan accepted and saved. Start research when you’re ready.'); });
  $('project-run').addEventListener('click',() => operation(async () => { await savePlan(); await authorized('/run',{method:'POST',body:JSON.stringify({budget:budget()})}); },'Research queued. You can pause it and return later; completed work is retained.',true));
  $('project-refresh').addEventListener('click',() => operation(() => authorized('/run',{method:'POST',body:JSON.stringify({force_refresh:true,budget:project.budget || project.run?.limits || defaults})}),'A new run is queued. Changed findings will enter the review inbox.',true));
  $('project-pause').addEventListener('click',() => operation(() => authorized('/pause',{method:'POST'}),'Pause requested. In-flight work may finish; no new tasks should start after the pause takes effect.'));
  $('project-cancel').addEventListener('click',() => operation(() => authorized('/cancel',{method:'POST'}),'Run stopped. Completed results and evidence are preserved.'));
  $('project-resume').addEventListener('click',() => operation(() => authorized('/run',{method:'POST',body:JSON.stringify({resume:true})}),'Research resumed with its previous progress and budget usage.'));
  $('project-reload').addEventListener('click',() => refreshProject());
  $('project-edit-plan').addEventListener('click',() => { if (!editor()) return; planDirty = true; fillPlan(); $('project-plan').hidden = false; $('project-name').focus(); $('project-plan').scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'}); });
  $('project-plan-collapse').addEventListener('click',() => { if (planDirty && !window.confirm('Close the plan and discard unsaved edits?')) return; planDirty = false; fillPlan(); $('project-plan').hidden = true; $('project-edit-plan').focus(); });
  $('project-memory-form').addEventListener('input',() => { memoryDirty = true; message($('project-memory-feedback'),'Unsaved changes'); });
  $('project-memory-form').addEventListener('submit',event => { event.preventDefault(); operation(async () => { await authorized('',{method:'PATCH',body:JSON.stringify({requirements:$('project-memory-requirements').value,notes:$('project-notes').value,...(Number.isInteger(project.revision) ? {expected_revision:project.revision} : {})})}); memoryDirty = false; message($('project-memory-feedback'),'Project memory saved. Notes stay private in shared views.'); },'Requirements and private notes saved.'); });
  const templates = {
    hosting:'Compare Cloudflare Workers and Vercel Functions for a small team deploying an HTTP API. Compare pricing, deployment workflow and runtime limits.',
    database:'Compare PostgreSQL, SQLite and MongoDB for a small application. Compare hosting options, transaction support and operational requirements.',
    monitoring:'Compare Sentry, Bugsnag and Rollbar for application error monitoring. Compare capture, retention and integrations.'
  };
  document.querySelectorAll('[data-question-template]').forEach(button => button.addEventListener('click',() => { $('project-question').value = templates[button.dataset.questionTemplate]; $('project-question').focus(); say('Example question loaded. Edit it for your needs, then build a plan. No research has run yet.'); }));
  $('project-question-form').addEventListener('submit',async event => { event.preventDefault(); if (busy) return; if (saved.length >= 50) { say('This browser already holds 50 projects. Export recovery before opening a new browser profile for more projects.',true); return; } const question = $('project-question').value.trim(); if (!question) return; lock(true); say('Creating a private project and an editable plan…'); let created = false; try { const response = await api('/projects',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({question,budget:defaults})}); if (!response.project || !uuid(response.project.id) || !token(response.token)) throw new Error('The service did not return a valid project access key.'); const key = {id:response.project.id,name:response.project.name || question.slice(0,80),token:response.token,access:'editor'}; saved.push(key); const persisted = persist(); generation++; credential = key; project = response.project; evidence = new Map(); planDirty = memoryDirty = false; updatePicker(); history.replaceState({},'',location.pathname+'?project='+encodeURIComponent(key.id)); created = true; renderProject(); try { const result = await authorized('/plan',{method:'POST'}); project = await authorized(); draftPlan = project.plan || result.plan; renderProject(); fillPlan(); $('project-plan').hidden = false; $('project-editor').hidden = false; $('project-welcome').hidden = true; } catch(error) { say('Project saved, but a draft plan could not be generated. Enter your options and criteria manually. '+readableError(error),true); return; } say(persisted ? 'Review the draft, then save it or start research. Export your private recovery file to keep access on another device.' : 'Project created for this session. Browser storage failed: export your recovery file now to retain access.',!persisted); $('project-name').focus(); } catch(error) { say((created ? 'Your project was created. ' : '')+readableError(error),true); } finally { lock(false); } });
  $('project-new').addEventListener('click',() => { if (busy) return; if ((planDirty || memoryDirty) && !window.confirm('Start another project and discard unsaved edits? Saved project content is preserved.')) return; showWelcome(); });
  $('project-picker').addEventListener('change',() => { const key = saved.find(item => item.id === $('project-picker').value); if (!key || busy) return; if ((planDirty || memoryDirty) && !window.confirm('Switch projects and discard unsaved edits?')) { updatePicker(); return; } openProject(key,true); });
  $('project-recovery-export').addEventListener('click',() => { if (!saved.length) return; download('agentsweb-private-project-recovery.json',JSON.stringify({version:1,type:'agentsweb-projects',projects:saved.map(({id,name,token}) => ({id,name,token}))},null,2),'application/json'); say('Private recovery file exported. Anyone holding it can edit these projects. Store it securely.'); });
  $('project-recovery-import').addEventListener('change',async event => { const file = event.target.files[0]; if (!file || busy) return; lock(true); try { if (file.size > 150000) throw new Error('Recovery file is too large.'); const data = JSON.parse(await file.text()); if (data.version !== 1 || data.type !== 'agentsweb-projects' || !Array.isArray(data.projects) || !data.projects.length || data.projects.length > 50 || !data.projects.every(validSaved)) throw new Error('Choose a valid agentsweb project recovery file. Watched collection files belong on Watch sources.'); const merged = new Map(saved.map(item => [item.id,item])); data.projects.forEach(item => merged.set(item.id,{id:item.id,name:item.name,token:item.token,access:'editor'})); if (merged.size > 50) throw new Error('This file would exceed 50 projects saved in this browser.'); saved = [...merged.values()]; const persisted = persist(); await openProject(saved.find(item => item.id === data.projects[0].id),true); if (!persisted) say('Recovery imported for this session, but browser storage is unavailable. Keep the recovery file.',true); } catch(error) { say(error instanceof SyntaxError ? 'The recovery file is not valid JSON.' : readableError(error),true); } finally { event.target.value = ''; lock(false); } });
  async function exportProject(format,button) { if (!credential || !project) return; const current = generation; button.disabled = true; const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(),40000); try { const response = await fetch(endpoint('/export?format='+format),{headers:{'Authorization':'Bearer '+credential.token},signal:controller.signal}); if (!response.ok) { let detail; try { detail = await response.json(); } catch {} throw new Error(detail?.error || 'The project export could not be created.'); } const content = await response.text(); if (current !== generation) return; const name = (project.name || 'research-project').toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,70) || 'research-project'; const extension = {markdown:'.md',json:'.json',csv:'.csv'}[format]; const contentType = {markdown:'text/markdown',json:'application/json',csv:'text/csv;charset=utf-8'}[format]; download(name+extension,content,contentType); say('Project export prepared with source citations. Access keys are not included.'); } catch(error) { if (current === generation) say(readableError(error),true); } finally { clearTimeout(timeout); button.disabled = false; } }
  $('project-export-markdown').addEventListener('click',() => exportProject('markdown',$('project-export-markdown')));
  $('project-export-json').addEventListener('click',() => exportProject('json',$('project-export-json')));
  $('project-export-csv').addEventListener('click',() => exportProject('csv',$('project-export-csv')));
  $('project-delete').addEventListener('click',async () => {
    if (busy || !editor() || !project) return;
    const name = project.name || 'this project', id = project.id, current = generation;
    const confirmation = 'Permanently delete "'+name+'"?\n\nThis deletes all of this project’s server-stored research, evidence snapshots, notes and shared links. It is not just forgetting a key on this device. Export anything you want to keep first.\n\nPublic source pages in the shared cache and copies already exported are unaffected.';
    if (!window.confirm(confirmation)) return;
    snapshotRequest++; clearTimeout(poll); lock(true); say('Deleting the project from the server…');
    try {
      const result = await authorized('',{method:'DELETE'});
      if (result?.status !== 'deleted') throw new Error('The server did not confirm project deletion.');
      if (current !== generation) return;
      saved = saved.filter(item => item.id !== id);
      const persisted = persist();
      try { sessionStorage.removeItem('agentsweb.viewer.'+id); } catch {}
      sharedUrl = ''; $('project-share-url').value = '';
      ['project-name','project-plan-question','project-entities','project-criteria','project-requirements','project-preferred-sources','project-memory-requirements','project-notes'].forEach(field => $(field).value = '');
      ['comparison-table','comparison-cards','project-proposals','project-sources','evidence-dialog-body','project-heading','project-question-display'].forEach(field => $(field).replaceChildren());
      showWelcome();
      say('Project deleted from the server. '+(persisted ? 'Its access key was removed from this browser.' : 'Browser storage could not be updated; the old key no longer opens the deleted project.'),!persisted);
    } catch(error) {
      if (current === generation) say('Deletion was not confirmed. If the request timed out, it may have completed; update the view before retrying. '+error.message,true);
    } finally { lock(false); }
  });
  // Keep one-time grant values in this closure only. Responses from a previous
  // project or a closed dialog must never populate a new sharing session.
  let grantSecret = '', grantRequest = 0, grantPending = false;
  const grantStatus = (value,error=false) => message($('grant-status'),value,error);
  function forgetGrant() {
    grantSecret = '';
    $('grant-result').hidden = true;
    $('grant-copy').textContent = 'Copy private JSON';
  }
  function grantHelp() {
    const profile = $('grant-profile').value;
    const approved = project?.plan?.status === 'accepted' && !memoryDirty && !planDirty;
    const budget = project?.budget || defaults;
    $('grant-scope').textContent = profile === 'runner'
      ? approved
        ? 'Allow one run of the saved plan with up to '+budget.max_sources+' sources, '+budget.max_seconds+' seconds and '+budget.max_ai_tokens+' AI tokens. The agent may pause or resume its run. Project edits invalidate this key.'
        : 'Save your changes and accept a plan before granting a run.'
      : profile === 'exporter' ? 'Allow downloads of shared results as JSON, CSV or Markdown.'
      : 'No run or bulk export. An agent can still copy the evidence it reads.';
    $('grant-create').disabled = !editor() || grantPending || (profile === 'runner' && !approved);
  }
  async function manageGrants(mode,grantId) {
    if (!editor() || grantPending || busy) return;
    const current = generation, ticket = ++grantRequest;
    const active = () => current === generation && ticket === grantRequest && $('project-share-dialog').open && editor();
    grantPending = true;
    grantHelp();
    if (mode !== 'list') forgetGrant();
    grantStatus('Updating agent access…');
    try {
      if (mode === 'issue') {
        const profile = $('grant-profile').value || 'reader';
        const ttl_seconds = Number($('grant-ttl').value || 3600);
        const result = await authorized('/grants',{method:'POST',body:JSON.stringify({profile,ttl_seconds,...(profile === 'runner' ? {expected_revision:project.revision} : {})})});
        if (!active()) return;
        if (!token(result.token) || result.profile !== profile || !uuid(result.grant_id)) throw new Error();
        grantSecret = JSON.stringify({[credential.id]:{profile,token:result.token}});
        $('grant-result').hidden = false;
        $('grant-copy').focus();
      } else if (mode === 'revoke') {
        await authorized('/grants/'+encodeURIComponent(grantId),{method:'DELETE'});
        if (!active()) return;
      }
      const {grants} = await authorized('/grants');
      if (!active()) return;
      const list = $('grant-list');
      list.replaceChildren();
      if (!grants.length) list.append(node('p','No unexpired keys.'));
      for (const item of grants) {
        if (!uuid(item.grant_id)) continue;
        const row = node('div',null,'grant-entry');
        const label = item.profile+' / '+item.grant_id.slice(0,8);
        row.append(node('span',label+' · '+(item.stale ? 'Invalidated by an edit' : 'Expires '+new Date(item.expires_at).toLocaleString())+(item.run_status ? ' · '+item.run_status : '')));
        const revoke = node('button','Revoke','button secondary');
        revoke.type = 'button';
        revoke.setAttribute('aria-label','Revoke '+label);
        revoke.addEventListener('click',() => manageGrants('revoke',item.grant_id));
        row.append(revoke);
        list.append(row);
      }
      grantStatus(mode === 'issue' ? 'Key created. Copy it before closing or changing access.' : mode === 'revoke' ? 'Key revoked. Future work on its run is cancelled.' : '');
    } catch {
      if (active()) grantStatus('Could not confirm agent access. Reopen sharing to check the list before retrying.',true);
    } finally {
      if (ticket === grantRequest) { grantPending = false; grantHelp(); }
    }
  }
  function clearGrantPanel() {
    grantRequest++; grantPending = false;
    forgetGrant();
    $('grant-list').replaceChildren();
    grantStatus('');
  }
  $('project-share-dialog').addEventListener('close',() => {
    clearGrantPanel();
    $('grant-panel').open = false;
    $('grant-profile').selectedIndex = 0;
    $('grant-ttl').selectedIndex = 1;
  });
  $('grant-panel').addEventListener('toggle',() => {
    if (!$('grant-panel').open) { clearGrantPanel(); return; }
    grantHelp();
    manageGrants('list');
  });
  $('grant-profile').addEventListener('change',grantHelp);
  $('grant-create').addEventListener('click',() => manageGrants('issue'));
  $('grant-copy').addEventListener('click',async () => {
    if (!grantSecret || !editor()) return;
    try {
      await navigator.clipboard.writeText(grantSecret);
      if (grantSecret) grantStatus('Copied. Store this value privately and clear your clipboard afterwards.');
    } catch {
      grantStatus('Clipboard access was denied. Allow access and retry, or revoke this key.',true);
    }
  });
  const activeShares = () => (project?.shares || []).filter(share => !share.revoked_at && share.status !== 'revoked');
  function renderSharing() { const count = activeShares().length; $('project-share-revoke').hidden = !count; $('project-share-result').hidden = !sharedUrl; $('project-share-url').value = sharedUrl; message($('project-share-status'),count ? count+' read-only '+(count === 1 ? 'link is' : 'links are')+' active. Previously generated keys cannot be recovered; create a new link if needed.' : 'No active shared link. Creating one allows anyone who has it to view the shared project fields.'); }
  $('project-share').addEventListener('click',() => { if (!editor()) return; renderSharing(); openDialog('project-share-dialog'); });
  $('project-share-create').addEventListener('click',async () => { const complete = await operation(async () => { const result = await authorized('/share',{method:'POST'}); if (!token(result.token)) throw new Error('The service did not return a valid read-only key.'); const url = new URL('/workspace',location.origin); url.searchParams.set('project',credential.id); url.hash = 'share='+result.token; sharedUrl = url.href; },'Read-only link created. It exposes the question, requirements, source preferences and evidence, but excludes private notes.'); if (complete) { renderSharing(); $('project-share-url').focus(); $('project-share-url').select(); } });
  $('project-share-copy').addEventListener('click',() => { if (sharedUrl) copy(sharedUrl,$('project-share-copy')); });
  $('project-share-revoke').addEventListener('click',async () => { const shares = activeShares(); if (!shares.length) return; const complete = await operation(async () => { for (const share of shares) await authorized('/share/'+encodeURIComponent(share.id || share.share_id),{method:'DELETE'}); sharedUrl = ''; },'Shared links revoked. Anyone who previously exported content may retain their copy.'); if (complete) renderSharing(); });
  document.addEventListener('visibilitychange',() => { if (document.visibilityState === 'visible') schedulePoll(); });
  updatePicker();
  const params = new URLSearchParams(location.search), fragment = new URLSearchParams(location.hash.slice(1)), projectId = params.get('project'), shareKey = fragment.get('share');
  if (fragment.has('share')) {
    history.replaceState({workspace_access:'viewer',workspace_project:projectId},'',location.pathname+(uuid(projectId) ? '?project='+encodeURIComponent(projectId) : ''));
    if (uuid(projectId)) { try { sessionStorage.setItem('agentsweb.viewer.'+projectId,token(shareKey) ? shareKey : 'invalid'); } catch {} }
    if (uuid(projectId) && token(shareKey)) openProject({id:projectId,name:'Shared project',token:shareKey,access:'viewer'});
    else say('This shared link is incomplete or invalid. Ask the project owner for a new link, or explicitly choose a saved editor project.',true);
  } else if (uuid(projectId)) {
    const key = saved.find(item => item.id === projectId);
    let viewerKey = null;
    try { viewerKey = sessionStorage.getItem('agentsweb.viewer.'+projectId); } catch {}
    // An explicitly opened shared view never silently upgrades to a local editor
    // credential. Revoked keys stay denied until the user chooses editor access.
    if (token(viewerKey)) openProject({id:projectId,name:'Shared project',token:viewerKey,access:'viewer'});
    else if (viewerKey != null || (history.state?.workspace_access === 'viewer' && history.state?.workspace_project === projectId)) say('No valid shared access key is available for this view. Request a new shared link, or explicitly choose a saved editor project.',true);
    else if (key) openProject(key);
    else say('This project needs its private recovery file or a read-only shared link. No access key was found on this device.',true);
  }
}
`;
