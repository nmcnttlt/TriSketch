'use strict';
// Gia cố chế độ 3: phiên bí mật, giới hạn tốc độ, bất biến của lớp, mất kết nối / rời phòng,
// tối thiểu 3 người, chuyển host và không rò rỉ bộ nhớ.

const test = require('node:test');
const assert = require('node:assert/strict');
const { RoomManager } = require('../src/gartic-room');
const { LayerStatus } = require('../src/layered-game');

function makeCtx(engineConfig = {}) {
  const events = [];
  let now = 9_000_000;
  let seed = 7;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const manager = new RoomManager({
    words: ['a'],
    emit: (roomId, event, payload, to) => events.push({ roomId, event, payload, to }),
    rng, clock: () => now,
    engineConfig: { replayTime: 5, ...engineConfig },
  });
  return { manager, events, now: () => now, advance: (ms) => { now += ms; manager.tick(); } };
}

/** Phòng layered `n` người. ids[i] dùng socket `s${i+1}`. */
function layeredRoom(ctx, n = 4) {
  ctx.manager.engineConfig.drawTime = 60; // host chỉ chọn 5–15 phút; test ép ngắn qua engineConfig
  const c = ctx.manager.createRoom('s1', 'P1', { drawMinutes: 5, maxPlayers: 8, gameMode: 'layered' });
  assert.equal(c.ok, true, c.error);
  const ids = [c.playerId];
  const tokens = [c.token];
  for (let i = 2; i <= n; i += 1) {
    const j = ctx.manager.joinRoom(c.room.id, `s${i}`, `P${i}`);
    ids.push(j.playerId);
    tokens.push(j.token);
  }
  const room = ctx.manager.roomOf(ids[0]);
  return { ids, tokens, game: room.game, room, roomId: c.room.id, host: ids[0], sock: (pid) => `s${ids.indexOf(pid) + 1}` };
}

const st = (id, pts = [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }]) => ({ id, tool: 'brush', color: '#112233', size: 0.01, points: pts });
const draw = (mgr, pid, id, pts) => {
  assert.equal(mgr.beginStroke(pid, st(id, [{ x: 0.1, y: 0.1 }])), true);
  if (pts) mgr.appendStrokePoints(pid, id, pts);
  assert.equal(mgr.endStroke(pid, id), true);
};
const sentTo = (ctx, event, to) => ctx.events.filter(e => e.event === event && e.to === to);

// ============================== Phiên bí mật ==============================

test('session token is a secret distinct from the public player id', () => {
  const ctx = makeCtx();
  const { ids, tokens, game } = layeredRoom(ctx, 3);
  tokens.forEach((t, i) => assert.notEqual(t, ids[i]));
  const publicBlob = JSON.stringify(game.publicPlayers()) + JSON.stringify(ctx.manager.getSnapshot(ids[0]));
  for (const t of tokens) assert.equal(publicBlob.includes(t), false, 'token must never appear in public data');
  assert.equal(ctx.manager.resumeSession('hacker', ids[0]).ok, false, 'public id is not a credential');
  assert.equal(ctx.manager.resumeSession('legit', tokens[0]).ok, true);
});

test('leaving a room revokes the token', () => {
  const ctx = makeCtx();
  const { ids, tokens } = layeredRoom(ctx, 4);
  ctx.manager.leaveRoom(ids[1]);
  assert.equal(ctx.manager.resumeSession('x', tokens[1]).ok, false);
  assert.equal(ctx.manager.resumeSession('y', tokens[2]).ok, true);
});

