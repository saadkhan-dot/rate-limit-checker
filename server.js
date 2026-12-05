const path = require('node:path');
const express = require('express');
const { validateTarget } = require('./target-validator');
const { jsonErrorHandler } = require('./json-error-handler');
const { createRateLimiter } = require('./rate-limiter');
const {
  createTestManager,
  MAX_CONCURRENT_TESTS,
  MAX_STORED_TESTS,
  TEST_RETENTION_MS,
} = require('./test-manager');

function createApp(options = {}) {
  const app = express();
  const manager = createTestManager(options);
  const isRender = options.isRender ?? (process.env.RENDER === 'true');
  const postTestsLimiter = options.rateLimiter || createRateLimiter({
    isRender,
    maxRequests: options.rateLimitMax,
    windowMs: options.rateLimitWindowMs,
    nowFn: options.nowFn,
  });

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '10kb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  app.post('/api/tests', postTestsLimiter, async (req, res) => {
    const result = await manager.startTest(req.body);
    res.status(result.status).json(result.body);
  });

  app.get('/api/tests/:id', (req, res) => {
    const publicTest = manager.getTest(req.params.id);
    if (!publicTest) return res.status(404).json({ error: 'Test not found.' });
    res.json(publicTest);
  });

  app.post('/api/tests/:id/stop', (req, res) => {
    if (!manager.stopTest(req.params.id)) return res.status(404).json({ error: 'Test not found.' });
    res.json({ status: 'stopping' });
  });

  app.get('/api/health', (req, res) => res.json({ ok: true, service: 'rate-limit-checker' }));

  app.use(jsonErrorHandler);

  app._manager = manager;
  app._rateLimiter = postTestsLimiter;
  return app;
}

if (require.main === module) {
  const app = createApp();
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  app.listen(port, host, () => console.log(`Rate Limit Checker running at http://${host}:${port}`));
}

module.exports = {
  createApp,
  jsonErrorHandler,
  validateTarget,
  MAX_CONCURRENT_TESTS,
  MAX_STORED_TESTS,
  TEST_RETENTION_MS,
};
