const { parseRateLimitHeaders } = require('./signal-parser');

/**
 * Classifies a single HTTP response record using parsed rate-limit signals.
 * Does not perform test-level aggregation or mutate inputs.
 *
 * Precedence:
 *   1. HTTP 429 -> confirmed_rate_limit
 *   2. 503 + valid Retry-After, or 403 + remaining === 0 -> possible_throttling
 *   3. Valid rate-limit headers without throttling -> headers_observed
 *   4. Missing HTTP status (without valid metadata) or only malformed headers -> insufficient_evidence
 *   5. Clean HTTP response without rate-limit signals -> no_signals
 *
 * Confidence labels:
 *   - high: Unambiguous status/header state (429, clean metadata, or clean no-signal HTTP response)
 *   - medium: Secondary throttling pattern (503+Retry-After, 403+remaining=0) or metadata with conflicts/errors
 *   - low: Missing HTTP response or only malformed/unusable rate-limit headers
 */
function hasValidRetryAfter(parsed) {
  return Boolean(
    parsed &&
    parsed.retryAfter &&
    typeof parsed.retryAfter === 'object' &&
    typeof parsed.retryAfter.seconds === 'number' &&
    Number.isFinite(parsed.retryAfter.seconds)
  );
}

function hasValidRemaining(parsed) {
  return Boolean(
    parsed &&
    parsed.remaining &&
    typeof parsed.remaining === 'object' &&
    typeof parsed.remaining.value === 'number' &&
    Number.isFinite(parsed.remaining.value)
  );
}

function collectWarnings(statusCode, parsed) {
  const warnings = [];

  for (const err of parsed.errors || []) {
    warnings.push({
      code: 'invalid_header_value',
      field: err.field,
      header: err.header,
      raw: err.raw,
      message: `Invalid ${err.header} value for ${err.field}: ${err.error}`,
    });
  }

  for (const conflict of parsed.conflicts || []) {
    warnings.push({
      code: 'conflicting_header_values',
      field: conflict.field,
      values: conflict.values,
      message: `Conflicting ${conflict.field} values across multiple rate-limit headers.`,
    });
  }

  if (parsed.reset && (parsed.reset.source === 'x-ratelimit-reset' || parsed.reset.source === 'x-rate-limit-reset')) {
    warnings.push({
      code: 'ambiguous_reset_unit',
      source: parsed.reset.source,
      inferredUnit: parsed.reset.unitHint,
      message: `Legacy ${parsed.reset.source} does not declare units explicitly (inferred: ${parsed.reset.unitHint}).`,
    });
  }

  if (statusCode === 429 && Object.keys(parsed.raw || {}).length === 0) {
    warnings.push({
      code: 'missing_rate_limit_headers',
      message: 'HTTP 429 received without rate-limit or Retry-After headers.',
    });
  }

  if (
    statusCode !== null &&
    statusCode >= 200 &&
    statusCode < 300 &&
    ((hasValidRemaining(parsed) && parsed.remaining.value === 0) || hasValidRetryAfter(parsed))
  ) {
    warnings.push({
      code: 'ambiguous_http_evidence',
      message: '2xx response paired with remaining=0 or Retry-After header.',
    });
  }

  return warnings;
}

function buildHeaderEvidence(parsed) {
  const evidence = [];
  if (parsed.retryAfter) {
    evidence.push({
      type: 'retry_after',
      source: parsed.retryAfter.source,
      seconds: parsed.retryAfter.seconds,
      format: parsed.retryAfter.format,
      raw: parsed.retryAfter.raw,
    });
  }
  if (parsed.limit) {
    evidence.push({
      type: 'limit',
      source: parsed.limit.source,
      value: parsed.limit.value,
      raw: parsed.limit.raw,
    });
  }
  if (parsed.remaining) {
    evidence.push({
      type: 'remaining',
      source: parsed.remaining.source,
      value: parsed.remaining.value,
      raw: parsed.remaining.raw,
    });
  }
  if (parsed.reset) {
    evidence.push({
      type: 'reset',
      source: parsed.reset.source,
      value: parsed.reset.value,
      unitHint: parsed.reset.unitHint,
      raw: parsed.reset.raw,
    });
  }
  return evidence;
}

