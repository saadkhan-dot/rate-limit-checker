const form = document.getElementById('form');
const start = document.getElementById('start');
const stop = document.getElementById('stop');
const results = document.getElementById('results');
const message = document.getElementById('message');

let currentId = null;
let pollHandle = null;

function clearPoll() {
  if (pollHandle !== null) {
    clearTimeout(pollHandle);
    pollHandle = null;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function fmtMs(val) {
  return typeof val === 'number' && Number.isFinite(val) ? `${val} ms` : '—';
}

function fmtPct(val) {
  return typeof val === 'number' && Number.isFinite(val) ? `${val}%` : '—';
}

function fmtVal(val) {
  return val !== null && val !== undefined && val !== '' ? String(val) : '—';
}

function kvRow(label, value) {
  return `<div class="kv"><span>${escapeHtml(label)}</span><strong>${escapeHtml(fmtVal(value))}</strong></div>`;
}

form.addEventListener('submit', async e => {
  e.preventDefault();
  message.textContent = '';
  start.disabled = true;

  const submittedUrl = document.getElementById('url').value;
  const payload = {
    url: submittedUrl,
    requestCount: Number(document.getElementById('count').value),
    intervalSeconds: Number(document.getElementById('interval').value),
  };

  try {
    const r = await fetch('/api/tests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(data.error || 'Could not start test');
    }

    clearPoll();
    currentId = data.id;
    results.classList.remove('hidden');
    document.getElementById('testmeta').textContent = submittedUrl;
    document.getElementById('rows').innerHTML = '';
    document.getElementById('reason').textContent = '';
    stop.disabled = false;
    poll();
  } catch (err) {
    message.textContent = err.message;
    start.disabled = false;
  }
});

stop.addEventListener('click', async () => {
  if (!currentId) return;
  stop.disabled = true;
  try {
    await fetch(`/api/tests/${currentId}/stop`, { method: 'POST' });
  } catch {}
});

async function poll() {
  if (!currentId) return;
  const targetId = currentId;
  clearPoll();

  try {
    const r = await fetch(`/api/tests/${targetId}`);
    if (targetId !== currentId) return;

    const data = await r.json().catch(() => ({}));
    if (targetId !== currentId) return;

    if (!r.ok) {
      throw new Error(data.error || `Unable to retrieve test status (HTTP ${r.status}).`);
    }

    render(data);

    if (data.status === 'running') {
      pollHandle = setTimeout(poll, 1000);
    } else {
      clearPoll();
      start.disabled = false;
      stop.disabled = true;
      currentId = null;
    }
  } catch (err) {
    if (targetId !== currentId) return;
    clearPoll();
    document.getElementById('status').textContent = err.message || 'Unable to refresh test status.';
    start.disabled = false;
    stop.disabled = true;
    currentId = null;
  }
}

function conclusionMeta(conclusion) {
  switch (conclusion) {
    case 'rate_limit_confirmed':
      return { label: 'Rate limit confirmed (HTTP 429)', cls: 'confirmed' };
    case 'possible_throttling_detected':
      return { label: 'Possible throttling detected', cls: 'possible' };
    case 'quota_observed_no_rate_limit':
      return { label: 'Quota headers observed (no throttling)', cls: 'quota' };
    case 'no_rate_limit_signals':
      return { label: 'No rate-limit signals observed', cls: 'neutral' };
    default:
      return { label: 'Insufficient evidence', cls: 'neutral' };
  }
}

function formatEvent(ev) {
  if (!ev) return 'None';
  return `#${ev.index} (HTTP ${ev.statusCode ?? 'ERR'}, ${ev.classification})`;
}

function renderAnalysis(analysis) {
  const box = document.getElementById('analysisBox');
  if (!analysis || typeof analysis !== 'object') {
    box.innerHTML = '<p class="muted">No analysis available.</p>';
    return;
  }

  const meta = conclusionMeta(analysis.conclusion);
  const observations = Array.isArray(analysis.quotaObservations) ? analysis.quotaObservations : [];
  const warnings = Array.isArray(analysis.warnings) ? analysis.warnings : [];
  const limitations = Array.isArray(analysis.limitations) ? analysis.limitations : [];

  const obsText = observations.length
    ? observations.map(o => `#${o.index}: ${o.remaining}${o.limit != null ? `/${o.limit}` : ''}`).join(', ')
    : 'None';

  box.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
      <span class="badge ${meta.cls}">${escapeHtml(meta.label)}</span>
      <span class="muted">Confidence: <strong>${escapeHtml(fmtVal(analysis.confidence))}</strong></span>
    </div>
    <div class="grid-2">
      <div>
        ${kvRow('Confirmed events', analysis.confirmedEvents ?? 0)}
        ${kvRow('Possible events', analysis.possibleEvents ?? 0)}
        ${kvRow('First detected event', formatEvent(analysis.firstDetectedEvent))}
      </div>
      <div>
        ${kvRow('First confirmed event', formatEvent(analysis.firstConfirmedEvent))}
        ${kvRow('First possible event', formatEvent(analysis.firstPossibleEvent))}
        ${kvRow('Quota trend', analysis.quotaTrend)}
      </div>
    </div>
    <div class="kv" style="margin-top:6px;">
      <span>Quota observations</span>
      <strong>${escapeHtml(obsText)}</strong>
    </div>
    ${warnings.length ? `<h4 style="margin-top:12px;">Warnings</h4><ul class="list">${warnings.map(w => `<li>${escapeHtml(w.index != null ? `#${w.index}: ${w.message || w.code}` : (w.message || w.code))}</li>`).join('')}</ul>` : ''}
    ${limitations.length ? `<h4 style="margin-top:12px;">Limitations</h4><ul class="list">${limitations.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : ''}
  `;
}

function renderMetrics(metrics) {
  const perfBox = document.getElementById('perfBox');
  const metricsBox = document.getElementById('metricsBox');
  if (!metrics || typeof metrics !== 'object') {
    perfBox.innerHTML = '<p class="muted">No performance metrics available.</p>';
    metricsBox.innerHTML = '<p class="muted">No extended metrics available.</p>';
    return;
  }

  const perf = metrics.performance || {};
  perfBox.innerHTML = `
    <div class="stat"><small>HTTP samples</small><strong>${escapeHtml(fmtVal(perf.httpSampleCount ?? 0))}</strong></div>
    <div class="stat"><small>Avg HTTP</small><strong>${escapeHtml(fmtMs(perf.avgHttpMs))}</strong></div>
    <div class="stat"><small>Min HTTP</small><strong>${escapeHtml(fmtMs(perf.minHttpMs))}</strong></div>
    <div class="stat"><small>Max HTTP</small><strong>${escapeHtml(fmtMs(perf.maxHttpMs))}</strong></div>
    <div class="stat"><small>Median (p50)</small><strong>${escapeHtml(fmtMs(perf.medianHttpMs))}</strong></div>
    <div class="stat"><small>Spread</small><strong>${escapeHtml(fmtMs(perf.spreadMs))}</strong></div>
    <div class="stat"><small>Latency drift</small><strong>${escapeHtml(fmtMs(perf.latencyDriftMs))}</strong></div>
  `;

  const req = metrics.requests || {};
  const rl = metrics.rateLimit || {};
  const quota = metrics.quota || {};
  const rel = metrics.reliability || {};

  const statusDist = req.statusDistribution && Object.keys(req.statusDistribution).length
    ? Object.entries(req.statusDistribution).map(([code, n]) => `${code}: ${n}`).join(', ')
    : 'None';
  const relWarnings = Array.isArray(rel.warnings) ? rel.warnings : [];

  metricsBox.innerHTML = `
    <div class="subpanel">
      <h4>Requests</h4>
      ${kvRow('Planned / Executed', `${req.planned ?? 0} / ${req.executed ?? 0}`)}
      ${kvRow('Active / Cancelled', `${req.active ?? 0} / ${req.cancelled ?? 0}`)}
      ${kvRow('Successful / Failed', `${req.successful ?? 0} / ${req.failed ?? 0}`)}
      ${kvRow('Timed out / Transport errors', `${req.timedOut ?? 0} / ${req.transportErrors ?? 0}`)}
      ${kvRow('Completion ratio', fmtPct(req.completionRatio))}
      ${kvRow('Status distribution', statusDist)}
    </div>
    <div class="subpanel">
      <h4>Rate-Limit &amp; Quota</h4>
      ${kvRow('Confirmed / Possible events', `${rl.confirmedEvents ?? 0} / ${rl.possibleEvents ?? 0}`)}
      ${kvRow('Requests before first confirmed', rl.requestsBeforeFirstConfirmed ?? 'None')}
      ${kvRow('Requests before first possible', rl.requestsBeforeFirstPossible ?? 'None')}
      ${kvRow('Confirmed rate (active)', fmtPct(rl.confirmedRate))}
      ${kvRow('Quota observations / Coverage', `${quota.observationCount ?? 0} (${fmtPct(quota.coverageRate)})`)}
      ${kvRow('Quota delta / Trend', `${quota.delta ?? '—'} (${fmtVal(quota.trend)})`)}
    </div>
    <div class="subpanel" style="grid-column: 1 / -1;">
      <h4>Reliability</h4>
      <div class="grid-2">
        <div>
          ${kvRow('Active sample count', rel.sampleCount ?? 0)}
          ${kvRow('Sufficient samples (>= 3)', rel.hasSufficientSamples ? 'Yes' : 'No')}
        </div>
        <div>
          ${kvRow('Timeout rate', fmtPct(rel.timeoutRate))}
          ${kvRow('Transport error rate', fmtPct(rel.transportErrorRate))}
        </div>
      </div>
      ${relWarnings.length ? `<ul class="list">${relWarnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
    </div>
  `;
}

function render(t) {
  if (t.url) {
    document.getElementById('testmeta').textContent = t.url;
  }

  const s = t.summary || {};
  document.getElementById('total').textContent = s.total ?? 0;
  document.getElementById('success').textContent = s.successful ?? 0;
  document.getElementById('failed').textContent = s.failed ?? 0;
  document.getElementById('limited').textContent = s.rateLimitEvents ?? 0;
  document.getElementById('successRate').textContent = fmtPct(s.successRate);
  document.getElementById('avg').textContent = fmtMs(s.avgResponseTimeMs);
  document.getElementById('minMs').textContent = fmtMs(s.minResponseTimeMs);
  document.getElementById('maxMs').textContent = fmtMs(s.maxResponseTimeMs);

  const pct = t.requestCount ? Math.min(100, (t.progress / t.requestCount) * 100) : 0;
  document.getElementById('bar').style.width = `${pct}%`;
  document.getElementById('status').textContent = `Status: ${t.status ?? 'unknown'} · ${t.progress ?? 0}/${t.requestCount ?? 0} requests completed`;
  document.getElementById('reason').textContent = t.stopReason || '';

  renderAnalysis(t.analysis);
  renderMetrics(t.metrics);

  document.getElementById('rows').innerHTML = (t.results || []).map(x => {
    const headers = Object.entries(x.headers || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
    const statusClass = x.rateLimited ? 'bad' : x.statusCode && x.statusCode < 400 ? 'ok' : 'bad';
    const timeText = x.timestamp ? new Date(x.timestamp).toLocaleTimeString() : '—';
    return `<tr>
      <td>${escapeHtml(x.index ?? '—')}</td>
      <td class="${statusClass}">${escapeHtml(x.statusCode ?? 'ERR')}${x.rateLimited ? ' · 429' : ''}</td>
      <td>${escapeHtml(fmtMs(x.responseTimeMs))}</td>
      <td>${escapeHtml(headers || '—')}</td>
      <td>${escapeHtml(x.error || '—')}</td>
      <td>${escapeHtml(timeText)}</td>
    </tr>`;
  }).join('');
}
