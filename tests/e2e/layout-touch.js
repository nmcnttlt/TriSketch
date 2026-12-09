const { boot, newPlayer, createRoom, joinRoom, chromium } = require('./harness');
const OUT = require('node:os').tmpdir(); // ảnh chụp màn hình
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) fails++; };

(async () => {
  const srv = await boot();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ps = [];
  for (const n of ['Alice', 'Bob', 'Cara']) ps.push(await newPlayer(browser, srv.url, n));
  const code = await createRoom(ps[0]); await joinRoom(ps[1], code); await joinRoom(ps[2], code);
  await ps[0].page.waitForFunction(() => !document.getElementById('startGameBtn').disabled);
  await ps[0].page.click('#startGameBtn');
  for (const p of ps) await p.page.waitForSelector('#manHinhLop:not([hidden])');
  await sleep(1200);
  for (const p of ps) p.drawing = await p.page.evaluate(() => !document.getElementById('lyDoneBtn').hidden);
  const drawer = ps.find(p => p.drawing), viewers = ps.filter(p => !p.drawing);

  // ---------- LAYOUT ----------
  const geo = await drawer.page.evaluate(() => {
    const f = document.getElementById('khungVeLop'); const fr = f.getBoundingClientRect();
    const c = f.contentDocument.getElementById('previewCanvas').getBoundingClientRect();
    const shell = f.contentDocument.querySelector('.app-shell').getBoundingClientRect();
    return { iframeH: Math.round(fr.height), contentH: Math.round(shell.height), canvasAbsTop: Math.round(fr.top + c.top + scrollY), canvasH: Math.round(c.height),
      innerOverflow: f.contentDocument.documentElement.scrollHeight - f.clientHeight, vh: innerHeight };
  });
  console.log('drawer geometry:', JSON.stringify(geo));
  check('canvas starts inside the first screen (was y=795 inside a scrolling iframe)', geo.canvasAbsTop + geo.canvasH <= geo.vh, `(bottom ${geo.canvasAbsTop + geo.canvasH} <= ${geo.vh})`);
  check('iframe hugs its content: no inner scrolling', geo.innerOverflow <= 2, `(overflow ${geo.innerOverflow}px)`);
  await drawer.page.screenshot({ path: `${OUT}/drawer-top.png` });
  await drawer.page.screenshot({ path: `${OUT}/drawer-full.png`, fullPage: true });
  await viewers[0].page.screenshot({ path: `${OUT}/viewer-top.png` });
  const vg = await viewers[0].page.evaluate(() => {
    const f = document.getElementById('khungVeLop'); const doc = f.contentDocument;
    const hint = doc.getElementById('emptyHint'); const c = doc.getElementById('previewCanvas').getBoundingClientRect();
    return { hintShown: getComputedStyle(hint).display !== 'none', iframeH: f.clientHeight, canvasH: Math.round(c.height) };
  });
  check('viewer no longer sees the "start drawing here / drag the mouse" hint', !vg.hintShown);
  check('viewer iframe has no dead white band under the canvas', vg.iframeH - vg.canvasH <= 20, `(iframe ${vg.iframeH} vs canvas ${vg.canvasH})`);

  // tap target sizes (drawer toolbar)
  const sizes = await drawer.page.evaluate(() => {
    const d = document.getElementById('khungVeLop').contentDocument;
    const q = (sel) => [...d.querySelectorAll(sel)].map(e => { const r = e.getBoundingClientRect(); return Math.round(Math.min(r.width, r.height)); });
    return { tools: q('.tool-btn'), history: q('.history-btn'), swatches: q('.color-swatch'), clear: q('.clear-button'),
      done: Math.round(document.getElementById('lyDoneBtn').getBoundingClientRect().height) };
  });
  console.log('min tap dimension (px):', JSON.stringify(sizes));
  check('tool / history / clear / Done buttons are >= 44px', [...sizes.tools, ...sizes.history, ...sizes.clear, sizes.done].every(v => v >= 44));
  check('colour swatches are >= 36px (7 across)', sizes.swatches.every(v => v >= 36));

  // ---------- REAL TOUCH DRAWING (no inner scroll needed) ----------
  const cdp = await drawer.ctx.newCDPSession(drawer.page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y, id: 1 }] });
  const rect = await drawer.page.evaluate(() => {
    const f = document.getElementById('khungVeLop'); f.scrollIntoView({ block: 'center', behavior: 'instant' });
    const fr = f.getBoundingClientRect(); const c = f.contentDocument.getElementById('previewCanvas').getBoundingClientRect();
    return { x: fr.left + c.left, y: fr.top + c.top, w: c.width, h: c.height };
  });
  // Người xem: đếm mọi sự kiện vẽ nhận được (phải bằng 0 — quá trình vẽ được giữ kín). Người vẽ: đếm gói điểm gửi đi.
  await Promise.all(viewers.map(v => v.page.evaluate(() => { window.__drawEvents = 0; DCTS.socket.onAny((ev) => { if (ev.startsWith('draw:')) window.__drawEvents++; }); })));
  await drawer.page.evaluate(() => { window.__sent = 0; const e = DCTS.socket.emit.bind(DCTS.socket); DCTS.socket.emit = (ev, ...a) => { if (ev === 'draw:stroke-points') window.__sent++; return e(ev, ...a); }; });
  const MOVES = 240; const t0 = Date.now();
  await touch('touchStart', rect.x + rect.w * 0.1, rect.y + rect.h * 0.5);
  for (let i = 1; i <= MOVES; i++) { await touch('touchMove', rect.x + rect.w * (0.1 + 0.8 * i / MOVES), rect.y + rect.h * (0.5 + 0.25 * Math.sin(i / 8))); }
  await touch('touchEnd'); const elapsed = Date.now() - t0;
  // a second stroke with a stray second finger (must not start another stroke)
  await sleep(400);
  const mine = await drawer.page.evaluate(() => document.getElementById('khungVeLop').contentWindow.drawingTool.getStrokes());
  const seen = await Promise.all(viewers.map(v => v.page.evaluate(() => { const t = document.getElementById('khungVeLop').contentWindow.drawingTool; const s = t.getStrokes(); return { n: s.length, events: window.__drawEvents }; })));
  const packets = await drawer.page.evaluate(() => window.__sent);
  console.log('drawer stroke points:', mine[0] && mine[0].points.length, '| viewers:', JSON.stringify(seen), '| packets sent by drawer:', packets);
  check('touch stroke drawn on the canvas without scrolling the iframe', mine.length === 1 && mine[0].points.length > 50);
  check('drawing process is secret: no viewer received any draw event or sees any stroke while the drawer draws', seen.every(s => s.n === 0 && s.events === 0));
  console.log('stroke took', elapsed, 'ms ->', (mine[0].points.length / (elapsed / 1000)).toFixed(0), 'samples/s;', (packets / (elapsed / 1000)).toFixed(1), 'packets/s');
  check('batching: packet rate capped near 1 per 40ms regardless of sample rate', packets > 0 && packets <= elapsed / 40 + 3, `(packets ${packets}, ceiling ${Math.floor(elapsed / 40) + 3}, samples ${mine[0].points.length})`);
  await viewers[0].page.screenshot({ path: `${OUT}/viewer-waiting.png` });

  // ---------- two-tap clear (layered only) ----------
  await drawer.page.evaluate(() => document.getElementById('khungVeLop').contentDocument.getElementById('clearButton').click());
  const afterTap1 = await drawer.page.evaluate(() => ({ n: document.getElementById('khungVeLop').contentWindow.drawingTool.getStrokes().length, label: document.getElementById('khungVeLop').contentDocument.querySelector('#clearButton span').textContent }));
  check('"Xóa toàn bộ" needs a confirming second tap', afterTap1.n === 1 && /lần nữa/.test(afterTap1.label), `(${afterTap1.label})`);
  await drawer.page.evaluate(() => document.getElementById('khungVeLop').contentDocument.getElementById('clearButton').click());
  await sleep(250);
  const afterTap2 = await drawer.page.evaluate(() => document.getElementById('khungVeLop').contentWindow.drawingTool.getStrokes().length);
  check('second tap clears', afterTap2 === 0);

  console.log('page errors:', JSON.stringify(ps.map(p => p.errors)));
  check('no JS errors on any phone', ps.every(p => p.errors.length === 0));
  await browser.close(); await srv.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
