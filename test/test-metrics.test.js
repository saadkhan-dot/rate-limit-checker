const test = require('node:test');
const assert = require('node:assert/strict');
const { computeMetrics } = require('../test-metrics');
const { analyzeTest } = require('../test-analyzer');

function entry(index, statusCode, responseTimeMs, headers = {}, error = null) {
  return {
    index,
    timestamp: `2026-11-27T00:00:0${index}.000Z`,
    statusCode,
    responseTimeMs,
    rateLimited: statusCode === 429,
    headers,
    error: error ?? (statusCode !== null && statusCode >= 400 ? `HTTP ${statusCode}` : null),
  };
}

// ============================================================================
// Request Metrics
// ============================================================================

test('MVP 5.1: request metrics for normal completed test with mixed status codes', () => {
  const t = {
    status: 'completed',
    requestCount: 4,
    results: [
      entry(1, 200, 40),
      entry(2, 302, 60),
      entry(3, 403, 50),
      entry(4, 500, 90),
    ],
  };

  const m = computeMetrics(t);
  assert.deepEqual(m.requests, {
    planned: 4,
    executed: 4,
    active: 4,
    successful: 2,
    failed: 2,
    cancelled: 0,
    timedOut: 0,
    transportErrors: 0,
    completionRatio: 100,
    statusDistribution: { '200': 1, '302': 1, '403': 1, '500': 1 },
  });
});

test('MVP 5.1: empty results, invalid planned count, and cancelled-only requests', () => {
  const empty = computeMetrics({ status: 'completed', requestCount: 0, results: [] });
  assert.equal(empty.requests.planned, 0);
  assert.equal(empty.requests.executed, 0);
  assert.equal(empty.requests.active, 0);
  assert.equal(empty.requests.completionRatio, 0);
  assert.deepEqual(empty.requests.statusDistribution, {});

  const cancelledOnly = computeMetrics({
    status: 'stopped',
    requestCount: 3,
    results: [entry(1, null, 5, {}, 'Request stopped by user')],
  });
  assert.equal(cancelledOnly.requests.planned, 3);
  assert.equal(cancelledOnly.requests.executed, 1);
  assert.equal(cancelledOnly.requests.active, 0);
  assert.equal(cancelledOnly.requests.cancelled, 1);
  assert.equal(cancelledOnly.requests.completionRatio, 33);
  assert.equal(cancelledOnly.rateLimit.confirmedRate, 0);
  assert.equal(cancelledOnly.reliability.timeoutRate, 0);
});

// ============================================================================
// Performance Metrics
// ============================================================================

test('MVP 5.1: performance metrics calculate avg, min, max, odd/even median, spread, and drift', () => {
  // Odd sample count (3): [50, 70, 90] -> median 70, drift 90 - 50 = 40
  const odd = computeMetrics({
    status: 'completed',
    requestCount: 3,
    results: [entry(1, 200, 50), entry(2, 200, 90), entry(3, 200, 70)],
  });
  assert.deepEqual(odd.performance, {
    httpSampleCount: 3,
    avgHttpMs: 70,
    minHttpMs: 50,
    maxHttpMs: 90,
    medianHttpMs: 70,
    spreadMs: 40,
    latencyDriftMs: 20,
  });

  // Even sample count (4): [20, 40, 60, 100] -> median (40+60)/2 = 50
  const even = computeMetrics({
    status: 'completed',
    requestCount: 4,
    results: [entry(1, 200, 60), entry(2, 200, 20), entry(3, 200, 100), entry(4, 200, 40)],
  });
  assert.equal(even.performance.medianHttpMs, 50);
  assert.equal(even.performance.spreadMs, 80);
  assert.equal(even.performance.latencyDriftMs, -20);
});

test('MVP 5.1: performance metrics handle single sample, zero samples, timeouts, transport errors, and invalid latencies', () => {
  const single = computeMetrics({
    status: 'completed',
    requestCount: 3,
    results: [
      entry(1, 200, 45),
      entry(2, null, 12000, {}, 'Request timed out'),
      entry(3, null, 2, {}, 'connect ECONNREFUSED'),
    ],
  });
  assert.deepEqual(single.performance, {
    httpSampleCount: 1,
    avgHttpMs: 45,
    minHttpMs: 45,
    maxHttpMs: 45,
    medianHttpMs: 45,
    spreadMs: null,
    latencyDriftMs: null,
  });
  assert.equal(single.requests.timedOut, 1);
  assert.equal(single.requests.transportErrors, 1);

  const noHttp = computeMetrics({
    status: 'completed',
    requestCount: 2,
    results: [
      entry(1, null, 12000, {}, 'Request timed out'),
      entry(2, 200, -10), // invalid negative latency ignored
    ],
  });
  assert.deepEqual(noHttp.performance, {
    httpSampleCount: 0,
    avgHttpMs: null,
    minHttpMs: null,
    maxHttpMs: null,
    medianHttpMs: null,
    spreadMs: null,
    latencyDriftMs: null,
  });
});

