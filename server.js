/**
 * Luminous AI — secured backend
 * AI generation endpoints are intentionally paused until Luminous has its own
 * model service. GitHub OAuth and basic service/analytics routes remain.
 *
 * Required Render environment variables:
 *   ALLOWED_ORIGIN       https://luminousaistudio.netlify.app
 *   ADMIN_KEY            long random secret (at least 32 characters)
 *   GITHUB_CLIENT_ID     GitHub OAuth app client ID
 *   GITHUB_CLIENT_SECRET GitHub OAuth app secret
 *   DAILY_LIMIT          optional; defaults to 500
 *
 * Do not put secrets in frontend files or commit them to GitHub.
 */

'use strict';

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const DAILY_LIMIT = Math.max(1, Math.min(
  Number.parseInt(process.env.DAILY_LIMIT || '500', 10) || 500,
  10000
));

const allowedOrigins = (process.env.ALLOWED_ORIGIN ||
  'https://luminousaistudio.netlify.app')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);

app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    // Requests without an Origin header are not browser CORS requests.
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origin not allowed'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-Admin-Key'],
  maxAge: 86400
}));
app.use(express.json({ limit: '2mb', strict: true }));

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again later.' }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts. Please try again later.' }
});

app.use('/api', generalLimiter);

function safeString(value, maxLength = 120) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function isValidEmail(value) {
  return typeof value === 'string' &&
    value.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// In-memory quota and activity records are temporary and reset on restart.
// They are not an authentication system and must not be treated as such.
const quotaStore = new Map();
const ACTIVITY_LOG_CAP = 5000;
const activityLog = [];

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function logActivity(event, userId, meta) {
  activityLog.push({
    t: Date.now(),
    event: safeString(event, 60),
    userId: safeString(userId, 120) || 'anonymous',
    meta: meta && typeof meta === 'object' ? meta : null
  });
  if (activityLog.length > ACTIVITY_LOG_CAP) activityLog.shift();
}

// Basic service health endpoint. No provider/model names or secrets are exposed.
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok', service: 'Luminous AI backend' });
});

app.get('/health', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok' });
});

// Analytics accepts only short, non-sensitive event metadata.
// The userId is client supplied and is not proof of identity.
app.post('/api/track', (req, res) => {
  const body = req.body || {};
  const event = safeString(body.event, 60);
  const userId = safeString(body.userId, 120);

  if (!event || !/^[a-zA-Z0-9_.:-]+$/.test(event)) {
    return res.status(400).json({ error: 'Invalid event' });
  }

  const meta = {};
  if (body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)) {
    for (const [key, value] of Object.entries(body.meta).slice(0, 8)) {
      const safeKey = safeString(key, 40);
      if (safeKey) meta[safeKey] = safeString(String(value), 120);
    }
  }

  logActivity(event, userId, meta);
  return res.json({ ok: true });
});

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.length === bBuffer.length &&
    crypto.timingSafeEqual(aBuffer, bBuffer);
}

function requireAdmin(req, res, next) {
  const adminKey = process.env.ADMIN_KEY || '';
  if (adminKey.length < 32) {
    return res.status(503).json({
      error: 'Admin access is not configured securely on the server.'
    });
  }

  // Never accept admin credentials in query strings.
  const suppliedKey = req.get('X-Admin-Key') || '';
  if (!safeEqual(suppliedKey, adminKey)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = activityLog.filter(item => item.t >= since);
  const byEvent = {};
  const byUser = {};
  const byDay = {};
  const errors = [];

  for (const item of recent) {
    byEvent[item.event] = (byEvent[item.event] || 0) + 1;
    byUser[item.userId] = (byUser[item.userId] || 0) + 1;
    const day = new Date(item.t).toISOString().slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
    if (/error|failed/i.test(item.event)) errors.push(item);
  }

  res.set('Cache-Control', 'no-store');
  return res.json({
    totalEvents: recent.length,
    uniqueUsers: Object.keys(byUser).length,
    byEvent,
    byDay,
    topUsers: Object.entries(byUser)
      .sort((a, b) => b[1] - a[1]).slice(0, 20),
    recentErrors: errors.slice(-100).reverse(),
    recentEvents: recent.slice(-200).reverse(),
    logCapacity: ACTIVITY_LOG_CAP,
    logCurrentSize: activityLog.length
  });
});

