'use strict';
// Kiểm thử chế độ 2 — Vẽ nối tiếp (Sequential Drawing) + lựa chọn chế độ của phòng.

const test = require('node:test');
const assert = require('node:assert/strict');
const { RoomManager, validateSettings, GameMode } = require('../src/gartic-room');
const { Phase } = require('../src/gartic-game');
const { SequentialGame, clipStrokeToBand, bottomStripStrokes, SEQ_DEFAULTS } = require('../src/sequential-game');
const { makeEmitter, viewRoom } = require('../src/socket-server');

function makeCtx(engineConfig = {}) {
  const events = [];
  let now = 5_000_000;
  let seed = 11;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const manager = new RoomManager({
    words: ['con mèo', 'mặt trời', 'xe đạp'],
    emit: (roomId, event, payload, to) => events.push({ roomId, event, payload, to }),
    rng, clock: () => now,
    engineConfig: { handoffTime: 3, ...engineConfig },
  });
  return { manager, events, advance: (ms) => { now += ms; manager.tick(); } };
}

function seqRoom(ctx, n = 3, minutes = 2) {
  // Host chỉ được chọn 5–15 phút; bài test ép thời gian vẽ thật ngắn qua engineConfig.drawTime.
  ctx.manager.engineConfig.drawTime = minutes * 60;
  const created = ctx.manager.createRoom('s1', 'Alice', { drawMinutes: 5, maxPlayers: 8, gameMode: 'sequential' });
  assert.equal(created.ok, true, created.error);
  const ids = [created.playerId];
  for (let i = 2; i <= n; i += 1) {
    const j = ctx.manager.joinRoom(created.room.id, `s${i}`, `P${i}`);
    assert.equal(j.ok, true, j.error);
    ids.push(j.playerId);
  }
  return { roomId: created.room.id, ids, room: created.room };
}

const stroke = (id, pts, extra = {}) => ({ id, tool: 'brush', color: '#112233', size: 0.01, points: pts, ...extra });
function drawLine(ctx, playerId, id, pts) {
  assert.equal(ctx.manager.beginStroke(playerId, stroke(id, [pts[0]])), true);
  if (pts.length > 1) ctx.manager.appendStrokePoints(playerId, id, pts.slice(1));
  assert.equal(ctx.manager.endStroke(playerId, id), true);
}
const gameOf = (ctx, id) => ctx.manager.roomOf(id).game;

// ---------------------------------------------------------------------------
// Phòng lưu & trả về gameMode
// ---------------------------------------------------------------------------
test('room stores gameMode (default draw-guess) and exposes it in room info', () => {
  const ctx = makeCtx();
  const a = ctx.manager.createRoom('a', 'A', { drawMinutes: 3, maxPlayers: 6 });
  assert.equal(a.room.gameMode, 'draw-guess');
  assert.equal(ctx.manager.roomOf(a.playerId).gameMode, 'draw-guess');
  const b = ctx.manager.createRoom('b', 'B', { drawMinutes: 5, maxPlayers: 6, gameMode: 'sequential' });
  assert.equal(b.room.gameMode, 'sequential');
  assert.equal(ctx.manager.roomOf(b.playerId).gameMode, 'sequential');
  assert.ok(ctx.manager.roomOf(b.playerId).game instanceof SequentialGame);
  assert.equal(ctx.manager.roomOf(a.playerId).game instanceof SequentialGame, false);
  assert.equal(viewRoom({ id: '1', gameMode: 'sequential' }).gameMode, 'sequential');
});

test('joining by room code returns the room gameMode (no need to choose again)', () => {
  const ctx = makeCtx();
  const { roomId } = seqRoom(ctx, 1);
  const j = ctx.manager.joinRoom(roomId, 'sx', 'Late');
  assert.equal(j.ok, true);
  assert.equal(j.room.gameMode, 'sequential');
  assert.equal(ctx.manager.getSnapshot(j.playerId).room.gameMode, 'sequential');
  assert.equal(ctx.manager.getSnapshot(j.playerId).gameMode, 'sequential');
});

