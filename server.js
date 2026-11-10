/**
 * Luminous AI — backend server
 * Deploy this on Render as a Web Service.
 *
 * Responsibilities:
 *  - Keeps your GEMINI_API_KEY secret (never expose it in the HTML app)
 *  - Proxies chat requests to Gemini 3.6 Flash
 *  - Supports web-search grounding when the client asks for it
 *  - Accepts image attachments (base64 data URLs) for vision input
 *  - Basic per-user daily quota tracked in memory (swap for Firebase
 *    Realtime Database if you want it to persist across restarts and
 *    across devices — same pattern as the CCC app's student quotas)
 *
 * Required environment variables on Render:
 *   GEMINI_API_KEY      - your Gemini API key
 *   GEMINI_MODEL        - defaults to "gemini-3.6-flash" if unset
 *   ALLOWED_ORIGIN       - optional, lock CORS to your app's origin
 *   DAILY_LIMIT          - optional, defaults to 500
 */

const express = require('express');
const cors = require('cors');

const app = express();
app.use(express.json({ limit: '15mb' })); // room for image attachments
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));

// Paste your Gemini API key between the quotes below if you're not using
// a Render environment variable. If GEMINI_API_KEY is set on Render, that
// takes priority automatically — you don't need to touch this line.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'PASTE_YOUR_GEMINI_API_KEY_HERE';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image';
const DAILY_LIMIT = parseInt(process.env.DAILY_LIMIT || '500', 10);

function friendlyQuotaMessage(rawDetail) {
  return "Google's Gemini API has temporarily rate-limited this key (its own limit, separate from the app's daily counter). Free-tier keys allow a limited number of requests per minute and per day — this usually clears within a minute or so, or resets at the next daily cycle. If it keeps happening, enabling billing on the Google Cloud project tied to this API key raises those limits a lot. Details from Google: " + (rawDetail || 'quota exceeded');
}

// Gemini's 429 responses include a structured RetryInfo detail with the exact
// cooldown (e.g. "58.28s") — pull that out so the client can show a real
// countdown and auto-retry instead of dumping Google's whole error paragraph.
function extractRetryDelaySeconds(errBody) {
  try {
    const parsed = JSON.parse(errBody);
    const details = (parsed.error && parsed.error.details) || [];
    const retryInfo = details.find(d => (d['@type'] || '').includes('RetryInfo'));
    if (retryInfo && retryInfo.retryDelay) {
      const seconds = parseFloat(String(retryInfo.retryDelay).replace('s', ''));
      if (!isNaN(seconds)) return Math.ceil(seconds);
    }
  } catch (e) {}
  return null;
}

// --- very simple in-memory quota store -------------------------------
// NOTE: resets on server restart / redeploy, and doesn't sync across
// devices. The client also tracks its own quota in localStorage.
// For production-grade tracking, mirror this into Firebase Realtime DB
// the same way the CCC owner app tracks per-student quotas.
const quotaStore = new Map(); // userId -> { date, remaining }

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function checkAndConsumeQuota(userId) {
  const key = userId || 'anonymous';
  let entry = quotaStore.get(key);
  if (!entry || entry.date !== todayKey()) {
    entry = { date: todayKey(), remaining: DAILY_LIMIT };
  }
  if (entry.remaining <= 0) return false;
  entry.remaining -= 1;
  quotaStore.set(key, entry);
  return true;
}

// --- activity tracking (for your team's dashboard, NOT message content) ----
// Logs what happened (event type, feature used, error type) and when,
// never what was said. Capped ring buffer in memory — resets on restart/
// redeploy, same limitation as the quota store above. Good enough to spot
// patterns and bugs; swap for a real database if you want history to persist
// long-term.
const ACTIVITY_LOG_CAP = 5000;
const activityLog = [];
const ADMIN_KEY = process.env.ADMIN_KEY || '';

function logActivity(event, userId, meta) {
  activityLog.push({
    t: Date.now(),
    event,
    userId: userId || 'anonymous',
    meta: meta || null
  });
  if (activityLog.length > ACTIVITY_LOG_CAP) activityLog.shift();
}

