'use strict';
// Chế độ 3 qua Socket.IO THẬT (server + client thật): QUÁ TRÌNH VẼ ĐƯỢC GIỮ KÍN và lượt nối thẳng lượt.
// Người vẽ gửi draw:stroke-start / stroke-points / stroke-end / undo / redo / clear (cùng giao thức Vẽ & Đoán),
// server chỉ GHI NHẬN vào bản nháp — không relay cho ai. Mọi người chỉ thấy lớp đã hoàn thành (ở gói turn_started kế tiếp).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Server } = require('socket.io');
const { io: ioc } = require('socket.io-client');
const { setupGame } = require('../src/socket-server');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 3000, what = 'condition') => {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(8);
  }
};

async function withGame(engineConfig, body) {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  const game = setupGame(io, { engineConfig, tickMs: 15, clockMs: 100000 });
  await new Promise(r => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const clients = [];
  const connect = (name) => new Promise((resolve) => {
    const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
    s.name = name; s.log = [];
    s.onAny((ev, payload) => s.log.push({ ev, payload }));
    s.on('connect', () => resolve(s));
    clients.push(s);
  });
  try { await body({ connect, game, io }); } finally {
    clients.forEach(c => c.disconnect());
    game.close();
    await new Promise(r => io.close(r));
  }
}
const ack = (s, ev, data) => new Promise(res => (data === undefined ? s.emit(ev, res) : s.emit(ev, data, res)));
const evs = (s, name) => s.log.filter(x => x.ev === name).map(x => x.payload);
const draws = (s) => s.log.filter(x => x.ev.startsWith('draw:'));

/** Tạo phòng layered với `n` người, bắt đầu trận, trả về { drawer, viewers, all }. */
async function startRoom(ctx, n = 3) {
  const a = await ctx.connect('A');
  const created = await ack(a, 'tao_phong', { tenNguoiChon: 'A', thoiGianPhut: 5, soNguoiToiDa: 6, gameMode: 'layered' });
  assert.equal(created.ok, true);
  const all = [a];
  for (let i = 1; i < n; i += 1) {
    const c = await ctx.connect(String.fromCharCode(65 + i));
    const r = await ack(c, 'tham_gia_phong', { idPhong: created.phong.idPhong, tenNguoiChon: c.name });
    assert.equal(r.ok, true, r.thongBao);
    all.push(c);
  }
  const s = await ack(a, 'bat_dau_tran_dau');
  assert.equal(s.ok, true, s.thongBao);
  await until(() => all.every(c => evs(c, 'layered:turn_started').length >= 1), 3000, 'turn_started for all');
  return { all, ...roles(all, 1) };
}
/** Vai trò trong lượt thứ `turnNo` (1-based). */
function roles(all, turnNo) {
  const drawer = all.find(c => evs(c, 'layered:turn_started')[turnNo - 1]?.vaiTro === 'drawer');
  return { drawer, viewers: all.filter(c => c !== drawer) };
}

const P = (x, y) => ({ x, y });
const stroke = (id, pts) => ({ id, tool: 'brush', color: '#336699', size: 0.01, points: pts });

/** Chờ tới lượt `n` rồi trả về các lớp đã hoàn thành mà server gửi cho `who`. */
async function layersAtTurn(ctx, all, n, who) {
  await until(() => all.every(c => evs(c, 'layered:turn_started').length >= n), 3000, `turn ${n}`);
  return evs(who, 'layered:turn_started')[n - 1].layers;
}

test('the drawing process is SECRET: nobody receives any stroke event, yet the server records every one for the layer', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer, viewers } = await startRoom(ctx, 3);
    drawer.emit('draw:stroke-start', stroke('s1', [P(0.1, 0.1)]));
    drawer.emit('draw:stroke-points', { id: 's1', points: [P(0.2, 0.2), P(0.3, 0.3)] });
    drawer.emit('draw:stroke-points', { id: 's1', points: [P(0.4, 0.4)] });
    drawer.emit('draw:stroke-end', { id: 's1' });
    drawer.emit('draw:stroke-start', stroke('s2', [P(0.5, 0.5), P(0.6, 0.6)]));
    drawer.emit('draw:stroke-end', { id: 's2' });
    drawer.emit('draw:undo');                         // bỏ s2
    drawer.emit('draw:redo');                         // trả s2
    drawer.emit('draw:stroke-start', stroke('s3', [P(0.7, 0.7)]));
    drawer.emit('draw:stroke-end', { id: 's3' });
    await sleep(250);
    for (const c of all) assert.deepEqual(draws(c), [], `${c.name} không được nhận bất kỳ sự kiện vẽ nào`);
    for (const c of all) assert.equal(evs(c, 'canvas_cleared').length, 0);

    assert.equal((await ack(drawer, 'layered:finish')).ok, true);
    const layers = await layersAtTurn(ctx, all, 2, viewers[0]);
    assert.equal(layers.length, 1);
    assert.deepEqual(layers[0].strokes.map(x => x.id), ['s1', 's2', 's3']);
    assert.deepEqual(layers[0].strokes[0].points, [P(0.1, 0.1), P(0.2, 0.2), P(0.3, 0.3), P(0.4, 0.4)]);
  });
});

