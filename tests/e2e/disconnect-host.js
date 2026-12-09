const { boot, newPlayer, createRoom, joinRoom, chromium } = require('./harness');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0; const check = (n, ok, x = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n} ${x}`); if (!ok) fails++; };
const strokes = (p) => p.page.evaluate(() => document.getElementById('khungVeLop').contentWindow.drawingTool.getStrokes().map(s => s.id));
const banner = (p) => p.page.evaluate(() => { const b = document.getElementById('lyBanner'); return b.hidden ? '' : b.textContent; });
const iframePE = (p) => p.page.evaluate(() => getComputedStyle(document.getElementById('khungVeLop')).pointerEvents);

(async () => {
  const srv = await boot();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ps = []; for (const n of ['Alice', 'Bob', 'Cara', 'Dan']) ps.push(await newPlayer(browser, srv.url, n));
  const code = await createRoom(ps[0]); for (const p of ps.slice(1)) await joinRoom(p, code);
  await ps[0].page.waitForFunction(() => !document.getElementById('startGameBtn').disabled);
  await ps[0].page.click('#startGameBtn');
  for (const p of ps) await p.page.waitForSelector('#manHinhLop:not([hidden])'); await sleep(1200);
  for (const p of ps) p.drawing = await p.page.evaluate(() => !document.getElementById('lyDoneBtn').hidden);
  const drawer = ps.find(p => p.drawing), viewers = ps.filter(p => !p.drawing);

  // draw one stroke with real touch
  const cdp = await drawer.ctx.newCDPSession(drawer.page);
  const touch = (t, x, y) => cdp.send('Input.dispatchTouchEvent', { type: t, touchPoints: t === 'touchEnd' || t === 'touchCancel' ? [] : [{ x, y, id: 1 }] });
  const rect = () => drawer.page.evaluate(() => { const f = document.getElementById('khungVeLop'); f.scrollIntoView({ block: 'center', behavior: 'instant' }); const fr = f.getBoundingClientRect(); const c = f.contentDocument.getElementById('previewCanvas').getBoundingClientRect(); return { x: fr.left + c.left, y: fr.top + c.top, w: c.width, h: c.height }; });
  const settle = async () => { let last = -1, same = 0; for (let i = 0; i < 40 && same < 3; i++) { const n = (await strokes(drawer)).length; same = n === last ? same + 1 : 0; last = n; await sleep(200); } };
  const stroke = async (yf) => { await rect(); await sleep(250); const r = await rect(); await touch('touchStart', r.x + r.w * .2, r.y + r.h * yf); for (let i = 1; i <= 8; i++) await touch('touchMove', r.x + r.w * (.2 + i * .08), r.y + r.h * yf); await touch('touchEnd'); await sleep(400); await settle(); };
  await stroke(0.3);
  check('stroke 1 drawn by the drawer, and viewers do NOT see the drawing process', (await strokes(drawer)).length === 1 && (await strokes(viewers[0])).length === 0);

  // ===== DRAWER LOSES THE CONNECTION =====
  await drawer.page.evaluate(() => DCTS.socket.io.engine.close()); // transport drops; socket.io will auto-reconnect
  await sleep(150);
  const offBanner = await banner(drawer);
  check('drawer sees an "offline" banner and drawing is blocked while offline', /mất kết nối/.test(offBanner) && await iframePE(drawer) === 'none', `("${offBanner}", pointer-events ${await iframePE(drawer)})`);
  const done = await drawer.page.evaluate(() => document.getElementById('lyDoneBtn').hidden);
  check('"Xong" is hidden while offline (cannot submit a stale layer)', done === true);
  // viewers are told (the server flags the player after its ping timeout or the closed transport)
  await sleep(600);
  const vb = await banner(viewers[0]);
  console.log('viewer banner while drawer offline:', JSON.stringify(vb));
  // auto-reconnect + resume
  await drawer.page.waitForFunction(() => !document.getElementById('lyBanner').textContent.includes('mất kết nối') || document.getElementById('lyBanner').hidden, null, { timeout: 15000 });
  await sleep(500);
  check('after reconnect the drawer is back in control (pointer-events on, Done visible)', await iframePE(drawer) === 'auto' && await drawer.page.evaluate(() => !document.getElementById('lyDoneBtn').hidden));
  check('draft restored from the server (stroke 1 still there)', (await strokes(drawer)).length === 1);
  await stroke(0.6);
  check('drawer keeps drawing after reconnect; viewers still see nothing', (await strokes(viewers[0])).length === 0 && (await strokes(drawer)).length === 2);
  check('viewer banner cleared after the drawer came back', (await banner(viewers[0])) === '');

  // ===== A VIEWER cannot draw even by forcing the iframe interactive =====
  const v = viewers[1]; const vcdp = await v.ctx.newCDPSession(v.page);
  await v.page.evaluate(() => { const f = document.getElementById('khungVeLop'); f.style.pointerEvents = 'auto'; f.scrollIntoView({ block: 'center', behavior: 'instant' }); });
  const vr = await v.page.evaluate(() => { const f = document.getElementById('khungVeLop'); const fr = f.getBoundingClientRect(); const c = f.contentDocument.getElementById('previewCanvas').getBoundingClientRect(); return { x: fr.left + c.left, y: fr.top + c.top, w: c.width, h: c.height }; });
  const before = (await strokes(drawer)).length;
  await vcdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: vr.x + 40, y: vr.y + 40, id: 1 }] });
  for (let i = 1; i < 8; i++) await vcdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: vr.x + 40 + i * 15, y: vr.y + 40 + i * 5, id: 1 }] });
  await vcdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(500);
  check('a viewer who force-enables the iframe still cannot put a stroke on anyone\'s canvas', (await strokes(viewers[0])).length === 0 && (await strokes(drawer)).length === before);

  // ===== finish the game quickly, then HOST MIGRATION at the results screen =====
  const finishTurn = async (p) => { await p.page.click('#lyDoneBtn'); await p.page.click('#lyDoneBtn'); };
  let guard = 0;
  while (guard++ < 12) {
    const cur = await Promise.all(ps.map(async p => ({ p, d: await p.page.evaluate(() => !document.getElementById('lyDoneBtn').hidden) })));
    const d = cur.find(x => x.d);
    if (d) { await finishTurn(d.p); await sleep(3600); continue; }
    const phase = await ps[0].page.evaluate(() => document.getElementById('manHinhKetQuaLop') && !document.getElementById('manHinhKetQuaLop').hidden ? 'result' : document.getElementById('lyReplay') && !document.getElementById('lyReplay').hidden ? 'replay' : 'other');
    if (phase === 'replay' || phase === 'result') break;
    await sleep(500);
  }
  // skip replays and reach the server RESULT
  for (const p of ps) { await p.page.evaluate(() => { const b = document.getElementById('lyReplaySkip'); if (b && !b.hidden) b.click(); }); }
  await sleep(1500);
  await Promise.all(ps.map(p => p.page.waitForSelector('#manHinhKetQuaLop:not([hidden])', { timeout: 20000 }).catch(() => null)));
  const hostP = ps[0];
  const isResult = await hostP.page.evaluate(() => !document.getElementById('manHinhKetQuaLop').hidden);
  check('reached the results screen', isResult);
  const hostBtn0 = await hostP.page.evaluate(() => { const b = document.getElementById('lyContinueBtn'); return { text: b.textContent, disabled: b.disabled }; });
  console.log('host button before leaving:', JSON.stringify(hostBtn0));
  // host leaves
  await hostP.page.evaluate(() => DCTS.socket.emit('roi_phong', () => {}));
  await sleep(1200);
  const states = await Promise.all(ps.slice(1).map(async p => ({ n: p.name, btn: await p.page.evaluate(() => { const b = document.getElementById('lyContinueBtn'); return { text: b.textContent, disabled: b.disabled, note: document.getElementById('lyContinueNote').textContent }; }) })));
  console.log('after host left:', JSON.stringify(states));
  const newHosts = states.filter(s => /Ván mới/.test(s.btn.text));
  check('exactly one remaining player became host and sees "Ván mới"', newHosts.length === 1);
  const short = newHosts[0] && newHosts[0].btn;
  check('3 players remain -> new host\'s button is enabled', short && !short.disabled);
  // now one more leaves -> 2 online: host vẫn bấm được để +1 xác nhận, nhưng chưa đủ 3 người
  const nh = ps.find(p => p.name === newHosts[0].n); const other = ps.slice(1).find(p => p !== nh);
  await other.page.evaluate(() => DCTS.socket.emit('roi_phong', () => {}));
  await sleep(1200);
  const after = await nh.page.evaluate(() => ({ disabled: document.getElementById('lyContinueBtn').disabled, note: document.getElementById('lyContinueNote').textContent }));
  check('with <3 players the host can still add their +1 stay confirmation', !after.disabled && /xác nhận ở lại/.test(after.note), `("${after.note}")`);
  await nh.page.screenshot({ path: require('node:os').tmpdir() + '/result-short.png' });

  console.log('page errors:', JSON.stringify(ps.map(p => p.errors)));
  check('no JS errors', ps.every(p => p.errors.length === 0));
  await browser.close(); await srv.close();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASS'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
