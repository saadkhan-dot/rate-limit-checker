const { parseRateLimitHeaders } = require('./signal-parser');
const { classifyResponse } = require('./signal-classifier');

function computeQuotaTrend(observations) {
  if (observations.length === 0) return 'none';
  if (observations.length === 1) return 'single_observation';

  let hasDecrease = false;
  let hasIncrease = false;

  for (let i = 1; i < observations.length; i++) {
    const delta = observations[i].remaining - observations[i - 1].remaining;
    if (delta < 0) hasDecrease = true;
    else if (delta > 0) hasIncrease = true;
  }

  if (hasDecrease && hasIncrease) return 'mixed';
  if (hasDecrease) return 'decreasing';
  if (hasIncrease) return 'increasing';
  return 'stable';
}

function toEventRecord(entry, index, classification) {
  return {
    index,
    timestamp: typeof entry?.timestamp === 'string' ? entry.timestamp : null,
    classification: classification.classification,
    statusCode: typeof entry?.statusCode === 'number' ? entry.statusCode : null,
  };
}

/**
 * Pure, deterministic test-level signal analyzer.
 * Accepts a test object ({ results, status }) or a results array directly.
 * Does not mutate inputs.
 */
function analyzeTest(input, options = {}) {
  let rawResults = [];
  let testStatus = null;

  if (Array.isArray(input)) {
    rawResults = input;
  } else if (input && typeof input === 'object') {
    if (Array.isArray(input.results)) rawResults = input.results;
    if (typeof input.status === 'string') testStatus = input.status;
  }

  // Sort shallow copy chronologically by numeric index when available, preserving array order on ties.
  const ordered = rawResults.map((entry, pos) => ({ entry, pos }));
  ordered.sort((a, b) => {
    const ai = typeof a.entry?.index === 'number' && Number.isFinite(a.entry.index) ? a.entry.index : a.pos + 1;
    const bi = typeof b.entry?.index === 'number' && Number.isFinite(b.entry.index) ? b.entry.index : b.pos + 1;
    return ai !== bi ? ai - bi : a.pos - b.pos;
  });

  let confirmedEvents = 0;
  let possibleEvents = 0;
  let headersObservedCount = 0;
  let noSignalsCount = 0;
  let insufficientCount = 0;

  let firstDetectedEvent = null;
  let firstConfirmedEvent = null;
  let firstPossibleEvent = null;

  const quotaObservations = [];
  const evidence = [];
  const warnings = [];

  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i].entry;
    const index = typeof entry?.index === 'number' && Number.isFinite(entry.index) ? entry.index : i + 1;
    const timestamp = typeof entry?.timestamp === 'string' ? entry.timestamp : null;

    const parsed = parseRateLimitHeaders(entry && typeof entry === 'object' ? entry.headers : null, options);
    const classified = classifyResponse(entry, parsed);

    for (const w of classified.warnings) {
      warnings.push({ index, ...w });
    }

    if (classified.classification === 'confirmed_rate_limit') {
      confirmedEvents += 1;
      const ev = toEventRecord(entry, index, classified);
      if (!firstConfirmedEvent) firstConfirmedEvent = ev;
      if (!firstDetectedEvent) firstDetectedEvent = ev;
      evidence.push({
        index,
        classification: classified.classification,
        statusCode: ev.statusCode,
        signals: classified.evidence,
      });
    } else if (classified.classification === 'possible_throttling') {
      possibleEvents += 1;
      const ev = toEventRecord(entry, index, classified);
      if (!firstPossibleEvent) firstPossibleEvent = ev;
      if (!firstDetectedEvent) firstDetectedEvent = ev;
      evidence.push({
        index,
        classification: classified.classification,
        statusCode: ev.statusCode,
        signals: classified.evidence,
      });
    } else if (classified.classification === 'headers_observed') {
      headersObservedCount += 1;
    } else if (classified.classification === 'no_signals') {
      noSignalsCount += 1;
    } else {
      insufficientCount += 1;
    }

    const hasRemainingConflict = parsed.conflicts.some(c => c.field === 'remaining');
    if (parsed.remaining && !hasRemainingConflict) {
      const obs = {
        index,
        remaining: parsed.remaining.value,
        source: parsed.remaining.source,
      };
      if (parsed.limit) obs.limit = parsed.limit.value;
      if (parsed.reset) obs.reset = parsed.reset.value;
      if (timestamp) obs.timestamp = timestamp;
      quotaObservations.push(obs);
    }
  }

  const totalAnalyzed = ordered.length;
  const quotaTrend = computeQuotaTrend(quotaObservations);

  let conclusion;
  let confidence;

  if (confirmedEvents > 0) {
    conclusion = 'rate_limit_confirmed';
    confidence = 'high';
  } else if (possibleEvents > 0) {
    conclusion = 'possible_throttling_detected';
    confidence = 'medium';
  } else if (headersObservedCount > 0) {
    conclusion = 'quota_observed_no_rate_limit';
    const hasQualityWarnings = warnings.some(
      w => w.code === 'conflicting_header_values' || w.code === 'invalid_header_value' || w.code === 'ambiguous_http_evidence'
    );
    confidence = hasQualityWarnings ? 'medium' : 'high';
  } else if (noSignalsCount === 0) {
    conclusion = 'insufficient_evidence';
    confidence = 'low';
  } else {
    conclusion = 'no_rate_limit_signals';
    confidence = insufficientCount > 0 ? 'medium' : 'high';
  }

  const limitations = [];
  if (testStatus === 'stopped') {
    limitations.push('Test was stopped before completing all planned requests; analysis reflects partial results.');
  } else if (testStatus === 'running') {
    limitations.push('Test is still running; analysis reflects partial results.');
  } else if (testStatus === 'error') {
    limitations.push('Test terminated due to an error; analysis reflects partial results.');
  }

  if (quotaObservations.length === 0) {
    limitations.push('No valid remaining-quota metadata was available.');
  } else if (quotaObservations.length === 1) {
    limitations.push('Only one valid remaining-quota observation was recorded; too few points to establish a trend.');
  }

  limitations.push('Sequential testing at the configured interval does not measure concurrent burst rate limits.');

  return {
    conclusion,
    confidence,
    totalAnalyzed,
    confirmedEvents,
    possibleEvents,
    firstDetectedEvent,
    firstConfirmedEvent,
    firstPossibleEvent,
    quotaTrend,
    quotaObservations,
    evidence,
    warnings,
    limitations,
  };
}

module.exports = { analyzeTest };
