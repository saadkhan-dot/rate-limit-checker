const test = require('node:test');
const assert = require('node:assert/strict');
const { runTest, summary, headerSignals } = require('../request-engine');

function makeTest(overrides = {}) {
  return { url: 'https://example.test/', requestCount: 3, intervalSeconds: 5, status: 'running', progress: 0,
    results: [], summary: summary([]), stopRequested: false, waitBetweenRequests: async () => {}, ...overrides };
}
function response(status, headers = {}) {
  return { status, headers: new Headers(headers), body: { cancel: async () => {} } };
}

test('normal responses complete and calculate accurate statistics', async () => {
  const timings = [20, 40, 60]; let n = 0;
  const t = makeTest({ requestCount: 3, fetchImpl: async () => { const ms = timings[n++]; await new Promise(r => setTimeout(r, ms)); return response(200); } });
  await runTest(t);
  assert.equal(t.status, 'completed'); assert.equal(t.progress, 3); assert.equal(t.summary.total, 3);
  assert.equal(t.summary.successful, 3); assert.equal(t.summary.failed, 0); assert.equal(t.summary.successRate, 100);
  assert.ok(t.summary.avgResponseTimeMs >= 20); assert.equal(t.results.length, 3);
});

test('HTTP 429 stops the test immediately and records rate-limit signals', async () => {
  let calls = 0;
  const t = makeTest({ requestCount: 10, fetchImpl: async () => { calls++; return response(429, { 'Retry-After': '30', 'X-RateLimit-Remaining': '0' }); } });
  await runTest(t);
  assert.equal(calls, 1); assert.equal(t.status, 'rate_limited'); assert.equal(t.progress, 1);
  assert.equal(t.summary.rateLimitEvents, 1); assert.equal(t.results[0].headers['retry-after'], '30');
});

test('timeout-like fetch errors are recorded as failed requests', async () => {
  const err = new Error('aborted'); err.name = 'TimeoutError';
  const t = makeTest({ requestCount: 1, fetchImpl: async () => { throw err; } });
  await runTest(t);
  assert.equal(t.status, 'completed'); assert.equal(t.results[0].statusCode, null);
  assert.equal(t.results[0].error, 'Request timed out'); assert.equal(t.summary.failed, 1);
});

test('stop request during interval prevents the next request', async () => {
  let calls = 0;
  const t = makeTest({ requestCount: 5, fetchImpl: async () => { calls++; return response(200); }, waitBetweenRequests: async () => { t.stopRequested = true; } });
  await runTest(t);
  assert.equal(calls, 1); assert.equal(t.status, 'stopped'); assert.equal(t.progress, 1);
});

test('headerSignals only retains rate-limit-related headers', () => {
  const h = headerSignals(new Headers({ 'Retry-After': '10', 'RateLimit-Limit': '50', 'X-RateLimit-Remaining': '2', 'X-Rate-Limit-Reset': '123', 'Content-Type': 'text/plain' }));
  assert.equal(h['retry-after'], '10'); assert.equal(h['ratelimit-limit'], '50');
  assert.equal(h['x-ratelimit-remaining'], '2'); assert.equal(h['x-rate-limit-reset'], '123'); assert.equal(h['content-type'], undefined);
});

test('summary handles empty results', () => {
  assert.deepEqual(summary([]), { total: 0, successful: 0, failed: 0, rateLimitEvents: 0, successRate: 0, avgResponseTimeMs: 0, minResponseTimeMs: 0, maxResponseTimeMs: 0 });
});
