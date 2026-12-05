const test = require('node:test');
const assert = require('node:assert/strict');
const { isProhibitedIP } = require('../ip-validator');
const { runTest, summary } = require('../request-engine');
const { createTestManager } = require('../test-manager');
const { jsonErrorHandler } = require('../json-error-handler');

// ============================================================================
// F6: Request Engine Defensive Bounds Tests
// ============================================================================

test('F6: runTest rejects invalid configurations immediately before sending any request', async () => {
  const invalidConfigs = [
    { label: 'missing test object (null)', value: null },
    { label: 'missing test object (undefined)', value: undefined },
    { label: 'missing results array', value: { url: 'https://example.com', requestCount: 1, intervalSeconds: 5 } },
    { label: 'invalid URL', value: { url: 'not-a-url', requestCount: 1, intervalSeconds: 5, results: [] } },
    { label: 'non-HTTP URL', value: { url: 'ftp://example.com', requestCount: 1, intervalSeconds: 5, results: [] } },
    { label: 'requestCount = 0', value: { url: 'https://example.com', requestCount: 0, intervalSeconds: 5, results: [] } },
    { label: 'requestCount = -1', value: { url: 'https://example.com', requestCount: -1, intervalSeconds: 5, results: [] } },
    { label: 'requestCount = 11', value: { url: 'https://example.com', requestCount: 11, intervalSeconds: 5, results: [] } },
    { label: 'requestCount = 100000', value: { url: 'https://example.com', requestCount: 100000, intervalSeconds: 5, results: [] } },
    { label: 'requestCount = Infinity', value: { url: 'https://example.com', requestCount: Infinity, intervalSeconds: 5, results: [] } },
    { label: 'requestCount = NaN', value: { url: 'https://example.com', requestCount: NaN, intervalSeconds: 5, results: [] } },
    { label: 'intervalSeconds = 0', value: { url: 'https://example.com', requestCount: 1, intervalSeconds: 0, results: [] } },
    { label: 'intervalSeconds = -5', value: { url: 'https://example.com', requestCount: 1, intervalSeconds: -5, results: [] } },
    { label: 'intervalSeconds = 61', value: { url: 'https://example.com', requestCount: 1, intervalSeconds: 61, results: [] } },
    { label: 'intervalSeconds = 9999999', value: { url: 'https://example.com', requestCount: 1, intervalSeconds: 9999999, results: [] } },
  ];

  for (const tc of invalidConfigs) {
    await test.test(tc.label, async () => {
      let fetchCalled = false;
      const cfg = tc.value && typeof tc.value === 'object'
        ? { ...tc.value, fetchImpl: async () => { fetchCalled = true; return { status: 200, headers: new Headers() }; } }
        : tc.value;
      await assert.rejects(() => runTest(cfg));
      assert.equal(fetchCalled, false);
    });
  }
});

test('F6: runTest accepts valid boundary configurations (1/5 and 10/60)', async () => {
  for (const [requestCount, intervalSeconds] of [[1, 5], [10, 60]]) {
    let calls = 0;
    const t = {
      url: 'https://example.test/',
      requestCount,
      intervalSeconds,
      status: 'running',
      progress: 0,
      results: [],
      summary: summary([]),
      stopRequested: false,
      waitBetweenRequests: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return { status: 200, headers: new Headers(), body: { cancel: async () => {} } };
      },
    };
    await runTest(t);
    assert.equal(calls, requestCount);
    assert.equal(t.status, 'completed');
  }
});

// ============================================================================
// F7: Strict Numeric Validation & Unexpected Fields Tests
// ============================================================================