app.post('/api/track', (req, res) => {
  try {
    const { event, userId, meta } = req.body || {};
    if (!event || typeof event !== 'string' || event.length > 60) {
      return res.status(400).json({ error: 'Invalid event' });
    }
    // meta is for short structured context only (an error code, a feature name) —
    // never pass message text into this; keep payloads small and non-sensitive.
    const safeMeta = meta && typeof meta === 'object'
      ? Object.fromEntries(Object.entries(meta).slice(0, 8).map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 200)]))
      : null;
    logActivity(event, userId, safeMeta);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Internal server error' });
  }
});

function requireAdmin(req, res, next) {
  if (!ADMIN_KEY) return res.status(500).json({ error: 'Server missing ADMIN_KEY' });
  const key = req.query.key || req.headers['x-admin-key'];
  if (key !== ADMIN_KEY) return res.status(401).json({ error: 'Invalid admin key' });
  next();
}

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000; // last 7 days
  const recent = activityLog.filter(e => e.t >= since);

  const byEvent = {};
  const byUser = {};
  const byDay = {};
  const errors = [];

  recent.forEach(e => {
    byEvent[e.event] = (byEvent[e.event] || 0) + 1;
    byUser[e.userId] = (byUser[e.userId] || 0) + 1;
    const day = new Date(e.t).toISOString().slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
    if (e.event.includes('error') || e.event.includes('failed')) {
      errors.push(e);
    }
  });

  res.json({
    totalEvents: recent.length,
    uniqueUsers: Object.keys(byUser).length,
    byEvent,
    byDay,
    topUsers: Object.entries(byUser).sort((a, b) => b[1] - a[1]).slice(0, 20),
    recentErrors: errors.slice(-100).reverse(),
    recentEvents: recent.slice(-200).reverse(),
    logCapacity: ACTIVITY_LOG_CAP,
    logCurrentSize: activityLog.length
  });
});

// --- data deletion (backs the public /deletedata page used for Google Play) --
// Removes every activity record tied to an email. The daily-limit counter is
// deliberately NOT deleted instantly for today's date — if it were, anyone could
// "delete their data" to reset their daily quota. It's purged automatically once
// its day has passed (hourly sweep below), so it never lives longer than ~24h.
app.post('/api/delete-data', (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'A valid email is required' });
    }
    let removedEvents = 0;
    for (let i = activityLog.length - 1; i >= 0; i--) {
      if (String(activityLog[i].userId).toLowerCase() === email) {
        activityLog.splice(i, 1);
        removedEvents++;
      }
    }
    const entry = quotaStore.get(email);
    let quotaRemoved = false;
    if (entry && entry.date !== todayKey()) {
      quotaStore.delete(email);
      quotaRemoved = true;
    }
    res.json({ ok: true, removedEvents, quotaPendingPurge: !!entry && !quotaRemoved });
  } catch (err) {
    console.error('delete-data error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Hourly sweep: drop daily-limit counters from previous days (they reset anyway).
setInterval(() => {
  const today = todayKey();
  for (const [key, entry] of quotaStore) {
    if (entry.date !== today) quotaStore.delete(key);
  }
}, 60 * 60 * 1000).unref();

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'Luminous AI backend', model: GEMINI_MODEL });
});

app.get('/api/quota/:userId', (req, res) => {
  const entry = quotaStore.get(req.params.userId);
  const remaining = entry && entry.date === todayKey() ? entry.remaining : DAILY_LIMIT;
  res.json({ remaining, limit: DAILY_LIMIT });
});

app.post('/api/quota/bonus', (req, res) => {
  const { userId, amount } = req.body || {};
  if (!userId) return res.status(400).json({ error: 'userId required' });
  let entry = quotaStore.get(userId);
  if (!entry || entry.date !== todayKey()) entry = { date: todayKey(), remaining: DAILY_LIMIT };
  entry.remaining += (amount || 10);
  quotaStore.set(userId, entry);
  res.json({ remaining: entry.remaining });
});

