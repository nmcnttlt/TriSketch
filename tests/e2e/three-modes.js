// E2E (trình duyệt thật): chọn và chơi LẦN LƯỢT cả ba chế độ trong CÙNG MỘT phiên trình duyệt (không tải lại trang):
//   Vẽ chồng lớp → Vẽ nối tiếp → Vẽ & Đoán → Vẽ chồng lớp (lần 2, bắt trạng thái cũ còn sót lại).
// Mỗi ván: chọn thẻ chế độ → tạo/vào phòng → bắt đầu → người vẽ vẽ bằng chuột thật → chơi hết ván → màn hình kết quả → Rời.
// Sau mỗi ván kiểm tra: đúng màn hình, không lỗi JS, chỉ bảng vẽ của chế độ đang chơi nhận nét, quay về menu sạch.
//
//   npm i -D playwright && npx playwright install chromium
//   node tests/e2e/three-modes.js
const path = require('node:path');
const http = require('node:http');
const PROJECT = process.env.PROJECT || path.join(__dirname, '..', '..');
const express = require(path.join(PROJECT, 'node_modules/express'));
const { Server } = require(path.join(PROJECT, 'node_modules/socket.io'));
const { setupGame } = require(path.join(PROJECT, 'src/socket-server'));
let pw; try { pw = require('playwright'); } catch { pw = require('/opt/npm-tools/node_modules/playwright'); }
const { chromium } = pw;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails += 1; };

// Mỗi chế độ: thẻ chọn, màn hình chơi / kết quả, iframe bảng vẽ, nút Xong, nút Rời ở kết quả.
const MODES = {
  'draw-guess': { screen: '#manHinhTranDau', result: '#manHinhKetQua', frame: 'khungVe', done: null, leave: '#btnTroVe', label: /Vẽ & Đoán/ },
  sequential: { screen: '#manHinhNoiTiep', result: '#manHinhKetQuaNoiTiep', frame: 'khungVeNoiTiep', done: '#seqDoneBtn', leave: '#seqLeaveBtn', label: /Vẽ nối tiếp/ },
  layered: { screen: '#manHinhLop', result: '#manHinhKetQuaLop', frame: 'khungVeLop', done: '#lyDoneBtn', leave: '#lyLeaveBtn', skip: '#lyReplaySkip', label: /Vẽ chồng lớp/ },
};
const ALL_FRAMES = Object.values(MODES).map(m => m.frame);

async function boot() {
  const app = express();
  app.use(express.static(path.join(PROJECT, 'public'), { extensions: ['html'] }));
  const srv = http.createServer(app);
  const io = new Server(srv, { transports: ['websocket'], pingInterval: 5000, pingTimeout: 5000 });
  // turnEndTime / handoffTime ngắn để cả ba ván chạy nhanh; thời gian vẽ vẫn do host chọn (1 phút).
  const runtime = setupGame(io, { tickMs: 100, clockMs: 250, engineConfig: { turnEndTime: 1, handoffTime: 1 } });
  await new Promise(r => srv.listen(0, r));
  return { url: `http://localhost:${srv.address().port}`, close: () => { runtime.close(); io.close(); srv.close(); } };
}

async function newPlayer(browser, url, name) {
  const ctx = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(url);
  return { name, ctx, page, errors };
}

const visibleScreens = (p) => p.page.evaluate(() => [...document.querySelectorAll('section.page')].filter(s => !s.hidden).map(s => s.id));
const strokeCount = (p, frame) => p.page.evaluate((f) => {
  const w = document.getElementById(f)?.contentWindow;
  return w && w.drawingTool && w.drawingTool.getStrokes ? w.drawingTool.getStrokes().length : -1;
}, frame);

async function createRoom(p, mode) {
  await p.page.click('#menuStartBtn');
  await p.page.click(`[data-mode="${mode}"]`);
  await p.page.fill('#createName', p.name);
  await p.page.fill('#timeSlider', '1');
  await p.page.click('#finalCreateBtn');
  await p.page.waitForSelector('#page3:not([hidden])');
  return (await p.page.textContent('#roomDisplayId')).trim();
}
async function joinRoom(p, code) {
  await p.page.click('#menuJoinBtn');
  await p.page.fill('#username', p.name);
  await p.page.fill('#roomCode', code);
  await p.page.click('#joinBtn');
  await p.page.waitForSelector('#page3:not([hidden])');
}

