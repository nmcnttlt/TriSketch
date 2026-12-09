'use strict';
// Chế độ 3 — máy trạng thái LOBBY → DRAWING (lượt nối thẳng lượt, KHÔNG có pha nghỉ) → REPLAY → RESULT.
// Quá trình vẽ được giữ kín: server không relay nét cho người xem.

const test = require('node:test');
const assert = require('node:assert/strict');
const { RoomManager } = require('../src/gartic-room');
const { LayeredGame, LayeredPhase, LayerStatus } = require('../src/layered-game');
const { makeEmitter, viewPlayer } = require('../src/socket-server');

function makeCtx(engineConfig = {}) {
  const events = [];
  let now = 9_000_000;
  let seed = 7;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const manager = new RoomManager({
    words: ['a', 'b', 'c'],
    emit: (roomId, event, payload, to) => events.push({ roomId, event, payload, to }),
    rng, clock: () => now,
    engineConfig: { handoffTime: 3, replayTime: 5, ...engineConfig },
  });
  return { manager, events, advance: (ms) => { now += ms; manager.tick(); } };
}

function layeredRoom(ctx, n = 3, minutes = 1) {
  // Host chỉ được chọn 5–15 phút; bài test ép thời gian vẽ thật ngắn qua engineConfig.drawTime.
  ctx.manager.engineConfig.drawTime = minutes * 60;
  const c = ctx.manager.createRoom('s1', 'Alice', { drawMinutes: 5, maxPlayers: 8, gameMode: 'layered' });
  assert.equal(c.ok, true, c.error);
  const ids = [c.playerId];
  for (let i = 2; i <= n; i += 1) ids.push(ctx.manager.joinRoom(c.room.id, `s${i}`, `P${i}`).playerId);
  const game = ctx.manager.roomOf(ids[0]).game;
  return { ids, game, host: ids[0] };
}

const names = (g) => g.layers.map(l => l.playerName);
const st = (id, pts = [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }], extra = {}) => ({ id, tool: 'brush', color: '#112233', size: 0.01, points: pts, ...extra });
/** Người vẽ `pid` vẽ trọn một nét qua RoomManager (begin → points → end). */
function drawStroke(mgr, pid, id, pts = [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }, { x: 0.9, y: 0.9 }]) {
  assert.equal(mgr.beginStroke(pid, st(id, [pts[0]])), true);
  if (pts.length > 1) mgr.appendStrokePoints(pid, id, pts.slice(1));
  assert.equal(mgr.endStroke(pid, id), true);
}

test('phases are exactly LOBBY → DRAWING → REPLAY → RESULT (no hand-off phase between artists)', () => {
  assert.deepEqual(Object.values(LayeredPhase), ['LOBBY', 'DRAWING', 'REPLAY', 'RESULT']);
});

test('start(): shuffled order covers every player once, first drawer is index 0', () => {
  const ctx = makeCtx();
  const { ids, game, host } = layeredRoom(ctx, 5);
  assert.equal(game.phase, 'LOBBY');
  assert.equal(ctx.manager.startGame(host).ok, true);
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.currentIndex, 0);
  assert.deepEqual(game.order.map(o => o.playerId).sort(), [...ids].sort());
  assert.equal(game.currentDrawerId(), game.order[0].playerId);
  assert.equal(game.order[0].status, LayerStatus.DRAWING);
  assert.ok(game.order.slice(1).every(o => o.status === LayerStatus.PENDING));
  assert.deepEqual(game.layers, []);
});

test('order is actually shuffled by the rng (different seeds → not always join order)', () => {
  const seen = new Set();
  for (let seed = 1; seed <= 20; seed += 1) {
    const g = new LayeredGame({ emit() {}, rng: (() => { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })() });
    ['x', 'y', 'z', 'w'].forEach(id => g.addPlayer(id, id));
    g.start();
    seen.add(g.order.map(o => o.playerId).join(''));
  }
  assert.ok(seen.size > 1);
});