function classifyResponse(response, parsedSignals = null) {
  const safeResponse = response && typeof response === 'object' && !Array.isArray(response) ? response : {};
  const statusCode = typeof safeResponse.statusCode === 'number' && Number.isFinite(safeResponse.statusCode)
    ? safeResponse.statusCode
    : null;

  const parsed = parsedSignals && typeof parsedSignals === 'object' && !Array.isArray(parsedSignals)
    ? parsedSignals
    : parseRateLimitHeaders(safeResponse.headers);

  const warnings = collectWarnings(statusCode, parsed);
  const headerEvidence = buildHeaderEvidence(parsed);
  const hasValidMetadata = headerEvidence.length > 0;
  const hasRawOrErrors = Object.keys(parsed.raw || {}).length > 0 || (parsed.errors || []).length > 0;

  // 1. Confirmed rate limit (HTTP 429)
  if (statusCode === 429) {
    return {
      classification: 'confirmed_rate_limit',
      confidence: 'high',
      evidence: [{ type: 'status_code', value: 429 }, ...headerEvidence],
      warnings,
      reason: 'HTTP 429 Too Many Requests received.',
    };
  }

  // 2. Explicit non-429 throttling patterns
  if (statusCode === 503 && hasValidRetryAfter(parsed)) {
    return {
      classification: 'possible_throttling',
      confidence: 'medium',
      evidence: [{ type: 'status_code', value: 503 }, ...headerEvidence],
      warnings,
      reason: 'HTTP 503 Service Unavailable paired with a valid Retry-After header.',
    };
  }

  const hasRemainingConflict = Array.isArray(parsed.conflicts) &&
    parsed.conflicts.some(c => c && c.field === 'remaining');

  if (statusCode === 403 && hasValidRemaining(parsed) && parsed.remaining.value === 0) {
    if (!hasRemainingConflict) {
      return {
        classification: 'possible_throttling',
        confidence: 'medium',
        evidence: [{ type: 'status_code', value: 403 }, ...headerEvidence],
        warnings,
        reason: 'HTTP 403 Forbidden paired with remaining quota equal to 0.',
      };
    }

    const hasOtherValidMetadata = Boolean(parsed.limit || parsed.reset || hasValidRetryAfter(parsed));
    if (!hasOtherValidMetadata) {
      return {
        classification: 'insufficient_evidence',
        confidence: 'low',
        evidence: [{ type: 'status_code', value: 403 }, ...headerEvidence],
        warnings,
        reason: 'HTTP 403 received with conflicting remaining quota values.',
      };
    }
  }

  // 3. Valid rate-limit metadata without throttling
  if (hasValidMetadata) {
    const hasConflictsOrErrors = (parsed.conflicts || []).length > 0 || (parsed.errors || []).length > 0;
    return {
      classification: 'headers_observed',
      confidence: hasConflictsOrErrors ? 'medium' : 'high',
      evidence: headerEvidence,
      warnings,
      reason: 'Valid rate-limit metadata observed without throttling.',
    };
  }

  // 4. Insufficient evidence (missing HTTP status or only malformed headers)
  if (statusCode === null || hasRawOrErrors) {
    const evidence = statusCode === null
      ? [{ type: 'missing_status_code', value: null }]
      : (parsed.errors || []).map(err => ({
          type: 'malformed_header',
          header: err.header,
          field: err.field,
          raw: err.raw,
        }));

    return {
      classification: 'insufficient_evidence',
      confidence: 'low',
      evidence,
      warnings,
      reason: statusCode === null
        ? 'No HTTP status code was received to evaluate rate limiting.'
        : 'Rate-limit headers were present but could not be parsed.',
    };
  }

  // 5. No rate-limit signals
  return {
    classification: 'no_signals',
    confidence: 'high',
    evidence: [],
    warnings,
    reason: 'HTTP response contained no rate-limit headers or throttling indicators.',
  };
}

module.exports = { classifyResponse };