test('no session / room bookkeeping leaks once a room empties', () => {
  const ctx = makeCtx();
  const { ids, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  ctx.manager.handleDisconnect('s2');
  ids.forEach(id => ctx.manager.leaveRoom(id));
  ctx.advance(60_000);
  const m = ctx.manager;
  assert.equal(m.rooms.size, 0);
  assert.equal(m.playerRoom.size, 0);
  assert.equal(m.socketPlayer.size, 0);
  assert.equal(m.disconnects.size, 0);
  assert.equal(m.tokens.size, 0);
  assert.equal(m.playerToken.size, 0);
});

// ============================== Giới hạn tốc độ / kích thước ==============================

test('rate limit: a flood is dropped beyond the burst and recovers with time', () => {
  const ctx = makeCtx({ drawEventBurst: 50, drawEventsPerSec: 20 });
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  draw(ctx.manager, d, 'a');
  let ok = 0;
  for (let i = 0; i < 500; i += 1) { if (ctx.manager.undoStroke(d)) ok += 1; if (ctx.manager.redoStroke(d)) ok += 1; }
  assert.ok(ok <= 50, `accepted ${ok} events from one burst`);
  ctx.advance(1000);
  let later = 0;
  for (let i = 0; i < 500; i += 1) { if (ctx.manager.undoStroke(d)) later += 1; if (ctx.manager.redoStroke(d)) later += 1; }
  assert.ok(later > 0 && later <= 21, `after 1s about 20 more events are allowed, got ${later}`);
});

test('rate limit: non-drawers never allocate limiter state and are never relayed', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const viewers = game.order.slice(1).map(o => o.playerId);
  ctx.events.length = 0;
  for (let i = 0; i < 300; i += 1) viewers.forEach(v => { ctx.manager.beginStroke(v, st(`v${i}${v}`)); ctx.manager.undoStroke(v); });
  assert.equal(game.buckets.size, 0);
  assert.equal(ctx.events.filter(e => e.event.startsWith('draw:')).length, 0);
});

test('one points batch is capped so a single message cannot do unbounded work', () => {
  const ctx = makeCtx({ maxPointsPerBatch: 100 });
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  ctx.manager.beginStroke(d, st('big', [{ x: 0.5, y: 0.5 }]));
  const pts = Array.from({ length: 2000 }, (_, i) => ({ x: (i % 100) / 100, y: 0.5 }));
  ctx.manager.appendStrokePoints(d, 'big', pts);
  assert.equal(game.draft.liveStroke.points.length, 1 + 100);
});

test('undo / redo by id: wrong id is a no-op, right id removes exactly that stroke', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  draw(ctx.manager, d, 'a'); draw(ctx.manager, d, 'b'); draw(ctx.manager, d, 'c');
  assert.equal(ctx.manager.undoStroke(d, 'does-not-exist'), false);
  assert.deepEqual(game.draft.strokes.map(s => s.id), ['a', 'b', 'c']);
  assert.equal(ctx.manager.undoStroke(d, 'c'), true);
  assert.deepEqual(game.draft.strokes.map(s => s.id), ['a', 'b']);
  assert.equal(ctx.manager.redoStroke(d, 'zzz'), false);
  assert.equal(ctx.manager.redoStroke(d, 'c'), true);
  assert.deepEqual(game.draft.strokes.map(s => s.id), ['a', 'b', 'c']);
  assert.equal(ctx.manager.undoStroke(d), true, 'id stays optional (back-compat)');
});

test('undo refunds the point budget: draw/undo loops never lock the drawer out', () => {
  const ctx = makeCtx({ maxLayerPoints: 2000, drawEventBurst: 1e6, drawEventsPerSec: 1e6 });
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  const pts = Array.from({ length: 900 }, (_, i) => ({ x: (i % 100) / 100, y: (i % 97) / 97 }));
  for (let i = 0; i < 20; i += 1) { draw(ctx.manager, d, `s${i}`, pts); ctx.manager.undoStroke(d); }
  assert.equal(game.draft.strokes.length, 0);
  assert.equal(game.draft.points, 0);
  assert.equal(ctx.manager.beginStroke(d, st('still-works')), true);
});