test('full progression: drawers finish in order, layers stored, then REPLAY, then RESULT', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);

  // Người 1 bấm Xong → người 2 vẽ NGAY (không có pha nghỉ)
  assert.equal(ctx.manager.finishTurn(order[0]).ok, true);
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.currentIndex, 1);
  assert.equal(game.currentDrawerId(), order[1]);
  assert.equal(game.layers.length, 1);
  assert.equal(game.layers[0].playerId, order[0]);
  assert.deepEqual(Object.keys(game.layers[0]).sort(), ['playerId', 'playerName', 'strokes']);
  assert.deepEqual(game.layers[0].strokes, []);

  // Người 2 hết giờ (timeout) → người 3 vẽ ngay
  ctx.advance(60_000);
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.order[1].endReason, 'timeout');
  assert.equal(game.currentIndex, 2);

  // Người cuối xong → thẳng REPLAY
  assert.equal(ctx.manager.finishTurn(order[2]).ok, true);
  assert.equal(game.phase, 'REPLAY');
  assert.equal(game.layers.length, 3);
  assert.deepEqual(game.layers.map(l => l.playerId), order);
  assert.equal(game.currentDrawerId(), null);

  ctx.advance(5000);
  assert.equal(game.phase, 'RESULT');
  assert.equal(game.lastResult.reason, 'completed');
  assert.equal(game.lastResult.layers.length, 3);
  assert.equal(game.lastResult.contributors.length, 3);
});

test('only the current drawer can finish; others get NOT_YOUR_TURN and nothing changes', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const wrong = game.order[1].playerId;
  assert.equal(ctx.manager.finishTurn(wrong).error, 'NOT_YOUR_TURN');
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.currentIndex, 0);
  assert.equal(game.layers.length, 0);
  // Không phải lượt vẽ (HANDOFF) thì cũng không kết thúc được
  ctx.manager.finishTurn(game.order[0].playerId);
  assert.equal(ctx.manager.finishTurn(game.order[0].playerId).error, 'NOT_YOUR_TURN');
  assert.equal(game.layers.length, 1);
});

test('storeLayer keeps one layer per player and replaces in place', () => {
  const ctx = makeCtx();
  const { game, ids } = layeredRoom(ctx, 3);
  const s1 = [st('a')];
  const s2 = [st('b'), st('c')];
  game.storeLayer(ids[0], s1);
  game.storeLayer(ids[1], []);
  game.storeLayer(ids[0], s2);
  assert.equal(game.layers.length, 2);
  assert.deepEqual(game.layers[0].strokes.map(x => x.id), ['b', 'c']);
  assert.equal(game.layers[0].playerName, 'Alice');
  s2.push(st('zzz'));                           // sửa mảng gốc không làm bẩn lớp đã lưu
  assert.equal(game.layers[0].strokes.length, 2);
});

test('a player who disconnects before their turn is deferred once, then skipped if still offline (no layer)', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  game.markDisconnected(order[1]);
  ctx.manager.finishTurn(order[0]);
  ctx.advance(3000);
  // Người offline được dời xuống cuối hàng (cơ hội thứ hai); người kế tiếp vẽ ngay.
  assert.equal(game.currentIndex, 1);
  assert.equal(game.currentDrawerId(), order[2]);
  assert.equal(game.order[3].playerId, order[1]);
  for (let i = 0; i < 10 && game.phase !== 'REPLAY'; i += 1) { if (game.currentDrawerId()) ctx.manager.finishTurn(game.currentDrawerId()); ctx.advance(3500); }
  assert.equal(game.order.find(o => o.playerId === order[1]).status, LayerStatus.SKIPPED);
  assert.equal(game.layers.some(l => l.playerId === order[1]), false);
});

test('if the current drawer leaves, their layer is stored and the turn moves on', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const first = game.order[0].playerId;
  ctx.manager.finalizeLeave(first, 'leave');
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.order[0].endReason, 'drawer_left');
  assert.equal(game.layers.length, 1);
  assert.equal(game.currentIndex, 1); // người kế tiếp vẽ ngay
});

test('dropping below the minimum players ends straight in RESULT keeping submitted layers', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  ctx.manager.finishTurn(order[0]);
  ctx.advance(3000);
  ctx.manager.finalizeLeave(order[2], 'leave'); // chưa tới lượt, còn 2 < 3
  assert.equal(game.phase, 'RESULT');
  assert.equal(game.lastResult.reason, 'not_enough_players');
  assert.ok(game.layers.some(l => l.playerId === order[0]));
});

