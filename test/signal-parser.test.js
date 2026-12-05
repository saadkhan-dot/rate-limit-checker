const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRateLimitHeaders } = require('../signal-parser');

const FIXED_NOW = Date.parse('2026-11-27T00:00:00.000Z');

test('MVP 4.1: parses numeric Retry-After seconds', () => {
  const res = parseRateLimitHeaders({ 'retry-after': '30' }, { nowMs: FIXED_NOW });
  assert.deepEqual(res.retryAfter, {
    seconds: 30,
    format: 'seconds',
    retryAt: '2026-11-27T00:00:30.000Z',
    source: 'retry-after',
    raw: '30',
  });
  assert.equal(res.errors.length, 0);
});

test('MVP 4.1: parses HTTP-date Retry-After', () => {
  const res = parseRateLimitHeaders(
    { 'Retry-After': 'Fri, 27 Nov 2026 00:01:00 GMT' },
    { nowMs: FIXED_NOW }
  );
  assert.deepEqual(res.retryAfter, {
    seconds: 60,
    format: 'http-date',
    retryAt: '2026-11-27T00:01:00.000Z',
    source: 'retry-after',
    raw: 'Fri, 27 Nov 2026 00:01:00 GMT',
  });
  assert.equal(res.errors.length, 0);
});

test('MVP 4.1: handles invalid, negative, and empty Retry-After safely', () => {
  for (const bad of ['', '   ', '-5', '1.5', 'not-a-date']) {
    const res = parseRateLimitHeaders({ 'retry-after': bad }, { nowMs: FIXED_NOW });
    assert.equal(res.retryAfter, null);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0].field, 'retryAfter');
  }
});

test('MVP 4.1: handles missing, empty, null, and undefined headers safely', () => {
  for (const input of [null, undefined, {}, []]) {
    const res = parseRateLimitHeaders(input, { nowMs: FIXED_NOW });
    assert.equal(res.retryAfter, null);
    assert.equal(res.limit, null);
    assert.equal(res.remaining, null);
    assert.equal(res.reset, null);
    assert.deepEqual(res.conflicts, []);
    assert.deepEqual(res.errors, []);
  }
});

test('MVP 4.1: parses valid RateLimit structured header (key=value and SFV)', () => {
  const kv = parseRateLimitHeaders(
    { ratelimit: 'limit=100, remaining=99, reset=30' },
    { nowMs: FIXED_NOW }
  );
  assert.deepEqual(kv.limit, { value: 100, source: 'ratelimit', raw: '100' });
  assert.deepEqual(kv.remaining, { value: 99, source: 'ratelimit', raw: '99' });
  assert.deepEqual(kv.reset, { value: 30, unitHint: 'seconds', source: 'ratelimit', raw: '30' });
  assert.equal(kv.errors.length, 0);

  const sfv = parseRateLimitHeaders(
    { ratelimit: '"default,v1";q=200;r=42;t=15' },
    { nowMs: FIXED_NOW }
  );
  assert.equal(sfv.limit.value, 200);
  assert.equal(sfv.remaining.value, 42);
  assert.equal(sfv.reset.value, 15);
  assert.equal(sfv.errors.length, 0);
});

test('MVP 4.1: parses legacy rate-limit headers case-insensitively', () => {
  const res = parseRateLimitHeaders({
    'X-RateLimit-Limit': '500',
    'X-Rate-Limit-Remaining': '12',
    'RateLimit-Reset': '1795737600',
  }, { nowMs: FIXED_NOW });

  assert.deepEqual(res.limit, { value: 500, source: 'x-ratelimit-limit', raw: '500' });
  assert.deepEqual(res.remaining, { value: 12, source: 'x-rate-limit-remaining', raw: '12' });
  assert.deepEqual(res.reset, { value: 1795737600, unitHint: 'epoch-seconds', source: 'ratelimit-reset', raw: '1795737600' });
  assert.equal(res.errors.length, 0);
});

test('MVP 4.1: preserves multiple conventions and flags conflicting values', () => {
  const res = parseRateLimitHeaders({
    'ratelimit-remaining': '10',
    'x-ratelimit-remaining': '4',
    'x-rate-limit-limit': '100',
    'ratelimit-limit': '100',
  }, { nowMs: FIXED_NOW });

  assert.equal(res.sources.remaining.length, 2);
  assert.equal(res.sources.limit.length, 2);
  // limit agrees (100 === 100), remaining conflicts (10 !== 4)
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].field, 'remaining');
  assert.equal(res.conflicts[0].values.length, 2);
});

test('MVP 4.1: rejects invalid numeric values without throwing or inventing values', () => {
  const res = parseRateLimitHeaders({
    ratelimit: 'limit=abc, remaining=-1',
    'x-ratelimit-reset': '12.5',
    'x-rate-limit-limit': '',
  }, { nowMs: FIXED_NOW });

  assert.equal(res.limit, null);
  assert.equal(res.remaining, null);
  assert.equal(res.reset, null);
  assert.equal(res.errors.length, 4);
});

test('MVP 4.1: output is deterministic and does not mutate input objects', () => {
  const input = { 'Retry-After': '10', 'X-RateLimit-Remaining': '5' };
  const snapshot = JSON.stringify(input);
  const opts = { nowMs: FIXED_NOW };

  const a = parseRateLimitHeaders(input, opts);
  const b = parseRateLimitHeaders(input, opts);

  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(input), snapshot);
});
