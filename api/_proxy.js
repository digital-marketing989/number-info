const https = require('https');
const http = require('http');

const UPSTREAM_TIMEOUT_MS = 9000;
const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60000;

// In-memory fallback store when shared Redis is not configured
const memoryStore = new Map();

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function getApiTarget(num) {
  const apiUrl = (process.env.OSINT_API_URL || '').trim();
  const apiKey = (process.env.OSINT_API_KEY || '').trim();

  if (apiUrl && apiKey) {
    const url = new URL(apiUrl);
    url.searchParams.set('key', apiKey);
    url.searchParams.set('num', num);
    return url;
  }

  const apiBase = (process.env.API_BASE || '').trim();
  if (apiBase) {
    const url = new URL(apiBase);
    url.searchParams.set('num', num);
    return url;
  }

  return null;
}

function checkMemoryRateLimit(ip, maxReq, windowMs) {
  const now = Date.now();
  if (memoryStore.size > 5000) {
    for (const [k, entry] of memoryStore.entries()) {
      if (entry.resetAt <= now) memoryStore.delete(k);
    }
  }

  let entry = memoryStore.get(ip);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 1, resetAt: now + windowMs };
    memoryStore.set(ip, entry);
    return { allowed: true, remaining: maxReq - 1, resetAfterSec: Math.ceil(windowMs / 1000) };
  }

  entry.count += 1;
  const remaining = Math.max(0, maxReq - entry.count);
  const resetAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  return { allowed: entry.count <= maxReq, remaining, resetAfterSec };
}

async function checkUpstashRateLimit(ip, maxReq, windowMs) {
  const redisUrl = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
  const redisToken = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!redisUrl || !redisToken) return null;

  const key = `ratelimit:num:${ip}`;
  const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
  const endpoint = new URL('/pipeline', redisUrl);

  const payload = JSON.stringify([
    ['INCR', key],
    ['EXPIRE', key, windowSec, 'NX'],
    ['TTL', key]
  ]);

  return new Promise((resolve) => {
    const lib = endpoint.protocol === 'http:' ? http : https;
    const req = lib.request(
      endpoint,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redisToken}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const count = Number(parsed?.[0]?.result ?? 1);
            const ttl = Number(parsed?.[2]?.result ?? windowSec);
            resolve({
              allowed: count <= maxReq,
              remaining: Math.max(0, maxReq - count),
              resetAfterSec: ttl > 0 ? ttl : windowSec
            });
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.write(payload);
    req.end();
  });
}

function sendJson(res, statusCode, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

function fetchUpstream(targetUrl) {
  return new Promise((resolve, reject) => {
    const lib = targetUrl.protocol === 'http:' ? http : https;
    const req = lib.get(targetUrl, (apiRes) => {
      let body = '';
      apiRes.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1024 * 1024) {
          req.destroy(new Error('Upstream response too large'));
        }
      });
      apiRes.on('end', () => {
        resolve({ statusCode: apiRes.statusCode || 200, body });
      });
    });

    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      req.destroy(new Error('Upstream request timeout'));
    });
    req.on('error', (err) => reject(err));
  });
}

async function handleNumberLookup(req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { success: false, error: 'Method not allowed. Use GET.' }, { Allow: 'GET' });
    return;
  }

  let num = '';
  if (req.query && typeof req.query.num === 'string') {
    num = req.query.num.trim();
  } else {
    const parsedUrl = new URL(req.url, 'http://localhost');
    num = (parsedUrl.searchParams.get('num') || '').trim();
  }

  if (!/^[6-9]\d{9}$/.test(num)) {
    sendJson(res, 400, { success: false, error: 'Invalid 10-digit Indian mobile number.' });
    return;
  }

  const maxReq = parseInt(process.env.RATE_LIMIT_MAX, 10) || DEFAULT_RATE_LIMIT_MAX;
  const windowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || DEFAULT_RATE_LIMIT_WINDOW_MS;
  const clientIp = getClientIp(req);

  const rl = (await checkUpstashRateLimit(clientIp, maxReq, windowMs))
    || checkMemoryRateLimit(clientIp, maxReq, windowMs);

  const rlHeaders = {
    'X-RateLimit-Limit': String(maxReq),
    'X-RateLimit-Remaining': String(rl.remaining),
    'X-RateLimit-Reset': String(rl.resetAfterSec)
  };

  if (!rl.allowed) {
    sendJson(
      res,
      429,
      { success: false, error: 'Rate limit exceeded. Please wait before retrying.' },
      { ...rlHeaders, 'Retry-After': String(rl.resetAfterSec) }
    );
    return;
  }

  let targetUrl;
  try {
    targetUrl = getApiTarget(num);
  } catch {
    targetUrl = null;
  }

  if (!targetUrl) {
    sendJson(res, 500, { success: false, error: 'Server API configuration is missing.' }, rlHeaders);
    return;
  }

  try {
    const upstream = await fetchUpstream(targetUrl);
    let parsed;
    try {
      parsed = JSON.parse(upstream.body);
    } catch {
      sendJson(res, 502, { success: false, error: 'Invalid response from upstream service.' }, rlHeaders);
      return;
    }

    if (upstream.statusCode >= 500) {
      sendJson(res, 502, { success: false, error: 'Upstream service unavailable.' }, rlHeaders);
      return;
    }

    sendJson(res, upstream.statusCode, parsed, rlHeaders);
  } catch (err) {
    const isTimeout = err && /timeout/i.test(err.message);
    // Log only safe error category without exposing URLs or credentials
    console.error(`[api/number] ${isTimeout ? 'Upstream timeout' : 'Upstream request failed'}`);
    sendJson(
      res,
      isTimeout ? 504 : 502,
      { success: false, error: isTimeout ? 'Request timed out. Please try again.' : 'Unable to reach lookup service.' },
      rlHeaders
    );
  }
}

module.exports = { handleNumberLookup };