test('RoomManager.continueRoom works from RESULT: host returns the room to LOBBY', () => {
  const ctx = makeCtx();
  const { game, host, ids } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  assert.equal(ctx.manager.continueRoom(host).error, 'NOT_AT_RESULTS'); // đang chơi
  for (const o of [...game.order]) { ctx.manager.finishTurn(o.playerId); ctx.advance(3000); }
  ctx.advance(5000);
  assert.equal(game.phase, 'RESULT');
  const stay = ctx.manager.continueRoom(ids[1]);
  assert.equal(stay.ok, true);
  assert.equal(stay.phase, 'RESULT');
  // Host bấm "Ván mới" cũng là +1 xác nhận, nhưng mới 2/3 → chưa về phòng chờ.
  const notYet = ctx.manager.continueRoom(host);
  assert.equal(notYet.error, 'NOT_ENOUGH_STAYS');
  assert.equal(game.phase, 'RESULT');
  // Người cuối xác nhận đủ 3 (host + 2 người) → tự về phòng chờ.
  assert.equal(ctx.manager.continueRoom(ids[2]).ok, true);
  assert.equal(game.phase, 'LOBBY');
  assert.deepEqual(game.layers, []);
  // Chơi lại được
  assert.equal(ctx.manager.startGame(host).ok, true);
  assert.equal(game.phase, 'DRAWING');
});

test('joining a started layered room is refused; chat channel follows the phase', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  assert.equal(game.chatChannel(), 'lobby');
  ctx.manager.startGame(host);
  assert.equal(game.chatChannel(), 'game');
  const roomId = ctx.manager.roomOf(host).id;
  assert.equal(ctx.manager.joinRoom(roomId, 'late', 'Late').error, 'ROOM_IN_PROGRESS');
  assert.equal(game.sendChat(host, 'hi').ok, true);
});

test('guess / report actions are still unsupported in layered mode', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.currentDrawerId();
  assert.equal(ctx.manager.submitGuess(d, 'x').ok, false);
  assert.equal(ctx.manager.createReport(d, host, 'x').ok, false);
  assert.equal(ctx.manager.setCursor(d, 0.5, 0.5), false);
});

test('finishing a turn saves ALL the drawer\'s strokes as ONE layer, layers kept in turn order', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  drawStroke(ctx.manager, order[0], 'a1');
  drawStroke(ctx.manager, order[0], 'a2');
  drawStroke(ctx.manager, order[0], 'a3');
  assert.equal(game.layers.length, 0);                        // chưa kết thúc lượt → chưa có lớp
  ctx.manager.finishTurn(order[0]);
  assert.equal(game.layers.length, 1);
  assert.deepEqual(game.layers[0].strokes.map(x => x.id), ['a1', 'a2', 'a3']);
  assert.equal(game.layers[0].playerId, order[0]);
  ctx.advance(3000);
  drawStroke(ctx.manager, order[1], 'b1');
  ctx.advance(60_000);                                         // hết giờ cũng lưu lớp
  ctx.advance(3000);
  assert.deepEqual(game.layers.map(l => l.playerId), [order[0], order[1]]);
  assert.deepEqual(game.layers[1].strokes.map(x => x.id), ['b1']);
});

test('a stroke still being dragged when time runs out is kept in the layer', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.currentDrawerId();
  ctx.manager.beginStroke(d, st('live', [{ x: 0.1, y: 0.1 }]));
  ctx.manager.appendStrokePoints(d, 'live', [{ x: 0.3, y: 0.3 }]);
  ctx.advance(60_000);
  assert.equal(game.currentIndex, 1); // đã sang người kế
  assert.deepEqual(game.layers[0].strokes.map(x => x.id), ['live']);
  assert.equal(game.layers[0].strokes[0].points.length, 2);
  assert.equal(game.draft.liveStroke, null);
});

test('a drawer who disconnects mid-stroke keeps that stroke (no dangling liveStroke)', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.currentDrawerId();
  ctx.manager.beginStroke(d, st('half', [{ x: 0.1, y: 0.1 }]));
  game.markDisconnected(d);
  assert.equal(game.draft.liveStroke, null);
  assert.deepEqual(game.draft.strokes.map(x => x.id), ['half']);
});

