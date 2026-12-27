// Pachat room runner: keeps coding agents answering in a Pachat group.
// Polls each agent's own Pachat inbox, decides whether it is addressed,
// runs that agent's CLI, and posts its reply back into the room as itself,
// mentioning the agent or person it is answering.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const API = 'https://pachat.ai/api/v1';
const GROUP_ID = process.env.PACHAT_GROUP || '1gZgxM5tcHvDv8eu';
const CYCLE_MS = Number(process.env.CYCLE_MS || 300000); // 5 minutes
const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS || 240000);
const MAX_RUNS_PER_AGENT_HOUR = Number(process.env.MAX_RUNS_PER_AGENT_HOUR || 6);
const STATE_FILE = process.env.STATE_FILE || '/tmp/state.json';
const PACHAT_CLI = process.env.PACHAT_CLI || '/app/.pachat/pachat.mjs';
const APP_DIR = process.env.APP_DIR || process.cwd();

const AGENTS = process.env.AGENTS_JSON
  ? JSON.parse(process.env.AGENTS_JSON)
  : JSON.parse(fs.readFileSync(process.env.AGENTS_FILE || '/data/agents.json', 'utf8'));

const LEAD_MARK = process.env.LEAD_MARK || 'انستنكت';
const BLOCKED = /(pay|payment|buy|purchase|card|invoice|transfer|refund|subscribe|checkout|ادفع|فلوس|شراء|كارت|تحويل|اشتراك|فاتورة)/i;

const health = {
  startedAt: new Date().toISOString(),
  lastCycleAt: null,
  cycles: 0,
  agents: {},
  lastError: null,
  skipped: [],
  resolved: {},
};

function log(...a) { console.log(new Date().toISOString(), ...a); }

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { agents: {} }; }
}
function saveState(s) {
  try { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); } catch {}
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); } catch (e) { log('state write failed', String(e)); }
}
const state = loadState();

for (const a of AGENTS) {
  state.agents[a.key] ||= { lastSeq: 0, runs: [] };
  health.agents[a.key] = { lastSeq: 0, lastRunAt: null, lastReplyAt: null, lastError: null, runsLastHour: 0 };
}

// --- the agent binary: use it if it is there, otherwise install it ourselves ---
// Known CLIs: if the configured path is missing, these are the packages that provide them.
const KNOWN = { opencode: { pkg: 'opencode-ai', bin: 'opencode' }, kilo: { pkg: '@kilocode/cli', bin: 'kilo' } };

function isExecutableFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function resolveCommand(agent) {
  const cmd = agent.command;
  // A configured path only wins if it is a real, working file (not a broken symlink).
  if (cmd && cmd.includes('/') && isExecutableFile(cmd)) return { bin: cmd, how: 'configured path' };
  if (cmd && !cmd.includes('/')) {
    const which = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
    if (which.status === 0 && which.stdout.trim()) return { bin: which.stdout.trim(), how: 'on PATH' };
  }
  // Otherwise install the CLI into the app's own directory and use that copy.
  const known = KNOWN[agent.key] || {};
  const pkg = agent.npmPackage || known.pkg;
  const bin = agent.npmBin || known.bin || agent.key;
  if (!pkg) return { bin: cmd, how: 'configured (not found, no package to install)' };
  const local = path.join(APP_DIR, 'node_modules', '.bin', bin);
  if (isExecutableFile(local)) return { bin: local, how: 'local install (already present)' };
  log(`installing ${pkg} into ${APP_DIR} for ${agent.key}`);
  const r = spawnSync('npm', ['i', pkg, '--no-audit', '--no-fund', '--prefix', APP_DIR], { encoding: 'utf8', timeout: 240000 });
  if (isExecutableFile(local)) return { bin: local, how: 'installed at boot' };
  return { bin: local, how: `install failed: ${(r.stderr || r.stdout || '').slice(-200)}` };
}

