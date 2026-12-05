const { summary } = require('./request-engine');
const { analyzeTest } = require('./test-analyzer');

function isCancelledEntry(r) {
  return Boolean(r && (r.cancelled === true || r.error === 'Request stopped by user'));
}

function orderByIndex(entries) {
  return entries
    .map((entry, pos) => ({ entry, pos }))
    .sort((a, b) => {
      const ai = typeof a.entry?.index === 'number' && Number.isFinite(a.entry.index) ? a.entry.index : a.pos + 1;
      const bi = typeof b.entry?.index === 'number' && Number.isFinite(b.entry.index) ? b.entry.index : b.pos + 1;
      return ai !== bi ? ai - bi : a.pos - b.pos;
    })
    .map(item => item.entry);
}

/**
 * Computes pure, deterministic numerical metrics from a test object and optional
 * precomputed analysis. Does not mutate inputs.
 */
function computeMetrics(test, analysis = null) {
  const isObj = Boolean(test && typeof test === 'object' && !Array.isArray(test));
  const rawResults = Array.isArray(test)
    ? test
    : (isObj && Array.isArray(test.results) ? test.results : []);

  const validResults = rawResults.filter(r => r && typeof r === 'object' && !Array.isArray(r));
  const planned = isObj && typeof test.requestCount === 'number' && Number.isInteger(test.requestCount) && test.requestCount > 0
    ? test.requestCount
    : 0;
  const testStatus = isObj && typeof test.status === 'string' ? test.status : null;

  const baseSummary = summary(validResults);
  const executed = validResults.length;
  const successful = baseSummary.successful;
  const failed = baseSummary.failed;
  const active = successful + failed;
  const cancelled = Math.max(0, executed - active);

  const activeEntries = validResults.filter(r => !isCancelledEntry(r));
  const timedOut = activeEntries.filter(r => r.statusCode === null && r.error === 'Request timed out').length;
  const transportErrors = activeEntries.filter(r => r.statusCode === null && r.error !== 'Request timed out').length;
  const completionRatio = planned > 0 ? Math.round((executed / planned) * 100) : 0;

  const statusDistribution = {};
  for (const r of validResults) {
    if (typeof r.statusCode === 'number' && Number.isFinite(r.statusCode)) {
      const code = String(r.statusCode);
      statusDistribution[code] = (statusDistribution[code] || 0) + 1;
    }
  }

  // Performance metrics over actual HTTP responses only (statusCode !== null)
  const orderedActive = orderByIndex(activeEntries);
  const httpEntries = orderedActive.filter(r => typeof r.statusCode === 'number' && Number.isFinite(r.statusCode));
  const httpTimes = httpEntries
    .map(r => r.responseTimeMs)
    .filter(t => typeof t === 'number' && Number.isFinite(t) && t >= 0);

  const httpSampleCount = httpTimes.length;
  let avgHttpMs = null;
  let minHttpMs = null;
  let maxHttpMs = null;
  let medianHttpMs = null;
  let spreadMs = null;
  let latencyDriftMs = null;

  if (httpSampleCount > 0) {
    avgHttpMs = Math.round(httpTimes.reduce((a, b) => a + b, 0) / httpSampleCount);
    const sorted = [...httpTimes].sort((a, b) => a - b);
    minHttpMs = sorted[0];
    maxHttpMs = sorted[httpSampleCount - 1];
    const mid = Math.floor(httpSampleCount / 2);
    medianHttpMs = httpSampleCount % 2 === 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;

    if (httpSampleCount >= 2) {
      spreadMs = maxHttpMs - minHttpMs;
      latencyDriftMs = httpTimes[httpSampleCount - 1] - httpTimes[0];
    }
  }

  // Rate-limit & quota metrics reusing analyzeTest()
  const effectiveAnalysis = analysis && typeof analysis === 'object' && !Array.isArray(analysis)
    ? analysis
    : analyzeTest(isObj ? test : validResults);

  const confirmedEvents = typeof effectiveAnalysis.confirmedEvents === 'number' ? effectiveAnalysis.confirmedEvents : 0;
  const possibleEvents = typeof effectiveAnalysis.possibleEvents === 'number' ? effectiveAnalysis.possibleEvents : 0;
  const requestsBeforeFirstConfirmed = effectiveAnalysis.firstConfirmedEvent && typeof effectiveAnalysis.firstConfirmedEvent.index === 'number'
    ? Math.max(0, effectiveAnalysis.firstConfirmedEvent.index - 1)
    : null;
  const requestsBeforeFirstPossible = effectiveAnalysis.firstPossibleEvent && typeof effectiveAnalysis.firstPossibleEvent.index === 'number'
    ? Math.max(0, effectiveAnalysis.firstPossibleEvent.index - 1)
    : null;
  const confirmedRate = active > 0 ? Math.round((confirmedEvents / active) * 100) : 0;

  const observations = Array.isArray(effectiveAnalysis.quotaObservations) ? effectiveAnalysis.quotaObservations : [];
  const observationCount = observations.length;
  const httpResponseCount = httpEntries.length;
  const coverageRate = httpResponseCount > 0
    ? Math.min(100, Math.round((observationCount / httpResponseCount) * 100))
    : 0;
  const delta = observationCount >= 2
    ? observations[observationCount - 1].remaining - observations[0].remaining
    : null;
  const trend = typeof effectiveAnalysis.quotaTrend === 'string' ? effectiveAnalysis.quotaTrend : 'none';

  // Reliability metrics (hasSufficientSamples is a basic operational threshold, not statistical significance)
  const sampleCount = active;
  const timeoutRate = active > 0 ? Math.round((timedOut / active) * 100) : 0;
  const transportErrorRate = active > 0 ? Math.round((transportErrors / active) * 100) : 0;
  const hasSufficientSamples = active >= 3;

  const warnings = [];
  if (testStatus === 'running') {
    warnings.push('Test is still running; metrics reflect partial results.');
  } else if (testStatus === 'stopped' || (planned > 0 && executed < planned && confirmedEvents === 0)) {
    warnings.push('Test ended before completing all planned requests.');
  }
  if (confirmedEvents > 0 && (testStatus === 'rate_limited' || (planned > 0 && executed < planned))) {
    warnings.push('Test stopped after confirmed HTTP 429; confirmedRate reflects early termination rather than steady-state frequency.');
  }
  if (!hasSufficientSamples) {
    warnings.push('Fewer than 3 active requests were recorded; percentages and aggregates may not be representative.');
  }
  if (httpSampleCount === 0) {
    warnings.push('No valid HTTP responses were available for latency calculations.');
  } else if (httpSampleCount === 1) {
    warnings.push('Only one HTTP latency sample was recorded; spreadMs and latencyDriftMs could not be calculated.');
  }
  if (Array.isArray(effectiveAnalysis.warnings) && effectiveAnalysis.warnings.some(w => w && w.code === 'conflicting_header_values')) {
    warnings.push('Conflicting quota headers were excluded from quota metrics.');
  }
  if (httpResponseCount > 0 && observationCount === 0) {
    warnings.push('No valid remaining-quota metadata was available.');
  }
  if (timedOut > 0 || transportErrors > 0) {
    warnings.push('Timeouts or transport errors occurred during the test.');
  }

  return {
    requests: {
      planned,
      executed,
      active,
      successful,
      failed,
      cancelled,
      timedOut,
      transportErrors,
      completionRatio,
      statusDistribution,
    },
    performance: {
      httpSampleCount,
      avgHttpMs,
      minHttpMs,
      maxHttpMs,
      medianHttpMs,
      spreadMs,
      latencyDriftMs,
    },
    rateLimit: {
      confirmedEvents,
      possibleEvents,
      requestsBeforeFirstConfirmed,
      requestsBeforeFirstPossible,
      confirmedRate,
    },
    quota: {
      observationCount,
      coverageRate,
      delta,
      trend,
    },
    reliability: {
      sampleCount,
      timeoutRate,
      transportErrorRate,
      hasSufficientSamples,
      warnings,
    },
  };
}

module.exports = { computeMetrics };