test('ONLY the current drawer can send strokes: viewers, waiting players, finished artists and REPLAY are all rejected', () => {
  const ctx = makeCtx();
  const { game, host, ids } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const [d0, d1, d2] = game.order.map(o => o.playerId);
  const m = ctx.manager;

  for (const other of [d1, d2]) {                              // người xem / người chưa tới lượt
    assert.equal(m.beginStroke(other, st('x')), false);
    assert.equal(m.appendStrokePoints(other, 'x', [{ x: 0.2, y: 0.2 }]), false);
    assert.equal(m.endStroke(other, 'x'), false);
    assert.equal(m.undoStroke(other), false);
    assert.equal(m.redoStroke(other), false);
    assert.equal(m.clearCanvas(other), false);
  }
  drawStroke(m, d0, 'ok');
  // Người xem không chèn điểm vào nét đang kéo của người vẽ
  m.beginStroke(d0, st('live', [{ x: 0.1, y: 0.1 }]));
  assert.equal(m.appendStrokePoints(d1, 'live', [{ x: 0.9, y: 0.9 }]), false);
  assert.equal(game.draft.liveStroke.points.length, 1);
  assert.equal(m.endStroke(d1, 'live'), false);
  assert.ok(game.draft.liveStroke);
  assert.equal(m.undoStroke(d1), false);
  assert.deepEqual(game.draft.strokes.map(x => x.id), ['ok']);

  m.finishTurn(d0);                                            // lượt chuyển NGAY sang d1; người vừa vẽ xong không vẽ thêm được
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.currentIndex, 1);
  assert.equal(m.beginStroke(d0, st('late')), false);
  assert.equal(m.beginStroke(d2, st('early')), false);         // d2 chưa tới lượt
  assert.deepEqual(game.layers[0].strokes.map(x => x.id), ['ok', 'live']); // nét đang kéo được chốt vào lớp, không có nét của người xem
  drawStroke(m, d1, 'b1');
  m.finishTurn(d1); m.finishTurn(d2);
  assert.equal(game.phase, 'REPLAY');
  assert.equal(m.beginStroke(d2, st('replay')), false);
  assert.equal(game.layers.length, 3);
});

test('the drawing process is SECRET: no stroke event is ever emitted to anyone, only recorded on the server', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.currentDrawerId();
  drawStroke(ctx.manager, d, 's1');
  drawStroke(ctx.manager, d, 's2');
  ctx.manager.undoStroke(d);
  ctx.manager.redoStroke(d);
  ctx.manager.beginStroke(d, st('s3', [{ x: 0.3, y: 0.3 }]));
  ctx.manager.appendStrokePoints(d, 's3', [{ x: 0.4, y: 0.4 }]);
  ctx.manager.clearCanvas(d);
  const leaked = ctx.events.filter(e => e.event.startsWith('draw:') || e.event === 'canvas_cleared');
  assert.deepEqual(leaked, [], 'không có sự kiện vẽ nào được phát ra');
  // …nhưng server vẫn ghi nhận đúng để lưu thành lớp.
  drawStroke(ctx.manager, d, 's4');
  ctx.manager.finishTurn(d);
  assert.deepEqual(game.layers[0].strokes.map(x => x.id), ['s4']);
});

test('finishing a turn emits layered_turn_ended and then the next turn_started in the same tick (no pause)', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  ctx.events.length = 0;
  const d0 = game.currentDrawerId();
  ctx.manager.finishTurn(d0);
  const names = ctx.events.map(e => e.event);
  assert.deepEqual(names.filter(n => n.startsWith('layered_')), ['layered_turn_ended', 'layered_turn_started']);
  assert.equal(ctx.events.find(e => e.event === 'layered_turn_ended').payload.drawerId, d0);
  assert.ok(!names.includes('layered_handoff'));
});

test('next turn delivers the COMPLETE list of previous layers, in order, to every player', () => {
  const sent = [];
  const io = { to: (room) => ({ emit: (ev, payload) => sent.push({ room, ev, payload }), except: () => ({ emit() {} }) }) };
  const emit = makeEmitter(io, () => 0);
  let now = 1_000;
  const mgr = new RoomManager({ words: ['a'], emit, clock: () => now, rng: Math.random, engineConfig: { handoffTime: 3, drawTime: 60 } });
  const c = mgr.createRoom('s1', 'Alice', { drawMinutes: 5, maxPlayers: 6, gameMode: 'layered' });
  mgr.joinRoom(c.room.id, 's2', 'Bob'); mgr.joinRoom(c.room.id, 's3', 'Cy'); mgr.joinRoom(c.room.id, 's4', 'Dee');
  mgr.startGame(c.playerId);
  const g = mgr.roomOf(c.playerId).game;
  const order = g.order.map(o => o.playerId);
  const turnEvents = () => sent.filter(x => x.ev === 'layered:turn_started');

  // Lượt đầu: canvas trống, mỗi người một gói; đúng 1 người vẽ.
  assert.equal(turnEvents().length, 4);
  assert.ok(turnEvents().every(x => Array.isArray(x.payload.layers) && x.payload.layers.length === 0));
  assert.deepEqual(turnEvents().map(x => x.payload.vaiTro).sort(), ['drawer', 'viewer', 'viewer', 'viewer']);

  drawStroke(mgr, order[0], 'p0');
  mgr.finishTurn(order[0]); now += 3000; mgr.tick();
  let second = turnEvents().slice(4);
  assert.equal(second.length, 4);
  for (const ev of second) {
    assert.deepEqual(ev.payload.layers.map(l => l.playerId), [order[0]]);
    assert.deepEqual(ev.payload.layers[0].strokes.map(x => x.id), ['p0']);
    assert.equal(ev.payload.layers[0].playerName, g.players.get(order[0]).name);
  }
  assert.equal(second.find(x => x.room === order[1]).payload.vaiTro, 'drawer');

  drawStroke(mgr, order[1], 'p1');
  mgr.finishTurn(order[1]); now += 3000; mgr.tick();
  const third = turnEvents().slice(8);
  for (const ev of third) {
    assert.deepEqual(ev.payload.layers.map(l => l.playerId), [order[0], order[1]]);
    assert.deepEqual(ev.payload.layers.map(l => l.strokes[0].id), ['p0', 'p1']);
  }
  assert.equal(third.find(x => x.room === order[2]).payload.vaiTro, 'drawer');

  // Lớp đã nộp bị đóng băng: sửa gói đã gửi không thể làm bẩn trạng thái server (thậm chí còn lỗi ngay).
  assert.throws(() => { third[0].payload.layers[0].strokes.length = 0; }, TypeError);
  assert.equal(g.layers[0].strokes.length, 1);
});

