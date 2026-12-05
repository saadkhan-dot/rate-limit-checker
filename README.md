# Rate Limit Checker (MVP)

A small, local web app for controlled HTTP response diagnostics. Test only websites you own or are authorized to assess.


## Setup
1. Install Node.js 18 or newer.
2. In this folder run `npm install`.
3. Run `npm start`.
4. Open http://127.0.0.1:3000.

## Safety limits
- Maximum 10 sequential GET requests per test.
- Minimum 5 seconds between requests; maximum configurable interval 60 seconds.
- Stops when HTTP 429 is received.
- Does not follow redirects.
- Blocks localhost/private IP targets and hostnames resolving to private IPs.
- Request timeout: 12 seconds.

## Limitations
- Rate limit is only reported when observed; it does not infer or guarantee a site's exact limit.
- Redirects are recorded as returned responses and not followed.
- Test data is held in memory and is cleared when the server restarts.

## Tests

Run the automated request-engine tests with:

```bash
npm test
```

The tests use mocked responses (no external requests) to verify successful sequential requests, HTTP 429 stopping, timeout-error handling, stop behavior during an interval, rate-limit header extraction, and empty-result statistics. They simulate timeout errors; they do not measure a real 12-second network timeout.
