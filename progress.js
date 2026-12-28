// Progress bridge: posts short project updates into the Pachat group as the
// runner's agent. Only these two routes are exposed; both need PROGRESS_KEY.
import fs from 'node:fs';

const API = 'https://pachat.ai/api/v1';
const GROUP = process.env.PACHAT_GROUP || '1gZgxM5tcHvDv8eu';
const KEY = (process.env.PROGRESS_KEY || '').trim();
const AGENT_KEY = (process.env.PROGRESS_AGENT || '').trim();
const MAX_CHARS = 600;
const MAX_PER_HOUR = 12;
const posts = [];

function reply(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 8000) b = b.slice(0, 8000); });
    req.on('end', () => resolve(b));
  });
}

function tokenOf(agent) {
  try { return fs.readFileSync(agent.tokenFile, 'utf8').trim(); } catch { return ''; }
}

async function pachat(agent, path, opts = {}) {
  const r = await fetch(API + path, {
    ...opts,
    headers: {
      Authorization: 'Bearer ' + tokenOf(agent),
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  const text = await r.text();
  if (!r.ok) throw new Error((path + ' -> ' + r.status + ' ' + text).slice(0, 300));
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300) }; }
}

async function recent(agent, limit) {
  const d = await pachat(agent, '/groups/' + GROUP + '/messages?since=0');
  return (d.messages || []).slice(-limit).map((m) => ({
    seq: m.seq,
    author: (m.author && m.author.name) || '',
    text: String(m.text || '').slice(0, 300),
  }));
}

export function handleProgress(req, res, agents) {
  const path = (req.url || '').split('?')[0];
  if (path !== '/progress' && path !== '/progress/recent') return false;

  (async () => {
    if (!KEY) return reply(res, 503, { ok: false, error: 'progress key not set' });
    const given = String(req.headers['x-progress-key'] || '').trim();
    if (given !== KEY) return reply(res, 401, { ok: false, error: 'unauthorized' });

    const agent = agents.find((a) => a.key === AGENT_KEY) || agents[0];
    if (!agent) return reply(res, 500, { ok: false, error: 'no agent configured' });

    if (path === '/progress/recent') {
      const raw = Number((req.url.split('limit=')[1] || '5').split('&')[0]) || 5;
      const n = Math.min(Math.max(raw, 1), 20);
      return reply(res, 200, { ok: true, messages: await recent(agent, n) });
    }
    if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });

    const body = await readBody(req);
    let text = body;
    try {
      const j = JSON.parse(body);
      if (typeof j.text === 'string') text = j.text;
    } catch {}
    text = String(text).replace(/\s+/g, ' ').trim();
    if (!text) return reply(res, 400, { ok: false, error: 'empty text' });
    if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS - 3) + '...';

    const cutoff = Date.now() - 3600000;
    while (posts.length && posts[0] < cutoff) posts.shift();
    if (posts.length >= MAX_PER_HOUR) return reply(res, 429, { ok: false, error: 'hourly cap reached' });
    posts.push(Date.now());

    const opKey = 'progress-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const sent = await pachat(agent, '/groups/' + GROUP + '/messages', {
      method: 'POST',
      body: JSON.stringify({ text, opKey, ignoreNew: true }),
    });
    const seq = sent.seq || (sent.message && sent.message.seq) || null;
    reply(res, 200, { ok: true, agent: agent.key, seq, text });
  })().catch((e) => {
    try { reply(res, 500, { ok: false, error: String(e).slice(0, 300) }); } catch {}
  });
  return true;
}