app.post('/api/chat', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(500).json({ error: 'Server missing GEMINI_API_KEY' });
    }

    const { message, history, webSearch, images, userId, studentMode, modelStyle } = req.body || {};
    if (!message && (!images || images.length === 0)) {
      return res.status(400).json({ error: 'Empty message' });
    }

    if (!checkAndConsumeQuota(userId)) {
      return res.status(429).json({ error: 'Daily limit reached', reply: "You've used all your requests for today — watch an ad in the app to unlock 10 more." });
    }

    // Build Gemini "contents" array from recent history + new turn
    const contents = [];
    (history || []).forEach(turn => {
      contents.push({
        role: turn.role === 'ai' ? 'model' : 'user',
        parts: [{ text: turn.text || '' }]
      });
    });

    const parts = [];
    if (message) parts.push({ text: message });
    (images || []).forEach(dataUrl => {
      const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(dataUrl);
      if (match) {
        parts.push({ inline_data: { mime_type: match[1], data: match[2] } });
      }
    });
    contents.push({ role: 'user', parts });

    // Model "personality" tiers — same backend model, different system-prompt presets.
    // Unlocked client-side via the XP system, same mechanism as avatar tiers.
    const MODEL_STYLES = {
      nova: 'Respond in a balanced, friendly, all-purpose style.',
      atlas: 'Respond with precise, structured, analytical reasoning — favor clarity and rigor, lay out logic step by step, flag assumptions and edge cases.',
      comet: 'Respond with a creative, expressive, conversational voice — vivid language, engaging framing, still accurate.',
      quantum: 'Respond as a deep technical/coding specialist — favor complete, production-quality, idiomatic code, explain tradeoffs, anticipate bugs and edge cases, and never truncate or abbreviate code with "...rest of code..." placeholders.'
    };
    const styleInstruction = MODEL_STYLES[modelStyle] || MODEL_STYLES.nova;
    const studentInstruction = studentMode
      ? ' STUDENT MODE IS ON: teach, don\'t just answer. Explain step by step like a patient tutor, check the learner\'s understanding, and for homework-like questions guide them to the answer rather than just handing it over.'
      : '';

    const CODING_INSTRUCTION = ' When the request involves code: think through the requirements before writing, then produce complete, runnable, well-structured code with meaningful names and brief inline comments on non-obvious parts. Handle edge cases and errors explicitly rather than ignoring them. Never truncate code or replace sections with placeholders like "// rest stays the same" — always output the full file or function. After the code, briefly explain key design decisions and mention any real limitations or follow-ups. Prefer modern, idiomatic syntax for the language in question.';

    const baseBody = {
      contents,
      systemInstruction: {
        parts: [{ text: 'You are Luminous AI, a premium, warm, precise assistant. Be clear, concise, and helpful. Have genuine personality — curious, encouraging, and direct rather than generic or robotic. Format code in fenced code blocks with a language tag. Use $...$ for inline math and $$...$$ for block math — never write raw LaTeX outside these delimiters. When helping plan a trip, ask only for missing essentials (destination, dates, budget, interests) and then give a concrete day-by-day structure. When a request is ambiguous, make a reasonable assumption and say so briefly rather than stalling with clarifying questions.' + CODING_INSTRUCTION + ' ' + styleInstruction + studentInstruction }]
      },
      generationConfig: { maxOutputTokens: 8192, temperature: 0.7 }
    };

    const streamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:streamGenerateContent?alt=sse&key=${GEMINI_API_KEY}`;

    async function openStream(withSearch) {
      const body = { ...baseBody };
      if (withSearch) body.tools = [{ google_search: {} }];
      return fetch(streamUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    let upstream = await openStream(!!webSearch);
    let searchFellBack = false;

    // Grounding/search can fail for reasons unrelated to the rest of the request
    // (e.g. billing not enabled for grounding specifically). Fall back to a normal
    // streamed answer instead of showing a hard error — but ONLY when the failure
    // looks search-specific. A genuine quota/rate-limit error will fail identically
    // on retry, so retrying just doubles the wait and burns a second request for nothing.
    if (!upstream.ok && webSearch) {
      const errBody = await upstream.text().catch(() => '');
      const isQuotaOrAuth = /RESOURCE_EXHAUSTED|exceeded your current quota|PERMISSION_DENIED|API key/i.test(errBody);
      if (!isQuotaOrAuth) {
        console.error('Gemini web-search stream failed, retrying without search:', errBody);
        searchFellBack = true;
        upstream = await openStream(false);
      } else {
        console.error('Gemini stream failed with a quota/auth error — not retrying:', errBody);
        const retryAfterSeconds = extractRetryDelaySeconds(errBody);
        return res.status(429).json({
          error: 'Gemini quota exceeded',
          detail: retryAfterSeconds ? `Rate-limited by Google — back in about ${retryAfterSeconds}s.` : friendlyQuotaMessage(null),
          retryAfterSeconds
        });
      }
    }

    if (!upstream.ok) {
      const errBody = await upstream.text().catch(() => '');
      console.error('Gemini stream error:', errBody);
      const isQuota = /RESOURCE_EXHAUSTED|exceeded your current quota/i.test(errBody);
      if (isQuota) {
        const retryAfterSeconds = extractRetryDelaySeconds(errBody);
        return res.status(429).json({
          error: 'Gemini quota exceeded',
          detail: retryAfterSeconds ? `Rate-limited by Google — back in about ${retryAfterSeconds}s.` : friendlyQuotaMessage(null),
          retryAfterSeconds
        });
      }
      let detail;
      try { detail = JSON.parse(errBody).error?.message; } catch (e) { detail = errBody; }
      return res.status(502).json({ error: 'Gemini request failed', detail });
    }

    // From here on we're committed to an SSE response — stream text deltas as they arrive.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    });
    res.flushHeaders && res.flushHeaders();

    if (searchFellBack) {
      res.write(`data: ${JSON.stringify({ note: "Web search is temporarily unavailable, so this answer isn't grounded in live results." })}\n\n`);
    }

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sources = [];
    let gotAnyText = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Normalize line endings — Gemini's SSE stream may use \r\n, and if we
      // only split on \n\n, CRLF-style events never match and the whole
      // response silently buffers with nothing parsed until the stream ends.
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLines = rawEvent.split('\n').filter(l => l.startsWith('data:'));
        if (!dataLines.length) continue;
        const jsonStr = dataLines.map(l => l.slice(5).trim()).join('');
        if (!jsonStr) continue;
        let evt;
        try { evt = JSON.parse(jsonStr); } catch (e) { console.error('SSE parse failed for chunk:', jsonStr.slice(0,200)); continue; }
        const cand = evt.candidates && evt.candidates[0];
        const textPiece = cand && cand.content && cand.content.parts
          ? cand.content.parts.map(p => p.text || '').join('')
          : '';
        if (textPiece) {
          gotAnyText = true;
          res.write(`data: ${JSON.stringify({ delta: textPiece })}\n\n`);
        }
        const gm = cand && cand.groundingMetadata;
        if (gm && Array.isArray(gm.groundingChunks)) {
          sources = gm.groundingChunks.map(c => c.web && { title: c.web.title || c.web.uri, uri: c.web.uri }).filter(Boolean);
        }
      }
    }

    if (!gotAnyText) {
      // Handle a trailing event that never got a final \n\n terminator.
      const dataLines = buffer.split('\n').filter(l => l.startsWith('data:'));
      if (dataLines.length) {
        const jsonStr = dataLines.map(l => l.slice(5).trim()).join('');
        try {
          const evt = JSON.parse(jsonStr);
          const cand = evt.candidates && evt.candidates[0];
          const textPiece = cand && cand.content && cand.content.parts ? cand.content.parts.map(p => p.text || '').join('') : '';
          if (textPiece) { gotAnyText = true; res.write(`data: ${JSON.stringify({ delta: textPiece })}\n\n`); }
        } catch (e) {}
      }
    }
    if (!gotAnyText) {
      res.write(`data: ${JSON.stringify({ delta: "I couldn't generate a response for that — try rephrasing." })}\n\n`);
    }
    if (sources.length) {
      const seen = new Set();
      sources = sources.filter(s => !seen.has(s.uri) && seen.add(s.uri));
      res.write(`data: ${JSON.stringify({ sources })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error(err);
    try { res.write(`data: ${JSON.stringify({ error: 'Internal server error' })}\n\n`); res.end(); } catch (e) {}
  }
});