// No unauthenticated email-based deletion. Add verified account ownership
// before enabling deletion of a specific user's records.
app.post('/api/delete-data', (req, res) => {
  return res.status(503).json({
    error: 'Verified account-based data deletion is not configured yet.',
    detail: 'Please contact Luminous support to request deletion.'
  });
});

// Quota routes are paused because the old implementation trusted a userId
// supplied by the browser. That allowed users to inspect/modify other quotas.
app.get('/api/quota/:userId', (req, res) => {
  return res.status(503).json({
    error: 'Quota lookup is temporarily unavailable while account verification is being secured.'
  });
});

app.post('/api/quota/bonus', (req, res) => {
  return res.status(503).json({
    error: 'Bonus quota is temporarily unavailable until ad rewards can be verified securely.'
  });
});

// AI endpoints are intentionally disabled. They do not contact any external
// AI provider. Keep their URLs so the existing frontend receives a clear,
// predictable response rather than a missing-route error.
function aiPaused(req, res) {
  return res.status(503).json({
    error: 'Luminous AI is temporarily unavailable.',
    detail: 'The Luminous AI engine is being prepared. Please try again later.'
  });
}

app.post('/api/chat', aiPaused);
app.post('/api/summarize', aiPaused);
app.post('/api/generate-image', aiPaused);
app.post('/api/code-agent', aiPaused);

// GitHub OAuth remains available; it is for sign-in only, not AI generation.
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';

app.post('/api/github-oauth', authLimiter, async (req, res) => {
  try {
    if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
      return res.status(503).json({
        error: 'GitHub sign-in is not configured on the server.'
      });
    }

    const code = safeString(req.body && req.body.code, 2048);
    const redirectUri = safeString(req.body && req.body.redirectUri, 500);
    if (!code) return res.status(400).json({ error: 'Missing authorization code.' });

    // Restrict callback origin to the configured Luminous website.
    let callback;
    try {
      callback = new URL(redirectUri);
    } catch {
      return res.status(400).json({ error: 'Invalid redirect URI.' });
    }
    if (!allowedOrigins.includes(callback.origin) || callback.protocol !== 'https:') {
      return res.status(400).json({ error: 'Redirect URI is not allowed.' });
    }

    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri
      }),
      signal: AbortSignal.timeout(12000)
    });

    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) {
      return res.status(502).json({ error: 'GitHub sign-in failed.' });
    }

    const githubHeaders = {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Luminous-AI'
    };

    const userResponse = await fetch('https://api.github.com/user', {
      headers: githubHeaders,
      signal: AbortSignal.timeout(12000)
    });
    if (!userResponse.ok) {
      return res.status(502).json({ error: 'Could not verify the GitHub account.' });
    }

    const user = await userResponse.json();
    let email = user.email;

    if (!email) {
      const emailResponse = await fetch('https://api.github.com/user/emails', {
        headers: githubHeaders,
        signal: AbortSignal.timeout(12000)
      });
      const emails = emailResponse.ok ? await emailResponse.json() : [];
      const primary = Array.isArray(emails)
        ? emails.find(item => item.primary && item.verified)
        : null;
      email = primary ? primary.email : null;
    }

    if (!isValidEmail(email)) {
      return res.status(502).json({
        error: 'GitHub account does not have an accessible verified email.'
      });
    }

    res.set('Cache-Control', 'no-store');
    return res.json({
      name: safeString(user.name || user.login, 100),
      email: email.toLowerCase()
    });
  } catch (error) {
    console.error('GitHub OAuth error:', error.message);
    return res.status(502).json({ error: 'GitHub sign-in could not be completed.' });
  }
});

// Consistent JSON errors; do not expose stack traces or internal details.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.message === 'Origin not allowed') {
    return res.status(403).json({ error: 'Origin not allowed.' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large.' });
  }
  console.error('Unhandled server error:', err && err.message);
  return res.status(500).json({ error: 'Internal server error.' });
});

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
app.listen(PORT, () => {
  console.log(`Luminous AI backend running securely on port ${PORT}`);
});