test('invalid mode rejected; mode cannot change after creation; time limits per mode', () => {
  const ctx = makeCtx();
  assert.equal(validateSettings({ gameMode: 'battle-royale' }).error, 'INVALID_MODE');
  assert.equal(ctx.manager.createRoom('x', 'X', { drawMinutes: 3, maxPlayers: 6, gameMode: 'nope' }).error, 'INVALID_MODE');
  // Vẽ nối tiếp / Vẽ chồng lớp: 5–15 phút, bước 2 phút; Vẽ & Đoán: 1–6 phút.
  for (const mode of ['sequential', 'layered']) {
    for (const bad of [1, 4, 6, 10, 16]) assert.equal(validateSettings({ gameMode: mode, drawMinutes: bad }).error, 'INVALID_TIME', `${mode} ${bad}`);
    for (const ok of [5, 7, 9, 11, 13, 15]) assert.equal(validateSettings({ gameMode: mode, drawMinutes: ok }).ok, true, `${mode} ${ok}`);
  }
  assert.equal(validateSettings({ gameMode: 'draw-guess', drawMinutes: 6 }).ok, true);
  const { ids } = seqRoom(ctx, 3);
  assert.equal(ctx.manager.updateSettings(ids[0], { gameMode: 'draw-guess' }).error, 'MODE_LOCKED');
  assert.equal(ctx.manager.updateSettings(ids[0], { drawMinutes: 15 }).ok, true);
  assert.equal(ctx.manager.updateSettings(ids[0], { drawMinutes: 16 }).error, 'INVALID_TIME');
  assert.equal(ctx.manager.updateSettings(ids[0], { drawMinutes: 4 }).error, 'INVALID_TIME');
  assert.equal(ctx.manager.updateSettings(ids[0], { difficulty: 'hard' }).room.difficulty, 'normal', 'độ khó không áp dụng cho nối tiếp');
});

test('draw-guess rooms are completely unaffected by the new mode', () => {
  const ctx = makeCtx();
  const c = ctx.manager.createRoom('s1', 'A', { drawMinutes: 6, maxPlayers: 6, difficulty: 'hard' });
  assert.equal(c.ok, true);
  assert.equal(c.room.gameMode, 'draw-guess');
  assert.equal(c.room.difficulty, 'hard');
  assert.equal(ctx.manager.finishTurn(c.playerId).error, 'NOT_SUPPORTED');
});

// ---------------------------------------------------------------------------
// Luồng chơi
// ---------------------------------------------------------------------------
test('every player draws exactly once, in order, and the game ends with the full artwork', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  assert.equal(ctx.manager.startGame(ids[0]).ok, true);
  const g = gameOf(ctx, ids[0]);
  const order = g.sections.map(s => s.playerId);
  assert.deepEqual([...order].sort(), [...ids].sort());
  const drawers = [];
  for (let i = 0; i < 3; i += 1) {
    assert.equal(g.phase, Phase.DRAWING);
    const d = g.currentSection().playerId;
    drawers.push(d);
    drawLine(ctx, d, `s${i}`, [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.9 }]);
    assert.equal(ctx.manager.finishTurn(d).ok, true);
    if (i < 2) { assert.equal(g.phase, Phase.TURN_END); ctx.advance(3100); }
  }
  assert.deepEqual(drawers, order);
  assert.equal(g.phase, Phase.GAME_END);
  const art = g.lastResult.artwork;
  assert.equal(art.sections.length, 3);
  assert.ok(art.stripRatio >= 0.15 && art.stripRatio <= 0.2);
  assert.ok(art.sections.every(s => s.strokes.length === 1));
  assert.ok(ctx.events.some(e => e.event === 'seq_game_ended'));
});

test('only the current drawer can draw or press Done; clients cannot decide the result', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  const drawer = g.currentSection().playerId;
  const other = ids.find(i => i !== drawer);
  assert.equal(ctx.manager.beginStroke(other, stroke('x', [{ x: 0.5, y: 0.5 }])), false);
  assert.equal(ctx.manager.finishTurn(other).error, 'NOT_YOUR_TURN');
  assert.equal(ctx.manager.undoStroke(other), false);
  assert.equal(ctx.manager.clearCanvas(other), false);
  assert.equal(ctx.manager.submitGuess(other, 'abc').ok, false);
  assert.equal(ctx.manager.beginStroke(drawer, stroke('ok', [{ x: 0.5, y: 0.5 }])), true);
});

test('time running out locks the section, hand-off, then the next player starts', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  const first = g.currentSection().playerId;
  drawLine(ctx, first, 'a', [{ x: 0.2, y: 0.5 }, { x: 0.2, y: 0.95 }]);
  ctx.advance(59_000);
  assert.equal(g.phase, Phase.DRAWING);
  ctx.advance(1_500);
  assert.equal(g.phase, Phase.TURN_END);
  assert.equal(ctx.manager.beginStroke(first, stroke('late', [{ x: 0.5, y: 0.5 }])), false, 'đã khoá');
  const ended = ctx.events.filter(e => e.event === 'seq_turn_ended').pop();
  assert.equal(ended.payload.reason, 'timeout');
  assert.equal(ended.payload.nextDrawerId, g.sections[1].playerId);
  ctx.advance(3_100);
  assert.equal(g.phase, Phase.DRAWING);
  assert.equal(g.currentSection().playerId, g.sections[1].playerId);
});