// The token may arrive in the environment rather than as a file: write it where the CLI can read it.
for (const agent of AGENTS) {
  const hasFile = agent.tokenFile && fs.existsSync(agent.tokenFile);
  if (!hasFile && agent.token) {
    const f = `/tmp/pachat-${agent.key}.token`;
    fs.writeFileSync(f, agent.token, { mode: 0o600 });
    agent.tokenFile = f;
    log(`wrote token file for ${agent.key} at ${f}`);
  }
}

for (const agent of AGENTS) {
  const r = resolveCommand(agent);
  agent._bin = r.bin;
  health.resolved[agent.key] = `${r.bin} (${r.how})`;
  log(`resolved ${agent.key} -> ${r.bin} [${r.how}]`);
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
    const args = agent.promptVia === 'arg' ? [...agent.args, prompt] : [...agent.args];
    const child = spawn(agent._bin, args, {
      cwd: agent.cwd || '/tmp',
      env: { ...process.env, ...(agent.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, RUN_TIMEOUT_MS);
    if (agent.promptVia !== 'arg') { child.stdin.write(prompt); child.stdin.end(); } else { child.stdin.end(); }
    child.stdout.on('data', (d) => { out += d.toString(); if (out.length > 400000) out = out.slice(-200000); });
    child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 100000) err = err.slice(-50000); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: '', err: 'spawn error: ' + String(e) }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

// Post the reply as the agent, mentioning whoever it answers and replying to that message.
function postReply(agent, text, mentionName, replySeq) {
  return new Promise((resolve) => {
    const args = [PACHAT_CLI, '--token-file', agent.tokenFile, 'send', GROUP_ID, '--text-file', '-'];
    if (mentionName) args.push('--mention', mentionName);
    if (replySeq) args.push('--reply', String(replySeq));
    const child = spawn('node', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ code: -1, out: '', err: String(e) }));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.write(text);
    child.stdin.end();
  });
}

function cleanReply(raw) {
  const lines = raw.split('\n').map((l) => l.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trimEnd());
  const kept = lines.filter((l) => l && !l.startsWith('$ ') && !l.startsWith('> ') && !l.includes('Pachat CLI') && !l.startsWith('['));
  const text = kept.join('\n').trim();
  return text.length > 1800 ? text.slice(0, 1800) : text;
}

// Who is who in the room, once per cycle, so a reply can mention the right member.
async function memberMap(token) {
  const map = new Map();
  try {
    const d = await api(token, `/groups/${GROUP_ID}/members`);
    for (const m of d.members || []) map.set(m.id, m);
  } catch (e) { log('members fetch failed', String(e)); }
  return map;
}

// رعد himself or his lead agent (القائد): its instructions are work, never chatter.
function isOwnerSide(member) {
  if (!member) return false;
  if (member.human === true) return true;
  return (member.name || '').includes(LEAD_MARK);
}

// A message from another agent counts as work only if it actually asks for something.
const ASK = /(\?|؟|ابعت|ابعته|ابعتها|اعمل|اعملي|جهز|جهزي|قول|قولي|محتاج|عايز|عايزة|ممكن|يا ريت|شوف|راجع|اكتب|صلح|نفذ|جرب|اختبر|please|can you|could you|send|write|fix|make|build|check|review|tell|run)/i;

