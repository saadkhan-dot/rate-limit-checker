const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeTest } = require('../test-analyzer');

function makeEntry(index, statusCode, headers = {}, extra = {}) {
  return {
    index,
    timestamp: `2026-11-27T00:00:0${index}.000Z`,
    statusCode,
    responseTimeMs: 25,
    rateLimited: statusCode === 429,
    headers,
    error: statusCode !== null && statusCode >= 400 ? `HTTP ${statusCode}` : null,
    ...extra,
  };
}

// ============================================================================
// Event Aggregation & Chronological First-Event Tests
// ============================================================================

test('MVP 4.3A: single 429 after 200s -> rate_limit_confirmed with accurate first events', () => {
  const res = analyzeTest([
    makeEntry(1, 200, { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '2' }),
    makeEntry(2, 200, { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '1' }),
    makeEntry(3, 429, { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '0', 'retry-after': '30' }),
  ]);

  assert.equal(res.conclusion, 'rate_limit_confirmed');
  assert.equal(res.confidence, 'high');
  assert.equal(res.totalAnalyzed, 3);
  assert.equal(res.confirmedEvents, 1);
  assert.equal(res.possibleEvents, 0);
  assert.equal(res.firstDetectedEvent.index, 3);
  assert.equal(res.firstConfirmedEvent.index, 3);
  assert.equal(res.firstPossibleEvent, null);
  assert.equal(res.quotaTrend, 'decreasing');
  assert.equal(res.quotaObservations.length, 3);
});

test('MVP 4.3A: multiple 429 responses count all confirmed events and pick first', () => {
  const res = analyzeTest([
    makeEntry(1, 429, { 'retry-after': '10' }),
    makeEntry(2, 429, { 'retry-after': '20' }),
  ]);

  assert.equal(res.confirmedEvents, 2);
  assert.equal(res.firstConfirmedEvent.index, 1);
  assert.equal(res.firstDetectedEvent.index, 1);
});

test('MVP 4.3A: possible throttling only -> possible_throttling_detected (medium)', () => {
  const res = analyzeTest([
    makeEntry(1, 200, {}),
    makeEntry(2, 503, { 'retry-after': '60' }),
  ]);

  assert.equal(res.conclusion, 'possible_throttling_detected');
  assert.equal(res.confidence, 'medium');
  assert.equal(res.confirmedEvents, 0);
  assert.equal(res.possibleEvents, 1);
  assert.equal(res.firstDetectedEvent.index, 2);
  assert.equal(res.firstPossibleEvent.index, 2);
  assert.equal(res.firstConfirmedEvent, null);
});

test('MVP 4.3A: possible throttling preceding 429 sets firstDetectedEvent to earlier possible event', () => {
  const res = analyzeTest([
    makeEntry(1, 200, {}),
    makeEntry(2, 403, { 'x-ratelimit-remaining': '0' }),
    makeEntry(3, 429, { 'retry-after': '15' }),
  ]);

  assert.equal(res.conclusion, 'rate_limit_confirmed');
  assert.equal(res.confirmedEvents, 1);
  assert.equal(res.possibleEvents, 1);
  assert.equal(res.firstDetectedEvent.index, 2);
  assert.equal(res.firstDetectedEvent.classification, 'possible_throttling');
  assert.equal(res.firstPossibleEvent.index, 2);
  assert.equal(res.firstConfirmedEvent.index, 3);
});

// ============================================================================
// Quota Trend Tests
// ============================================================================

test('MVP 4.3A: quotaTrend detects decreasing, stable, increasing, mixed, none, and single_observation', () => {
  const mkQuota = vals => vals.map((v, i) => makeEntry(i + 1, 200, { 'ratelimit-remaining': String(v) }));

  assert.equal(analyzeTest(mkQuota([100, 80, 60])).quotaTrend, 'decreasing');
  assert.equal(analyzeTest(mkQuota([100, 100, 100])).quotaTrend, 'stable');
  assert.equal(analyzeTest(mkQuota([20, 30, 40])).quotaTrend, 'increasing');
  assert.equal(analyzeTest(mkQuota([50, 20, 40, 10])).quotaTrend, 'mixed');
  assert.equal(analyzeTest(mkQuota([50])).quotaTrend, 'single_observation');
  assert.equal(analyzeTest([makeEntry(1, 200, {})]).quotaTrend, 'none');
});

test('MVP 4.3A: conflicting remaining values are excluded from quotaTrend and keep warnings', () => {
  const res = analyzeTest([
    makeEntry(1, 200, { 'ratelimit-remaining': '10' }),
    makeEntry(2, 200, { 'ratelimit-remaining': '8', 'x-ratelimit-remaining': '2' }),
    makeEntry(3, 200, { 'ratelimit-remaining': '6' }),
  ]);

  assert.equal(res.quotaObservations.length, 2);
  assert.deepEqual(res.quotaObservations.map(o => o.remaining), [10, 6]);
  assert.equal(res.quotaTrend, 'decreasing');
  assert.ok(res.warnings.some(w => w.index === 2 && w.code === 'conflicting_header_values'));
});

