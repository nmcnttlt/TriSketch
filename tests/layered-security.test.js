'use strict';
// Chống gian lận qua Socket.IO THẬT: người xem không vẽ được (kể cả khi cố giả danh người vẽ),
// không nộp lớp thay người vẽ, không sửa lớp cũ.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Server } = require('socket.io');
const { io: ioc } = require('socket.io-client');
const { setupGame } = require('../src/socket-server');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000, what = 'condition') {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`); await sleep(8); }
}
async function withGame(engineConfig, body) {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  const game = setupGame(io, { engineConfig, tickMs: 15, clockMs: 100000 });
  await new Promise(r => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const clients = [];
  const connect = (name) => new Promise((resolve) => {
    const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true, reconnection: false });
    s.name = name; s.log = []; s.onAny((ev, payload) => s.log.push({ ev, payload }));
    s.on('connect', () => resolve(s));
    clients.push(s);
  });
  try { await body({ connect, game, io }); } finally {
    clients.forEach(c => c.disconnect()); game.close(); await new Promise(r => io.close(r));
  }
}
const ack = (s, ev, data) => new Promise(res => (data === undefined ? s.emit(ev, res) : s.emit(ev, data, res)));
const evs = (s, name) => s.log.filter(x => x.ev === name).map(x => x.payload);
const P = (x, y) => ({ x, y });
const stroke = (id, pts) => ({ id, tool: 'brush', color: '#336699', size: 0.01, points: pts });

async function startRoom(ctx, n = 3) {
  const a = await ctx.connect('A');
  const created = await ack(a, 'tao_phong', { tenNguoiChon: 'A', thoiGianPhut: 5, soNguoiToiDa: 6, gameMode: 'layered' });
  const all = [a];
  const acks = [created];
  for (let i = 1; i < n; i += 1) {
    const c = await ctx.connect(String.fromCharCode(65 + i));
    const r = await ack(c, 'tham_gia_phong', { idPhong: created.phong.idPhong, tenNguoiChon: c.name });
    assert.equal(r.ok, true, r.thongBao);
    all.push(c); acks.push(r);
  }
  await ack(a, 'bat_dau_tran_dau');
  await until(() => all.every(c => evs(c, 'layered:turn_started').length >= 1), 3000, 'turn_started');
  const drawerIdx = all.findIndex(c => evs(c, 'layered:turn_started')[0].vaiTro === 'drawer');
  return { all, acks, drawer: all[drawerIdx], drawerAck: acks[drawerIdx], viewers: all.filter((_, i) => i !== drawerIdx), viewerAcks: acks.filter((_, i) => i !== drawerIdx) };
}

test('the session token is private: acks carry a token different from the public id', async () => {
  await withGame({}, async (ctx) => {
    const { acks, all } = await startRoom(ctx, 3);
    for (const a of acks) { assert.ok(a.token && a.playerId); assert.notEqual(a.token, a.playerId); }
    const list = evs(all[1], 'cap_nhat_danh_sach_nguoi_choi').at(-1);
    // Token riêng của MỖI người chỉ được xuất hiện trong ack của chính họ, không ở bất kỳ sự kiện nào gửi cho người khác.
    acks.forEach((a, i) => {
      all.forEach((c, j) => {
        const seen = c.log.some(x => JSON.stringify(x.payload ?? null).includes(a.token));
        if (i !== j) assert.equal(seen, false, `token of ${i} leaked to ${j}`);
      });
    });
    assert.ok(list.every(p => !('token' in p)));
  });
});

test('a viewer cannot take over the drawer by "resuming" with the drawer\'s PUBLIC id', async () => {
  await withGame({}, async (ctx) => {
    const { all, drawer, drawerAck, viewers } = await startRoom(ctx, 3);
    const spectator = viewers[1];
    const attacker = await ctx.connect('attacker');
    const r = await ack(attacker, 'khoi_phuc_phien', { token: drawerAck.playerId });
    assert.equal(r.ok, false, 'public id must not be accepted as a credential');
    attacker.emit('draw:stroke-start', stroke('cheat', [P(0.5, 0.5)]));
    await sleep(120);
    assert.equal(evs(spectator, 'draw:stroke-start').length, 0, 'nothing relayed');
    assert.equal(drawer.connected, true, 'real drawer was not kicked');
    assert.equal(evs(drawer, 'phien_da_thay_the').length, 0);
    void all;
  });
});

test('the real drawer resuming with the secret token keeps drawing rights', async () => {
  await withGame({}, async (ctx) => {
    const { drawer, drawerAck, viewers } = await startRoom(ctx, 3);
    drawer.disconnect();
    await sleep(80);
    const again = await ctx.connect('A2');
    const r = await ack(again, 'khoi_phuc_phien', { token: drawerAck.token });
    assert.equal(r.ok, true);
    assert.equal(r.playerId, drawerAck.playerId);
    assert.equal(r.snapshot.layered.role, 'drawer');
    again.emit('draw:stroke-start', stroke('legit', [P(0.2, 0.2)]));
    again.emit('draw:stroke-end', { id: 'legit' });
    await sleep(80);
    assert.equal(evs(viewers[0], 'draw:stroke-start').length, 0, 'nét không được relay cho người xem');
    assert.equal((await ack(again, 'layered:finish')).ok, true, 'người vẽ thật nộp được lớp sau khi khôi phục phiên');
    await until(() => evs(viewers[0], 'layered:turn_started').length >= 2, 2000, 'next turn');
    assert.deepEqual(evs(viewers[0], 'layered:turn_started')[1].layers[0].strokes.map(x => x.id), ['legit']);
    // Người xem khôi phục phiên (token thật của chính họ) không nhận lại nháp của người vẽ.
    assert.equal(r.snapshot.layered.liveStroke, null);
  });
});

test('viewers cannot submit the drawer\'s layer or undo/redo their strokes', async () => {
  await withGame({}, async (ctx) => {
    const { drawer, viewers } = await startRoom(ctx, 3);
    drawer.emit('draw:stroke-start', stroke('mine', [P(0.1, 0.1)]));
    drawer.emit('draw:stroke-end', { id: 'mine' });
    await sleep(80);
    const r = await ack(viewers[0], 'layered:finish');
    assert.equal(r.ok, false);
    assert.equal(r.ma, 'NOT_YOUR_TURN');
    viewers[0].emit('draw:undo', { id: 'mine' });
    viewers[1].emit('draw:redo', { stroke: stroke('mine', [P(0.1, 0.1)]) });
    viewers[1].emit('draw:clear');
    await sleep(120);
    assert.equal(evs(viewers[1], 'draw:undo').length, 0);
    assert.equal(evs(viewers[1], 'draw:clear').length, 0);
    assert.equal(evs(viewers[0], 'layered:turn_ended').length, 0, 'turn still running');
  });
});

test('a rejected stroke is reported to the drawer only', async () => {
  await withGame({ maxStrokeBegins: 1 }, async (ctx) => {
    const { drawer, viewers } = await startRoom(ctx, 3);
    drawer.emit('draw:stroke-start', stroke('a', [P(0.1, 0.1)]));
    drawer.emit('draw:stroke-end', { id: 'a' });
    drawer.emit('draw:stroke-start', stroke('b', [P(0.2, 0.2)]));
    await until(() => evs(drawer, 'layered:stroke_rejected').length === 1, 2000, 'rejection notice');
    assert.equal(evs(drawer, 'layered:stroke_rejected')[0].lyDo, 'limit');
    await sleep(80);
    for (const v of viewers) assert.equal(evs(v, 'layered:stroke_rejected').length, 0);
  });
});
