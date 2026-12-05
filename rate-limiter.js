const crypto = require('node:crypto');
const net = require('node:net');

const DEFAULT_MAX_REQUESTS = 5;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_CLIENTS = 10000;

function hashClientId(ip) {
  return crypto.createHash('sha256').update(String(ip || 'unknown')).digest('hex');
}

function normalizeRemoteIp(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('%')) return 'unknown';
  return net.isIP(trimmed) ? trimmed : 'unknown';
}

/**
 * Extracts the client IP safely.
 * - On Render (isRender === true): validates CF-Connecting-IP with net.isIP() and ignores X-Forwarded-For.
 *   Falls back safely to socket remoteAddress (with a non-sensitive warning) if CF-Connecting-IP is missing/invalid.
 * - Locally (isRender === false): always uses req.socket.remoteAddress, ignoring forwarding headers.
 */
function extractClientIp(req, isRender = false, warnFn = console.warn) {
  const remoteIp = normalizeRemoteIp(req?.socket?.remoteAddress);

  if (!isRender) {
    return remoteIp;
  }

  const cfRaw = req?.headers?.['cf-connecting-ip'];
  if (typeof cfRaw === 'string') {
    const candidate = cfRaw.trim();
    if (candidate && !candidate.includes('%') && net.isIP(candidate) !== 0) {
      return candidate;
    }
  }

  if (typeof warnFn === 'function') {
    warnFn('Missing or invalid CF-Connecting-IP header on Render; using socket fallback.');
  }
  return remoteIp;
}

function createRateLimiter(options = {}) {
  const maxRequests = options.maxRequests ?? DEFAULT_MAX_REQUESTS;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const isRender = options.isRender ?? (process.env.RENDER === 'true');
  const warnFn = options.warnFn ?? console.warn;
  const nowFn = options.nowFn || Date.now;
  const buckets = new Map();

  function pruneExpired(now) {
    const cutoff = now - windowMs;
    for (const [key, timestamps] of buckets.entries()) {
      const valid = timestamps.filter(ts => ts > cutoff);
      if (valid.length === 0) {
        buckets.delete(key);
      } else if (valid.length !== timestamps.length) {
        buckets.set(key, valid);
      }
    }
  }

  function middleware(req, res, next) {
    const now = nowFn();
    pruneExpired(now);

    const clientIp = extractClientIp(req, isRender, warnFn);
    const clientKey = hashClientId(clientIp);
    const timestamps = buckets.get(clientKey) || [];

    if (timestamps.length >= maxRequests) {
      const oldest = timestamps[0];
      const resetMs = Math.max(1000, oldest + windowMs - now);
      const retryAfterSeconds = Math.ceil(resetMs / 1000);
      const resetEpoch = Math.ceil((oldest + windowMs) / 1000);

      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.setHeader('RateLimit-Limit', String(maxRequests));
      res.setHeader('RateLimit-Remaining', '0');
      res.setHeader('RateLimit-Reset', String(retryAfterSeconds));
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Reset', String(resetEpoch));
      return res.status(429).json({
        error: 'Too many test creation requests. Please try again later.',
      });
    }

    if (!buckets.has(clientKey) && buckets.size >= MAX_TRACKED_CLIENTS) {
      const firstKey = buckets.keys().next().value;
      if (firstKey !== undefined) buckets.delete(firstKey);
    }

    timestamps.push(now);
    buckets.set(clientKey, timestamps);

    const remaining = Math.max(0, maxRequests - timestamps.length);
    const oldest = timestamps[0];
    const resetSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    const resetEpoch = Math.ceil((oldest + windowMs) / 1000);

    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetEpoch));

    return next();
  }

  middleware._buckets = buckets;
  return middleware;
}

module.exports = {
  createRateLimiter,
  extractClientIp,
  hashClientId,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_WINDOW_MS,
};