// ============================================================================
// Rate-Limit & Quota Metrics
// ============================================================================

test('MVP 5.1: rate-limit and quota metrics with confirmed 429 stopping test', () => {
  const t = {
    status: 'rate_limited',
    requestCount: 5,
    results: [
      entry(1, 200, 50, { 'ratelimit-remaining': '10' }),
      entry(2, 403, 55, { 'ratelimit-remaining': '0' }),
      entry(3, 429, 40, { 'ratelimit-remaining': '0', 'retry-after': '30' }),
    ],
  };

  const m = computeMetrics(t);
  assert.deepEqual(m.rateLimit, {
    confirmedEvents: 1,
    possibleEvents: 1,
    requestsBeforeFirstConfirmed: 2,
    requestsBeforeFirstPossible: 1,
    confirmedRate: 33,
  });
  assert.deepEqual(m.quota, {
    observationCount: 3,
    coverageRate: 100,
    delta: -10,
    trend: 'decreasing',
  });
  assert.ok(m.reliability.warnings.some(w => w.includes('HTTP 429')));
});

test('MVP 5.1: quota delta handles zero, positive, insufficient observations, conflicts, and no HTTP responses', () => {
  const zeroDelta = computeMetrics({
    status: 'completed',
    requestCount: 2,
    results: [
      entry(1, 200, 20, { 'ratelimit-remaining': '5' }),
      entry(2, 200, 20, { 'ratelimit-remaining': '5' }),
    ],
  });
  assert.equal(zeroDelta.quota.delta, 0);
  assert.equal(zeroDelta.quota.trend, 'stable');

  const posDelta = computeMetrics({
    status: 'completed',
    requestCount: 2,
    results: [
      entry(1, 200, 20, { 'ratelimit-remaining': '2' }),
      entry(2, 200, 20, { 'ratelimit-remaining': '10' }),
    ],
  });
  assert.equal(posDelta.quota.delta, 8);
  assert.equal(posDelta.quota.trend, 'increasing');

  const conflicted = computeMetrics({
    status: 'completed',
    requestCount: 3,
    results: [
      entry(1, 200, 20, { 'ratelimit-remaining': '10' }),
      entry(2, 200, 20, { 'ratelimit-remaining': '5', 'x-ratelimit-remaining': '1' }),
      entry(3, 200, 20, {}),
    ],
  });
  assert.equal(conflicted.quota.observationCount, 1);
  assert.equal(conflicted.quota.coverageRate, 33);
  assert.equal(conflicted.quota.delta, null);
  assert.ok(conflicted.reliability.warnings.some(w => w.includes('Conflicting quota headers')));

  const noHttp = computeMetrics({
    status: 'completed',
    requestCount: 1,
    results: [entry(1, null, 12000, {}, 'Request timed out')],
  });
  assert.equal(noHttp.quota.coverageRate, 0);
  assert.equal(noHttp.quota.delta, null);
});

// ============================================================================
// Reliability & Safety
// ============================================================================

test('MVP 5.1: reliability rates, threshold, and running/stopped warnings', () => {
  const running = computeMetrics({
    status: 'running',
    requestCount: 5,
    results: [
      entry(1, null, 12000, {}, 'Request timed out'),
      entry(2, null, 3, {}, 'getaddrinfo ENOTFOUND'),
    ],
  });
  assert.equal(running.reliability.sampleCount, 2);
  assert.equal(running.reliability.timeoutRate, 50);
  assert.equal(running.reliability.transportErrorRate, 50);
  assert.equal(running.reliability.hasSufficientSamples, false);
  assert.ok(running.reliability.warnings.some(w => w.includes('still running')));
  assert.ok(running.reliability.warnings.some(w => w.includes('Fewer than 3')));
  assert.ok(running.reliability.warnings.some(w => w.includes('Timeouts or transport errors')));
});

test('MVP 5.1: deterministic output, input immutability, supplied analysis, and malformed inputs', () => {
  const testObj = {
    status: 'completed',
    requestCount: 3,
    results: [entry(1, 200, 30), entry(2, 200, 40), entry(3, 200, 50)],
  };
  const snapshot = JSON.stringify(testObj);
  const preAnalysis = analyzeTest(testObj);

  const m1 = computeMetrics(testObj);
  const m2 = computeMetrics(testObj, preAnalysis);

  assert.deepEqual(m1, m2);
  assert.equal(JSON.stringify(testObj), snapshot);

  for (const bad of [null, undefined, 'str', 42, {}, [null, undefined]]) {
    const res = computeMetrics(bad);
    assert.equal(res.requests.executed, 0);
    assert.equal(res.performance.httpSampleCount, 0);
  }
});