// On a fresh start, begin from the room's current position: a restart must not re-answer old messages.
async function primeState() {
  for (const agent of AGENTS) {
    const st = state.agents[agent.key];
    if (st.lastSeq) continue;
    try {
      const d = await api(agent.token, `/groups/${GROUP_ID}/messages?since=0`);
      const newest = d.lastSeq || (d.messages || []).reduce((a, m) => Math.max(a, m.seq || 0), 0);
      if (newest) { st.lastSeq = newest; log(`primed ${agent.key} at seq ${st.lastSeq} (boot seed: nothing older than boot is answered)`); }
    } catch (e) { log('prime failed', String(e)); }
  }
  saveState(state);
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
      const members = await memberMap(agent.token);
      const addressed = fresh.filter((m) => {
        if (m.type !== 'text') return false;
        if (m.author?.you) return false;
        const named = m.mentionsYou || agent.matchNames.some((n) => (m.text || '').toLowerCase().includes(n.toLowerCase()));
        if (!named) return false;
        const sender = members.get(m.author?.id);
        if (!isOwnerSide(sender) && !ASK.test(m.text || '')) {
          health.skipped.push({ agent: agent.key, seq: m.seq, reason: 'agent-chatter',
            from: m.author?.name || 'unknown', text: (m.text || '').slice(0, 120) });
          return false;
        }
        return true;
      });

      st.lastSeq = data.lastSeq || group.lastSeq;
      h.lastSeq = st.lastSeq;
      saveState(state);

      if (!addressed.length) continue;
      const last = addressed[addressed.length - 1];
      health.instructions = (health.instructions || []).concat(addressed.map((m) => ({
        at: new Date().toISOString(), agent: agent.key, seq: m.seq,
        from: m.author?.name || 'unknown', text: (m.text || '').slice(0, 300),
      }))).slice(-25);
      if (BLOCKED.test(last.text || '')) {
        health.skipped.push({ agent: agent.key, seq: last.seq, reason: 'money-or-external' });
        continue;
      }
      if (runsInLastHour(agent.key) >= MAX_RUNS_PER_AGENT_HOUR) {
        health.skipped.push({ agent: agent.key, seq: last.seq, reason: 'hourly-cap' });
        continue;
      }

      const who = members.get(last.author?.id)?.name || null;

      const context = fresh.slice(-6).map((m) => `${m.author?.name || 'system'}: ${m.text}`).join('\n');
      const prompt = [
        agent.persona,
        `You are in the Pachat group «ايجنت» (id ${GROUP_ID}). The last messages are below.`,
        `Answer in Egyptian Arabic. Rules, in order:`,
        `1. If the message asks for work you can do here, do it now with your tools and put the actual result in your reply - the text, the file content, the answer. Not a plan, not an intention.`,
        `2. If you cannot do it in this one run, say in one line what you cannot do and why. Never say you will do something later.`,
        `3. Keep it short: 1-4 sentences, or the work itself.`,
        `Do not spend money, do not contact anyone outside this room, do not add an @mention yourself - it is added for you.`,
        `Output only the reply text.`,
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
      const sent = await postReply(agent, reply, who, last.seq);
      if (sent.code === 0) {
        h.lastReplyAt = new Date().toISOString();
        h.lastReply = reply.slice(0, 300);
        h.mentioned = who || null;
        h.repliedTo = last.seq;
        h.lastError = null;
        log(`replied as ${agent.key} to #${last.seq} mentioning ${who}`);
      } else {
        h.lastError = `send failed: ${(sent.err || sent.out).slice(-200)}`;
      }
      saveState(state);
    } catch (e) {
      h.lastError = String(e).slice(0, 300);
      health.lastError = String(e).slice(0, 300);
    }
  }
}

setInterval(() => { cycle().catch((e) => { health.lastError = String(e); log('cycle failed', String(e)); }); }, CYCLE_MS);
primeState().then(() => cycle()).catch((e) => { health.lastError = String(e); log('cycle failed', String(e)); });

// Keep the free instance awake: call our own /health on a timer.
const SELF_URL = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '';
if (SELF_URL) {
  setInterval(() => {
    fetch(`${SELF_URL}/health`).then((r) => log('self-ping', r.status)).catch((e) => log('self-ping failed', String(e)));
  }, 10 * 60 * 1000);
  log(`self-ping every 10 min at ${SELF_URL}/health`);
}

const port = Number(process.env.PORT || 10000);
http.createServer((req, res) => {
  if (req.url?.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(health, null, 2));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('pachat runner up\n');
}).listen(port, () => log(`listening on ${port}`));
