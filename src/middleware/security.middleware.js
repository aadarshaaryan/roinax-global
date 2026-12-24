import crypto from 'crypto';

const CSRF_COOKIE_NAME = 'roinax_csrf';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HEX_TOKEN_RE = /^[a-f0-9]{64}$/;

// Parse a single cookie value from the Cookie header without extra dependencies
const parseCookie = (cookieHeader, name) => {
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(eqIdx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
};

// Constant-time comparison for CSRF tokens
const tokensMatch = (expected, received) => {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  if (!expected || !received) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

// Normalize a Host / X-Forwarded-Host value using the candidate URL's protocol so :80/:443 match cleanly
const normalizeHostForProtocol = (rawHost, protocol) => {
  if (!rawHost || typeof rawHost !== 'string') return null;
  const first = rawHost.split(',')[0].trim().toLowerCase();
  if (!first) return null;
  try {
    return new URL(`${protocol || 'http:'}//${first}`).host.toLowerCase();
  } catch {
    return null;
  }
};

// Verify Origin or Referer matches an expected host for this request when present
const urlMatchesRequest = (rawUrl, req) => {
  const parsed = new URL(rawUrl);
  const urlHost = parsed.host.toLowerCase();
  const protocol = parsed.protocol;

  const candidates = [];
  const hostHeader = normalizeHostForProtocol(req.get('host'), protocol);
  if (hostHeader) candidates.push(hostHeader);

  if (req.app?.get('trust proxy')) {
    const forwardedHost = normalizeHostForProtocol(req.get('x-forwarded-host'), protocol);
    if (forwardedHost) candidates.push(forwardedHost);
  }

  if (candidates.length === 0 && req.hostname) {
    candidates.push(String(req.hostname).trim().toLowerCase());
  }

  return candidates.includes(urlHost);
};

const isSameOriginRequest = (req) => {
  const origin = req.get('origin');
  if (origin && origin !== 'null') {
    try {
      return urlMatchesRequest(origin, req);
    } catch {
      return false;
    }
  }

  const referer = req.get('referer');
  if (referer && referer !== 'null') {
    try {
      return urlMatchesRequest(referer, req);
    } catch {
      return false;
    }
  }

  // If Origin/Referer are absent or opaque ('null'), rely on SameSite=Lax + HttpOnly CSRF token validation
  return true;
};

const rejectCsrf = (req, res, message = 'Invalid or missing CSRF token. Please refresh and try again.') => {
  const wantsJson =
    req.xhr ||
    req.path.startsWith('/api/') ||
    req.headers.accept?.includes('application/json');

  if (wantsJson) {
    return res.status(403).json({ success: false, message });
  }
  return res.status(403).send(message);
};

// Double-submit CSRF middleware (HttpOnly SameSite=Lax cookie + X-CSRF-Token header or _csrf body field)
export const csrfProtection = (req, res, next) => {
  const isProd = process.env.NODE_ENV === 'production';

  let token = parseCookie(req.headers.cookie, CSRF_COOKIE_NAME);
  if (!token || !HEX_TOKEN_RE.test(token)) {
    token = crypto.randomBytes(32).toString('hex');
    res.cookie(CSRF_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
    });
  }

  req.csrfToken = token;
  res.locals.csrfToken = token;

  if (SAFE_METHODS.has(req.method)) {
    return next();
  }

  // Always enforce Origin/Referer check on state-changing requests
  if (!isSameOriginRequest(req)) {
    return rejectCsrf(req, res, 'Cross-site request blocked.');
  }

  // Multipart form bodies are not parsed until multer runs; validate token via verifyMultipartCsrf after multer
  if (req.is('multipart/form-data')) {
    req._csrfDeferred = true;
    return next();
  }

  const submittedToken = req.get('x-csrf-token') || req.body?._csrf;
  if (!tokensMatch(token, submittedToken)) {
    return rejectCsrf(req, res);
  }

  return next();
};

// Call immediately after multer on multipart/form-data routes
export const verifyMultipartCsrf = (req, res, next) => {
  if (!req._csrfDeferred) return next();

  const expected = req.csrfToken || parseCookie(req.headers.cookie, CSRF_COOKIE_NAME);
  const submitted = req.get('x-csrf-token') || req.body?._csrf;

  if (!tokensMatch(expected, submitted)) {
    return rejectCsrf(req, res);
  }

  return next();
};

// Export cookie name so logout can clear/rotate it cleanly
export { CSRF_COOKIE_NAME };

// Safe relative-path redirect validator (prevents open redirects like //evil.com or /\evil.com)
export const isSafeRedirectPath = (target) => {
  if (typeof target !== 'string') return false;
  if (!target.startsWith('/')) return false;
  if (target.startsWith('//') || target.startsWith('/\\')) return false;
  return true;
};

// Lightweight, memory-bounded, zero-dependency rate limiter
export const createRateLimiter = ({
  windowMs = 15 * 60 * 1000,
  max = 20,
  maxEntries = 10000,
  keyFn = (req) => req.ip || req.socket?.remoteAddress || 'unknown',
  message = 'Too many requests. Please try again later.',
} = {}) => {
  const hits = new Map();

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));

  if (typeof cleanupInterval.unref === 'function') {
    cleanupInterval.unref();
  }

  return (req, res, next) => {
    const key = String(keyFn(req) || 'unknown');
    const now = Date.now();
    let entry = hits.get(key);

    if (!entry || now >= entry.resetAt) {
      if (hits.size >= maxEntries) {
        // Evict oldest expired entries or first entry to keep memory strictly bounded
        const firstKey = hits.keys().next().value;
        if (firstKey !== undefined) hits.delete(firstKey);
      }
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;

    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));

    if (entry.count > max) {
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message,
      });
    }

    return next();
  };
};
