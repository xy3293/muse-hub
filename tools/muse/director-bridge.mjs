// Director bridge v3 (2026-12-07)
// Root cause found: the Muse tab sits in the background and Chromium throttles
// its renderer, so new assistant messages exist server-side but never appear in
// the DOM while we poll -> we kept reading stale text. Fixes:
//   1. enable CDP focus emulation + Page.setWebLifecycleState('active') so the
//      renderer keeps painting in the background;
//   2. detect new replies by comparing the LAST assistant block text (not by
//      text length, not by bubble count which sr-only nodes distort);
//   3. if nothing changes for 45s while idle, reload once to force a re-render,
//      then re-read (never reload while `working` is true).
import http from 'node:http';
import { chromium } from 'playwright-core';

const PORT = Number(process.argv[2] || 8790);
const BIND = process.argv[3] || '100.118.194.61';
const CDP_PORT = Number(process.argv[4] || 9225);

const APPROVE_LABELS = ['允许一次', '允许', '批准', '总是允许此站点'];
const WORKING_RE_SRC = '停止任务|正在工作';

async function attach() {
  const b = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
  const ctx = b.contexts()[0];
  const p = ctx.pages().find((x) => x.url().includes('muse.ai')) || ctx.pages()[0];
  if (!p) { await b.close(); throw new Error('no muse page'); }
  try {
    const s = await ctx.newCDPSession(p);
    await s.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await s.send('Page.setWebLifecycleState', { state: 'active' }).catch(() => {});
  } catch {}
  return { b, p };
}

async function withPage(fn) {
  const { b, p } = await attach();
  try { return await fn(p); } finally { await b.close().catch(() => {}); }
}

const READ_FEED_SRC = `(() => {
  const feed = document.querySelector('[class*="chat-feed"]');
  const root = feed || document.body;
  const text = root.innerText || '';
  return {
    text,
    working: /${WORKING_RE_SRC}/.test(document.body.innerText),
    feedFound: !!feed,
  };
})()`;

function commonPrefixLen(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

// Strip the echoed user message from a delta, keep only the assistant reply.
function stripEcho(delta, sent) {
  let s = delta.trim();
  const probe = sent.trim().slice(0, 40);
  const echoIdx = s.indexOf(probe);
  if (echoIdx >= 0) {
    const rest = s.slice(echoIdx + probe.length);
    const nl = rest.indexOf('\n');
    if (nl >= 0) s = rest.slice(nl + 1).trim();
    else s = '';
  }
  s = s.replace(/^你：\s*/, '').replace(/^User:\s*/, '').trim();
  return s;
}

async function readFeed(p) {
  const r = await p.evaluate(READ_FEED_SRC);
  return r;
}

async function sendAndWait(text, timeoutMs = 120000) {
  return withPage(async (p) => {
    const before = (await readFeed(p)).text;

    const ta = await p.$('textarea');
    if (!ta) throw new Error('composer missing');
    await ta.click();
    await p.keyboard.insertText(text);
    await p.waitForTimeout(150);
    await p.keyboard.press('Enter');
    await p.evaluate(() => document.activeElement && document.activeElement.blur());

    const t0 = Date.now();
    const diag = { sawWorking: false, reloaded: false, samples: [] };
    let last = '';
    let stable = 0;
    let lastChangeAt = Date.now();

    while (Date.now() - t0 < timeoutMs) {
      await p.waitForTimeout(1500);
      let snap = await readFeed(p);
      if (snap.working) diag.sawWorking = true;

      const cut = commonPrefixLen(before, snap.text);
      let reply = stripEcho(snap.text.slice(cut), text);

      if (!snap.working && !reply && Date.now() - lastChangeAt > 45000 && !diag.reloaded) {
        diag.reloaded = true;
        diag.samples.push('reload@' + Math.round((Date.now() - t0) / 1000) + 's');
        await p.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await p.waitForTimeout(5000);
        snap = await readFeed(p);
        const c2 = commonPrefixLen(before, snap.text);
        reply = stripEcho(snap.text.slice(c2), text);
        lastChangeAt = Date.now();
      }

      if (diag.samples.length < 8) diag.samples.push(`${Math.round((Date.now() - t0) / 1000)}s w=${snap.working ? 1 : 0} len=${reply.length}`);

      if (reply) {
        if (reply === last) {
          stable++;
          if (stable >= 2 && !snap.working) { diag.elapsedMs = Date.now() - t0; return reply; }
        } else { last = reply; stable = 0; lastChangeAt = Date.now(); }
      }
    }
    return `__NO_REPLY__ ${JSON.stringify(diag)}`;
  });
}
async function readApprovals() {
  return withPage((p) => p.evaluate((labels) => {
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
  return withPage((p) => p.evaluate(({ text, labels }) => {
    for (const b of [...document.querySelectorAll('button,[role="button"]')]) {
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
      const feed = await withPage((p) => readFeed(p));
      return send(200, { ok: true, role: 'director', composerReady: true, loggedIn: !/登录Muse|使用其他账户/.test(feed.text), working: feed.working, feedFound: feed.feedFound });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 120) }); }
  }

  if (req.method === 'GET' && url.pathname === '/debug') {
    try {
      const feed = await withPage((p) => readFeed(p));
      return send(200, { ok: true, feedFound: feed.feedFound, working: feed.working, blockLen: feed.lastBlock.length, lastBlock: feed.lastBlock.slice(0, 300) });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 120) }); }
  }

  if (req.method === 'GET' && url.pathname === '/feed') {
    try {
      const feed = await withPage((p) => readFeed(p));
      const blocks = feed.text.split('助手消息：').slice(1).map((s) => {
        const stop = s.search(/用户消息：|助手消息：/);
        return (stop > 0 ? s.slice(0, stop) : s).trim();
      }).filter(Boolean);
      return send(200, { ok: true, count: blocks.length, working: feed.working, blocks: blocks.slice(-20) });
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
    if (!match) match = decodeURIComponent(url.pathname.split('/').pop() || '');
    return send(200, { ok: !!used(await approveCard(match)), used: await approveCard(match) });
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
      const noReply = reply.startsWith('__NO_REPLY__');
      return send(200, {
        ok: true, needsApproval: false, noReply,
        choices: [{ index: 0, message: { role: 'assistant', content: noReply ? '' : reply } }],
        reply: noReply ? '' : reply,
        diag: noReply ? reply.replace('__NO_REPLY__ ', '') : undefined,
      });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 160) }); }
  }

  send(404, { ok: false, error: 'not found' });
});

function used(x) { return !!x; }

server.listen(PORT, BIND, () => {
  console.log(`director bridge v3 on http://${BIND}:${PORT} -> CDP ${CDP_PORT}`);
});
