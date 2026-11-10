'use strict';

// Luminous Code Agent add-on. Loaded by the existing server.js.
// It proposes edits only; it does not execute project code or shell commands.
module.exports = function registerCodeAgent(app, { apiKey, model }) {
  const MAX_FILES = 250;
  const MAX_TOTAL_CHARS = 5 * 1024 * 1024;
  const allowedActions = new Set(['plan', 'explain', 'edit', 'test']);

  app.post('/api/code-agent', async (req, res) => {
    try {
      if (!apiKey || apiKey === 'PASTE_YOUR_GEMINI_API_KEY_HERE') {
        return res.status(503).json({ error: 'Coding agent is not configured', detail: 'The backend Gemini API key is not configured.' });
      }

      const body = req.body || {};
      const action = String(body.action || 'edit').toLowerCase();
      const prompt = String(body.prompt || '').trim().slice(0, 12000);
      const project = body.project || {};
      const files = Array.isArray(project.files) ? project.files : [];
      if (!allowedActions.has(action)) return res.status(400).json({ error: 'Invalid action' });
      if (action !== 'test' && !prompt) return res.status(400).json({ error: 'A prompt is required' });
      if (!files.length || files.length > MAX_FILES) return res.status(400).json({ error: 'Project must contain between 1 and 250 files' });

      let total = 0;
      const safeFiles = [];
      for (const file of files) {
        if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') continue;
        const path = file.path.replace(/\\/g, '/').replace(/^\/+/, '');
        const parts = path.split('/');
        if (!path || parts.some(p => !p || p === '.' || p === '..') || path.length > 180) continue;
        total += file.content.length;
        if (total > MAX_TOTAL_CHARS) return res.status(413).json({ error: 'Project is too large', detail: 'Keep the project under 5 MB of text.' });
        safeFiles.push({ path, content: file.content.slice(0, 1_000_000) });
      }
      if (!safeFiles.length) return res.status(400).json({ error: 'No valid project files were supplied' });

      const instructions = [
        'You are Luminous Code, a careful coding assistant.',
        'Analyze only the supplied project files. Do not claim to have run commands, tests, builds, or inspected files that were not supplied.',
        'Return ONLY valid JSON, no markdown fences, with this schema:',
        '{"message":"short user-facing result","summary":"optional summary","plan":["step"],"terminalOutput":"honest static checks or explanation; never pretend commands ran","status":"short status","files":[{"path":"relative/path","content":"complete replacement file content"}]}',
        'For plan, explain, and test actions, normally return files as an empty array unless a concrete safe fix is necessary.',
        'For edit actions, include only files that need changes. Each returned file must contain its COMPLETE replacement content, not a diff.',
        'Never return paths containing .., absolute paths, secrets, API keys, credentials, or environment variable values.',
        'Keep changes focused, preserve existing behavior, and explain uncertainty. Do not invent dependencies or claim execution.'
      ].join('\n');

      const userPayload = {
        action,
        request: prompt || (action === 'test' ? 'Review the project for likely errors and suggest checks. Do not execute code.' : ''),
        project: { name: String(project.name || 'Untitled project').slice(0, 100), files: safeFiles },
        activeFile: typeof body.activeFile === 'string' ? body.activeFile.slice(0, 180) : null
      };

      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: instructions }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(userPayload) }] }],
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
        })
      });
      const raw = await upstream.text();
      let apiData;
      try { apiData = JSON.parse(raw); } catch { apiData = {}; }
      if (!upstream.ok) {
        const detail = apiData?.error?.message || `Gemini returned HTTP ${upstream.status}`;
        return res.status(upstream.status === 429 ? 429 : 502).json({ error: 'Coding AI request failed', detail });
      }

      const generated = apiData?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('\n') || '';
      let result;
      try {
        const cleaned = generated.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        result = JSON.parse(cleaned);
      } catch {
        return res.status(502).json({ error: 'Coding AI returned an unreadable response', detail: 'Please try again with a shorter request or smaller project.' });
      }

      const returnedFiles = Array.isArray(result.files) ? result.files.slice(0, 50).filter(f => {
        if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') return false;
        const p = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
        return p && p.length <= 180 && !p.split('/').some(s => !s || s === '.' || s === '..') && f.content.length <= 1_000_000;
      }).map(f => ({ path: f.path.replace(/\\/g, '/').replace(/^\/+/, ''), content: f.content })) : [];

      return res.json({
        message: String(result.message || result.summary || 'Review complete.').slice(0, 6000),
        summary: typeof result.summary === 'string' ? result.summary.slice(0, 6000) : undefined,
        plan: Array.isArray(result.plan) ? result.plan.slice(0, 20).map(x => String(x).slice(0, 500)) : undefined,
        terminalOutput: String(result.terminalOutput || 'No code was executed. This panel contains AI review notes only.').slice(0, 12000),
        status: String(result.status || 'Review complete. Check proposed changes before applying.').slice(0, 300),
        files: returnedFiles
      });
    } catch (err) {
      console.error('Luminous Code agent error:', err);
      return res.status(500).json({ error: 'Coding agent error', detail: 'The server could not complete this request.' });
    }
  });
};