/** Vẽ một nét bằng chuột thật trên bảng vẽ iframe của người vẽ. */
async function drawStroke(p, frame, yFrac) {
  const r = await p.page.evaluate((f) => {
    const el = document.getElementById(f);
    el.scrollIntoView({ block: 'center' });
    const fr = el.getBoundingClientRect();
    const c = el.contentDocument.getElementById('previewCanvas').getBoundingClientRect();
    return { x: fr.left + c.left, y: fr.top + c.top, w: c.width, h: c.height };
  }, frame);
  await p.page.mouse.move(r.x + r.w * 0.2, r.y + r.h * yFrac);
  await p.page.mouse.down();
  for (let i = 1; i <= 10; i += 1) await p.page.mouse.move(r.x + r.w * (0.2 + i * 0.06), r.y + r.h * (yFrac + (i % 3) * 0.01), { steps: 2 });
  await p.page.mouse.up();
  await sleep(350);
}

/** Ai đang là người vẽ (theo giao diện), theo từng chế độ. */
async function currentDrawer(players, mode) {
  for (const p of players) {
    const isDrawer = await p.page.evaluate((m) => {
      if (m === 'draw-guess') return /NGƯỜI VẼ/.test(document.getElementById('vaiTroHienTai').textContent);
      const b = document.getElementById(m === 'sequential' ? 'seqDoneBtn' : 'lyDoneBtn');
      return !!b && !b.hidden;
    }, mode);
    if (isDrawer) return p;
  }
  return null;
}