test('players that are not on turn yet receive nothing about the drawing', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  const [first, second, third] = g.sections.map(s => s.playerId);
  drawLine(ctx, first, 'a', [{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.4 }]);
  const strokeEvent = ctx.events.filter(e => e.event === 'draw:start').pop();
  assert.deepEqual(strokeEvent.payload.audience, [first], 'chưa ai vẽ xong → chỉ người vẽ');
  assert.equal(g.roleOf(second), 'waiting');
  assert.equal(g.snapshotFor(second).seq.strokes.length, 0);
  assert.equal(g.snapshotFor(second).seq.strip, null);
  ctx.manager.finishTurn(first);
  ctx.advance(3100);
  assert.equal(g.roleOf(first), 'watcher');
  assert.equal(g.roleOf(third), 'waiting');
  drawLine(ctx, second, 'b', [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }]);
  const ev = ctx.events.filter(e => e.event === 'draw:start').pop();
  assert.deepEqual([...ev.payload.audience].sort(), [first, second].sort());
});

// ---------------------------------------------------------------------------
// Dải đáy
// ---------------------------------------------------------------------------
test('the next player only gets a clipped bottom strip, never the hidden part', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  const first = g.sections[0].playerId;
  drawLine(ctx, first, 'top', [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }]);                    // hoàn toàn ở phía trên → phải bị giấu
  drawLine(ctx, first, 'cross', [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 1 }]);                     // cắt qua biên dải
  drawLine(ctx, first, 'bottom', [{ x: 0.2, y: 0.95 }, { x: 0.8, y: 0.95 }]);                // nằm trong dải
  ctx.manager.finishTurn(first);
  ctx.advance(3100);
  const turn = ctx.events.filter(e => e.event === 'seq_turn_started').pop().payload;
  const strip = turn.strip;
  assert.equal(strip.ratio, SEQ_DEFAULTS.stripRatio);
  assert.ok(strip.strokes.length >= 2);
  assert.ok(!strip.strokes.some(s => s.id.startsWith('top')), 'nét ở trên không được lộ');
  const minY = Math.min(...strip.strokes.flatMap(s => s.points.map(p => p.y)));
  assert.ok(minY >= strip.from - 0.02, `điểm cao nhất ${minY} phải nằm trong dải (từ ${strip.from})`);
  // Nét cắt qua biên được nội suy đúng tại biên (±margin nét).
  const crossPiece = strip.strokes.find(s => s.id.startsWith('cross'));
  assert.ok(crossPiece.points[0].y >= strip.from - 0.02);
});

test('clipStrokeToBand interpolates at the boundary and drops outside parts', () => {
  const s = stroke('c', [{ x: 0, y: 0.5 }, { x: 0, y: 1 }]);
  const [piece] = clipStrokeToBand(s, 0.8);
  assert.deepEqual(piece.points[0], { x: 0, y: 0.8 });
  assert.deepEqual(piece.points[1], { x: 0, y: 1 });
  assert.equal(clipStrokeToBand(stroke('d', [{ x: 0, y: 0.1 }, { x: 1, y: 0.2 }]), 0.8).length, 0);
  // Đi vào - ra - vào → 2 đoạn.
  const zig = clipStrokeToBand(stroke('z', [{ x: 0, y: 0.9 }, { x: 0, y: 0.5 }, { x: 0, y: 0.9 }]), 0.8);
  assert.equal(zig.length, 2);
  assert.equal(bottomStripStrokes([], 0.18).length, 0);
});

// ---------------------------------------------------------------------------
// Rời phòng / mất kết nối
// ---------------------------------------------------------------------------
test('a drawer who leaves ends their section; offline players are skipped; too few players ends the game', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 4, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  const first = g.sections[0].playerId;
  drawLine(ctx, first, 'a', [{ x: 0.3, y: 0.3 }, { x: 0.35, y: 0.35 }]);
  ctx.manager.leaveRoom(first);
  assert.equal(g.sections[0].status, 'done');
  assert.equal(g.phase, Phase.TURN_END);
  // Người thứ hai mất kết nối trước lượt → bị bỏ qua.
  const second = g.sections[1].playerId;
  g.markDisconnected(second);
  ctx.advance(3100);
  assert.equal(g.sections[1].status, 'skipped');
  assert.equal(g.currentSection().playerId, g.sections[2].playerId);
  // Còn 2 người hoạt động (< 3) → kết thúc trận ngay; bức tranh vẫn được trả về.
  g.removePlayer(g.sections[3].playerId);
  assert.equal(g.phase, Phase.GAME_END);
  assert.equal(g.lastResult.reason, 'not_enough_players');
  assert.ok(g.lastResult.artwork.sections.length >= 1);
});

