export const statusScript = String.raw`
if ($('status-app')) {
  const metricValue = (value) => value == null || !Number.isFinite(Number(value)) ? 'Unknown' : Number(value).toLocaleString();
  const metricGroup = (target, label, value) => { const group = node('div'); group.append(node('dt',label),node('dd',metricValue(value))); target.append(group); };
  async function refreshStatus() {
    $('refresh-status').disabled = true;
    message($('status-error'),'');
    $('status-checked').textContent = 'Checking current service health…';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(),15000);
    try {
      const data = await api('/status-data',{signal:controller.signal,cache:'no-store'});
      const ok = data.status === 'ok';
      $('service-status-title').textContent = ok ? 'Core service responding' : 'Service is degraded';
      $('service-status-title').parentElement.parentElement.dataset.state = data.status;
      $('status-checked').textContent = 'Checked '+date(data.checked_at)+(data.version ? ' · Version '+data.version : '');
      const deps = $('dependency-status');
      deps.replaceChildren();
      const names = {d1:'Database',kv:'Content cache',queue:'Refresh processing'};
      Object.entries(data.dependencies || {}).forEach(([key,value]) => {
        const card = node('article',null,'surface');
        const recovery = key === 'queue' && value.recovery_pending > 0;
        const attention = key === 'queue' && value.dead_letter_count > 0;
        const label = !value.ok ? 'Needs attention' : recovery ? 'Responding · recovery pending' : attention ? 'Review failed deliveries' : 'Responding';
        card.append(node('h3',names[key] || key),badge(label,!value.ok ? 'unavailable' : recovery || attention ? 'partial' : 'ok'));
        const detail = value.error || value.reason || value.warning || (key === 'queue' ? 'Live queue measurements and verification records are shown separately below.' : value.latency_ms != null ? 'Probe completed in '+value.latency_ms+' ms.' : 'Live dependency probe.');
        card.append(node('p',detail));
        if (value.warning && value.warning !== detail) card.append(node('p',value.warning));
        deps.append(card);
      });
      const databaseAvailable = data.dependencies?.d1?.ok !== false;
      const metrics = $('service-metrics');
      metrics.replaceChildren();
      const labels = {requests:'Requests',errors:'Server errors',empty_searches:'Empty cache searches',cache_hits:'Cache hits',cache_misses:'Cache misses',avg_latency_ms:'Average response · ms',revalidation_failures:'Revalidation failures · all time'};
      Object.entries(labels).forEach(([key,label]) => {
        if (data.metrics?.[key] != null) metricGroup(metrics,label,databaseAvailable ? data.metrics[key] : null);
      });
      const description = metrics.previousElementSibling;
      if (data.metric_window) description.textContent = 'Window: '+data.metric_window+'. Counts are operational signals, not an uptime guarantee.';
      const queue = data.dependencies?.queue || {};
      const live = $('queue-live-metrics');
      live.replaceChildren();
      metricGroup(live,'Messages in the live queue',queue.probe_ok === false ? null : queue.backlog_count);
      metricGroup(live,'Oldest live message · seconds',queue.probe_ok === false ? null : queue.oldest_message_age_seconds);
      metricGroup(live,'Live queued content · bytes',queue.probe_ok === false ? null : queue.backlog_bytes);
      $('queue-probe-note').textContent = queue.probe_ok === false ? 'Live Cloudflare queue metrics are unavailable. Unknown values are not zero.' : 'Measured by Cloudflare Queue.metrics(). These values describe messages currently in the queue.';
      const records = $('verification-metrics');
      records.replaceChildren();
      const recordLabels = {pending_jobs:'Active verification records',oldest_job_age_seconds:'Oldest active attempt · seconds',recovery_jobs:'Records awaiting recovery',legacy_recovery_jobs:'Legacy records within recovery',oldest_recovery_age_seconds:'Oldest unresolved recovery record · seconds',failed_jobs:'Failed verification records'};
      Object.entries(recordLabels).forEach(([key,label]) => {
        if (data.metrics?.[key] != null) metricGroup(records,label,databaseAvailable ? data.metrics[key] : null);
      });
      if ('dead_letter_count' in queue) metricGroup(records,'Failed deliveries retained for review',queue.dead_letter_count);
      const recoveryCount = databaseAvailable ? Number(data.metrics?.recovery_jobs ?? queue.recovery_pending ?? 0) : null;
      $('queue-recovery-note').textContent = !databaseAvailable ? 'Verification records are unavailable while the database probe is failing.' : recoveryCount > 0 ? recoveryCount.toLocaleString()+' records still need recovery. Their age measures unresolved work in the database, not live queue delay. Legacy records can remain after the original message is gone.' : 'Database records track verification attempts separately from queue messages. Record age is not a measurement of live queue delay.';
      const providers = $('provider-status');
      providers.replaceChildren();
      const observations = Array.isArray(data.providers) ? data.providers : [];
      const grouped = new Map();
      observations.forEach(item => {
        const key = item.route || item.name || item.provider || 'Provider';
        const record = grouped.get(key) || {requests:0,errors:0};
        record.requests += Number(item.requests || 0);
        if (Number(item.status_class) >= 4) record.errors += Number(item.requests || 0);
        grouped.set(key,record);
      });
      if (!grouped.size) providers.append(node('p','No recent provider observations. Availability is unknown.','quiet'));
      grouped.forEach((record,name) => {
        const row = node('div',null,'provider-row');
        const detail = node('div');
        detail.append(node('strong',name),node('p',record.requests+' attempts · '+record.errors+' failed in the recorded window'));
        row.append(detail,badge(record.errors ? 'Failures observed' : 'Successful observations',record.errors ? 'partial' : 'ready'));
        providers.append(row);
      });
    } catch(e) {
      $('service-status-title').textContent = 'Status unavailable';
      delete $('service-status-title').parentElement.parentElement.dataset.state;
      $('status-checked').textContent = 'A current status response could not be read.';
      ['dependency-status','service-metrics','provider-status','queue-live-metrics','verification-metrics'].forEach(id => $(id).replaceChildren());
      $('queue-probe-note').textContent = 'No current queue measurement is available.';
      $('queue-recovery-note').textContent = 'No current verification record summary is available.';
      message($('status-error'),e.name === 'AbortError' ? 'The status check timed out. Please try again.' : e.message,true);
    } finally {
      clearTimeout(timer);
      $('refresh-status').disabled = false;
    }
  }
  $('refresh-status').addEventListener('click',refreshStatus);
  refreshStatus();
}
`;
