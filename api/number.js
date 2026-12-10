const https = require('https');

module.exports = (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache');

  const num = String((req.query && req.query.num) || '').trim();
  if (!/^[6-9]\d{9}$/.test(num)) {
    res.status(400).json({ success: false, error: 'Invalid 10-digit Indian mobile number.' });
    return;
  }

  const apiBase = process.env.API_BASE || 'https://ftosint.world/api/number?key=numberint3l';
  const separator = apiBase.includes('?') ? '&' : '?';
  const targetUrl = `${apiBase}${separator}num=${encodeURIComponent(num)}`;

  https.get(targetUrl, { timeout: 10000 }, (apiRes) => {
    let body = '';
    apiRes.on('data', (chunk) => { body += chunk; });
    apiRes.on('end', () => {
      res.status(apiRes.statusCode || 200);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(body);
    });
  }).on('error', (err) => {
    res.status(502).json({ success: false, error: `Upstream API error: ${err.message}` });
  });
};