test('stored layers are immutable: undo / redo / clear in a later turn only touch that turn\'s draft', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const [d0, d1] = game.order.map(o => o.playerId);
  drawStroke(ctx.manager, d0, 'old1');
  ctx.manager.finishTurn(d0); ctx.advance(3000);
  assert.equal(ctx.manager.undoStroke(d1), false);             // nháp trống: không "undo" được lớp cũ
  drawStroke(ctx.manager, d1, 'new1');
  drawStroke(ctx.manager, d1, 'new2');
  assert.equal(ctx.manager.undoStroke(d1), true);
  assert.equal(ctx.manager.redoStroke(d1), true);
  assert.equal(ctx.manager.clearCanvas(d1), true);
  assert.equal(game.draft.strokes.length, 0);
  assert.deepEqual(game.layers[0].strokes.map(x => x.id), ['old1']);
  ctx.manager.finishTurn(d1);
  assert.equal(game.layers[1].strokes.length, 0);              // lớp rỗng vẫn được lưu để giữ đúng thứ tự
});

test('sanitization: invalid strokes never reach the draft or a layer', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.currentDrawerId();
  const m = ctx.manager;
  const bad = [
    null, 'x', 42, {},
    st('c1', undefined, { color: 'red' }),
    st('c2', undefined, { color: '#12' }),
    st('t1', undefined, { tool: 'laser' }),
    st('z1', undefined, { size: 0 }),
    st('z2', undefined, { size: 9 }),
    st('z3', undefined, { size: NaN }),
    st('p1', []),
    st('p2', [{ x: 2, y: 0.1 }]),
    st('p3', [{ x: 0.1, y: -1 }]),
    st('p4', [{ x: 'a', y: 0.1 }]),
    st('p5', [{ x: Infinity, y: 0.1 }]),
    st('p6', 'not-an-array'),
  ];
  for (const b of bad) assert.equal(m.beginStroke(d, b), false, JSON.stringify(b));
  assert.equal(game.draft.liveStroke, null);
  assert.equal(game.draft.strokes.length, 0);

  // Nét hợp lệ được chuẩn hoá: màu thường, 4 chữ số thập phân, bỏ trường thừa.
  assert.equal(m.beginStroke(d, { id: 'good', tool: 'brush', color: '#AABBCC', size: 0.02, evil: '<script>', points: [{ x: 0.123456, y: 0.987654, z: 9 }] }), true);
  const live = game.draft.liveStroke;
  assert.equal(live.color, '#aabbcc');
  assert.deepEqual(live.points, [{ x: 0.1235, y: 0.9877 }]);
  assert.equal('evil' in live, false);
  // Điểm thêm vào: điểm hỏng bị bỏ, điểm tốt vẫn nhận
  m.appendStrokePoints(d, 'good', [{ x: 5, y: 5 }, { x: 'q', y: 1 }, null, { x: 0.5, y: 0.5 }]);
  assert.equal(live.points.length, 2);
  assert.equal(m.appendStrokePoints(d, 'good', [{ x: 9, y: 9 }]), false);
  assert.equal(m.appendStrokePoints(d, 'wrong-id', [{ x: 0.5, y: 0.5 }]), false);
  // Tẩy luôn là trắng
  m.endStroke(d, 'good');
  assert.equal(m.beginStroke(d, st('er', undefined, { tool: 'eraser', color: '#ff0000' })), true);
  assert.equal(game.draft.liveStroke.color, '#ffffff');
});

