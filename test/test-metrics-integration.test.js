const test = require('node:test');
const assert = require('node:assert/strict');
const { runTest } = require('../request-engine');
const { createTestManager } = require('../test-manager');

function response(status, headers = {}) {
  return { status, headers: new Headers(headers), body: { cancel: async () => {} } };
}

test('MVP 5.2: getTest exposes metrics for running, completed, rate_limited, and stopped tests', async () => {
  let stepResolve;
  let firstDoneResolve;
  const firstDone = new Promise(r => { firstDoneResolve = r; });

  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.waitBetweenRequests = async () => {};
      if (t.url.includes('/running-then-complete')) {
        let count = 0;
        t.fetchImpl = async () => {
          count += 1;
          if (count === 1) {
            setTimeout(() => firstDoneResolve(), 10);
            return response(200, { 'ratelimit-remaining': '5' });
          }
          await new Promise(r => { stepResolve = r; });
          return response(200, { 'ratelimit-remaining': '4' });
        };
      } else if (t.url.includes('/ratelimit')) {
        let count = 0;
        t.fetchImpl = async () => {
          count += 1;
          if (count === 1) return response(200, { 'ratelimit-remaining': '1' });
          return response(429, { 'ratelimit-remaining': '0', 'retry-after': '15' });
        };
      } else if (t.url.includes('/stop-me')) {
        t.fetchImpl = async (u, opts) => new Promise((res, rej) => {
          opts.signal.addEventListener('abort', () => {
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      await runTest(t);
    },
  });

  // 1. Running test (partial results) -> then completed
  const r1 = await manager.startTest({ url: 'https://example.com/running-then-complete', requestCount: 2, intervalSeconds: 5 });
  assert.equal(r1.status, 202);
  await firstDone;

  const runningView = manager.getTest(r1.body.id);
  assert.equal(runningView.status, 'running');
  assert.ok(runningView.metrics);
  assert.equal(runningView.metrics.requests.planned, 2);
  assert.equal(runningView.metrics.requests.executed, 1);
  assert.equal(runningView.metrics.requests.completionRatio, 50);
  assert.equal(runningView.metrics.quota.observationCount, 1);
  assert.equal(runningView.metrics.quota.trend, runningView.analysis.quotaTrend);

  stepResolve();
  await new Promise(r => setTimeout(r, 25));

  const completedView = manager.getTest(r1.body.id);
  assert.equal(completedView.status, 'completed');
  assert.equal(completedView.metrics.requests.executed, 2);
  assert.equal(completedView.metrics.requests.completionRatio, 100);
  assert.equal(completedView.metrics.quota.delta, -1);
  assert.equal(completedView.metrics.quota.trend, 'decreasing');

  // 2. Rate-limited test
  const r2 = await manager.startTest({ url: 'https://example.com/ratelimit', requestCount: 4, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 25));
  const rlView = manager.getTest(r2.body.id);
  assert.equal(rlView.status, 'rate_limited');
  assert.equal(rlView.metrics.rateLimit.confirmedEvents, rlView.analysis.confirmedEvents);
  assert.equal(rlView.metrics.rateLimit.requestsBeforeFirstConfirmed, 1);
  assert.equal(rlView.metrics.requests.statusDistribution['200'], 1);
  assert.equal(rlView.metrics.requests.statusDistribution['429'], 1);

  // 3. Stopped test (partial results)
  const r3 = await manager.startTest({ url: 'https://example.com/stop-me', requestCount: 3, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 15));
  manager.stopTest(r3.body.id);
  await new Promise(r => setTimeout(r, 25));
  const stoppedView = manager.getTest(r3.body.id);
  assert.equal(stoppedView.status, 'stopped');
  assert.equal(stoppedView.metrics.requests.cancelled, 1);
  assert.equal(stoppedView.metrics.requests.active, 0);
  assert.equal(stoppedView.metrics.performance.httpSampleCount, 0);
});

test('MVP 5.2: unknown ID returns null, repeated retrieval is deterministic, and internal fields stay hidden', async () => {
  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.waitBetweenRequests = async () => {};
      t.fetchImpl = async () => response(200, { 'x-ratelimit-remaining': '9' });
      await runTest(t);
    },
  });

  assert.equal(manager.getTest('unknown-id'), null);

  const started = await manager.startTest({ url: 'https://example.com/ok', requestCount: 1, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 25));

  const first = manager.getTest(started.body.id);
  const second = manager.getTest(started.body.id);

  assert.deepEqual(first, second);
  for (const key of ['id', 'url', 'requestCount', 'intervalSeconds', 'status', 'progress', 'results', 'summary', 'analysis', 'metrics']) {
    assert.ok(key in first, `Expected ${key} in public test projection`);
  }
  for (const hidden of ['waitTimer', 'waitResolve', 'abortController', 'stopRequested', 'resolvedAddresses', 'createdAtMs', 'finishedAtMs']) {
    assert.equal(hidden in first, false, `Internal field ${hidden} leaked`);
  }
  assert.equal(first.results.length, 1);
  assert.equal(first.summary.successful, 1);
  assert.equal(first.analysis.conclusion, 'quota_observed_no_rate_limit');
  assert.equal(first.metrics.requests.successful, 1);
});
