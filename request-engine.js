const http = require('node:http');
const https = require('node:https');
const { parseIP, isProhibitedIP } = require('./ip-validator');

function headerSignals(headers) {
  if (!headers || typeof headers.entries !== 'function') return {};
  const out = {};
  for (const [k, v] of headers.entries()) {
    const key = k.toLowerCase();
    if (
      key === 'retry-after' ||
      key === 'ratelimit' ||
      key.startsWith('ratelimit-') ||
      key.startsWith('x-ratelimit-') ||
      key.startsWith('x-rate-limit-')
    ) {
      out[key] = v;
    }
  }
  return out;
}

function isCancelledResult(r) {
  return Boolean(r && (r.cancelled === true || r.error === 'Request stopped by user'));
}

function summary(results) {
  const active = results.filter(r => !isCancelledResult(r));
  const times = active.map(r => r.responseTimeMs).filter(Number.isFinite);
  const success = active.filter(r => r.statusCode >= 200 && r.statusCode < 400).length;
  const limited = active.filter(r => r.rateLimited).length;
  return {
    total: results.length,
    successful: success,
    failed: active.length - success,
    rateLimitEvents: limited,
    successRate: active.length ? Math.round(success / active.length * 100) : 0,
    avgResponseTimeMs: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : 0,
    minResponseTimeMs: times.length ? Math.min(...times) : 0,
    maxResponseTimeMs: times.length ? Math.max(...times) : 0
  };
}

function normalizeHost(hostname) {
  const lower = String(hostname || '').toLowerCase();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

function validatePinnedAddresses(expectedHost, resolvedAddresses) {
  if (Array.isArray(resolvedAddresses) && resolvedAddresses.length > 0) {
    const validated = [];
    for (const entry of resolvedAddresses) {
      const parsed = parseIP(entry && entry.address);
      if (!parsed || isProhibitedIP(parsed.ip)) {
        throw new Error('Destination IP is prohibited or invalid.');
      }
      validated.push({ address: parsed.ip, family: parsed.family });
    }
    return validated;
  }

  const literal = parseIP(expectedHost);
  if (literal) {
    if (isProhibitedIP(literal.ip)) {
      throw new Error('Destination IP is prohibited.');
    }
    return [{ address: literal.ip, family: literal.family }];
  }

  throw new Error('Target must have pre-validated resolved addresses.');
}

function createPinnedLookup(expectedHost, validatedAddresses) {
  const normalizedExpected = normalizeHost(expectedHost);
  return function pinnedLookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : (options || {});
    if (normalizeHost(hostname) !== normalizedExpected) {
      return cb(new Error('Unexpected hostname during request execution.'));
    }
    for (const addr of validatedAddresses) {
      if (isProhibitedIP(addr.address)) {
        return cb(new Error('Blocked connection to prohibited destination.'));
      }
    }
    if (opts.all) {
      return cb(null, validatedAddresses.map(a => ({ address: a.address, family: a.family })));
    }
    return cb(null, validatedAddresses[0].address, validatedAddresses[0].family);
  };
}

function toHeaders(nodeHeaders) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(nodeHeaders || {})) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v !== undefined) {
      headers.set(k, String(v));
    }
  }
  return headers;
}

/**
 * Performs a single non-redirecting HTTP/HTTPS GET pinned to pre-validated IP addresses.
 */
async function pinnedFetch(targetUrl, options = {}, resolvedAddresses = null, transportOverride = null) {
  const parsedUrl = new URL(targetUrl);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are allowed.');
  }

  const expectedHost = normalizeHost(parsedUrl.hostname);
  const validated = validatePinnedAddresses(expectedHost, resolvedAddresses);
  const lookup = createPinnedLookup(expectedHost, validated);
  const transport = transportOverride || (parsedUrl.protocol === 'https:' ? https : http);

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request(
      parsedUrl,
      {
        method: options.method || 'GET',
        headers: options.headers,
        signal: options.signal,
        lookup,
        agent: false,
      },
      res => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode,
          headers: toHeaders(res.headers),
          body: {
            cancel: async () => {
              res.destroy();
            },
          },
        });
      }
    );

    req.on('socket', socket => {
      socket.on('connect', () => {
        if (socket.remoteAddress && isProhibitedIP(socket.remoteAddress)) {
          req.destroy(new Error('Blocked connection to prohibited destination.'));
        }
      });
    });

    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });

    req.end();
  });
}

