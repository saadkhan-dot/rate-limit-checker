const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRateLimitHeaders } = require('../signal-parser');
const { classifyResponse } = require('../signal-classifier');

const FIXED_NOW = Date.parse('2026-11-27T00:00:00.000Z');

test('MVP 4.2: HTTP 429 with headers -> confirmed_rate_limit (high)', () => {
  const response = {
    statusCode: 429,
    headers: { 'retry-after': '30', 'x-ratelimit-remaining': '0' },
  };
  const res = classifyResponse(response, parseRateLimitHeaders(response.headers, { nowMs: FIXED_NOW }));
  assert.equal(res.classification, 'confirmed_rate_limit');
  assert.equal(res.confidence, 'high');
  assert.ok(res.evidence.some(e => e.type === 'status_code' && e.value === 429));
  assert.ok(res.evidence.some(e => e.type === 'retry_after' && e.seconds === 30));
  assert.equal(res.warnings.length, 0);
});

test('MVP 4.2: HTTP 429 without headers -> confirmed_rate_limit (high) with missing-headers warning', () => {
  const res = classifyResponse({ statusCode: 429, headers: {} });
  assert.equal(res.classification, 'confirmed_rate_limit');
  assert.equal(res.confidence, 'high');
  assert.deepEqual(res.evidence, [{ type: 'status_code', value: 429 }]);
  assert.ok(res.warnings.some(w => w.code === 'missing_rate_limit_headers'));
});

test('MVP 4.2: HTTP 503 with valid Retry-After -> possible_throttling (medium)', () => {
  const res = classifyResponse({ statusCode: 503, headers: { 'retry-after': '45' } });
  assert.equal(res.classification, 'possible_throttling');
  assert.equal(res.confidence, 'medium');
  assert.ok(res.evidence.some(e => e.type === 'status_code' && e.value === 503));
  assert.ok(res.evidence.some(e => e.type === 'retry_after' && e.seconds === 45));
});

test('MVP 4.2: HTTP 503 without Retry-After -> no_signals (high)', () => {
  const res = classifyResponse({ statusCode: 503, headers: {} });
  assert.equal(res.classification, 'no_signals');
  assert.equal(res.confidence, 'high');
  assert.deepEqual(res.evidence, []);
});

test('MVP 4.2: HTTP 403 with remaining quota 0 -> possible_throttling (medium)', () => {
  const res = classifyResponse({ statusCode: 403, headers: { 'x-ratelimit-remaining': '0' } });
  assert.equal(res.classification, 'possible_throttling');
  assert.equal(res.confidence, 'medium');
  assert.ok(res.evidence.some(e => e.type === 'status_code' && e.value === 403));
  assert.ok(res.evidence.some(e => e.type === 'remaining' && e.value === 0));
});

test('MVP 4.2: HTTP 403 without quota signals -> no_signals (high)', () => {
  const res = classifyResponse({ statusCode: 403, headers: {} });
  assert.equal(res.classification, 'no_signals');
  assert.equal(res.confidence, 'high');
  assert.deepEqual(res.evidence, []);
});

test('MVP 4.2: HTTP 200 with valid quota headers -> headers_observed (high)', () => {
  const res = classifyResponse({
    statusCode: 200,
    headers: { 'ratelimit-limit': '100', 'ratelimit-remaining': '95', 'ratelimit-reset': '60' },
  });
  assert.equal(res.classification, 'headers_observed');
  assert.equal(res.confidence, 'high');
  assert.equal(res.evidence.length, 3);
  assert.equal(res.warnings.length, 0);
});

test('MVP 4.2: HTTP 200 with no rate-limit signals -> no_signals (high)', () => {
  const res = classifyResponse({ statusCode: 200, headers: {} });
  assert.equal(res.classification, 'no_signals');
  assert.equal(res.confidence, 'high');
  assert.deepEqual(res.evidence, []);
});

test('MVP 4.2: malformed headers only -> insufficient_evidence (low) with invalid_header_value warning', () => {
  const res = classifyResponse({
    statusCode: 200,
    headers: { 'x-ratelimit-remaining': 'abc', 'retry-after': '-10' },
  });
  assert.equal(res.classification, 'insufficient_evidence');
  assert.equal(res.confidence, 'low');
  assert.equal(res.warnings.filter(w => w.code === 'invalid_header_value').length, 2);
});

test('MVP 4.2: conflicting quota sources -> headers_observed (medium) with conflict warning', () => {
  const res = classifyResponse({
    statusCode: 200,
    headers: { 'ratelimit-remaining': '10', 'x-ratelimit-remaining': '3' },
  });
  assert.equal(res.classification, 'headers_observed');
  assert.equal(res.confidence, 'medium');
  assert.ok(res.warnings.some(w => w.code === 'conflicting_header_values' && w.field === 'remaining'));
});