test('clear wipes only the drawer\'s own draft on the server; earlier layers are untouched', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer } = await startRoom(ctx, 3);
    drawer.emit('draw:stroke-start', stroke('keep', [P(0.1, 0.1), P(0.2, 0.2)]));
    drawer.emit('draw:stroke-end', { id: 'keep' });
    await ack(drawer, 'layered:finish');
    await until(() => all.every(c => evs(c, 'layered:turn_started').length >= 2), 3000, 'turn 2');
    const { drawer: d2 } = roles(all, 2);
    d2.emit('draw:stroke-start', stroke('oops', [P(0.5, 0.5)]));
    d2.emit('draw:stroke-end', { id: 'oops' });
    d2.emit('draw:clear');
    d2.emit('draw:stroke-start', stroke('fresh', [P(0.6, 0.6), P(0.7, 0.7)]));
    d2.emit('draw:stroke-end', { id: 'fresh' });
    await ack(d2, 'layered:finish');
    const layers = await layersAtTurn(ctx, all, 3, all[0]);
    assert.deepEqual(layers.map(l => l.strokes.map(x => x.id)), [['keep'], ['fresh']]);
  });
});

test('viewers cannot draw: their strokes are dropped, never recorded, and cannot tamper with the drawer\'s stroke', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer, viewers } = await startRoom(ctx, 3);
    const [v1, v2] = viewers;
    v1.emit('draw:stroke-start', stroke('evil', [P(0.1, 0.1)]));
    v1.emit('draw:stroke-points', { id: 'evil', points: [P(0.9, 0.9)] });
    v1.emit('draw:stroke-end', { id: 'evil' });
    v1.emit('draw:undo'); v1.emit('draw:redo'); v1.emit('draw:clear');
    v1.emit('draw:cursor', { x: 0.5, y: 0.5 });
    const fin = await ack(v1, 'layered:finish');
    assert.equal(fin.ok, false);
    assert.equal(fin.ma, 'NOT_YOUR_TURN');
    await sleep(120);
    for (const c of all) assert.equal(draws(c).length, 0, `${c.name} không nhận gì`);

    drawer.emit('draw:stroke-start', stroke('real', [P(0.2, 0.2)]));
    await sleep(60);
    v1.emit('draw:stroke-points', { id: 'real', points: [P(0.8, 0.8)] });   // chèn điểm vào nét của người vẽ
    v1.emit('draw:stroke-end', { id: 'real' });                              // chốt nét hộ người vẽ
    await sleep(100);
    drawer.emit('draw:stroke-points', { id: 'real', points: [P(0.3, 0.3)] });
    await sleep(60);
    assert.equal(draws(v2).length, 0);

    await ack(drawer, 'layered:finish');
    const layers = await layersAtTurn(ctx, all, 2, v1);
    assert.equal(layers.length, 1);
    assert.deepEqual(layers[0].strokes.map(s => s.id), ['real']);
    assert.deepEqual(layers[0].strokes[0].points, [P(0.2, 0.2), P(0.3, 0.3)]);
  });
});

