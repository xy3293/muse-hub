// Director bridge: expose the 总控 Muse session (CDP 9225) as an HTTP API,
// same shape as the node bridges, so agy / any CLI can drive it.
import http from 'node:http';
import { chromium } from 'playwright-core';

const PORT = Number(process.argv[2] || 8790);
const BIND = process.argv[3] || '100.118.194.61';
const CDP = 9255; // overridden below
const CDP_PORT = Number(process.argv[4] || 9225);

const APPROVE_LABELS = ['允许一次', '允许', '批准', '总是允许此站点'];

async function withPage(fn) {
  const b = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
  try {
    const ctx = b.contexts()[0];
    const p = ctx.pages().find((x) => x.url().includes('muse.ai')) || ctx.pages()[0];
    if (!p) throw new Error('no muse page');
    return await fn(p);
  } finally { await b.close().catch(() => {}); }
}

const WORKING_RE = /停止任务|正在工作/;

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

function lastAssistantBlock(text) {
  const markers = ['助手消息：', 'Assistant:'];
  let idx = -1;
  let mk = '';
  for (const m of markers) {
    const i = text.lastIndexOf(m);
    if (i > idx) { idx = i; mk = m; }
  }
  if (idx < 0) return null;
  const tail = text.slice(idx + mk.length);
  const stop = tail.search(/用户消息：|User:|助手消息：/);
  return (stop > 0 ? tail.slice(0, stop) : tail).trim();
}

async function sendAndWait(text, timeoutMs = 120000) {
  return withPage(async (p) => {
    const prev = await p.evaluate(() => document.body.innerText);
    const prevBlock = lastAssistantBlock(prev) || '';
    const ta = await p.$('textarea');
    if (!ta) throw new Error('composer missing');
    await ta.click();
    await p.keyboard.insertText(text);
    await p.waitForTimeout(150);
    await p.keyboard.press('Enter');

    const t0 = Date.now();
    let lastBlock = prevBlock;
    let stable = 0;

    while (Date.now() - t0 < timeoutMs) {
      await p.waitForTimeout(1500);
      const snap = await p.evaluate((re) => ({
        text: document.body.innerText,
        working: new RegExp(re).test(document.body.innerText),
      }), WORKING_RE.source);

      const block = lastAssistantBlock(snap.text) || '';
      if (block && block !== prevBlock) {
        if (block === lastBlock) {
          stable++;
          if (stable >= 2 && !snap.working) return block;
        } else { lastBlock = block; stable = 0; }
      }
    }
    return lastBlock && lastBlock !== prevBlock ? lastBlock : '(sent, no visible reply yet)';
  });
}

async function sendAndWaitRaw(text, timeoutMs = 120000) {
  return withPage(async (p) => {
    const before = await p.evaluate(() => document.body.innerText);
    const ta = await p.$('textarea');
    if (!ta) throw new Error('composer missing');
    await ta.click();
    await p.keyboard.insertText(text);
    await p.waitForTimeout(150);
    await p.keyboard.press('Enter');

    const t0 = Date.now();
    let sawWorking = false;
    let lastLen = 0;
    let stable = 0;

    // phase 1: wait until the agent starts working (<=25s)
    while (Date.now() - t0 < 25000) {
      await p.waitForTimeout(1000);
      const working = await p.evaluate((re) => new RegExp(re).test(document.body.innerText), WORKING_RE.source);
      if (working) { sawWorking = true; break; }
    }

    // phase 2: wait until output grows and settles (or until timeout)
    while (Date.now() - t0 < timeoutMs) {
      await p.waitForTimeout(1500);
      const snap = await p.evaluate((re) => ({
        len: document.body.innerText.length,
        working: new RegExp(re).test(document.body.innerText),
        text: document.body.innerText,
      }), WORKING_RE.source);

      const grew = snap.len > before.length + 10;
      if (grew) {
        if (snap.len === lastLen) {
          stable++;
          if (stable >= 2 && !snap.working) {
            const cut = commonPrefixLen(before, snap.text);
            return snap.text.slice(cut).trim() || '(reply captured but empty after trim)';
          }
        } else { lastLen = snap.len; stable = 0; }
      }
      if (grew && !snap.working && !sawWorking) {
        const cut = commonPrefixLen(before, snap.text);
        const diff = snap.text.slice(cut).trim();
        if (diff.length > 0) return diff;
      }
    }

    const finalText = await p.evaluate(() => document.body.innerText);
    const cut = commonPrefixLen(before, finalText);
    const diff = finalText.slice(cut).trim();
    if (diff) return diff;
    return sawWorking ? '(timeout: agent still working)' : '(sent, no visible reply yet)';
  });
}

