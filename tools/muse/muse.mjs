#!/usr/bin/env node
// muse — drive Muse sessions directly from any shell (agy, cron, you).
// Usage:
//   muse doctor
//   muse director "指令"
//   muse node-1|node-2|node-3 "指令"
//   muse cards [target]
//   muse approve <target> <卡片文本片段>
// Env: MUSE_HOST (default 100.118.194.61), MUSE_TIMEOUT_MS (default 180000)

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

async function health(target) {
  try {
    const r = await fetch(ep(target, '/health'), { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return { target, ok: !!j.ok || r.ok, ...j };
  } catch (e) {
    return { target, ok: false, error: String(e).slice(0, 80) };
  }
}

async function send(target, text) {
  const r = await fetch(ep(target, '/v1/chat/completions?timeout=' + TIMEOUT), {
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
  const r = await fetch(ep(target, '/v1/muse/approvals'), { signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  return j.cards || [];
}

async function approve(target, text) {
  const r = await fetch(ep(target, '/v1/muse/approvals/' + encodeURIComponent(text)), {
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

  env: MUSE_HOST=${HOST}  MUSE_TIMEOUT_MS=${TIMEOUT}`);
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

if (cmd === 'watch') {
  const target = rest[0] || 'director';
  if (target !== 'director') die('watch 目前只支持 director（节点桥没有 /feed 端点）');
  const interval = Number(process.env.MUSE_WATCH_MS || 5000);
  console.log(`watching ${target} every ${interval}ms — Ctrl+C to stop`);
  let seen = -1;
  for (;;) {
    try {
      const r = await fetch(`http://${HOST}:${PORTS.director}/feed`, { signal: AbortSignal.timeout(12000) });
      const j = await r.json();
      if (!j.ok) { console.error('feed error: ' + (j.error || r.status)); }
      else if (seen < 0) {
        seen = j.count;
        console.log(`[baseline] ${seen} assistant blocks, working=${j.working}`);
      } else if (j.count > seen) {
        const added = j.count - seen;
        for (const b of j.blocks.slice(Math.max(0, j.blocks.length - added))) {
          const ts = new Date().toLocaleTimeString();
          console.log(`\n--- ${ts} (block ${seen + 1}) ---\n${b}`);
        }
        seen = j.count;
      }
    } catch (e) {
      console.error('poll error: ' + String(e).slice(0, 80));
    }
    await new Promise((r) => setTimeout(r, interval));
  }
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
if (out.noReply) {
  console.log(`[timeout] 已送达但 ${Math.round(TIMEOUT / 1000)}s 内没抓到回复，可能仍在执行。`);
  if (out.diag) console.log('[diag] ' + JSON.stringify(out.diag));
  console.log(`[next] muse watch ${target}   # 挂机等它的回复`);
  process.exit(4);
}
console.log(out.reply || `(empty reply, status ${out.status})`);