test('MVP 4.2: ordinary 4xx and 5xx without rate-limit evidence -> no_signals', () => {
  for (const statusCode of [400, 404, 500, 502]) {
    const res = classifyResponse({ statusCode, headers: {} });
    assert.equal(res.classification, 'no_signals');
    assert.equal(res.confidence, 'high');
  }
});

test('MVP 4.2: missing, null, and unexpected inputs fail safely -> insufficient_evidence (low)', () => {
  for (const input of [null, undefined, {}, []]) {
    const res = classifyResponse(input);
    assert.equal(res.classification, 'insufficient_evidence');
    assert.equal(res.confidence, 'low');
  }
});

test('MVP 4.2: deterministic results and parser/classifier integration without mutation', () => {
  const response = {
    statusCode: 200,
    headers: { 'X-RateLimit-Reset': '1795737600', 'X-RateLimit-Remaining': '0' },
  };
  const parsed = parseRateLimitHeaders(response.headers, { nowMs: FIXED_NOW });
  const r1 = classifyResponse(response, parsed);
  const r2 = classifyResponse(response, parsed);

  assert.deepEqual(r1, r2);
  assert.equal(r1.classification, 'headers_observed');
  assert.ok(r1.warnings.some(w => w.code === 'ambiguous_reset_unit'));
  assert.ok(r1.warnings.some(w => w.code === 'ambiguous_http_evidence'));
});

// ============================================================================
// MVP 4.2.1 Edge-Case Regression Tests
// ============================================================================

test('MVP 4.2.1: 503 with incomplete parsedSignals (retryAfter undefined) -> no_signals', () => {
  const res = classifyResponse({ statusCode: 503 }, {});
  assert.equal(res.classification, 'no_signals');
});

test('MVP 4.2.1: 503 with retryAfter explicitly null -> no_signals', () => {
  const res = classifyResponse({ statusCode: 503 }, { retryAfter: null });
  assert.equal(res.classification, 'no_signals');
});

test('MVP 4.2.1: 403 with remaining undefined does not throw -> no_signals', () => {
  const res = classifyResponse({ statusCode: 403 }, {});
  assert.equal(res.classification, 'no_signals');
});

test('MVP 4.2.1: 403 with remaining null -> no_signals', () => {
  const res = classifyResponse({ statusCode: 403 }, { remaining: null });
  assert.equal(res.classification, 'no_signals');
});

test('MVP 4.2.1: 200 with incomplete parsedSignals does not emit false ambiguity warning', () => {
  const res = classifyResponse({ statusCode: 200 }, {});
  assert.equal(res.classification, 'no_signals');
  assert.equal(res.warnings.some(w => w.code === 'ambiguous_http_evidence'), false);
});

test('MVP 4.2.1: 200 with valid Retry-After emits ambiguous_http_evidence warning', () => {
  const res = classifyResponse({ statusCode: 200, headers: { 'retry-after': '10' } });
  assert.equal(res.classification, 'headers_observed');
  assert.equal(res.warnings.some(w => w.code === 'ambiguous_http_evidence'), true);
});

test('MVP 4.2.1: 200 with remaining=0 emits ambiguous_http_evidence warning', () => {
  const res = classifyResponse({ statusCode: 200, headers: { 'x-ratelimit-remaining': '0' } });
  assert.equal(res.classification, 'headers_observed');
  assert.equal(res.warnings.some(w => w.code === 'ambiguous_http_evidence'), true);
});

test('MVP 4.2.1: 403 with remaining=0 and conflicting remaining values -> insufficient_evidence', () => {
  const res = classifyResponse({
    statusCode: 403,
    headers: { 'ratelimit-remaining': '0', 'x-ratelimit-remaining': '5' },
  });
  assert.equal(res.classification, 'insufficient_evidence');
  assert.equal(res.confidence, 'low');
  assert.equal(res.warnings.some(w => w.code === 'conflicting_header_values' && w.field === 'remaining'), true);
});

test('MVP 4.2.1: 429 remains confirmed_rate_limit even with conflicting or malformed headers', () => {
  const res = classifyResponse({
    statusCode: 429,
    headers: {
      'ratelimit-remaining': '0',
      'x-ratelimit-remaining': '5',
      'retry-after': 'bad-value',
    },
  });
  assert.equal(res.classification, 'confirmed_rate_limit');
  assert.equal(res.confidence, 'high');
  assert.equal(res.warnings.some(w => w.code === 'conflicting_header_values'), true);
  assert.equal(res.warnings.some(w => w.code === 'invalid_header_value'), true);
});
