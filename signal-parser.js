/**
 * Parses raw rate-limit headers collected by MVP 3 without mutating inputs
 * and without performing rate-limit classification.
 */

function parseNonNegativeInt(raw) {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 0) return { valid: true, value: raw };
    return { valid: false, error: 'Expected a non-negative integer.' };
  }
  if (typeof raw !== 'string') {
    return { valid: false, error: 'Expected a string or integer value.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, error: 'Empty numeric value.' };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, error: 'Expected a non-negative integer.' };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    return { valid: false, error: 'Integer exceeds safe range.' };
  }
  return { valid: true, value };
}

function parseRetryAfter(rawValue, nowMs) {
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    return { valid: false, raw: String(rawValue), error: 'Invalid Retry-After type.' };
  }
  const raw = String(rawValue);
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, raw, error: 'Empty Retry-After value.' };
  }

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0) {
      return { valid: false, raw, error: 'Retry-After seconds out of range.' };
    }
    return {
      valid: true,
      format: 'seconds',
      seconds,
      retryAt: new Date(nowMs + seconds * 1000).toISOString(),
      raw,
    };
  }

  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return { valid: false, raw, error: 'Retry-After numeric value must be a non-negative integer.' };
  }

  // Reject purely numeric-looking strings; parse standard HTTP-date strings.
  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) {
    return { valid: false, raw, error: 'Invalid Retry-After format.' };
  }

  const seconds = Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
  return {
    valid: true,
    format: 'http-date',
    seconds,
    retryAt: new Date(targetMs).toISOString(),
    raw,
  };
}

function inferResetUnit(value) {
  if (value >= 1_000_000_000_000) return 'epoch-ms';
  if (value >= 1_000_000_000) return 'epoch-seconds';
  return 'seconds';
}

/**
 * Splits a structured header string by delimiter outside double-quoted segments.
 */
