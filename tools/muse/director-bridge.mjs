// Director bridge: expose the 总控 Muse session (CDP 9225) as an HTTP API,
// same shape as the node bridges, so agy / any CLI can drive it.
//
// v2 fix (2026-12-07): the chat feed is lazily rendered and the page sits at
// scrollTop=0, so document.body.innerText only ever contained OLD messages.
// Now we (a) scroll the real scroller to the bottom, (b) read the feed subtree
// instead of body, (c) count assistant bubbles to detect genuinely new replies.
import http from 'node:http';
import { chromium } from 'playwright-core';

const PORT = Number(process.argv[2] || 8790);
const BIND = process.argv[3] || '100.118.194.61';
const CDP_PORT = Number(process.argv[4] || 9225);

const APPROVE_LABELS = ['允许一次', '允许', '批准', '总是允许此站点'];
const WORKING_RE_SRC = '停止任务|正在工作';

async function withPage(fn) {
  const b = await chromium.connectOverCDP('http://127.0.0.1:' + CDP_PORT);
  try {
    const ctx = b.contexts()[0];
    const p = ctx.pages().find((x) => x.url().includes('muse.ai')) || ctx.pages()[0];
    if (!p) throw new Error('no muse page');
    return await fn(p);
  } finally { await b.close().catch(() => {}); }
}

// runs inside the page: scroll the feed to the bottom and return its text
const READ_FEED_SRC = `(() => {
  const feed = document.querySelector('[class*="chat-feed"]');
  let scroller = null;
  let node = feed;
  while (node && node !== document.body) {
    if (node.scrollHeight > node.clientHeight + 40 && node.clientHeight > 120) { scroller = node; break; }
    node = node.parentElement;
  }
  if (scroller) {
    scroller.scrollTop = scroller.scrollHeight;
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
  }
  window.scrollTo(0, document.body.scrollHeight);
  const root = feed || document.body;
  const text = root.innerText || '';
  return {
    text,
    count: (text.match(/助手消息：/g) || []).length,
    working: /${WORKING_RE_SRC}/.test(document.body.innerText),
    scrollTop: scroller ? scroller.scrollTop : null,
    scrollHeight: scroller ? scroller.scrollHeight : null,
    clientHeight: scroller ? scroller.clientHeight : null,
    atBottom: scroller ? (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) < 40 : null,
    feedFound: !!feed,
  };
})()`;

async function readFeed(p) {
  const r = await p.evaluate(READ_FEED_SRC);
  if (r.feedFound && r.atBottom === false) {
    // one more nudge: some virtual lists need two scroll ticks
    await p.waitForTimeout(400);
    return await p.evaluate(READ_FEED_SRC);
  }
  return r;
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
    const before = await readFeed(p);
    const beforeCount = before.count;
    const beforeBlock = lastAssistantBlock(before.text) || '';

    const ta = await p.$('textarea');
    if (!ta) throw new Error('composer missing');
    await ta.click();
    await p.keyboard.insertText(text);
    await p.waitForTimeout(150);
    await p.keyboard.press('Enter');

    const t0 = Date.now();
    const diag = { beforeCount, beforeBlock: beforeBlock.slice(0, 60), sawWorking: false, samples: [] };
    let lastBlock = '';
    let stable = 0;
    let lastCount = beforeCount;

    while (Date.now() - t0 < timeoutMs) {
      await p.waitForTimeout(1500);
      const snap = await readFeed(p);
      if (snap.working) diag.sawWorking = true;
      lastCount = snap.count;
      if (diag.samples.length < 6) diag.samples.push(`${Math.round((Date.now() - t0) / 1000)}s c=${snap.count} w=${snap.working ? 1 : 0} bottom=${snap.atBottom}`);

      const grew = snap.count > beforeCount;
      const block = lastAssistantBlock(snap.text) || '';
      const blockChanged = block && block !== beforeBlock;

      if (grew || blockChanged) {
        if (block === lastBlock) {
          stable++;
          if (stable >= 2 && !snap.working) {
            diag.elapsedMs = Date.now() - t0;
            return block || '(empty block)';
          }
        } else { lastBlock = block; stable = 0; }
      }
    }

    if (lastBlock) return lastBlock;
    diag.elapsedMs = Date.now() - t0;
    diag.lastCount = lastCount;
    return `__NO_REPLY__ ${JSON.stringify(diag)}`;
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
        const feed = await readFeed(p);
        return { composerReady: !!(await p.$('textarea')), loggedIn: !/登录Muse|使用其他账户/.test(feed.text), working: feed.working, feedFound: feed.feedFound, assistantBubbles: feed.count, atBottom: feed.atBottom };
      });
      return send(200, { ok: true, role: 'director', ...info });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 120) }); }
  }

  if (req.method === 'GET' && url.pathname === '/debug') {
    try {
      const feed = await withPage((p) => readFeed(p));
      return send(200, { ok: true, feedFound: feed.feedFound, assistantBubbles: feed.count, working: feed.working, scroll: { top: feed.scrollTop, height: feed.scrollHeight, client: feed.clientHeight, atBottom: feed.atBottom }, lastBlock: (lastAssistantBlock(feed.text) || '').slice(0, 300) });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 120) }); }
  }

  if (req.method === 'GET' && url.pathname === '/feed') {
    try {
      const feed = await withPage((p) => readFeed(p));
      const blocks = feed.text.split('助手消息：').slice(1).map((s) => {
        const stop = s.search(/用户消息：|助手消息：/);
        return (stop > 0 ? s.slice(0, stop) : s).trim();
      }).filter(Boolean);
      return send(200, { ok: true, count: blocks.length, working: feed.working, atBottom: feed.atBottom, blocks: blocks.slice(-20) });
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
      const noReply = reply.startsWith('__NO_REPLY__');
      return send(200, {
        ok: true,
        needsApproval: false,
        noReply,
        choices: [{ index: 0, message: { role: 'assistant', content: noReply ? '' : reply } }],
        reply: noReply ? '' : reply,
        diag: noReply ? reply.replace('__NO_REPLY__ ', '') : undefined,
      });
    } catch (e) { return send(500, { ok: false, error: String(e).slice(0, 160) }); }
  }

  send(404, { ok: false, error: 'not found', routes: ['GET /health', 'GET /debug', 'GET /v1/muse/approvals', 'POST /v1/muse/approvals/:text', 'POST /v1/chat/completions', 'POST /send'] });
});

server.listen(PORT, BIND, () => {
  console.log(`director bridge v2 on http://${BIND}:${PORT} -> CDP ${CDP_PORT}`);
});
