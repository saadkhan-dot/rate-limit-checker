const test = require('node:test');
const assert = require('node:assert/strict');
const { runTest } = require('../request-engine');
const { createTestManager } = require('../test-manager');

function response(status, headers = {}) {
  return { status, headers: new Headers(headers), body: { cancel: async () => {} } };
}

test('MVP 4.3B: retrieved running, completed, rate_limited, and stopped tests include accurate analysis', async () => {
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
        t.fetchImpl = async () => response(429, { 'retry-after': '15' });
      } else if (t.url.includes('/stop-me')) {
        t.fetchImpl = async (u, opts) => new Promise((res, rej) => {
          setTimeout(() => {
            if (opts.signal.aborted) return;
          }, 0);
          opts.signal.addEventListener('abort', () => {
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      await runTest(t);
    },
  });

  // 1. Running test with partial results -> then completed
  const r1 = await manager.startTest({ url: 'https://example.com/running-then-complete', requestCount: 2, intervalSeconds: 5 });
  assert.equal(r1.status, 202);
  await firstDone;

  const runningView = manager.getTest(r1.body.id);
  assert.equal(runningView.status, 'running');
  assert.ok(runningView.analysis);
  assert.equal(runningView.analysis.totalAnalyzed, 1);
  assert.equal(runningView.analysis.conclusion, 'quota_observed_no_rate_limit');
  assert.equal(runningView.analysis.quotaTrend, 'single_observation');

  stepResolve();
  await new Promise(r => setTimeout(r, 25));

  const completedView = manager.getTest(r1.body.id);
  assert.equal(completedView.status, 'completed');
  assert.equal(completedView.analysis.totalAnalyzed, 2);
  assert.equal(completedView.analysis.quotaTrend, 'decreasing');
  assert.equal(completedView.analysis.conclusion, 'quota_observed_no_rate_limit');

  // 2. Rate-limited test
  const r2 = await manager.startTest({ url: 'https://example.com/ratelimit', requestCount: 3, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 25));
  const rlView = manager.getTest(r2.body.id);
  assert.equal(rlView.status, 'rate_limited');
  assert.equal(rlView.analysis.conclusion, 'rate_limit_confirmed');
  assert.equal(rlView.analysis.confirmedEvents, 1);
  assert.equal(rlView.analysis.firstConfirmedEvent.statusCode, 429);

  // 3. Stopped test with partial results
  const r3 = await manager.startTest({ url: 'https://example.com/stop-me', requestCount: 2, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 15));
  manager.stopTest(r3.body.id);
  await new Promise(r => setTimeout(r, 25));
  const stoppedView = manager.getTest(r3.body.id);
  assert.equal(stoppedView.status, 'stopped');
  assert.equal(stoppedView.analysis.conclusion, 'insufficient_evidence');
  assert.ok(stoppedView.analysis.limitations.some(l => l.includes('stopped before completing')));
});

test('MVP 4.3B: unknown test ID returns null, repeated retrieval is deterministic, and internal fields stay hidden', async () => {
  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.waitBetweenRequests = async () => {};
      t.fetchImpl = async () => response(200, { 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '99' });
      await runTest(t);
    },
  });

  // Unknown ID
  assert.equal(manager.getTest('non-existent-id'), null);

  const started = await manager.startTest({ url: 'https://example.com/ok', requestCount: 1, intervalSeconds: 5 });
  await new Promise(r => setTimeout(r, 25));

  const first = manager.getTest(started.body.id);
  const second = manager.getTest(started.body.id);

  // Deterministic repeated retrieval
  assert.deepEqual(first, second);

  // Existing fields preserved
  for (const key of ['id', 'url', 'requestCount', 'intervalSeconds', 'status', 'progress', 'results', 'summary', 'createdAt', 'finishedAt', 'analysis']) {
    assert.ok(key in first, `Expected ${key} in public test projection`);
  }

  // Internal handles excluded
  for (const hidden of ['waitTimer', 'waitResolve', 'abortController', 'stopRequested', 'resolvedAddresses', 'createdAtMs', 'finishedAtMs']) {
    assert.equal(hidden in first, false, `Internal field ${hidden} leaked into public projection`);
  }

  // Non-mutation of stored results
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].headers['x-ratelimit-remaining'], '99');
  assert.equal(first.analysis.conclusion, 'quota_observed_no_rate_limit');
});