/** Chơi hết một ván của `mode` với các người chơi `ps` (ps[0] là host). Trả về số ván đã chơi xong. */
async function playMode(ps, mode, round) {
  const M = MODES[mode];
  const tag = `[${mode}${round > 1 ? ` #${round}` : ''}]`;
  const host = ps[0];

  // --- chọn chế độ, tạo / vào phòng ---
  const code = await createRoom(host, mode);
  for (const p of ps.slice(1)) await joinRoom(p, code);
  const modeText = await host.page.textContent('#roomMetaMode');
  check(`${tag} lobby shows the chosen mode`, M.label.test(modeText), `(“${modeText.trim()}”)`);
  for (const p of ps.slice(1)) {
    const t = await p.page.textContent('#roomMetaMode');
    check(`${tag} ${p.name} joined and got the host's mode automatically`, M.label.test(t));
  }
  await host.page.waitForFunction(() => !document.getElementById('startGameBtn').disabled);
  // Bảng vẽ ẩn của chế độ khác có thể còn nét của ván TRƯỚC (không bị xoá khi rời phòng). Ghi lại để chỉ kiểm tra "không TĂNG thêm".
  const baseline = {};
  for (const p of ps) baseline[p.name] = Object.fromEntries(await Promise.all(ALL_FRAMES.map(async f => [f, await strokeCount(p, f)])));
  await host.page.click('#startGameBtn');
  for (const p of ps) await p.page.waitForSelector(`${M.screen}:not([hidden])`, { timeout: 8000 });
  const playingScreens = await Promise.all(ps.map(visibleScreens));
  check(`${tag} everyone is on this mode's playing screen and no other mode's`, playingScreens.every(s => s.length === 1 && s[0] === M.screen.slice(1)), JSON.stringify(playingScreens[0]));
  check(`${tag} body data-screen = playing`, (await Promise.all(ps.map(p => p.page.evaluate(() => document.body.dataset.screen)))).every(s => s === 'playing'));

  // --- chơi ---
  const total = ps.length;
  let drawnBy = [];
  for (let turn = 1; turn <= total; turn += 1) {
    let drawer = null;
    const t0 = Date.now();
    while (!drawer && Date.now() - t0 < 12000) {
      drawer = await currentDrawer(ps, mode);
      if (!drawer || drawnBy.includes(drawer.name)) { drawer = null; await sleep(150); }
    }
    if (!drawer) { check(`${tag} turn ${turn} has a drawer`, false); break; }
    drawnBy.push(drawer.name);
    await sleep(300);
    if (turn === 1) {
      const stale = (await Promise.all(ps.map(p => strokeCount(p, M.frame)))).filter(n => n > 0);
      check(`${tag} this mode's board starts empty (no strokes left from an earlier game)`, stale.length === 0, stale.length ? `(${stale})` : '');
    }
    await drawStroke(drawer, M.frame, 0.25 + 0.2 * (turn - 1));

    // Chỉ bảng vẽ của chế độ đang chơi được nhận nét; hai bảng còn lại phải trống.
    const mine = await strokeCount(drawer, M.frame);
    check(`${tag} turn ${turn}: drawer's ${M.frame} holds the stroke`, mine >= 1, `(strokes=${mine})`);
    for (const f of ALL_FRAMES.filter(x => x !== M.frame)) {
      const grew = (await Promise.all(ps.map(async p => (await strokeCount(p, f)) - baseline[p.name][f]))).filter(d => d > 0);
      check(`${tag} turn ${turn}: other mode's board ${f} received no new strokes`, grew.length === 0, grew.length ? `(+${grew})` : '');
    }

    if (mode === 'layered') {
      // Quá trình vẽ được giữ kín: người xem không thấy nét nào và thấy thông báo "giữ kín".
      const viewers = ps.filter(p => p !== drawer);
      const seen = await Promise.all(viewers.map(p => strokeCount(p, M.frame)));
      check(`${tag} turn ${turn}: viewers see NO part of the drawing process`, seen.every(n => n === 0), `(${seen})`);
      const roleTxt = await viewers[0].page.textContent('#lyRole');
      check(`${tag} turn ${turn}: viewers are told the drawing is kept secret`, /giữ kín|đang vẽ/.test(roleTxt), `(“${roleTxt.trim()}”)`);
      const banner = await viewers[0].page.evaluate(() => { const b = document.getElementById('lyBanner'); return b && !b.hidden ? b.textContent : ''; });
      check(`${tag} turn ${turn}: no hand-off banner`, !/Tiếp theo|chuyển lượt/i.test(banner), `(“${banner}”)`);
    }
    const tDone = Date.now();
    if (mode === 'draw-guess') {
      // Người đoán nhập đúng từ khoá để lượt kết thúc sớm.
      const word = await drawer.page.textContent('#hienThiTuKhoa');
      for (const g of ps.filter(p => p !== drawer)) {
        await g.page.fill('#inputDoan', word.trim());
        await g.page.click('#btnGuiDoan');
        await sleep(150);
      }
    } else {
      // Bấm Xong hai lần (lần đầu là xác nhận).
      await drawer.page.click(M.done); await drawer.page.click(M.done);
    }
    // Chờ sang lượt kế (hoặc hết ván).
    if (turn < total && mode === 'layered') {
      let next = null;
      while (!next && Date.now() - tDone < 8000) { const d = await currentDrawer(ps, mode); if (d && !drawnBy.includes(d.name)) next = d; else await sleep(60); }
      const gap = Date.now() - tDone;
      check(`${tag} turn ${turn}: next artist starts right away (no transition)`, !!next && gap < 2000, `(${gap} ms)`);
    }
    if (turn < total) {
      const nextT0 = Date.now();
      for (;;) {
        const d = await currentDrawer(ps, mode);
        if (d && !drawnBy.includes(d.name)) break;
        if (Date.now() - nextT0 > 20000) break;
        await sleep(200);
      }
    }
  }
  check(`${tag} every player drew exactly once`, new Set(drawnBy).size === total && drawnBy.length === total, drawnBy.join(','));

  // --- layered: xem lại. Phần time-lapse phải LIỀN MẠCH: không có tên người vẽ nào chèn lên khung hình. ---
  if (M.skip) {
    await host.page.waitForSelector('#lyReplay:not([hidden])', { timeout: 15000 });
    const names = ps.map(p => p.name);
    let leaked = 0; let samples = 0; const fills = [];
    for (let i = 0; i < 12; i += 1) {
      const snap = await host.page.evaluate(() => {
        const stage = document.querySelector('.ly-replay-stage');
        const fill = document.getElementById('lyReplayFill');
        return { text: stage ? stage.innerText : '', kids: stage ? [...stage.children].map(c => c.id) : [], fill: fill ? fill.style.transform : '' };
      });
      samples += 1;
      if (names.some(n => snap.text.includes(n))) leaked += 1;
      if (i === 0) check(`${tag} replay stage holds only the canvas and the pause button`, JSON.stringify(snap.kids) === JSON.stringify(['lyReplayCanvas', 'lyReplayPaused']), JSON.stringify(snap.kids));
      fills.push(snap.fill);
      if (i === 3) await host.page.screenshot({ path: require('node:os').tmpdir() + '/replay-frame.png' });
      await sleep(180);
    }
    check(`${tag} no artist name ever appears over the time-lapse (${samples} samples)`, leaked === 0, leaked ? `(${leaked} samples had a name)` : '');
    check(`${tag} the time-lapse is actually playing (progress bar advances)`, new Set(fills).size > 1 || fills.length === 0, `(${new Set(fills).size} distinct)`);
    for (const p of ps) {
      await p.page.waitForFunction(() => { const b = document.getElementById('lyReplaySkip'); return b && !b.hidden; }, null, { timeout: 15000 }).catch(() => {});
      await p.page.evaluate(() => { const b = document.getElementById('lyReplaySkip'); if (b && !b.hidden) b.click(); });
    }
  }
  // --- kết quả ---
  for (const p of ps) await p.page.waitForSelector(`${M.result}:not([hidden])`, { timeout: 30000 });
  const resScreens = await Promise.all(ps.map(visibleScreens));
  check(`${tag} everyone reaches this mode's result screen`, resScreens.every(s => s.length === 1 && s[0] === M.result.slice(1)), JSON.stringify(resScreens[0]));
  check(`${tag} body data-screen = result`, (await Promise.all(ps.map(p => p.page.evaluate(() => document.body.dataset.screen)))).every(s => s === 'result'));
  if (mode === 'layered') {
    const layerCount = await host.page.evaluate(() => document.querySelectorAll('#lyLayerList > *').length);
    check(`${tag} result lists one layer per player`, layerCount === total, `(${layerCount})`);
  }
  if (mode === 'draw-guess') {
    const rows = await host.page.evaluate(() => document.querySelectorAll('#bangDiemChungCuocBody tr').length);
    check(`${tag} scoreboard has one row per player`, rows === total, `(${rows})`);
  }

  // --- rời phòng: quay về menu sạch ---
  for (const p of ps) await p.page.click(M.leave);
  for (const p of ps) await p.page.waitForSelector('#pageMenu:not([hidden])', { timeout: 8000 });
  const after = await Promise.all(ps.map(visibleScreens));
  check(`${tag} everyone is back on a clean main menu`, after.every(s => s.length === 1 && s[0] === 'pageMenu'), JSON.stringify(after[0]));
  const errs = ps.flatMap(p => p.errors);
  check(`${tag} no JS errors so far`, errs.length === 0, errs.length ? JSON.stringify(errs.slice(0, 3)) : '');
}

(async () => {
  const srv = await boot();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const ps = [];
    for (const n of ['Alice', 'Bob', 'Cara']) ps.push(await newPlayer(browser, srv.url, n));

    // Menu có đủ ba thẻ chọn chế độ.
    await ps[0].page.click('#menuStartBtn');
    const cards = await ps[0].page.evaluate(() => [...document.querySelectorAll('#pageMode [data-mode]')].map(b => b.dataset.mode).sort());
    check('mode-select screen offers all three modes', JSON.stringify(cards) === JSON.stringify(['draw-guess', 'layered', 'sequential']), JSON.stringify(cards));
    await ps[0].page.click('#modeBackBtn');

    await playMode(ps, 'layered', 1);
    await playMode(ps, 'sequential', 1);
    await playMode(ps, 'draw-guess', 1);
    await playMode(ps, 'layered', 2); // cùng phiên, sau khi đã chơi cả hai chế độ kia
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('E2E crashed:', e); process.exit(2); });