function validateTestConfig(test) {
  if (!test || typeof test !== 'object' || Array.isArray(test)) {
    throw new Error('Invalid test configuration.');
  }
  if (typeof test.url !== 'string' || !test.url.trim()) {
    throw new Error('Invalid target URL.');
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(test.url);
  } catch {
    throw new Error('Invalid target URL.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS URLs are allowed.');
  }
  if (!Array.isArray(test.results)) {
    throw new Error('Test results collection must be an array.');
  }
  if (typeof test.requestCount !== 'number' || !Number.isInteger(test.requestCount) || test.requestCount < 1 || test.requestCount > 10) {
    throw new Error('Request count must be an integer between 1 and 10.');
  }
  if (typeof test.intervalSeconds !== 'number' || !Number.isInteger(test.intervalSeconds) || test.intervalSeconds < 5 || test.intervalSeconds > 60) {
    throw new Error('Interval must be an integer between 5 and 60 seconds.');
  }
}

async function runTest(test) {
  validateTestConfig(test);
  const fetchImpl = test.fetchImpl || ((url, opts) => pinnedFetch(url, opts, test.resolvedAddresses));
  for (let i = 0; i < test.requestCount; i++) {
    if (test.stopRequested) { test.status = 'stopped'; break; }
    if (i > 0) {
      if (test.waitBetweenRequests) await test.waitBetweenRequests();
      else await new Promise(resolve => { test.waitResolve = resolve; test.waitTimer = setTimeout(resolve, test.intervalSeconds * 1000); });
    }
    test.waitResolve = null; test.waitTimer = null;
    if (test.stopRequested) { test.status = 'stopped'; break; }
    const started = Date.now();
    const requestAbort = new AbortController();
    const timeoutSignal = AbortSignal.timeout(12000);
    const signal = AbortSignal.any([requestAbort.signal, timeoutSignal]);
    test.abortController = requestAbort;
    let entry;
    let stoppedInFlight = false;
    try {
      const response = await fetchImpl(test.url, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'User-Agent': 'RateLimitChecker/1.0 (controlled diagnostic)' },
      });
      const duration = Date.now() - started;
      const rateLimited = response.status === 429;
      entry = {
        index: i + 1,
        timestamp: new Date().toISOString(),
        statusCode: response.status,
        responseTimeMs: duration,
        rateLimited,
        headers: headerSignals(response.headers),
        error: response.status >= 400 ? `HTTP ${response.status}` : null
      };
      try { await response.body?.cancel(); } catch {}
    } catch (err) {
      if (requestAbort.signal.aborted || test.stopRequested) {
        stoppedInFlight = true;
        entry = {
          index: i + 1,
          timestamp: new Date().toISOString(),
          statusCode: null,
          responseTimeMs: Date.now() - started,
          rateLimited: false,
          headers: {},
          error: 'Request stopped by user'
        };
      } else {
        entry = {
          index: i + 1,
          timestamp: new Date().toISOString(),
          statusCode: null,
          responseTimeMs: Date.now() - started,
          rateLimited: false,
          headers: {},
          error: timeoutSignal.aborted || err.name === 'TimeoutError' || err.name === 'AbortError'
            ? 'Request timed out'
            : String(err.message || err)
        };
      }
    } finally {
      test.abortController = null;
    }
    test.results.push(entry);
    test.progress = test.results.length;
    test.summary = summary(test.results);
    if (stoppedInFlight || test.stopRequested) {
      test.status = 'stopped';
      test.stopReason = 'Test stopped by user.';
      break;
    }
    if (entry.rateLimited) { test.status = 'rate_limited'; test.stopReason = 'HTTP 429 received; test stopped to respect the server.'; break; }
  }
  if (test.status === 'running') test.status = test.stopRequested ? 'stopped' : 'completed';
  test.finishedAt = new Date().toISOString();
}

module.exports = {
  runTest,
  summary,
  headerSignals,
  toHeaders,
  pinnedFetch,
  createPinnedLookup,
  validatePinnedAddresses,
};
