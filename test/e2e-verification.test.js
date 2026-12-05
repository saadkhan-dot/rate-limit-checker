const test = require('node:test');
const assert = require('node:assert/strict');
const { createPinnedLookup } = require('../request-engine');
const { validateTarget } = require('../target-validator');
const { createTestManager } = require('../test-manager');
const { runTest } = require('../request-engine');

test('E2E Verification: createPinnedLookup supports opts.all === true (autoSelectFamily)', async () => {
  const lookup = createPinnedLookup('example.com', [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);

  const results = await new Promise((resolve, reject) => {
    lookup('example.com', { all: true }, (err, list) => {
      if (err) reject(err);
      else resolve(list);
    });
  });

  assert.deepEqual(results, [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);
});

test('E2E Verification: validateTarget rejects disallowed schemes and embedded credentials', async () => {
  await assert.rejects(() => validateTarget('ftp://example.com/file'), /Only HTTP and HTTPS/);
  await assert.rejects(() => validateTarget('file:///etc/passwd'), /Only HTTP and HTTPS/);
  await assert.rejects(() => validateTarget('javascript:alert(1)'), /Only HTTP and HTTPS/);
  await assert.rejects(() => validateTarget('https://user:pass@example.com/'), /credentials are not allowed/);
  await assert.rejects(() => validateTarget('not a url'), /valid URL/);
});

test('E2E Verification: startTest releases activeSlots on every 400 validation failure', async () => {
  const manager = createTestManager({
    dnsLookup: async (host) => {
      if (host === 'missing.example') throw new Error('ENOTFOUND');
      return [{ address: '93.184.216.34', family: 4 }];
    },
    runTestImpl: async () => {},
  });

  const badInputs = [
    null,
    { url: 123, requestCount: 1, intervalSeconds: 5 },
    { url: 'ftp://example.com', requestCount: 1, intervalSeconds: 5 },
    { url: 'https://missing.example', requestCount: 1, intervalSeconds: 5 },
    { url: 'https://example.com', requestCount: 0, intervalSeconds: 5 },
    { url: 'https://example.com', requestCount: 1, intervalSeconds: 4 },
  ];

  for (const body of badInputs) {
    const res = await manager.startTest(body);
    assert.equal(res.status, 400);
    assert.equal(manager.getActiveSlots(), 0);
  }
});

test('E2E Verification: concurrent test sessions are isolated and stopping one does not affect another', async () => {
  let releaseT2;
  const t2Wait = new Promise(r => { releaseT2 = r; });

  const manager = createTestManager({
    maxConcurrentTests: 3,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => {
      t.waitBetweenRequests = async () => {};
      if (t.url.includes('/one')) {
        t.fetchImpl = async (u, opts) => new Promise((res, rej) => {
          opts.signal.addEventListener('abort', () => {
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      } else {
        t.fetchImpl = async () => {
          await t2Wait;
          return { status: 200, headers: new Headers({ 'x-ratelimit-remaining': '8' }), body: { cancel: async () => {} } };
        };
      }
      await runTest(t);
    },
  });

  const s1 = await manager.startTest({ url: 'https://example.com/one', requestCount: 2, intervalSeconds: 5 });
  const s2 = await manager.startTest({ url: 'https://example.com/two', requestCount: 1, intervalSeconds: 5 });
  assert.equal(s1.status, 202);
  assert.equal(s2.status, 202);
  assert.equal(manager.getActiveSlots(), 2);

  await new Promise(r => setTimeout(r, 15));
  manager.stopTest(s1.body.id);
  await new Promise(r => setTimeout(r, 20));

  const v1 = manager.getTest(s1.body.id);
  const v2Running = manager.getTest(s2.body.id);
  assert.equal(v1.status, 'stopped');
  assert.equal(v2Running.status, 'running');
  assert.equal(manager.getActiveSlots(), 1);

  releaseT2();
  await new Promise(r => setTimeout(r, 20));
  const v2Done = manager.getTest(s2.body.id);
  assert.equal(v2Done.status, 'completed');
  assert.equal(v2Done.results.length, 1);
  assert.equal(v2Done.analysis.conclusion, 'quota_observed_no_rate_limit');
  assert.equal(manager.getActiveSlots(), 0);
});
