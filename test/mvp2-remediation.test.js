const test = require('node:test');
const assert = require('node:assert/strict');
const { runTest, summary, headerSignals } = require('../request-engine');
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

function response(status, headers = {}) {
  return { status, headers: new Headers(headers), body: { cancel: async () => {} } };
}

// ============================================================================
// In-flight Cancellation Tests
// ============================================================================

test('MVP 2.1: stopTest aborts an active in-flight request immediately without misclassifying as timeout', async () => {
  let calls = 0;
  let capturedSignal = null;
  let requestStartedResolve;
  const requestStarted = new Promise(r => { requestStartedResolve = r; });

  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.fetchImpl = async (url, opts) => {
        calls += 1;
        capturedSignal = opts.signal;
        requestStartedResolve();
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          }, { once: true });
        });
      };
      await runTest(t);
    },
  });

  const startRes = await manager.startTest({ url: 'https://example.com', requestCount: 5, intervalSeconds: 5 });
  assert.equal(startRes.status, 202);
  await requestStarted;

  assert.equal(capturedSignal.aborted, false);
  const startedStopAt = Date.now();
  assert.equal(manager.stopTest(startRes.body.id), true);
  assert.equal(capturedSignal.aborted, true);

  await new Promise(r => setTimeout(r, 25));
  const elapsed = Date.now() - startedStopAt;
  assert.ok(elapsed < 500, `Expected prompt stop, took ${elapsed}ms`);

  const pub = manager.getTest(startRes.body.id);
  assert.equal(pub.status, 'stopped');
  assert.equal(calls, 1);
  assert.equal(pub.results.length, 1);
  assert.equal(pub.results[0].statusCode, null);
  assert.equal(pub.results[0].error, 'Request stopped by user');
  assert.notEqual(pub.results[0].error, 'Request timed out');
  assert.equal(pub.abortController, undefined);
  assert.equal(manager.getActiveSlots(), 0);
});

// ============================================================================
// Real Waiting Interval Cancellation Tests
// ============================================================================

test('MVP 2.1: stopTest interrupts real setTimeout waitTimer immediately without waiting full interval', async () => {
  let calls = 0;
  let enteredWaitResolve;
  const enteredWait = new Promise(r => { enteredWaitResolve = r; });

  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.fetchImpl = async () => {
        calls += 1;
        // Schedule check after first request returns so runTest enters the real waitTimer
        setTimeout(() => enteredWaitResolve(), 15);
        return response(200);
      };
      await runTest(t);
    },
  });

  const startRes = await manager.startTest({ url: 'https://example.com', requestCount: 3, intervalSeconds: 5 });
  assert.equal(startRes.status, 202);
  await enteredWait;

  const stopAt = Date.now();
  assert.equal(manager.stopTest(startRes.body.id), true);

  await new Promise(r => setTimeout(r, 25));
  const elapsed = Date.now() - stopAt;
  assert.ok(elapsed < 500, `Expected immediate wait interruption, took ${elapsed}ms`);

  const pub = manager.getTest(startRes.body.id);
  assert.equal(pub.status, 'stopped');
  assert.equal(calls, 1);
  assert.equal(manager.getActiveSlots(), 0);
});

// ============================================================================
// Lifecycle Guard Tests (running / stopped / completed / rate_limited)
// ============================================================================