test('F7: API rejects coerced/non-number requestCount and intervalSeconds without starting a test', async () => {
  let runCalls = 0;
  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async () => { runCalls += 1; },
  });

  const invalidNumbers = [true, false, [5], [], '', null, '5'];

  for (const bad of invalidNumbers) {
    const r1 = await manager.startTest({ url: 'https://example.com', requestCount: bad, intervalSeconds: 5 });
    assert.equal(r1.status, 400);
    assert.equal(manager.getActiveSlots(), 0);

    const r2 = await manager.startTest({ url: 'https://example.com', requestCount: 1, intervalSeconds: bad });
    assert.equal(r2.status, 400);
    assert.equal(manager.getActiveSlots(), 0);
  }

  assert.equal(runCalls, 0);
});

test('F7: API accepts valid boundary numbers and ignores unexpected extra fields', async () => {
  const manager = createTestManager({
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    runTestImpl: async (t) => { t.status = 'completed'; },
  });

  const boundaries = [
    { requestCount: 1, intervalSeconds: 5 },
    { requestCount: 10, intervalSeconds: 60 },
  ];

  for (const b of boundaries) {
    const res = await manager.startTest({
      url: 'https://example.com',
      ...b,
      extraField: 'should-be-ignored',
      status: 'hijacked',
    });
    assert.equal(res.status, 202);
    const stored = manager.getTest(res.body.id);
    assert.equal(stored.extraField, undefined);
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(manager.getActiveSlots(), 0);
});

// ============================================================================
// F7: Express JSON Error Handler Tests
// ============================================================================

test('F7: jsonErrorHandler returns safe JSON for malformed JSON, null JSON, oversized bodies, and unexpected errors', () => {
  function invokeHandler(err) {
    let statusCode = null;
    let jsonBody = null;
    let nextCalledWith = undefined;
    const res = {
      headersSent: false,
      status(code) { statusCode = code; return this; },
      json(body) { jsonBody = body; return this; },
    };
    jsonErrorHandler(err, {}, res, (e) => { nextCalledWith = e ?? null; });
    return { statusCode, jsonBody, nextCalledWith };
  }

  // Malformed JSON / JSON null (SyntaxError from express.json)
  const syntaxErr = new SyntaxError('Unexpected token n in JSON at position 0');
  syntaxErr.type = 'entity.parse.failed';
  const r1 = invokeHandler(syntaxErr);
  assert.equal(r1.statusCode, 400);
  assert.deepEqual(r1.jsonBody, { error: 'Invalid JSON request body.' });
  assert.equal(JSON.stringify(r1.jsonBody).includes('SyntaxError'), false);

  // Oversized JSON payload (> 10 KB)
  const tooLargeErr = Object.assign(new Error('request entity too large'), { type: 'entity.too.large' });
  const r2 = invokeHandler(tooLargeErr);
  assert.equal(r2.statusCode, 413);
  assert.deepEqual(r2.jsonBody, { error: 'Request body exceeds the 10 KB limit.' });

  // Unexpected internal error does not leak message or stack
  const internalErr = new Error('Sensitive internal path /Users/secret/file.js');
  const r3 = invokeHandler(internalErr);
  assert.equal(r3.statusCode, 500);
  assert.deepEqual(r3.jsonBody, { error: 'Internal server error.' });

  // No error -> calls next()
  const r4 = invokeHandler(null);
  assert.equal(r4.nextCalledWith, null);
});

// ============================================================================
// F5: Special-Purpose IPv6 Ranges Tests
// ============================================================================

test('F5: ip-validator blocks fec0::/10 and ORCHID (2001:10::/28, 2001:20::/28) while allowing public IPv6', () => {
  const prohibited = ['fec0::1', 'fec0:0:0:1::1', '2001:10::1', '2001:20::1'];
  for (const ip of prohibited) {
    assert.equal(isProhibitedIP(ip), true, `Expected ${ip} to be prohibited`);
  }

  const publicIps = ['2001:4860:4860::8888', '2606:4700:4700::1111', '2001:30::1'];
  for (const ip of publicIps) {
    assert.equal(isProhibitedIP(ip), false, `Expected ${ip} to be allowed`);
  }
});
