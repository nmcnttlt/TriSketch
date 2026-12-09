'use strict';
// Chế độ 3 "layered" (Vẽ chồng lớp): đăng ký chế độ, lưu/gửi gameMode, bắt đầu trận, thẻ chọn trên giao diện.
// Lối chơi: tests/layered-game.test.js, layered-sync.test.js; ba chế độ chạy chung: tests/three-modes.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RoomManager, validateSettings } = require('../src/gartic-room');
const { GameMode, GAME_MODE_VALUES, PLAYABLE_GAME_MODES, TIME_OPTIONS_BY_MODE } = require('../src/game-mode');
const { SequentialGame } = require('../src/sequential-game');
const { LayeredGame } = require('../src/layered-game');
const { viewRoom, registerSocket } = require('../src/socket-server');

function makeManager() {
  const events = [];
  let now = 1_000_000;
  const manager = new RoomManager({
    words: ['con mèo', 'mặt trời', 'xe đạp'],
    emit: (roomId, event, payload, to) => events.push({ roomId, event, payload, to }),
    clock: () => now,
    engineConfig: {},
  });
  return { manager, events };
}

function room(manager, gameMode, players = 3) {
  const c = manager.createRoom('s1', 'Alice', { drawMinutes: gameMode === 'draw-guess' ? 2 : 5, maxPlayers: 8, gameMode });
  assert.equal(c.ok, true, c.error);
  const ids = [c.playerId];
  for (let i = 2; i <= players; i += 1) ids.push(manager.joinRoom(c.room.id, `s${i}`, `P${i}`).playerId);
  return { roomId: c.room.id, ids, created: c };
}

test('layered is registered as a third mode and the server can start it', () => {
  assert.equal(GameMode.LAYERED, 'layered');
  assert.deepEqual([...GAME_MODE_VALUES].sort(), ['draw-guess', 'layered', 'sequential']);
  assert.ok(PLAYABLE_GAME_MODES.includes('layered'));
  assert.ok(PLAYABLE_GAME_MODES.includes('draw-guess') && PLAYABLE_GAME_MODES.includes('sequential'));
  assert.ok(TIME_OPTIONS_BY_MODE.layered.length > 0);
  assert.equal(validateSettings({ gameMode: 'layered' }).ok, true);
  assert.equal(validateSettings({ gameMode: 'layered' }).settings.gameMode, 'layered');
  assert.equal(validateSettings({ gameMode: 'layered', difficulty: 'hard' }).settings.difficulty, 'normal');
  assert.equal(validateSettings({ gameMode: 'nope' }).error, 'INVALID_MODE');
});

test('room stores room.gameMode = layered and every client gets it (create, join, snapshot, view model)', () => {
  const { manager } = makeManager();
  const { roomId, ids, created } = room(manager, 'layered', 1);
  assert.equal(created.room.gameMode, 'layered');
  assert.equal(manager.roomOf(ids[0]).gameMode, 'layered');
  const joined = manager.joinRoom(roomId, 'sx', 'Bob');
  assert.equal(joined.ok, true);
  assert.equal(joined.room.gameMode, 'layered');            // người vào sau tự nhận đúng chế độ
  const snap = manager.getSnapshot(joined.playerId);
  assert.equal(snap.room.gameMode, 'layered');
  assert.equal(snap.settings.gameMode, 'layered');
  assert.equal(viewRoom(joined.room).gameMode, 'layered');   // nhãn gửi xuống client
});

test('layered room broadcasts gameMode in settings updates and keeps the mode locked', () => {
  const { manager, events } = makeManager();
  const { ids } = room(manager, 'layered');
  const r = manager.updateSettings(ids[0], { drawMinutes: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.room.gameMode, 'layered');
  assert.ok(events.some(e => e.event === 'settings_updated' && e.payload.room.gameMode === 'layered'));
  assert.equal(manager.updateSettings(ids[0], { gameMode: 'sequential' }).error, 'MODE_LOCKED');
});

test('layered room starts on its own LayeredGame engine; non-host still blocked', () => {
  const { manager } = makeManager();
  const { ids } = room(manager, 'layered', 4);
  assert.equal(manager.startGame(ids[1]).error, 'NOT_HOST');
  assert.equal(manager.roomOf(ids[0]).game.phase, 'LOBBY');
  const r = manager.startGame(ids[0]);
  assert.equal(r.ok, true);
  const game = manager.roomOf(ids[0]).game;
  assert.ok(game instanceof LayeredGame);
  assert.equal(game.phase, 'DRAWING');
});

test('socket layer answers the host with a friendly Vietnamese message', () => {
  const handlers = new Map();
  const socket = { id: 's', nsp: { sockets: new Map() }, on: (e, f) => handlers.set(e, f), join() {}, leave() {}, emit() {} };
  let sysEvent = null;
  socket.emit = (ev, payload) => { if (ev === 'loi_he_thong') sysEvent = payload; };
  registerSocket(socket, { playerOf: () => 'p1', roomOfPlayer: () => null, startGame: () => ({ ok: false, error: 'MODE_NOT_READY' }) });
  let ack;
  handlers.get('bat_dau_tran_dau')((r) => { ack = r; });
  assert.equal(ack.ok, false);
  assert.match(ack.thongBao, /đang được phát triển/);
  assert.ok(sysEvent);
});

test('the two existing modes are untouched: both still start and use their own engine', () => {
  const { manager } = makeManager();
  const dg = room(manager, 'draw-guess', 3);
  assert.equal(manager.startGame(dg.ids[0]).ok, true);
  assert.equal(manager.roomOf(dg.ids[0]).game.phase, 'DRAWING');
  assert.equal(manager.roomOf(dg.ids[0]).game instanceof SequentialGame, false);

  const sq = makeManager().manager;
  const seq = room(sq, 'sequential', 3);
  assert.equal(sq.startGame(seq.ids[0]).ok, true);
  assert.ok(sq.roomOf(seq.ids[0]).game instanceof SequentialGame);
  assert.equal(sq.roomOf(seq.ids[0]).game.phase, 'DRAWING');
});

// ---------------------------------------------------------------------------
// Giao diện: mọi chế độ server đăng ký đều phải có thẻ chọn và cấu hình client
// ---------------------------------------------------------------------------
test('UI: the mode-select screen offers every registered mode and client.js knows each of them', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const client = fs.readFileSync(path.join(__dirname, '../public/client.js'), 'utf8');
  const cards = [...html.matchAll(/class="mode-card"[^>]*data-mode="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual([...cards].sort(), [...GAME_MODE_VALUES].sort());
  for (const mode of GAME_MODE_VALUES) {
    assert.ok(client.includes(`'${mode}'`) || client.includes(`${mode}:`), `client.js thiếu cấu hình cho ${mode}`);
    assert.match(client, new RegExp(`(^|\\n)\\s*(${mode === 'draw-guess' ? "'draw-guess'" : mode}):\\s*\\{\\s*\\n?\\s*name:`), `MODE_INFO thiếu ${mode}`);
  }
  assert.match(html, /Vẽ chồng lớp/);
});
