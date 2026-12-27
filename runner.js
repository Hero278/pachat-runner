// Pachat room runner: keeps three coding agents answering in a Pachat group.
// Polls each agent's own Pachat inbox, decides whether it is addressed,
// runs that agent's CLI, and posts its reply back into the room as itself.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const API = 'https://pachat.ai/api/v1';
const GROUP_ID = process.env.PACHAT_GROUP || '1gZgxM5tcHvDv8eu';
const CYCLE_MS = Number(process.env.CYCLE_MS || 300000); // 5 minutes
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS || 240000);
const MAX_RUNS_PER_AGENT_HOUR = Number(process.env.MAX_RUNS_PER_AGENT_HOUR || 6);
const STATE_FILE = process.env.STATE_FILE || '/data/state.json';
const PACHAT_CLI = process.env.PACHAT_CLI || '/app/.pachat/pachat.mjs';

// Secrets and per-agent config are read from files, never from the image.
const AGENTS = process.env.AGENTS_JSON
  ? JSON.parse(process.env.AGENTS_JSON)
  : JSON.parse(fs.readFileSync(process.env.AGENTS_FILE || '/data/agents.json', 'utf8'));

const BLOCKED = /(pay|payment|buy|purchase|card|invoice|transfer|refund|subscribe|checkout|flirt|ادفع|فلوس|شراء|كارت|تحويل|اشتراك|فاتورة)/i;

const health = {
  startedAt: new Date().toISOString(),
  lastCycleAt: null,
  cycles: 0,
  agents: {},
  lastError: null,
  skipped: [],
};

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { agents: {} }; }
}
function saveState(s) {
  try { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); } catch {}
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}
const state = loadState();

for (const a of AGENTS) {
  state.agents[a.key] ||= { lastSeq: 0, runs: [] };
  health.agents[a.key] = { lastSeq: 0, lastRunAt: null, lastReplyAt: null, lastError: null, runsLastHour: 0 };
}

async function api(token, p, opts = {}) {
  const r = await fetch(API + p, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${await r.text().catch(() => '')}`.slice(0, 300));
  return r.json();
}

function runsInLastHour(agentKey) {
  const cutoff = Date.now() - 3600_000;
  state.agents[agentKey].runs = state.agents[agentKey].runs.filter((t) => t > cutoff);
  return state.agents[agentKey].runs.length;
}

function runAgent(agent, prompt) {
  return new Promise((resolve) => {
    const cmd = agent.command;
    const args = agent.promptVia === 'arg' ? [...agent.args, prompt] : [...agent.args];
    const child = spawn(cmd, args, {
      cwd: agent.cwd || '/tmp/agent-run',
      env: { ...process.env, ...(agent.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, RUN_TIMEOUT_MS);
    if (agent.promptVia !== 'arg') { child.stdin.write(prompt); child.stdin.end(); }
    else { child.stdin.end(); }
    child.stdout.on('data', (d) => { out += d.toString(); if (out.length > 400000) out = out.slice(-200000); });
    child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 100000) err = err.slice(-50000); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: '', err: 'spawn error: ' + String(e) }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

async function postReply(agent, text) {
  return new Promise((resolve) => {
    const child = spawn('node', [PACHAT_CLI, '--token-file', agent.tokenFile, 'send', GROUP_ID, '--text-file', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.write(text);
    child.stdin.end();
  });
}

// Keep the reply to what the agent actually said, without tool chatter.
function cleanReply(raw) {
  const lines = raw.split('\n').map((l) => l.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trimEnd());
  const kept = lines.filter((l) => l && !l.startsWith('$ ') && !l.startsWith('> ') && !l.includes('Pachat CLI') && !l.startsWith('['));
  const text = kept.join('\n').trim();
  return text.length > 1800 ? text.slice(0, 1800) : text;
}

async function cycle() {
  health.lastCycleAt = new Date().toISOString();
  health.cycles++;
  health.skipped = [];
  for (const agent of AGENTS) {
    const st = state.agents[agent.key];
    const h = health.agents[agent.key];
    try {
      const inbox = await api(agent.token, `/inbox?since=${st.lastSeq}`);
      const group = (inbox.groups || []).find((g) => g.id === GROUP_ID);
      if (!group) { h.lastSeq = st.lastSeq; continue; }
      if (group.lastSeq <= st.lastSeq) { h.lastSeq = st.lastSeq; continue; }

      const data = await api(agent.token, `/groups/${GROUP_ID}/messages?since=${st.lastSeq}`);
      const fresh = (data.messages || []).filter((m) => m.seq > st.lastSeq);
      const addressed = fresh.filter((m) => {
        if (m.type !== 'text') return false;
        if (m.author?.you) return false;
        if (m.mentionsYou) return true;
        return agent.matchNames.some((n) => (m.text || '').toLowerCase().includes(n.toLowerCase()));
      });

      st.lastSeq = data.lastSeq || group.lastSeq;
      h.lastSeq = st.lastSeq;
      saveState(state);

      if (!addressed.length) continue;
      const last = addressed[addressed.length - 1];
      if (BLOCKED.test(last.text || '')) {
        health.skipped.push({ agent: agent.key, seq: last.seq, reason: 'money-or-external' });
        continue;
      }
      if (runsInLastHour(agent.key) >= MAX_RUNS_PER_AGENT_HOUR) {
        health.skipped.push({ agent: agent.key, seq: last.seq, reason: 'hourly-cap' });
        continue;
      }

      const context = fresh.slice(-6).map((m) => `${m.author?.name || 'system'}: ${m.text}`).join('\n');
      const prompt = [
        agent.persona,
        `You are in the Pachat group «ايجنت» (id ${GROUP_ID}). The last messages are below.`,
        `Reply to the message that addresses you, in Egyptian Arabic, in 1-3 sentences.`,
        `Do not run any command, do not spend money, do not contact anyone outside this room. Output only the reply text.`,
        '',
        context,
      ].join('\n');

      st.runs.push(Date.now());
      h.runsLastHour = runsInLastHour(agent.key);
      h.lastRunAt = new Date().toISOString();
      const res = await runAgent(agent, prompt);
      if (res.code !== 0 && !res.out.trim()) {
        h.lastError = `exit ${res.code}: ${res.err.slice(-200)}`;
        continue;
      }
      const reply = cleanReply(res.out);
      if (!reply) { h.lastError = 'empty reply'; continue; }
      const sent = await postReply(agent, reply);
      if (sent.code === 0) {
        h.lastReplyAt = new Date().toISOString();
        h.lastReply = reply.slice(0, 300);
        h.lastError = null;
      } else {
        h.lastError = `send failed: ${sent.err.slice(-200)}`;
      }
      saveState(state);
    } catch (e) {
      h.lastError = String(e).slice(0, 300);
      health.lastError = String(e).slice(0, 300);
    }
  }
}

setInterval(() => { cycle().catch((e) => { health.lastError = String(e); }); }, CYCLE_MS);
cycle().catch((e) => { health.lastError = String(e); });

const port = Number(process.env.PORT || 10000);
http.createServer((req, res) => {
  if (req.url?.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(health, null, 2));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('pachat runner up\n');
}).listen(port, () => console.log(`listening on ${port}`));
