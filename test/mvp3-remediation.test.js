const test = require('node:test');
const assert = require('node:assert/strict');
const { runTest, summary, headerSignals, toHeaders } = require('../request-engine');
const { createTestManager } = require('../test-manager');

function makeTest(overrides = {}) {
  return {
    url: 'https://example.test/',
    requestCount: 3,
    intervalSeconds: 5,
    status: 'running',
    progress: 0,
    results: [],
    summary: summary([]),
    stopRequested: false,
    waitBetweenRequests: async () => {},
    ...overrides,
  };
}

// ============================================================================
// A. Header Conversion (toHeaders) & Normalization (headerSignals)
// ============================================================================

test('MVP 3.1: toHeaders converts multi-value array headers and skips undefined values', () => {
  const headers = toHeaders({
    'set-cookie': ['a=1; Path=/', 'b=2; HttpOnly'],
    'x-ratelimit-remaining': '9',
    'x-empty': undefined,
  });

  assert.equal(headers.get('set-cookie'), 'a=1; Path=/, b=2; HttpOnly');
  assert.equal(headers.get('x-ratelimit-remaining'), '9');
  assert.equal(headers.has('x-empty'), false);
});

test('MVP 3.1: headerSignals normalizes output keys to lowercase even for mixed-case iterables', () => {
  const customHeaders = {
    entries() {
      return [
        ['Retry-After', '15'],
        ['RateLimit', 'limit=50, remaining=10'],
        ['X-RateLimit-Reset', '1700000000'],
        ['Content-Type', 'text/plain'],
      ];
    },
  };

  const out = headerSignals(customHeaders);
  assert.deepEqual(out, {
    'retry-after': '15',
    ratelimit: 'limit=50, remaining=10',
    'x-ratelimit-reset': '1700000000',
  });
});

// ============================================================================
// B. Body Cleanup Resilience
// ============================================================================

test('MVP 3.1: response.body.cancel throwing does not corrupt request record or terminate test', async () => {
  let calls = 0;
  const t = makeTest({
    requestCount: 2,
    fetchImpl: async () => {
      calls += 1;
      return {
        status: 200,
        headers: new Headers({ 'RateLimit-Remaining': '5' }),
        body: {
          cancel: async () => { throw new Error('stream already closed'); },
        },
      };
    },
  });

  await runTest(t);
  assert.equal(calls, 2);
  assert.equal(t.status, 'completed');
  assert.equal(t.results.length, 2);
  assert.equal(t.results[0].statusCode, 200);
  assert.equal(t.results[0].error, null);
  assert.equal(t.results[1].statusCode, 200);
  assert.equal(t.results[1].error, null);
});

// ============================================================================
// C. Network Error Recording (Mocked Transport Errors)
// ============================================================================

test('MVP 3.1: records ECONNREFUSED, ENOTFOUND, and TLS errors consistently and continues', async () => {
  const errors = [
    Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('getaddrinfo ENOTFOUND example.test'), { code: 'ENOTFOUND' }),
    Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
  ];
  let idx = 0;
  const t = makeTest({
    requestCount: 3,
    fetchImpl: async () => { throw errors[idx++]; },
  });

  await runTest(t);
  assert.equal(t.status, 'completed');
  assert.equal(t.results.length, 3);
  assert.equal(t.results[0].statusCode, null);
  assert.match(t.results[0].error, /ECONNREFUSED/);
  assert.equal(t.results[1].statusCode, null);
  assert.match(t.results[1].error, /ENOTFOUND/);
  assert.equal(t.results[2].statusCode, null);
  assert.match(t.results[2].error, /certificate has expired/);
  assert.equal(t.summary.failed, 3);
  assert.equal(t.summary.successful, 0);
});

// ============================================================================
// D. Record Accuracy (Indices, ISO 8601 Timestamps, Ordering)
// ============================================================================

test('MVP 3.1: sequential indices, valid ISO 8601 timestamps, and ordering are preserved', async () => {
  const statuses = [200, 404, 204];
  let idx = 0;
  const t = makeTest({
    requestCount: 3,
    fetchImpl: async () => ({
      status: statuses[idx++],
      headers: new Headers(),
      body: { cancel: async () => {} },
    }),
  });

  await runTest(t);
  assert.equal(t.results.length, 3);
  assert.deepEqual(t.results.map(r => r.index), [1, 2, 3]);
  assert.deepEqual(t.results.map(r => r.statusCode), [200, 404, 204]);
  for (const r of t.results) {
    assert.ok(!Number.isNaN(Date.parse(r.timestamp)), `Invalid ISO timestamp: ${r.timestamp}`);
    assert.match(r.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
});

// ============================================================================
// E. Cancellation Metric Regression
// ============================================================================

test('MVP 3.1: cancelled in-flight request is retained in results without distorting latency or failure metrics', async () => {
  let reqNum = 0;
  let thirdStartedResolve;
  const thirdStarted = new Promise(r => { thirdStartedResolve = r; });

  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.waitBetweenRequests = async () => {};
      t.fetchImpl = async (url, opts) => {
        reqNum += 1;
        if (reqNum === 1) {
          await new Promise(r => setTimeout(r, 25));
          return { status: 200, headers: new Headers(), body: { cancel: async () => {} } };
        }
        if (reqNum === 2) {
          await new Promise(r => setTimeout(r, 45));
          return { status: 200, headers: new Headers(), body: { cancel: async () => {} } };
        }
        thirdStartedResolve();
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      };
      await runTest(t);
    },
  });

  const startRes = await manager.startTest({ url: 'https://example.com', requestCount: 4, intervalSeconds: 5 });
  assert.equal(startRes.status, 202);
  await thirdStarted;

  // Cancel immediately (~1-2ms) so its duration would otherwise skew minResponseTimeMs
  manager.stopTest(startRes.body.id);
  await new Promise(r => setTimeout(r, 25));

  const pub = manager.getTest(startRes.body.id);
  assert.equal(pub.status, 'stopped');
  assert.equal(pub.results.length, 3);
  assert.equal(pub.results[2].error, 'Request stopped by user');

  // Metrics must reflect only the 2 completed requests, not the cancelled 3rd request
  assert.equal(pub.summary.total, 3);
  assert.equal(pub.summary.successful, 2);
  assert.equal(pub.summary.failed, 0);
  assert.equal(pub.summary.successRate, 100);
  assert.ok(pub.summary.minResponseTimeMs >= 20, `Expected minResponseTimeMs >= 20, got ${pub.summary.minResponseTimeMs}`);
  assert.ok(pub.summary.maxResponseTimeMs >= 40, `Expected maxResponseTimeMs >= 40, got ${pub.summary.maxResponseTimeMs}`);

  // Genuine HTTP failures (500) still count as failed
  const mixed = summary([
    { statusCode: 200, responseTimeMs: 40, rateLimited: false, error: null },
    { statusCode: 500, responseTimeMs: 80, rateLimited: false, error: 'HTTP 500' },
    { statusCode: null, responseTimeMs: 2, rateLimited: false, error: 'Request stopped by user' },
  ]);
  assert.equal(mixed.total, 3);
  assert.equal(mixed.successful, 1);
  assert.equal(mixed.failed, 1);
  assert.equal(mixed.successRate, 50);
  assert.equal(mixed.minResponseTimeMs, 40);
  assert.equal(mixed.maxResponseTimeMs, 80);
  assert.equal(mixed.avgResponseTimeMs, 60);
});