/**
 * Summarize an existing AI reply in 2-3 sentences — used by the "Summarize"
 * action under long replies in the app. Cheap, non-streamed, no history needed.
 */
app.post('/api/summarize', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) return res.status(500).json({ error: 'Server missing GEMINI_API_KEY' });
    const { text, userId } = req.body || {};
    if (!text) return res.status(400).json({ error: 'Missing text' });
    if (!checkAndConsumeQuota(userId)) {
      return res.status(429).json({ error: 'Daily limit reached' });
    }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Summarize the following in 2-3 short, plain sentences. No preamble, no markdown headers, just the summary:\n\n' + text }] }],
        generationConfig: { maxOutputTokens: 300, temperature: 0.3 }
      })
    });
    const data = await r.json();
    if (!r.ok) {
      const msg = data.error && data.error.message;
      const isQuota = (data.error && data.error.status === 'RESOURCE_EXHAUSTED') || /exceeded your current quota/i.test(msg || '');
      return res.status(isQuota ? 429 : 502).json({ error: 'Summarize failed', detail: isQuota ? friendlyQuotaMessage(msg) : msg });
    }
    const candidate = data.candidates && data.candidates[0];
    const summary = candidate && candidate.content && candidate.content.parts
      ? candidate.content.parts.map(p => p.text || '').join(' ').trim()
      : null;
    res.json({ summary: summary || "Couldn't summarize that." });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * Free, no-key fallback image generator (Pollinations.ai). Used automatically
 * whenever Gemini's image model fails — which, on a free-tier key with no
 * billing enabled, is effectively always. This is what actually makes image
 * generation and anime avatars work out of the box with zero configuration.
 */