test('MVP 2.1: stopTest does not mutate already-stopped, completed, or rate_limited tests', async () => {
  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      if (t.url.includes('ratelimit')) {
        t.fetchImpl = async () => response(429, { 'Retry-After': '10' });
      } else {
        t.fetchImpl = async () => response(200);
      }
      t.waitBetweenRequests = async () => {};
      await runTest(t);
    },
  });

  // 1. Completed test
  const compRes = await manager.startTest({ url: 'https://example.com/ok', requestCount: 1, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getTest(compRes.body.id).status, 'completed');
  assert.equal(manager.stopTest(compRes.body.id), true);
  assert.equal(manager.getTest(compRes.body.id).status, 'completed');
  assert.equal(manager.getTest(compRes.body.id).stopReason, undefined);

  // 2. Rate-limited test
  const rlRes = await manager.startTest({ url: 'https://example.com/ratelimit', requestCount: 5, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.getTest(rlRes.body.id).status, 'rate_limited');
  const origReason = manager.getTest(rlRes.body.id).stopReason;
  assert.equal(manager.stopTest(rlRes.body.id), true);
  assert.equal(manager.getTest(rlRes.body.id).status, 'rate_limited');
  assert.equal(manager.getTest(rlRes.body.id).stopReason, origReason);

  // 3. Already-stopped test (repeated stop)
  let releasePending;
  const stopMgr = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.fetchImpl = async (u, opts) => new Promise((res, rej) => {
        releasePending = () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        opts.signal.addEventListener('abort', releasePending, { once: true });
      });
      await runTest(t);
    },
  });
  const stRes = await stopMgr.startTest({ url: 'https://example.com/slow', requestCount: 2, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(stopMgr.stopTest(stRes.body.id), true);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(stopMgr.getTest(stRes.body.id).status, 'stopped');
  // Second stop call on already-stopped test is safe
  assert.equal(stopMgr.stopTest(stRes.body.id), true);
  assert.equal(stopMgr.getTest(stRes.body.id).status, 'stopped');
});

// ============================================================================
// Response Handling Regression Tests (403, 500, 302, 429)
// ============================================================================

test('MVP 2.1: 403, 500, and 302 continue execution while 429 stops immediately', async () => {
  const codes = [403, 500, 302, 429, 200];
  let idx = 0;
  const t = makeTest({
    requestCount: 5,
    fetchImpl: async () => response(codes[idx++]),
  });

  await runTest(t);
  assert.equal(t.status, 'rate_limited');
  assert.equal(t.results.length, 4);
  assert.equal(t.results[0].statusCode, 403);
  assert.equal(t.results[0].error, 'HTTP 403');
  assert.equal(t.results[1].statusCode, 500);
  assert.equal(t.results[1].error, 'HTTP 500');
  assert.equal(t.results[2].statusCode, 302);
  assert.equal(t.results[2].error, null);
  assert.equal(t.results[3].statusCode, 429);
  assert.equal(t.results[3].rateLimited, true);
});

// ============================================================================
// RateLimit Header Signal Tests
// ============================================================================

test('MVP 2.1: headerSignals captures unhyphenated RateLimit and hyphenated headers case-insensitively', () => {
  const h = headerSignals(new Headers({
    RateLimit: 'limit=100, remaining=99, reset=30',
    'RateLimit-Limit': '100',
    'RateLimit-Remaining': '99',
    'RateLimit-Reset': '30',
    'X-RateLimit-Limit': '50',
    'X-Rate-Limit-Remaining': '12',
    'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT',
    'Content-Type': 'application/json',
  }));

  assert.equal(h.ratelimit, 'limit=100, remaining=99, reset=30');
  assert.equal(h['ratelimit-limit'], '100');
  assert.equal(h['ratelimit-remaining'], '99');
  assert.equal(h['ratelimit-reset'], '30');
  assert.equal(h['x-ratelimit-limit'], '50');
  assert.equal(h['x-rate-limit-remaining'], '12');
  assert.equal(h['retry-after'], 'Wed, 21 Oct 2015 07:28:00 GMT');
  assert.equal(h['content-type'], undefined);

  assert.deepEqual(headerSignals(null), {});
  assert.deepEqual(headerSignals(undefined), {});
});

// ============================================================================
// Mixed Metrics & Summary Tests
// ============================================================================

test('MVP 2.1: summary calculates accurate metrics across mixed outcomes', () => {
  const s = summary([
    { statusCode: 200, responseTimeMs: 50, rateLimited: false },
    { statusCode: 500, responseTimeMs: 100, rateLimited: false },
    { statusCode: 429, responseTimeMs: 25, rateLimited: true },
    { statusCode: null, responseTimeMs: 12000, rateLimited: false }, // timeout or stopped
  ]);

  assert.equal(s.total, 4);
  assert.equal(s.successful, 1);
  assert.equal(s.failed, 3);
  assert.equal(s.rateLimitEvents, 1);
  assert.equal(s.successRate, 25);
  assert.equal(s.minResponseTimeMs, 25);
  assert.equal(s.maxResponseTimeMs, 12000);
  assert.equal(s.avgResponseTimeMs, Math.round((50 + 100 + 25 + 12000) / 4));
});