test('NO hand-off: when the drawer finishes, the next artist\'s turn starts immediately and the open stroke is kept in the layer', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer, viewers } = await startRoom(ctx, 3);
    drawer.emit('draw:stroke-start', stroke('open', [P(0.1, 0.1)]));
    drawer.emit('draw:stroke-points', { id: 'open', points: [P(0.4, 0.4), P(0.7, 0.7)] });
    await sleep(60);
    const t0 = Date.now();
    assert.equal((await ack(drawer, 'layered:finish')).ok, true);
    await until(() => all.every(c => evs(c, 'layered:turn_started').length >= 2), 1000, 'turn 2 right away');
    assert.ok(Date.now() - t0 < 1000, 'không có thời gian nghỉ giữa hai người');

    for (const c of all) {
      const order = c.log.map(x => x.ev).filter(e => e.startsWith('layered:'));
      assert.ok(!order.includes('layered:handoff'), 'không còn sự kiện handoff');
      const ended = order.indexOf('layered:turn_ended');
      const next = order.lastIndexOf('layered:turn_started');
      assert.ok(ended >= 0 && next === ended + 1, `${c.name}: ${order.join(',')}`);
      const t2 = evs(c, 'layered:turn_started')[1];
      assert.equal(t2.layers.length, 1);
      assert.equal(t2.layers[0].playerName, drawer.name);
      assert.deepEqual(t2.layers[0].strokes[0].points, [P(0.1, 0.1), P(0.4, 0.4), P(0.7, 0.7)]);
    }
    const te = evs(viewers[0], 'layered:turn_ended')[0];
    assert.equal(te.lyDo, 'finished');
    assert.equal(te.drawerId, evs(drawer, 'layered:turn_started')[0].drawerId);
    // Người vẽ cũ không vẽ thêm được: nét muộn không vào lớp nào.
    drawer.emit('draw:stroke-start', stroke('late', [P(0.5, 0.5)]));
    drawer.emit('draw:stroke-points', { id: 'open', points: [P(0.9, 0.9)] });
    await sleep(100);
    const { drawer: d2 } = roles(all, 2);
    await ack(d2, 'layered:finish');
    const layers = await layersAtTurn(ctx, all, 3, all[0]);
    assert.deepEqual(layers.map(l => l.strokes.map(x => x.id)), [['open'], []]);
  });
});

test('a turn that times out mid-stroke finalizes the layer with what was drawn so far and moves straight on', async () => {
  await withGame({ drawTime: 0.5 }, async (ctx) => {
    const { all, drawer, viewers } = await startRoom(ctx, 3);
    drawer.emit('draw:stroke-start', stroke('t', [P(0.1, 0.2)]));
    drawer.emit('draw:stroke-points', { id: 't', points: [P(0.3, 0.4)] });
    await until(() => all.every(c => evs(c, 'layered:turn_started').length >= 2), 4000, 'timeout → next turn');
    assert.equal(evs(viewers[0], 'layered:turn_ended')[0].lyDo, 'timeout');
    const layer = evs(viewers[0], 'layered:turn_started')[1].layers[0];
    assert.deepEqual(layer.strokes.map(s => s.id), ['t']);
    assert.equal(layer.strokes[0].points.length, 2);
    assert.equal(draws(viewers[0]).length, 0, 'người xem không thấy nét nào, kể cả khi hết giờ');
  });
});

test('second drawer is shown the first layer, and the previous drawer cannot draw again; nothing is relayed to anyone', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer: d1 } = await startRoom(ctx, 3);
    d1.emit('draw:stroke-start', stroke('one', [P(0.1, 0.1), P(0.2, 0.2)]));
    d1.emit('draw:stroke-end', { id: 'one' });
    await ack(d1, 'layered:finish');
    await until(() => all.every(c => evs(c, 'layered:turn_started').length >= 2), 3000, 'turn 2');
    const { drawer: d2, viewers: v2 } = roles(all, 2);
    assert.notEqual(d2, d1);
    assert.ok(v2.includes(d1));                                    // người vừa vẽ giờ chỉ là người xem
    assert.equal(evs(d2, 'layered:turn_started')[1].layers.length, 1, 'người kế thấy lớp trước làm nền');
    d2.emit('draw:stroke-start', stroke('two', [P(0.6, 0.6)]));
    d2.emit('draw:stroke-end', { id: 'two' });
    d1.emit('draw:stroke-start', stroke('sneaky', [P(0.9, 0.9)]));   // người vẽ trước không vẽ lại được
    await sleep(150);
    for (const c of all) assert.equal(draws(c).length, 0, `${c.name} không nhận nét nào`);
    await ack(d2, 'layered:finish');
    const layers = await layersAtTurn(ctx, all, 3, all[0]);
    assert.deepEqual(layers.map(l => l.strokes.map(x => x.id)), [['one'], ['two']]);
  });
});

test('a player outside the room receives nothing and cannot inject strokes', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer } = await startRoom(ctx, 3);
    const outsider = await ctx.connect('Out');
    drawer.emit('draw:stroke-start', stroke('x', [P(0.1, 0.1)]));
    drawer.emit('draw:stroke-end', { id: 'x' });
    outsider.emit('draw:stroke-start', stroke('y', [P(0.1, 0.1)]));
    await sleep(120);
    assert.equal(draws(outsider).length, 0);
    await ack(drawer, 'layered:finish');
    const layers = await layersAtTurn(ctx, all, 2, all[1]);
    assert.deepEqual(layers[0].strokes.map(x => x.id), ['x']);
  });
});