async function readApprovals() {
  return withPage(async (p) => p.evaluate((labels) => {
    const out = [];
    document.querySelectorAll('button,[role="button"]').forEach((btn) => {
      const l = (btn.innerText || '').trim();
      if (!labels.includes(l)) return;
      let c = btn;
      for (let i = 0; i < 12 && c; i++) {
        const t = c.innerText || '';
        if (/分享信息|执行此操作|需要批准|需要审核|网络访问权限/.test(t) && t.length < 800) break;
        c = c.parentElement;
      }
      out.push({ label: l, text: (c?.innerText || '').replace(/\s+/g, ' ').slice(0, 400) });
    });
    const m = new Map();
    out.forEach((o) => { if (!m.has(o.text)) m.set(o.text, o); });
    return [...m.values()];
  }, APPROVE_LABELS));
}

async function approveCard(matchText) {
  return withPage(async (p) => p.evaluate(({ text, labels }) => {
    const btns = [...document.querySelectorAll('button,[role="button"]')];
    for (const b of btns) {
      const l = (b.innerText || '').trim();
      if (!labels.includes(l)) continue;
      let c = b;
      for (let i = 0; i < 12 && c; i++) {
        const t = c.innerText || '';
        if (/分享信息|执行此操作|需要批准|需要审核|网络访问权限/.test(t) && t.length < 800) break;
        c = c.parentElement;
      }
      const norm = (c?.innerText || '').replace(/\s+/g, ' ');
      if (!norm.includes(text.slice(0, 50))) continue;
      for (const pref of ['允许一次', '允许', '批准', '总是允许此站点']) {
        const hit = [...c.querySelectorAll('button,[role="button"]')].find((x) => (x.innerText || '').trim() === pref);
        if (hit) { hit.click(); return pref; }
      }
    }
    return null;
  }, { text: matchText, labels: APPROVE_LABELS }));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/health')) {
    try {
      const info = await withPage(async (p) => {
        const t = await p.evaluate(() => document.body.innerText);
        return { composerReady: !!(await p.$('textarea')), loggedIn: !/登录Muse|使用其他账户/.test(t), working: /停止任务|正在工作/.test(t) };
      });
      return send(200, { ok: true, role: 'director', ...info });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 120) }); }
  }

  if (req.method === 'GET' && url.pathname === '/v1/muse/approvals') {
    try { const cards = await readApprovals(); return send(200, { ok: true, cards, count: cards.length }); }
    catch (e) { return send(500, { ok: false, error: String(e).slice(0, 120) }); }
  }

  if (req.method === 'POST' && url.pathname.startsWith('/v1/muse/approvals/')) {
    let body = '';
    for await (const c of req) body += c;
    let match = '';
    try { match = JSON.parse(body || '{}').text || ''; } catch {}
    const used = await approveCard(match);
    return send(200, { ok: !!used, used });
  }

  if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/send')) {
    let body = '';
    for await (const c of req) body += c;
    let text = '';
    try {
      const j = JSON.parse(body || '{}');
      text = j.text || j.messages?.[j.messages.length - 1]?.content || '';
    } catch {}
    if (!text) return send(400, { ok: false, error: 'empty text' });
    try {
      const reply = await sendAndWait(text, Number(url.searchParams.get('timeout') || 120000));
      return send(200, { ok: true, needsApproval: false, choices: [{ index: 0, message: { role: 'assistant', content: reply } }], reply });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 160) }); }
  }

  send(404, { ok: false, error: 'not found', routes: ['GET /health', 'GET /v1/muse/approvals', 'POST /v1/muse/approvals/:text', 'POST /v1/chat/completions', 'POST /send'] });
});

server.listen(PORT, BIND, () => {
  console.log(`director bridge on http://${BIND}:${PORT} -> CDP ${CDP_PORT}`);
});