test('reconnect mid-turn: snapshot restores the drawer canvas and strip, roles stay correct', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  const [first, second] = g.sections.map(s => s.playerId);
  drawLine(ctx, first, 'a', [{ x: 0.2, y: 0.96 }, { x: 0.8, y: 0.96 }]);
  ctx.manager.finishTurn(first);
  ctx.advance(3100);
  drawLine(ctx, second, 'b', [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }]);
  const snap = g.snapshotFor(second);
  assert.equal(snap.gameMode, 'sequential');
  assert.equal(snap.seq.role, 'drawer');
  assert.equal(snap.seq.strokes.length, 1);
  assert.ok(snap.seq.strip.strokes.length >= 1);
  assert.equal(snap.seq.index, 1);
  assert.equal(snap.seq.total, 3);
  assert.equal(g.snapshotFor(first).seq.role, 'watcher');
});

test('return to lobby after the artwork works and players can start again', () => {
  const ctx = makeCtx();
  const { ids } = seqRoom(ctx, 3, 1);
  ctx.manager.startGame(ids[0]);
  const g = gameOf(ctx, ids[0]);
  for (let i = 0; i < 3; i += 1) {
    ctx.manager.finishTurn(g.currentSection().playerId);
    if (i < 2) ctx.advance(3100);
  }
  assert.equal(g.phase, Phase.GAME_END);
  assert.equal(g.returnToLobby(), true);
  assert.equal(g.phase, Phase.LOBBY);
  assert.equal(ctx.manager.startGame(ids[0]).ok, true);
});

test('starting a new game keeps the seat of a player briefly disconnected at the results screen', () => {
  const ctx = makeCtx();
  const { roomId, ids } = seqRoom(ctx, 4);
  assert.equal(ctx.manager.startGame(ids[0]).ok, true);
  const game = gameOf(ctx, ids[0]);
  game.endGame('completed');

  ctx.manager.handleDisconnect('s2');
  ctx.advance(15_000);
  const token = ctx.manager.tokenOf(ids[1]);
  const again = ctx.manager.playAgain(ids[0]);
  assert.equal(again.ok, true, again.error);

  assert.equal(game.players.has(ids[1]), true, 'không bị coi là đã thoát phòng');
  assert.equal(ctx.manager.roomOfPlayer(ids[1]).id, roomId, 'vẫn còn trong phòng');
  const resumed = ctx.manager.resumeSession('s-new', token);
  assert.equal(resumed.ok, true, 'khôi phục được phiên vào ván mới');
  assert.equal(game.players.get(ids[1]).connected, true);
});

// ---------------------------------------------------------------------------
// Socket emitter
// ---------------------------------------------------------------------------
test('emitter: waiting players get no strip, others get the right role', () => {
  const log = [];
  const io = { to: (id) => ({ emit: (ev, pl) => log.push({ id, ev, pl }), except: () => ({ emit() {} }) }) };
  const emit = makeEmitter(io);
  const players = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), connected: true }));
  emit('r', 'seq_turn_started', {
    index: 1, total: 3, drawerId: 'b', drawerName: 'B', order: [], stripRatio: 0.18,
    strip: { ratio: 0.18, from: 0.82, strokes: [{ id: 's' }] }, deadline: Date.now() + 5000, totalMs: 5000,
    audience: ['a', 'b'], players,
  }, null);
  const turn = log.filter(l => l.ev === 'seq:turn_started');
  assert.equal(turn.find(t => t.id === 'b').pl.vaiTro, 'drawer');
  assert.equal(turn.find(t => t.id === 'a').pl.vaiTro, 'watcher');
  assert.equal(turn.find(t => t.id === 'c').pl.vaiTro, 'waiting');
  assert.ok(turn.find(t => t.id === 'b').pl.strip);
  assert.equal(turn.find(t => t.id === 'c').pl.strip, null, 'người chờ không nhận dải');

  log.length = 0;
  emit('r', 'draw:start', { stroke: { id: 'x' }, from: 'b', audience: ['a', 'b'] }, null);
  assert.deepEqual(log.map(l => l.id), ['a'], 'chỉ người xem, không gửi lại cho chính người vẽ');
});