function splitOutsideQuotes(input, delimiter) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (inQuotes) {
    return null; // Unterminated quote
  }
  if (current.trim() || parts.length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

/**
 * Parses IETF `RateLimit` structured header (e.g. `limit=100, remaining=99, reset=30`
 * or SFV parameter syntax `"default";r=99;t=30`).
 */
function parseStructuredRateLimit(rawValue) {
  const raw = String(rawValue ?? '');
  const trimmed = raw.trim();
  const entries = [];
  const errors = [];

  if (!trimmed) {
    errors.push({ header: 'ratelimit', field: 'ratelimit', raw, error: 'Empty RateLimit header.' });
    return { entries, errors };
  }

  const members = splitOutsideQuotes(trimmed, ',');
  if (!members) {
    errors.push({ header: 'ratelimit', field: 'ratelimit', raw, error: 'Malformed quoted string in RateLimit header.' });
    return { entries, errors };
  }

  const keyMap = {
    limit: 'limit',
    q: 'limit',
    remaining: 'remaining',
    r: 'remaining',
    reset: 'reset',
    t: 'reset',
  };

  for (const member of members) {
    if (!member) continue;
    const segments = splitOutsideQuotes(member, ';');
    if (!segments) {
      errors.push({ header: 'ratelimit', field: 'ratelimit', raw: member, error: 'Malformed parameter in RateLimit header.' });
      continue;
    }
    for (const seg of segments) {
      if (!seg) continue;
      const eqIdx = seg.indexOf('=');
      if (eqIdx === -1) continue; // Policy name or bare token (e.g. `"default"`)
      const k = seg.slice(0, eqIdx).trim().toLowerCase();
      const v = seg.slice(eqIdx + 1).trim();
      const mappedField = keyMap[k];
      if (!mappedField) continue;

      const parsed = parseNonNegativeInt(v);
      if (parsed.valid) {
        entries.push({
          field: mappedField,
          header: 'ratelimit',
          raw: v,
          value: parsed.value,
          valid: true,
        });
      } else {
        const errObj = {
          field: mappedField,
          header: 'ratelimit',
          raw: v,
          value: null,
          valid: false,
          error: parsed.error,
        };
        entries.push(errObj);
        errors.push({ header: 'ratelimit', field: mappedField, raw: v, error: parsed.error });
      }
    }
  }

  return { entries, errors };
}

const LEGACY_FIELD_MAP = {
  'ratelimit-limit': 'limit',
  'x-ratelimit-limit': 'limit',
  'x-rate-limit-limit': 'limit',
  'ratelimit-remaining': 'remaining',
  'x-ratelimit-remaining': 'remaining',
  'x-rate-limit-remaining': 'remaining',
  'ratelimit-reset': 'reset',
  'x-ratelimit-reset': 'reset',
  'x-rate-limit-reset': 'reset',
};

function detectConflict(field, validCandidates, valueKey = 'value') {
  if (validCandidates.length < 2) return null;
  const firstVal = validCandidates[0][valueKey];
  const disagrees = validCandidates.some(c => c[valueKey] !== firstVal);
  if (!disagrees) return null;
  return {
    field,
    values: validCandidates.map(c => ({
      header: c.header,
      raw: c.raw,
      [valueKey]: c[valueKey],
    })),
  };
}

function parseRateLimitHeaders(headers, options = {}) {
  const nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();

  const raw = {};
  const sources = {
    retryAfter: [],
    limit: [],
    remaining: [],
    reset: [],
  };
  const errors = [];
  const conflicts = [];

  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    const entries = typeof headers.entries === 'function'
      ? Array.from(headers.entries())
      : Object.entries(headers);

    for (const [k, v] of entries) {
      if (v === undefined || v === null) continue;
      const key = String(k).toLowerCase();
      const rawStr = String(v);
      raw[key] = rawStr;

      if (key === 'retry-after') {
        const parsed = parseRetryAfter(rawStr, nowMs);
        if (parsed.valid) {
          sources.retryAfter.push({
            header: key,
            raw: parsed.raw,
            seconds: parsed.seconds,
            format: parsed.format,
            retryAt: parsed.retryAt,
            valid: true,
          });
        } else {
          sources.retryAfter.push({
            header: key,
            raw: parsed.raw,
            seconds: null,
            format: null,
            retryAt: null,
            valid: false,
            error: parsed.error,
          });
          errors.push({ header: key, field: 'retryAfter', raw: parsed.raw, error: parsed.error });
        }
        continue;
      }

      if (key === 'ratelimit') {
        const structured = parseStructuredRateLimit(rawStr);
        for (const item of structured.entries) {
          if (item.field === 'reset' && item.valid) {
            sources.reset.push({ ...item, unitHint: inferResetUnit(item.value) });
          } else {
            sources[item.field].push(item);
          }
        }
        for (const err of structured.errors) {
          errors.push(err);
        }
        continue;
      }

      const legacyField = LEGACY_FIELD_MAP[key];
      if (legacyField) {
        const parsed = parseNonNegativeInt(rawStr);
        if (parsed.valid) {
          const item = {
            header: key,
            raw: rawStr,
            value: parsed.value,
            valid: true,
          };
          if (legacyField === 'reset') item.unitHint = inferResetUnit(parsed.value);
          sources[legacyField].push(item);
        } else {
          sources[legacyField].push({
            header: key,
            raw: rawStr,
            value: null,
            valid: false,
            error: parsed.error,
          });
          errors.push({ header: key, field: legacyField, raw: rawStr, error: parsed.error });
        }
      }
    }
  }

  const validRetry = sources.retryAfter.filter(s => s.valid);
  const validLimit = sources.limit.filter(s => s.valid);
  const validRemaining = sources.remaining.filter(s => s.valid);
  const validReset = sources.reset.filter(s => s.valid);

  for (const c of [
    detectConflict('retryAfter', validRetry, 'seconds'),
    detectConflict('limit', validLimit, 'value'),
    detectConflict('remaining', validRemaining, 'value'),
    detectConflict('reset', validReset, 'value'),
  ]) {
    if (c) conflicts.push(c);
  }

  return {
    raw,
    retryAfter: validRetry.length
      ? {
          seconds: validRetry[0].seconds,
          format: validRetry[0].format,
          retryAt: validRetry[0].retryAt,
          source: validRetry[0].header,
          raw: validRetry[0].raw,
        }
      : null,
    limit: validLimit.length
      ? {
          value: validLimit[0].value,
          source: validLimit[0].header,
          raw: validLimit[0].raw,
        }
      : null,
    remaining: validRemaining.length
      ? {
          value: validRemaining[0].value,
          source: validRemaining[0].header,
          raw: validRemaining[0].raw,
        }
      : null,
    reset: validReset.length
      ? {
          value: validReset[0].value,
          unitHint: validReset[0].unitHint,
          source: validReset[0].header,
          raw: validReset[0].raw,
        }
      : null,
    sources,
    conflicts,
    errors,
  };
}

module.exports = {
  parseRateLimitHeaders,
  parseRetryAfter,
  parseStructuredRateLimit,
};
