function jsonErrorHandler(err, req, res, next) {
  if (!err) return next();
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body exceeds the 10 KB limit.' });
  }
  if (err instanceof SyntaxError || err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  return res.status(500).json({ error: 'Internal server error.' });
}

module.exports = { jsonErrorHandler };