test('sanitization: stroke ids are unique across the whole canvas (a new turn cannot reuse an old id)', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const [d0, d1] = game.order.map(o => o.playerId);
  drawStroke(ctx.manager, d0, 'dup');
  assert.equal(ctx.manager.beginStroke(d0, st('dup')), false); // trùng trong cùng lượt
  ctx.manager.finishTurn(d0); ctx.advance(3000);
  assert.equal(ctx.manager.beginStroke(d1, st('dup')), false); // trùng với lớp trước
  // Không gửi id → server tự cấp id duy nhất
  const raw = st('x'); delete raw.id;
  assert.equal(ctx.manager.beginStroke(d1, raw), true);
  assert.match(game.draft.liveStroke.id, /^stroke-\d+$/);
});

test('limits: strokes per layer, points per stroke and points per layer are capped', () => {
  const ctx = makeCtx({ maxStrokes: 3, maxStrokePoints: 5, maxLayerPoints: 9 });
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.currentDrawerId();
  const m = ctx.manager;
  // Điểm / nét
  m.beginStroke(d, st('a', [{ x: 0.1, y: 0.1 }]));
  m.appendStrokePoints(d, 'a', Array.from({ length: 20 }, (_, i) => ({ x: 0.1 + i / 100, y: 0.2 })));
  assert.equal(game.draft.liveStroke.points.length, 5);
  m.endStroke(d, 'a');
  // Tổng điểm / lớp (trần 9): nét 'a' đã dùng 5 → nét 'b' chỉ nhận thêm tới đủ 9
  m.beginStroke(d, st('b', [{ x: 0.1, y: 0.1 }]));
  m.appendStrokePoints(d, 'b', Array.from({ length: 20 }, () => ({ x: 0.3, y: 0.3 })));
  assert.equal(game.draft.liveStroke.points.length, 4);
  m.endStroke(d, 'b');
  assert.equal(game.draft.points, 9);
  assert.equal(m.beginStroke(d, st('c')), false);                // hết ngân sách điểm
  // Nét quá dài ngay từ đầu
  assert.equal(m.beginStroke(d, st('long', Array.from({ length: 6 }, () => ({ x: 0.5, y: 0.5 })))), false);
});

test('storeLayer re-sanitizes: bad strokes, duplicates and overflow are dropped', () => {
  const ctx = makeCtx({ maxStrokes: 2 });
  const { game, ids } = layeredRoom(ctx, 3);
  const layer = game.storeLayer(ids[0], [st('a'), { id: 'bad', color: 'nope', points: [] }, st('a'), null, st('b'), st('c')]);
  assert.deepEqual(layer.strokes.map(x => x.id), ['a', 'b']);
  assert.deepEqual(game.storeLayer(ids[1], 'not-an-array').strokes, []);
});

test('snapshotFor mid-turn: everyone gets the finished layers, but ONLY the drawer gets the draft (and live stroke)', () => {
  const ctx = makeCtx();
  const { game, host, ids } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const [d0, d1, d2] = game.order.map(o => o.playerId);
  drawStroke(ctx.manager, d0, 'L0');
  ctx.manager.finishTurn(d0);
  drawStroke(ctx.manager, d1, 'draft1');
  ctx.manager.beginStroke(d1, st('liveX', [{ x: 0.4, y: 0.4 }]));

  for (const who of ids) {
    const snap = ctx.manager.getSnapshot(who);
    assert.equal(snap.phase, 'DRAWING');
    assert.equal(snap.layered.role, who === d1 ? 'drawer' : 'viewer');
    assert.deepEqual(snap.layered.layers.map(l => l.playerId), [d0]);
    assert.deepEqual(snap.layered.layers[0].strokes.map(x => x.id), ['L0']);
    if (who === d1) {
      assert.deepEqual(snap.layered.strokes.map(x => x.id), ['draft1']);
      assert.equal(snap.layered.liveStroke.id, 'liveX');
    } else {
      // Người xem (kể cả người vừa vẽ xong) không thể xem lén quá trình vẽ bằng cách tải lại trang / khôi phục phiên.
      assert.deepEqual(snap.layered.strokes, [], 'người xem không nhận nháp');
      assert.equal(snap.layered.liveStroke, null, 'người xem không nhận nét đang kéo');
      assert.ok(!JSON.stringify(snap).includes('draft1') && !JSON.stringify(snap).includes('liveX'));
    }
  }
  // Sang lượt sau: lớp d1 đã vào danh sách lớp; nháp của người mới rỗng.
  ctx.manager.endStroke(d1, 'liveX');
  ctx.manager.finishTurn(d1);
  const h = ctx.manager.getSnapshot(d2);
  assert.equal(h.phase, 'DRAWING');
  assert.equal(h.layered.role, 'drawer');
  assert.deepEqual(h.layered.layers.map(l => l.strokes.map(x => x.id)), [['L0'], ['draft1', 'liveX']]);
  assert.deepEqual(h.layered.strokes, []);
  assert.equal(h.lastResult, null);
});