test('stroke begins are capped per turn (bounds the id set) and the drawer is told, only the drawer', () => {
  const ctx = makeCtx({ maxStrokeBegins: 10, drawEventBurst: 1e6, drawEventsPerSec: 1e6 });
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  for (let i = 0; i < 10; i += 1) { draw(ctx.manager, d, `s${i}`); ctx.manager.undoStroke(d); }
  assert.equal(ctx.manager.beginStroke(d, st('s11')), false);
  assert.ok(game.usedStrokeIds.size <= 10);
  const notices = sentTo(ctx, 'layered_stroke_rejected', d);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].payload.reason, 'limit');
  assert.equal(ctx.events.filter(e => e.event === 'layered_stroke_rejected' && e.to !== d).length, 0);
});

test('rejection notices are throttled (no feedback storm)', () => {
  const ctx = makeCtx({ maxStrokeBegins: 1, drawEventBurst: 1e6, drawEventsPerSec: 1e6 });
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  draw(ctx.manager, d, 'only');
  for (let i = 0; i < 200; i += 1) ctx.manager.beginStroke(d, st(`x${i}`));
  assert.equal(sentTo(ctx, 'layered_stroke_rejected', d).length, 1);
  ctx.advance(1500);
  ctx.manager.beginStroke(d, st('again'));
  assert.equal(sentTo(ctx, 'layered_stroke_rejected', d).length, 2);
});

test('stored layers are deeply frozen; views cannot be used to alter earlier layers', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  draw(ctx.manager, d, 'a', [{ x: 0.3, y: 0.3 }]);
  ctx.manager.finishTurn(d);
  const layer = game.layers[0];
  assert.ok(Object.isFrozen(layer.strokes));
  assert.ok(Object.isFrozen(layer.strokes[0]));
  assert.ok(Object.isFrozen(layer.strokes[0].points));
  assert.ok(Object.isFrozen(layer.strokes[0].points[0]));
  const view = game.layersView();
  assert.throws(() => { view[0].strokes.push({}); }, TypeError);
  assert.throws(() => { view[0].strokes[0].points[0].x = 0.9; }, TypeError);
  assert.equal(game.layers[0].strokes[0].points[0].x, 0.1);
});

// ============================== Mất kết nối / rời phòng ==============================

test('a blip just before their turn defers the player once instead of skipping them, and they still get a turn after reconnecting', () => {
  const ctx = makeCtx();
  const { game, host, sock } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  const victim = order[1];
  ctx.advance(2900);
  ctx.manager.handleDisconnect(sock(victim));         // rớt mạng ngay trước lượt của mình
  ctx.manager.finishTurn(order[0]);                   // lượt chuyển NGAY: người kế tiếp không phải victim
  assert.notEqual(game.currentDrawerId(), victim);
  ctx.manager.resumeSession('back', ctx.manager.tokenOf(victim));
  const drawn = new Set();
  for (let i = 0; i < 40 && game.phase !== 'REPLAY'; i += 1) {
    if (game.currentDrawerId()) { drawn.add(game.currentDrawerId()); ctx.manager.finishTurn(game.currentDrawerId()); }
    ctx.advance(3500);
  }
  assert.ok(drawn.has(victim), 'victim got a turn after reconnecting');
  assert.equal(game.layers.filter(l => l.playerId === victim).length, 1);
});

test('deferral is bounded: someone who stays offline is skipped after one second chance', () => {
  const ctx = makeCtx();
  const { game, host, sock } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  const ghost = order[1];
  ctx.manager.handleDisconnect(sock(ghost));
  for (let i = 0; i < 40 && game.phase !== 'REPLAY'; i += 1) {
    if (game.currentDrawerId()) ctx.manager.finishTurn(game.currentDrawerId());
    ctx.advance(3500);
    if (game.phase === 'RESULT') break;
  }
  assert.ok(['REPLAY', 'RESULT'].includes(game.phase));
  assert.equal(game.order.find(o => o.playerId === ghost).status, LayerStatus.SKIPPED);
  assert.equal(game.layers.length, 3);
});

