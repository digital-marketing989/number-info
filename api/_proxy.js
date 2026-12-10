const https = require('https');
const http = require('http');

const UPSTREAM_TIMEOUT_MS = 9000;
const MAX_BODY_BYTES = 1024;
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

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Same-origin or non-browser client without Origin
  const host = req.headers.host;
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === host;
  } catch {
    return false;
  }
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

  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') {
      resolve(req.body);
      return;
    }
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body) > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(req.body));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
      return;
    }

    let raw = '';
    let bytes = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (aborted) return;
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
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
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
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

function sanitizeResponse(parsed, requestedNum) {
  const rawList = Array.isArray(parsed.results)
    ? parsed.results
    : Array.isArray(parsed.records)
      ? parsed.records
      : Array.isArray(parsed.data)
        ? parsed.data
        : [];

  const sanitizedResults = rawList
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      mobile: r.mobile ?? requestedNum,
      name: r.full_name ?? r.name ?? null,
      fname: r.father_name ?? r.fname ?? null,
      circle: r.region ?? r.circle ?? null,
      alt: r.alt_mobile ?? r.alt ?? r.alternate ?? null,
      email: r.email ?? null,
      id: r.document_number ?? r.passport_number ?? r.id ?? r.aadhar ?? null,
      address: r.address ?? null
    }));

  return {
    success: Boolean(parsed.success || parsed.status),
    number: requestedNum,
    total: sanitizedResults.length,
    results: sanitizedResults,
    truecaller_name: typeof parsed.truecaller_name === 'string' ? parsed.truecaller_name : null
  };
}

async function handleNumberLookup(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { success: false, error: 'Method not allowed. Use POST.' }, { Allow: 'POST' });
    return;
  }

  if (!isOriginAllowed(req)) {
    sendJson(res, 403, { success: false, error: 'Forbidden origin.' });
    return;
  }

  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    sendJson(res, 415, { success: false, error: 'Content-Type must be application/json.' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, err.statusCode || 400, { success: false, error: err.message || 'Invalid request body.' });
    return;
  }

  const num = typeof body.num === 'string' ? body.num.trim() : '';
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

    if (!parsed || (!parsed.success && !parsed.status)) {
      sendJson(res, upstream.statusCode === 200 ? 404 : upstream.statusCode, {
        success: false,
        error: 'No record found for this number.'
      }, rlHeaders);
      return;
    }

    sendJson(res, 200, sanitizeResponse(parsed, num), rlHeaders);
  } catch (err) {
    const isTimeout = err && /timeout/i.test(err.message);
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