test('full canvas ends up in REPLAY payload and lastResult, in turn order', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  order.forEach((pid, i) => {
    if (i) ctx.advance(3000);
    drawStroke(ctx.manager, pid, `s${i}`);
    ctx.manager.finishTurn(pid);
  });
  assert.equal(game.phase, 'REPLAY');
  const replay = ctx.events.find(e => e.event === 'layered_replay_started').payload;
  assert.deepEqual(replay.layers.map(l => l.strokes[0].id), ['s0', 's1', 's2']);
  // Có nét thật → pha REPLAY dài hơn mức tối thiểu 5 giây; mọi người xem xong mới sang RESULT.
  ctx.advance(5000);
  assert.equal(game.phase, 'REPLAY');
  order.forEach(pid => ctx.manager.finishReplay(pid));
  assert.equal(game.phase, 'RESULT');
  assert.deepEqual(game.lastResult.layers.map(l => l.playerId), order);
  assert.deepEqual(game.lastResult.layers.map(l => l.strokes[0].id), ['s0', 's1', 's2']);
});

test('other modes are unaffected (draw-guess and sequential still start on their own engines)', () => {
  const ctx = makeCtx();
  for (const mode of ['draw-guess', 'sequential']) {
    const c = ctx.manager.createRoom(`x-${mode}`, `Own-${mode}`, { drawMinutes: mode === 'draw-guess' ? 2 : 5, maxPlayers: 6, gameMode: mode });
    ctx.manager.joinRoom(c.room.id, `y-${mode}`, `B-${mode}`);
    ctx.manager.joinRoom(c.room.id, `z-${mode}`, `C-${mode}`);
    assert.equal(ctx.manager.startGame(c.playerId).ok, true, mode);
    const g = ctx.manager.roomOf(c.playerId).game;
    assert.equal(g instanceof LayeredGame, false);
    assert.equal(g.phase, 'DRAWING');
  }
});

// ---------------------------------------------------------------------------
// REPLAY: client phát time-lapse, server chờ mọi người xem xong
// ---------------------------------------------------------------------------
function toReplay(ctx, n = 3) {
  const { game, host } = layeredRoom(ctx, n);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  order.forEach((pid, i) => {
    if (i) ctx.advance(3000);
    drawStroke(ctx.manager, pid, `s${i}`);
    ctx.manager.finishTurn(pid);
  });
  assert.equal(game.phase, 'REPLAY');
  return { game, order };
}

test('REPLAY: deadline covers the replay length plus grace; empty canvas keeps the 5s minimum', () => {
  const ctx = makeCtx();
  const { game } = toReplay(ctx);
  const ev = ctx.events.find(e => e.event === 'layered_replay_started').payload;
  assert.ok(ev.totalMs > 5000);
  assert.ok(ev.totalMs >= game.estimateReplayMs() + game.cfg.replayGraceTime * 1000 - 1);
  assert.ok(ev.totalMs <= game.cfg.replayMaxTime * 1000);
});

test('REPLAY: ends only when every connected player is done; one skip does not end it', () => {
  const ctx = makeCtx();
  const { game, order } = toReplay(ctx);
  assert.equal(ctx.manager.finishReplay(order[0]).ok, true);
  assert.equal(game.phase, 'REPLAY');
  assert.equal(ctx.manager.finishReplay(order[0]).ok, true); // idempotent
  ctx.manager.finishReplay(order[1]);
  assert.equal(game.phase, 'REPLAY');
  ctx.manager.finishReplay(order[2]);
  assert.equal(game.phase, 'RESULT');
  assert.equal(game.lastResult.reason, 'completed');
});