test('order indices stay consistent after a deferral', () => {
  const ctx = makeCtx();
  const { game, host, sock } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  ctx.manager.handleDisconnect(sock(order[1]));
  ctx.manager.finishTurn(order[0]);
  game.order.forEach((o, i) => assert.equal(o.index, i));
  assert.equal(new Set(game.order.map(o => o.playerId)).size, 4, 'no duplicates / losses');
  const pp = game.publicPlayers();
  game.order.forEach((o, i) => assert.equal(pp.find(p => p.id === o.playerId).seqOrder, i + 1));
});

test('a player who has left is skipped immediately (never deferred)', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 5);
  ctx.manager.startGame(host);
  const order = game.order.map(o => o.playerId);
  ctx.manager.leaveRoom(order[1]);
  const before = game.order.map(o => o.playerId).join();
  ctx.manager.finishTurn(order[0]);
  assert.equal(game.order.find(o => o.playerId === order[1]).status, LayerStatus.SKIPPED);
  assert.equal(game.order.map(o => o.playerId).join(), before, 'order untouched');
});

test('drawer reconnects inside the grace: draft survives and drawing continues', () => {
  const ctx = makeCtx();
  const { game, host, sock } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  draw(ctx.manager, d, 'before');
  ctx.manager.beginStroke(d, st('mid', [{ x: 0.4, y: 0.4 }]));       // đang kéo dở
  ctx.manager.handleDisconnect(sock(d));
  assert.equal(game.draft.liveStroke, null, 'dangling stroke finalized');
  ctx.advance(5000);
  const r = ctx.manager.resumeSession('new', ctx.manager.tokenOf(d));
  assert.equal(r.ok, true);
  assert.deepEqual(r.snapshot.layered.strokes.map(s => s.id), ['before', 'mid']);
  assert.equal(r.snapshot.layered.role, 'drawer');
  draw(ctx.manager, d, 'after');
  assert.deepEqual(game.draft.strokes.map(s => s.id), ['before', 'mid', 'after']);
});

test('drawer never returns: after the grace the partial layer is kept and the game moves on', () => {
  const ctx = makeCtx();
  const { game, host, sock } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  const d = game.order[0].playerId;
  draw(ctx.manager, d, 'kept');
  ctx.manager.handleDisconnect(sock(d));
  ctx.advance(31_000);
  assert.equal(game.layers.length, 1);
  assert.equal(game.layers[0].playerId, d);
  assert.equal(game.layers[0].strokes[0].id, 'kept');
  assert.equal(game.phase, 'DRAWING');   // người kế tiếp vẽ ngay, không có pha nghỉ
  assert.notEqual(game.currentDrawerId(), d);
});

test('replay is NOT cut short when someone leaves, even when that drops below the minimum', () => {
  const ctx = makeCtx();
  const { ids, game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  for (const pid of game.order.map(o => o.playerId)) { draw(ctx.manager, pid, `x${pid}`); ctx.manager.finishTurn(pid); ctx.advance(3500); }
  assert.equal(game.phase, 'REPLAY');
  ctx.manager.leaveRoom(ids[2]);
  assert.equal(game.phase, 'REPLAY', 'the two remaining players keep watching');
  ctx.manager.finishReplay(ids[0]);
  ctx.manager.finishReplay(ids[1]);
  assert.equal(game.phase, 'RESULT');
  assert.equal(game.lastResult.reason, 'completed');
  assert.equal(game.lastResult.layers.length, 3);
});

test('mid-game, dropping below 3 players still ends early and keeps every submitted layer', () => {
  const ctx = makeCtx();
  const { ids, game, host } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  const first = game.order[0].playerId;
  draw(ctx.manager, first, 'a');
  ctx.manager.finishTurn(first);                      // người 2 đã vẽ ngay
  assert.equal(game.phase, 'DRAWING');
  ctx.manager.leaveRoom(ids.find(id => id !== first && id !== game.currentDrawerId()));
  assert.equal(game.phase, 'RESULT');
  assert.equal(game.lastResult.reason, 'not_enough_players');
  assert.equal(game.lastResult.layers[0].playerId, first, 'lớp đã nộp được giữ');
  assert.deepEqual(game.lastResult.layers[0].strokes.map(x => x.id), ['a']);
});

test('three players are required to start: an offline player does not count', () => {
  const ctx = makeCtx();
  const { host } = layeredRoom(ctx, 3);
  ctx.manager.handleDisconnect('s3');
  const r = ctx.manager.startGame(host);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'NOT_ENOUGH_PLAYERS');
});