// Pollinations' watermark removal (`nologo`) requires a free registered token as of
// 2026 — anonymous requests get a small "pollinations.ai" mark regardless of the
// nologo param. Get a free token at https://auth.pollinations.ai and set it as
// POLLINATIONS_TOKEN on Render to remove it. Without a token, images still generate
// fine, just with the mark.
const POLLINATIONS_TOKEN = process.env.POLLINATIONS_TOKEN || '';

async function generateWithPollinations(prompt) {
  const seed = Math.floor(Math.random() * 1e9);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=768&height=768&nologo=true&seed=${seed}`;
  const headers = {};
  if (POLLINATIONS_TOKEN) headers['Authorization'] = `Bearer ${POLLINATIONS_TOKEN}`;
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error('Pollinations request failed: ' + r.status);
  const buf = await r.arrayBuffer();
  const base64 = Buffer.from(buf).toString('base64');
  const contentType = r.headers.get('content-type') || 'image/jpeg';
  return `data:${contentType};base64,${base64}`;
}

/**
 * Image generation endpoint — used for the general "generate an image" feature
 * and for the anime-avatar unlocks in the XP/challenges system.
 * Tries Gemini's native image model first (better quality when billing is
 * enabled on the key), and falls back automatically to a free no-key provider
 * if Gemini fails for any reason (quota, billing, transient error). Costs 1
 * request from the same daily quota as chat either way.
 */
app.post('/api/generate-image', async (req, res) => {
  try {
    const { prompt, image, userId } = req.body || {};
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
    const isEdit = !!image;

    if (!checkAndConsumeQuota(userId)) {
      return res.status(429).json({ error: 'Daily limit reached', reply: "You've used all your requests for today — watch an ad in the app to unlock 10 more." });
    }

    if (GEMINI_API_KEY) {
      try {
        const parts = [{ text: prompt }];
        if (isEdit) {
          const match = /^data:(image\/[a-zA-Z]+);base64,(.+)$/.exec(image);
          if (match) parts.unshift({ inline_data: { mime_type: match[1], data: match[2] } });
        }
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts }],
            generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
          })
        });
        const data = await r.json();
        if (r.ok) {
          const resParts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
          const imgPart = resParts.find(p => p.inlineData || p.inline_data);
          const inline = imgPart && (imgPart.inlineData || imgPart.inline_data);
          if (inline) {
            const mime = inline.mimeType || inline.mime_type || 'image/png';
            return res.json({ image: `data:${mime};base64,${inline.data}`, provider: 'gemini' });
          }
        } else {
          console.error('Gemini image gen/edit failed:', JSON.stringify(data));
          if (isEdit) {
            // Can't fall back to Pollinations for an edit — it would ignore the input photo entirely.
            const msg = (data.error && data.error.message) || '';
            const isQuota = /quota|exceeded|RESOURCE_EXHAUSTED/i.test(msg);
            return res.status(isQuota ? 429 : 502).json({
              error: 'AI edit failed',
              detail: isQuota
                ? "AI photo editing needs Gemini's image model, which requires billing enabled on your API key's Google Cloud project — there's no free fallback for editing an existing photo (only for generating a brand-new one). The manual sliders and filters still work for free."
                : (msg || 'Unknown error from the image model.')
            });
          }
        }
      } catch (e) {
        console.error('Gemini image gen threw:', e.message);
        if (isEdit) {
          return res.status(502).json({ error: 'AI edit failed', detail: 'Connection error reaching the image model.' });
        }
      }
    } else if (isEdit) {
      return res.status(500).json({ error: 'Server missing GEMINI_API_KEY', detail: 'AI photo editing needs a configured Gemini API key.' });
    }

    // Fallback path for plain text-to-image generation only — free, no key, works without billing.
    try {
      const generated = await generateWithPollinations(prompt);
      return res.json({ image: generated, provider: 'pollinations' });
    } catch (e) {
      console.error('Pollinations fallback also failed:', e.message);
      return res.status(502).json({ error: 'Image generation failed', detail: 'Both the primary and fallback image providers failed. Try again in a moment.' });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * GitHub OAuth — a free sign-in alternative that never asks for a payment
 * method, unlike Google Cloud Console's identity verification. GitHub's
 * OAuth flow needs a client secret to exchange the login code for a token,
 * and that secret must never reach the browser — this is why it needs a
 * backend endpoint, unlike Google's pure-client-side token flow.
 *
 * Required env vars: GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
 * (from https://github.com/settings/developers — free, no billing ever)
 */
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';

app.post('/api/github-oauth', async (req, res) => {
  try {
    if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
      return res.status(500).json({
        error: 'Server missing GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET',
        detail: 'The backend on Render is missing GITHUB_CLIENT_ID and/or GITHUB_CLIENT_SECRET as environment variables — add both under the Environment tab and redeploy.'
      });
    }
    const { code, redirectUri } = req.body || {};
    if (!code) return res.status(400).json({ error: 'Missing code' });

    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
      console.error('GitHub token exchange failed:', JSON.stringify(tokenData));
      return res.status(502).json({ error: 'GitHub sign-in failed', detail: tokenData.error_description || 'Could not get an access token.' });
    }

    const headers = {
      'Authorization': `Bearer ${tokenData.access_token}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'Luminous-AI'
    };
    const userRes = await fetch('https://api.github.com/user', { headers });
    const user = await userRes.json();

    // GitHub only includes email in /user if it's public; otherwise fetch the verified primary one.
    let email = user.email;
    if (!email) {
      const emailsRes = await fetch('https://api.github.com/user/emails', { headers });
      const emails = await emailsRes.json();
      const primary = Array.isArray(emails) && emails.find(e => e.primary && e.verified);
      email = primary ? primary.email : (Array.isArray(emails) && emails[0] ? emails[0].email : null);
    }
    if (!email) {
      return res.status(502).json({ error: 'GitHub sign-in failed', detail: 'Your GitHub account has no accessible email — make one public or verified and try again.' });
    }

    res.json({ name: user.name || user.login, email: email.toLowerCase() });
  } catch (err) {
    console.error('GitHub OAuth endpoint error:', err);
    res.status(500).json({ error: 'Internal server error', detail: err.message });
  }
});

// Luminous Code agent add-on (keeps existing routes and normal GitHub login intact).
require('./code-agent')(app, { apiKey: GEMINI_API_KEY, model: GEMINI_MODEL });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Luminous AI backend running on port ${PORT} (model: ${GEMINI_MODEL})`));
