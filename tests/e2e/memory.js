const { boot, newPlayer, createRoom, joinRoom, chromium } = require('./harness');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  const srv = await boot(); const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ps = []; for (const n of ['A', 'B', 'C']) ps.push(await newPlayer(browser, srv.url, n));
  const code = await createRoom(ps[0]); await joinRoom(ps[1], code); await joinRoom(ps[2], code);
  await ps[0].page.waitForFunction(() => !document.getElementById('startGameBtn').disabled); await ps[0].page.click('#startGameBtn');
  for (const p of ps) await p.page.waitForSelector('#manHinhLop:not([hidden])'); await sleep(900);
  for (let g = 0; g < 10; g++) {
    const d = (await Promise.all(ps.map(async p => ({ p, d: await p.page.evaluate(() => !document.getElementById('lyDoneBtn').hidden) })))).find(x => x.d);
    if (d) { await d.p.page.click('#lyDoneBtn'); await d.p.page.click('#lyDoneBtn'); await sleep(3600); } else await sleep(600);
    if (await ps[0].page.evaluate(() => !document.getElementById('lyReplay').hidden)) break;
  }
  await sleep(800);
  for (const p of ps) await p.page.evaluate(() => { const b = document.getElementById('lyReplaySkip'); if (b && !b.hidden) b.click(); });
  await ps[0].page.waitForSelector('#manHinhKetQuaLop:not([hidden])', { timeout: 20000 });
  const w = (p) => p.page.evaluate(() => ({ art: document.getElementById('lyArtwork').width, rep: document.getElementById('lyReplayCanvas').width }));
  console.log('on results screen  (canvas widths):', JSON.stringify(await w(ps[0])));
  await ps[0].page.evaluate(() => (window.LayeredMode || {}).reset && window.LayeredMode.reset());
  console.log('after reset()      (canvas widths):', JSON.stringify(await w(ps[0])), '(0 = memory released)');
  console.log('errors:', JSON.stringify(ps.map(p => p.errors)));
  await browser.close(); await srv.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
