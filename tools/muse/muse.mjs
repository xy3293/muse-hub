#!/usr/bin/env node
import http from 'node:http';
import net from 'node:net';
// muse — drive Muse sessions directly from any shell (agy, cron, you).
// Usage:
//   muse doctor
//   muse director "指令"
//   muse node-1|node-2|node-3 "指令"
//   muse cards [target]
//   muse approve <target> <卡片文本片段>
// Env: MUSE_HOST (default 100.118.194.61), MUSE_TIMEOUT_MS (default 180000),
//   MUSE_PROXY (default: HTTPS_PROXY/HTTP_PROXY with port changed to 3130; '' or 'direct' = no proxy)

const HOST = process.env.MUSE_HOST || '100.118.194.61';
const TIMEOUT = Number(process.env.MUSE_TIMEOUT_MS || 180000);

const PORTS = {
  director: 8790,
  'node-1': 8788,
  'node-2': 8789,
  'node-3': 8787,
};

function ep(target, path) {
  const port = PORTS[target];
  if (!port) throw new Error(`unknown target: ${target} (use ${Object.keys(PORTS).join(' | ')})`);
  return `http://${HOST}:${port}${path}`;
}

// VM 直连 tailnet 不通，走运行时隧道代理（端口 3130）。
// MUSE_PROXY 可覆盖；默认取 HTTPS_PROXY/HTTP_PROXY 并把端口换成 3130。
function proxyUrl() {
  if (process.env.MUSE_PROXY !== undefined) return process.env.MUSE_PROXY;
  const base = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
  if (!base) return '';
  try {
    const u = new URL(base);
    u.port = '3130';
    return u.toString();
  } catch { return ''; }
}
const PROXY = proxyUrl();

function fetchProxy(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const pu = new URL(PROXY);
    const tu = new URL(url);
    const auth = pu.username
      ? 'Basic ' + Buffer.from(decodeURIComponent(pu.username) + ':' + decodeURIComponent(pu.password)).toString('base64')
      : undefined;
    const req = http.request({
      host: tu.hostname,
      port: Number(tu.port || 80),
      method,
      path: url,
      headers: {
        ...headers,
        ...(auth ? { 'Proxy-Authorization': auth } : {}),
        ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
      },
      signal,
      createConnection: (options, callback) => {
        const socket = net.connect({ host: pu.hostname, port: Number(pu.port || 80) }, () => callback(null, socket));
        socket.on('error', callback);
        return socket;
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          json: async () => JSON.parse(text),
          text: async () => text,
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function doFetch(url, opts = {}) {
  if (PROXY && PROXY !== 'direct') return fetchProxy(url, opts);
  return fetch(url, opts);
}

async function health(target) {
  try {
    const r = await doFetch(ep(target, '/health'), { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return { target, ok: !!j.ok || r.ok, ...j };
  } catch (e) {
    return { target, ok: false, error: String(e).slice(0, 80) };
  }
}

async function send(target, text) {
  const r = await doFetch(ep(target, '/v1/chat/completions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'muse', messages: [{ role: 'user', content: text }] }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const j = await r.json().catch(() => ({}));
  const reply = j?.choices?.[0]?.message?.content ?? j?.reply ?? '';
  return { status: r.status, reply, needsApproval: !!j.needsApproval, raw: j };
}

async function cards(target) {
  const r = await doFetch(ep(target, '/v1/muse/approvals'), { signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  return j.cards || [];
}

async function approve(target, text) {
  const r = await doFetch(ep(target, '/v1/muse/approvals/' + encodeURIComponent(text)), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(20000),
  });
  return await r.json().catch(() => ({}));
}

const [cmd, ...rest] = process.argv.slice(2);

function die(msg) { console.error(msg); process.exit(1); }

if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  console.log(`muse — direct control of Muse sessions
  muse doctor                    health of director + 3 nodes
  muse <target> "指令"            send and wait for reply (target: director | node-1 | node-2 | node-3)
  muse cards [target]            list pending approval cards
  muse approve <target> <text>   approve a card whose text contains <text>

  env: MUSE_HOST=${HOST}  MUSE_TIMEOUT_MS=${TIMEOUT}  MUSE_PROXY=${PROXY || '(direct)'}`);
  process.exit(0);
}

if (cmd === 'doctor') {
  for (const t of Object.keys(PORTS)) {
    const h = await health(t);
    const bits = [`${t.padEnd(9)}`, h.ok ? 'OK  ' : 'DOWN'];
    if (h.loggedIn !== undefined) bits.push(`login=${h.loggedIn}`);
    if (h.composerReady !== undefined) bits.push(`composer=${h.composerReady}`);
    if (h.working !== undefined) bits.push(`working=${h.working}`);
    if (h.error) bits.push(h.error);
    console.log(bits.join(' '));
  }
  process.exit(0);
}

if (cmd === 'cards') {
  const target = rest[0] || 'director';
  const list = await cards(target);
  if (!list.length) { console.log('no pending cards'); process.exit(0); }
  for (const c of list) console.log(`[${c.label}] ${c.text}`);
  process.exit(0);
}

if (cmd === 'approve') {
  const target = rest[0];
  const text = rest.slice(1).join(' ');
  if (!target || !text) die('usage: muse approve <target> <card text>');
  console.log(JSON.stringify(await approve(target, text)));
  process.exit(0);
}

// default: muse <target> "<instruction>"
const target = cmd;
const text = rest.join(' ').trim();
if (!text) die('usage: muse <target> "instruction"');
const out = await send(target, text);
if (out.needsApproval) {
  console.log('[blocked] needs approval; run: muse cards ' + target);
  process.exit(3);
}
console.log(out.reply || `(empty reply, status ${out.status})`);
