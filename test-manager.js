const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const { validateTarget } = require('./target-validator');
const { runTest: defaultRunTest, summary } = require('./request-engine');
const { analyzeTest } = require('./test-analyzer');
const { computeMetrics } = require('./test-metrics');

const MAX_CONCURRENT_TESTS = 3;
const MAX_STORED_TESTS = 50;
const TEST_RETENTION_MS = 30 * 60 * 1000;

function createTestManager(options = {}) {
  const tests = new Map();
  const dnsLookup = options.dnsLookup || dns.lookup;
  const runTestImpl = options.runTestImpl || defaultRunTest;
  const maxConcurrentTests = options.maxConcurrentTests ?? MAX_CONCURRENT_TESTS;
  const maxStoredTests = options.maxStoredTests ?? MAX_STORED_TESTS;
  const retentionMs = options.retentionMs ?? TEST_RETENTION_MS;
  const nowFn = options.nowFn || Date.now;

  let activeSlots = 0;

  function pruneTests(maxAllowed = maxStoredTests) {
    const cutoff = nowFn() - retentionMs;
    for (const [id, entry] of tests.entries()) {
      if (entry.status !== 'running' && entry.finishedAtMs != null && entry.finishedAtMs <= cutoff) {
        tests.delete(id);
      }
    }

    if (tests.size <= maxAllowed) return;

    const finished = [];
    for (const [id, entry] of tests.entries()) {
      if (entry.status !== 'running') {
        finished.push({ id, ts: entry.finishedAtMs ?? entry.createdAtMs ?? 0 });
      }
    }
    finished.sort((a, b) => a.ts - b.ts);
    for (const item of finished) {
      if (tests.size <= maxAllowed) break;
      tests.delete(item.id);
    }
  }

  async function startTest(body) {
    if (activeSlots >= maxConcurrentTests) {
      return {
        status: 429,
        body: {
          error: `Maximum concurrent tests (${maxConcurrentTests}) reached. Wait for an active test to finish or stop one.`,
        },
      };
    }

    // Reserve capacity synchronously before any await to prevent race conditions.
    activeSlots += 1;
    let slotReleased = false;
    const releaseSlot = () => {
      if (!slotReleased) {
        slotReleased = true;
        activeSlots = Math.max(0, activeSlots - 1);
      }
    };

    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        releaseSlot();
        return { status: 400, body: { error: 'Invalid JSON request body.' } };
      }
      if (typeof body.url !== 'string') {
        releaseSlot();
        return { status: 400, body: { error: 'Enter a valid URL.' } };
      }

      const target = await validateTarget(body.url, dnsLookup);
      const { requestCount, intervalSeconds } = body;
      if (typeof requestCount !== 'number' || !Number.isInteger(requestCount) || requestCount < 1 || requestCount > 10) {
        releaseSlot();
        return { status: 400, body: { error: 'Request count must be 1–10.' } };
      }
      if (typeof intervalSeconds !== 'number' || !Number.isInteger(intervalSeconds) || intervalSeconds < 5 || intervalSeconds > 60) {
        releaseSlot();
        return { status: 400, body: { error: 'Interval must be 5–60 seconds.' } };
      }

      pruneTests(Math.max(0, maxStoredTests - 1));

      const createdAtMs = nowFn();
      const test = {
        id: crypto.randomUUID(),
        url: target.url,
        resolvedAddresses: target.resolvedAddresses,
        requestCount,
        intervalSeconds,
        status: 'running',
        progress: 0,
        results: [],
        summary: summary([]),
        stopRequested: false,
        createdAt: new Date(createdAtMs).toISOString(),
        createdAtMs,
      };
      tests.set(test.id, test);

      Promise.resolve()
        .then(() => runTestImpl(test))
        .catch(err => {
          test.status = 'error';
          test.stopReason = err && err.message ? err.message : 'Test execution failed.';
          test.finishedAt = new Date(nowFn()).toISOString();
        })
        .finally(() => {
          if (test.finishedAtMs == null) {
            test.finishedAtMs = nowFn();
          }
          releaseSlot();
          pruneTests();
        });

      return { status: 202, body: { id: test.id, status: test.status } };
    } catch (err) {
      releaseSlot();
      return { status: 400, body: { error: err.message } };
    }
  }

  function getTest(id) {
    const test = tests.get(id);
    if (!test) return null;
    const {
      waitTimer,
      waitResolve,
      abortController,
      stopRequested,
      resolvedAddresses,
      createdAtMs,
      finishedAtMs,
      ...publicTest
    } = test;
    const analysis = analyzeTest(test);
    return {
      ...publicTest,
      analysis,
      metrics: computeMetrics(test, analysis),
    };
  }

  function stopTest(id) {
    const test = tests.get(id);
    if (!test) return false;
    if (test.status !== 'running') return true;
    test.stopRequested = true;
    if (test.waitTimer) clearTimeout(test.waitTimer);
    if (test.waitResolve) test.waitResolve();
    if (test.abortController) {
      try { test.abortController.abort(); } catch { }
    }
    return true;
  }

  return {
    startTest,
    getTest,
    stopTest,
    getActiveSlots: () => activeSlots,
    getStoredCount: () => tests.size,
  };
}

module.exports = {
  createTestManager,
  MAX_CONCURRENT_TESTS,
  MAX_STORED_TESTS,
  TEST_RETENTION_MS,
};