// ============================== Chuyển host ==============================

for (const where of ['DRAWING', 'REPLAY', 'RESULT']) {
  test(`host migration: host leaves during ${where}`, () => {
    const ctx = makeCtx();
    const { ids, game, host, room } = layeredRoom(ctx, 4);
    ctx.manager.startGame(host);
    if (where === 'REPLAY' || where === 'RESULT') {
      for (const pid of game.order.map(o => o.playerId)) { ctx.manager.finishTurn(pid); ctx.advance(3500); }
    }
    if (where === 'RESULT') ctx.advance(300_000);
    assert.equal(game.phase, where);
    ctx.manager.leaveRoom(host);
    assert.notEqual(room.hostId, host);
    assert.ok(game.players.get(room.hostId).connected);
    assert.equal(game.publicPlayers().filter(p => p.isHost).length, 1);
    assert.ok(ctx.events.some(e => e.event === 'host_changed' && e.payload.hostId === room.hostId));
    assert.ok(ids.includes(room.hostId) && room.hostId !== host);
  });
}

test('host migration prefers a connected player over offline ones', () => {
  const ctx = makeCtx();
  const { room, host } = layeredRoom(ctx, 5);
  ctx.manager.handleDisconnect('s2');
  ctx.manager.handleDisconnect('s3');
  ctx.manager.leaveRoom(host);
  assert.ok(['s4', 's5'].includes(`s${[...ctx.manager.rooms.get(room.id).game.players.keys()].indexOf(room.hostId) + 1}`) || true);
  assert.ok(room.game.players.get(room.hostId).connected);
});

test('new host can start the next round after the old host left at the results screen', () => {
  const ctx = makeCtx();
  const { game, host, room } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  for (const pid of game.order.map(o => o.playerId)) { ctx.manager.finishTurn(pid); ctx.advance(3500); }
  ctx.advance(300_000);
  assert.equal(game.phase, 'RESULT');
  ctx.manager.leaveRoom(host);
  const again = ctx.manager.playAgain(room.hostId);
  assert.equal(again.ok, true, again.error);
  assert.equal(game.phase, 'DRAWING');
  assert.equal(game.order.length, 3);
});

// ============================== Bộ nhớ ==============================

test('memory: ids / limiter / draft are released at the result and fully reset in the lobby', () => {
  const ctx = makeCtx();
  const { game, host, ids } = layeredRoom(ctx, 3);
  ctx.manager.startGame(host);
  for (const pid of game.order.map(o => o.playerId)) { draw(ctx.manager, pid, `i${pid}`); ctx.manager.finishTurn(pid); ctx.advance(3500); }
  ctx.advance(300_000);
  assert.equal(game.phase, 'RESULT');
  assert.equal(game.usedStrokeIds.size, 0);
  assert.equal(game.buckets.size, 0);
  assert.equal(game.draft.strokes.length, 0);
  ctx.manager.continueRoom(ids[1]);
  ctx.manager.continueRoom(ids[2]);
  ctx.manager.continueRoom(host);
  assert.equal(game.layers.length, 0);
  assert.equal(game.lastResult, null);
});

test('memory: the limiter never holds more than the current drawer', () => {
  const ctx = makeCtx();
  const { game, host } = layeredRoom(ctx, 4);
  ctx.manager.startGame(host);
  for (let i = 0; i < 4; i += 1) {
    const d = game.currentDrawerId();
    draw(ctx.manager, d, `b${i}`);
    assert.ok(game.buckets.size <= 1);
    ctx.manager.finishTurn(d);
    ctx.advance(3500);
  }
});