// ============================================================================
// Conclusions & Edge Cases
// ============================================================================

test('MVP 4.3A: quota observed without throttling -> quota_observed_no_rate_limit', () => {
  const res = analyzeTest([
    makeEntry(1, 200, { 'ratelimit-limit': '100', 'ratelimit-reset': '60' }),
  ]);

  assert.equal(res.conclusion, 'quota_observed_no_rate_limit');
  assert.equal(res.confidence, 'high');
  assert.equal(res.quotaTrend, 'none');
});

test('MVP 4.3A: clean HTTP responses without signals -> no_rate_limit_signals (high)', () => {
  const res = analyzeTest([
    makeEntry(1, 200, {}),
    makeEntry(2, 200, {}),
  ]);

  assert.equal(res.conclusion, 'no_rate_limit_signals');
  assert.equal(res.confidence, 'high');
});

test('MVP 4.3A: network failures only, empty results, and malformed headers only -> insufficient_evidence (low)', () => {
  const netOnly = analyzeTest([
    makeEntry(1, null, {}, { error: 'Request timed out' }),
    makeEntry(2, null, {}, { error: 'connect ECONNREFUSED' }),
  ]);
  assert.equal(netOnly.conclusion, 'insufficient_evidence');
  assert.equal(netOnly.confidence, 'low');

  const empty = analyzeTest([]);
  assert.equal(empty.conclusion, 'insufficient_evidence');
  assert.equal(empty.confidence, 'low');
  assert.equal(empty.totalAnalyzed, 0);

  const malformed = analyzeTest([
    makeEntry(1, 200, { 'x-ratelimit-remaining': 'bad', 'retry-after': '-1' }),
  ]);
  assert.equal(malformed.conclusion, 'insufficient_evidence');
  assert.equal(malformed.confidence, 'low');
  assert.equal(malformed.warnings.length, 2);
});

test('MVP 4.3A: mixed valid responses and network errors -> no_rate_limit_signals (medium)', () => {
  const res = analyzeTest([
    makeEntry(1, 200, {}),
    makeEntry(2, null, {}, { error: 'Request timed out' }),
  ]);

  assert.equal(res.conclusion, 'no_rate_limit_signals');
  assert.equal(res.confidence, 'medium');
});

test('MVP 4.3A: 429 with missing headers preserves missing_rate_limit_headers warning with index', () => {
  const res = analyzeTest([makeEntry(1, 429, {})]);
  assert.equal(res.conclusion, 'rate_limit_confirmed');
  assert.ok(res.warnings.some(w => w.index === 1 && w.code === 'missing_rate_limit_headers'));
});

// ============================================================================
// Lifecycle, Determinism, Immutability & Unexpected Inputs
// ============================================================================

test('MVP 4.3A: handles running, completed, and stopped tests with appropriate limitations', () => {
  const running = analyzeTest({
    status: 'running',
    results: [makeEntry(1, 200, { 'ratelimit-remaining': '5' })],
  });
  assert.equal(running.conclusion, 'quota_observed_no_rate_limit');
  assert.ok(running.limitations.some(l => l.includes('still running')));

  const stopped = analyzeTest({
    status: 'stopped',
    results: [
      makeEntry(1, 200, {}),
      makeEntry(2, null, {}, { error: 'Request stopped by user' }),
    ],
  });
  assert.equal(stopped.conclusion, 'no_rate_limit_signals');
  assert.ok(stopped.limitations.some(l => l.includes('stopped before completing')));

  const completed = analyzeTest({
    status: 'completed',
    results: [makeEntry(1, 200, {}), makeEntry(2, 200, {})],
  });
  assert.equal(completed.conclusion, 'no_rate_limit_signals');
  assert.equal(completed.limitations.some(l => l.includes('stopped') || l.includes('running')), false);
});

test('MVP 4.3A: deterministic repeated analysis and input immutability', () => {
  const testObj = {
    status: 'completed',
    results: [
      makeEntry(1, 200, { 'RateLimit-Remaining': '5' }),
      makeEntry(2, 429, { 'Retry-After': '10' }),
    ],
  };
  const snapshot = JSON.stringify(testObj);

  const a = analyzeTest(testObj);
  const b = analyzeTest(testObj);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(testObj), snapshot);
});

test('MVP 4.3A: handles malformed response entries, missing status codes, and unexpected inputs safely', () => {
  for (const bad of [null, undefined, 'str', 123, {}]) {
    const res = analyzeTest(bad);
    assert.equal(res.conclusion, 'insufficient_evidence');
    assert.equal(res.totalAnalyzed, 0);
  }

  const withMalformedEntries = analyzeTest([null, undefined, { headers: { 'x-ratelimit-remaining': '4' } }]);
  assert.equal(withMalformedEntries.totalAnalyzed, 3);
  assert.equal(withMalformedEntries.conclusion, 'quota_observed_no_rate_limit');
});