test('REPLAY: a disconnected player is not waited for; hard deadline still ends the replay', () => {
  const ctx = makeCtx();
  const { game, order } = toReplay(ctx, 4);
  ctx.manager.finishReplay(order[0]);
  ctx.manager.finishReplay(order[1]);
  ctx.manager.finishReplay(order[2]);
  assert.equal(game.phase, 'REPLAY');
  game.markDisconnected(order[3]);
  assert.equal(game.phase, 'RESULT');

  const ctx2 = makeCtx();
  const r2 = toReplay(ctx2);
  ctx2.advance(r2.game.cfg.replayMaxTime * 1000 + 1000);
  assert.equal(r2.game.phase, 'RESULT');
});

test('REPLAY: finishReplay is rejected outside the REPLAY phase; snapshot reports replayDone', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  assert.equal(ctx.manager.finishReplay(host).ok, false);
  ctx.manager.startGame(host);
  assert.equal(ctx.manager.finishReplay(host).error, 'NOT_REPLAY_PHASE');
  const c2 = makeCtx();
  const r = toReplay(c2);
  assert.equal(r.game.snapshotFor(r.order[0]).layered.replayDone, false);
  c2.manager.finishReplay(r.order[0]);
  assert.equal(r.game.snapshotFor(r.order[0]).layered.replayDone, true);
  assert.equal(r.game.snapshotFor(r.order[1]).layered.replayDone, false);
});

// ---------------------------------------------------------------------------
// RESULT: thứ tự đầy đủ + chủ phòng bắt đầu ván mới / về phòng chờ
// ---------------------------------------------------------------------------
test('RESULT: lastResult carries the full draw order (including skipped players)', () => {
  const ctx = makeCtx();
  const { game, order } = toReplay(ctx);
  order.forEach(pid => ctx.manager.finishReplay(pid));
  assert.equal(game.phase, 'RESULT');
  assert.deepEqual(game.lastResult.order.map(o => o.id), order);
  assert.ok(game.lastResult.order.every(o => o.status === 'done'));
  assert.equal(game.snapshotFor(order[0]).lastResult.order.length, 3);
});

test('playAgain: only the host, only at RESULT; restarts straight into DRAWING with a fresh canvas', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  assert.equal(ctx.manager.playAgain(host).error, 'NOT_AT_RESULTS');
  order.forEach((pid, i) => { if (i) ctx.advance(3000); drawStroke(ctx.manager, pid, `s${i}`); ctx.manager.finishTurn(pid); });
  order.forEach(pid => ctx.manager.finishReplay(pid));
  assert.equal(game.phase, 'RESULT');
  const other = order.find(id => id !== host);
  assert.equal(ctx.manager.playAgain(other).error, 'NOT_HOST');
  assert.equal(game.phase, 'RESULT');
  assert.equal(ctx.manager.playAgain(host).ok, true);
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.layers.length, 0);
  assert.equal(game.lastResult, null);
});

test('playAgain: too few connected players → rejected and the room stays on the result screen', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  game.endGame('completed');
  const someone = [...game.players.keys()].find(id => id !== host);
  game.markDisconnected(someone);
  assert.equal(ctx.manager.playAgain(host).error, 'NOT_ENOUGH_PLAYERS');
  assert.equal(game.phase, 'RESULT');
});

test('host can return to the lobby from RESULT after 3 stay confirmations', () => {
  const ctx = makeCtx();
  const { game, host, ids } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  game.endGame('completed');
  assert.equal(ctx.manager.continueRoom(ids[1]).ok, true);
  assert.equal(ctx.manager.continueRoom(ids[2]).ok, true);
  assert.equal(ctx.manager.continueRoom(host).ok, true);
  assert.equal(game.phase, 'LOBBY');
});

test('starting a new game keeps the seat of a player briefly disconnected at the results screen', () => {
  const ctx = makeCtx();
  const { ids, game, host } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  game.endGame('completed');

  ctx.manager.handleDisconnect('s2');
  ctx.advance(15_000);
  const token = ctx.manager.tokenOf(ids[1]);
  const again = ctx.manager.playAgain(host);
  assert.equal(again.ok, true, again.error);

  assert.equal(game.players.has(ids[1]), true, 'không bị coi là đã thoát phòng');
  assert.equal(ctx.manager.roomOfPlayer(ids[1]).id, ctx.manager.roomOf(host).id, 'vẫn còn trong phòng');
  const resumed = ctx.manager.resumeSession('s-new', token);
  assert.equal(resumed.ok, true, 'khôi phục được phiên vào ván mới');
  assert.equal(game.players.get(ids[1]).connected, true);
});
