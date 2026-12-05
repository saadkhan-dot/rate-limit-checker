const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimiter, extractClientIp, hashClientId } = require('../rate-limiter');
const { createApp } = require('../server');

function makeReq(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers };
}

function invokeLimiter(limiter, req) {
  const headers = {};
  let statusCode = 200;
  let jsonBody = null;
  let nextCalled = false;

  const res = {
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; return this; },
  };

  limiter(req, res, () => { nextCalled = true; });
  return { statusCode, headers, jsonBody, nextCalled };
}

test('Rate limiter: allows up to limit, blocks on exceed with 429 + headers, and resets after window', () => {
  let now = 1_000_000;
  const limiter = createRateLimiter({
    isRender: false,
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
    nowFn: () => now,
  });

  const req = makeReq('198.51.100.10');

  for (let i = 1; i <= 5; i++) {
    const r = invokeLimiter(limiter, req);
    assert.equal(r.nextCalled, true);
    assert.equal(r.headers['ratelimit-limit'], '5');
    assert.equal(r.headers['ratelimit-remaining'], String(5 - i));
    assert.equal(r.headers['x-ratelimit-limit'], '5');
    assert.equal(r.headers['x-ratelimit-remaining'], String(5 - i));
  }

  const blocked = invokeLimiter(limiter, req);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.match(blocked.jsonBody.error, /Too many test creation requests/);
  assert.equal(blocked.headers['ratelimit-remaining'], '0');
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  assert.ok(Number(blocked.headers['ratelimit-reset']) > 0);

  // Raw IP is hashed with SHA-256 and never stored raw
  for (const key of limiter._buckets.keys()) {
    assert.equal(key.includes('198.51.100.10'), false);
    assert.equal(key, hashClientId('198.51.100.10'));
  }

  now += 15 * 60 * 1000 + 1;
  const afterReset = invokeLimiter(limiter, req);
  assert.equal(afterReset.nextCalled, true);
  assert.equal(afterReset.headers['ratelimit-remaining'], '4');
});

test('Rate limiter: valid CF-Connecting-IP identifies IPv4 and IPv6 clients on Render', () => {
  const limiter = createRateLimiter({ isRender: true, maxRequests: 2, windowMs: 60_000 });

  // IPv4 client
  assert.equal(invokeLimiter(limiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '203.0.113.10' })).nextCalled, true);
  assert.equal(invokeLimiter(limiter, makeReq('10.0.0.6', { 'cf-connecting-ip': '203.0.113.10' })).nextCalled, true);
  assert.equal(invokeLimiter(limiter, makeReq('10.0.0.7', { 'cf-connecting-ip': '203.0.113.10' })).statusCode, 429);

  // Different IPv6 client has separate counter
  assert.equal(invokeLimiter(limiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '2001:4860:4860::8888' })).nextCalled, true);
  assert.equal(invokeLimiter(limiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '2001:4860:4860::8888' })).nextCalled, true);
  assert.equal(invokeLimiter(limiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '2001:4860:4860::8888' })).statusCode, 429);
});

test('Rate limiter: forged X-Forwarded-For does not bypass rate limiting on Render or locally', () => {
  const renderLimiter = createRateLimiter({ isRender: true, maxRequests: 2, windowMs: 60_000 });
  assert.equal(
    invokeLimiter(renderLimiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '1.1.1.1' })).nextCalled,
    true
  );
  assert.equal(
    invokeLimiter(renderLimiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '2.2.2.2' })).nextCalled,
    true
  );
  assert.equal(
    invokeLimiter(renderLimiter, makeReq('10.0.0.5', { 'cf-connecting-ip': '203.0.113.42', 'x-forwarded-for': '3.3.3.3' })).statusCode,
    429
  );

  // Local mode ignores both CF-Connecting-IP and X-Forwarded-For, using socket remoteAddress
  const localLimiter = createRateLimiter({ isRender: false, maxRequests: 2, windowMs: 60_000 });
  assert.equal(
    invokeLimiter(localLimiter, makeReq('127.0.0.1', { 'cf-connecting-ip': '8.8.8.8', 'x-forwarded-for': '1.1.1.1' })).nextCalled,
    true
  );
  assert.equal(
    invokeLimiter(localLimiter, makeReq('127.0.0.1', { 'cf-connecting-ip': '9.9.9.9', 'x-forwarded-for': '2.2.2.2' })).nextCalled,
    true
  );
  assert.equal(
    invokeLimiter(localLimiter, makeReq('127.0.0.1', { 'cf-connecting-ip': '4.4.4.4', 'x-forwarded-for': '3.3.3.3' })).statusCode,
    429
  );
});

test('Rate limiter: invalid or missing CF-Connecting-IP on Render falls back safely with warning', () => {
  const warnings = [];
  const warnFn = msg => warnings.push(msg);

  for (const bad of [undefined, '', 'not-an-ip', '203.0.113.1, 1.1.1.1', 'fe80::1%eth0', '999.999.999.999']) {
    const ip = extractClientIp(makeReq('10.0.0.9', bad !== undefined ? { 'cf-connecting-ip': bad } : {}), true, warnFn);
    assert.equal(ip, '10.0.0.9');
  }
  assert.equal(warnings.length, 6);
  for (const w of warnings) {
    assert.equal(w.includes('10.0.0.9'), false);
    assert.equal(w.includes('not-an-ip'), false);
  }
});

test('Server createApp exposes rate limiter, manager, and does not enable Express trust proxy', () => {
  const app = createApp();
  assert.ok(app._manager);
  assert.ok(app._rateLimiter);
  assert.equal(app.get('x-powered-by'), false);
  assert.equal(app.get('trust proxy'), false);
});
