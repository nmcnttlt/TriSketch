'use strict';
// Kiểm thử: độ khó (Hard Mode), snapshot, view model socket, âm thanh, đèn pin.

const test = require('node:test');
const assert = require('node:assert/strict');
const { RoomManager, validateSettings, buildTutorial } = require('../src/gartic-room');
const { Phase } = require('../src/gartic-game');
const { makeEmitter, viewRoom, registerSocket } = require('../src/socket-server');
const { createSoundFX, SOUNDS, SOUND_STORAGE_KEY } = require('../public/sound');
const { createSpotlight, DEFAULTS } = require('../public/drawing/spotlight');

function makeCtx(engineConfig = {}) {
  const events = [];
  let now = 1_000_000;
  let seed = 7;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const manager = new RoomManager({
    words: ['con mèo', 'mặt trời', 'xe đạp', 'quả táo', 'cái ghế'],
    emit: (roomId, event, payload, to) => events.push({ roomId, event, payload, to }),
    rng, clock: () => now,
    engineConfig: { drawTime: 60, finalGuessTime: 60, ...engineConfig },
  });
  return { manager, events, advance: (ms) => { now += ms; } };
}

function lobby(ctx, settings = { drawMinutes: 1, maxPlayers: 6 }, n = 3) {
  const created = ctx.manager.createRoom('s1', 'Alice', settings);
  assert.equal(created.ok, true, created.error);
  const ids = [created.playerId];
  for (let i = 2; i <= n; i += 1) ids.push(ctx.manager.joinRoom(created.room.id, `s${i}`, `P${i}`).playerId);
  return { roomId: created.room.id, ids };
}

// ---------------------------------------------------------------------------
// Server: cài đặt độ khó
// ---------------------------------------------------------------------------
test('difficulty defaults to normal and is part of room info + snapshot', () => {
  const ctx = makeCtx();
  const { ids } = lobby(ctx);
  const snap = ctx.manager.getSnapshot(ids[0]);
  assert.equal(snap.difficulty, 'normal');
  assert.equal(snap.settings.difficulty, 'normal');
  assert.equal(snap.room.difficulty, 'normal');
});

test('host can create a room in hard mode and late joiners see it', () => {
  const ctx = makeCtx();
  const { ids } = lobby(ctx, { drawMinutes: 1, maxPlayers: 6, difficulty: 'hard' });
  const late = ctx.manager.joinRoom(ctx.manager.roomOf(ids[0]).id, 'sx', 'Late');
  assert.equal(late.ok, true);
  assert.equal(late.room.difficulty, 'hard');
  assert.equal(ctx.manager.getSnapshot(late.playerId).difficulty, 'hard');
  assert.equal(ctx.manager.resumeSession('s-new', ctx.manager.tokenOf(late.playerId)).snapshot.difficulty, 'hard');
});

test('invalid difficulty is rejected', () => {
  const ctx = makeCtx();
  assert.equal(validateSettings({ difficulty: 'insane' }).error, 'INVALID_DIFFICULTY');
  assert.equal(ctx.manager.createRoom('s1', 'Alice', { drawMinutes: 1, maxPlayers: 6, difficulty: 'x' }).error, 'INVALID_DIFFICULTY');
});

test('partial updates keep other settings; only host can change difficulty in lobby', () => {
  const ctx = makeCtx();
  const { ids } = lobby(ctx, { drawMinutes: 2, maxPlayers: 5 });
  const r = ctx.manager.updateSettings(ids[0], { difficulty: 'hard' });
  assert.equal(r.ok, true);
  assert.equal(r.room.difficulty, 'hard');
  assert.equal(r.room.drawMinutes, 2);
  assert.equal(r.room.maxPlayers, 5);
  // Đổi số người không làm mất độ khó.
  assert.equal(ctx.manager.updateSettings(ids[0], { maxPlayers: 6 }).room.difficulty, 'hard');
  assert.equal(ctx.manager.updateSettings(ids[1], { difficulty: 'normal' }).error, 'NOT_HOST');
  assert.ok(ctx.events.some(e => e.event === 'settings_updated' && e.payload.room.difficulty === 'hard'));
});

test('difficulty cannot change once the game started and is announced with each turn', () => {
  const ctx = makeCtx();
  const { ids } = lobby(ctx, { drawMinutes: 1, maxPlayers: 6, difficulty: 'hard' });
  assert.equal(ctx.manager.startGame(ids[0]).ok, true);
  assert.equal(ctx.manager.updateSettings(ids[0], { difficulty: 'normal' }).error, 'ALREADY_STARTED');
  const started = ctx.events.find(e => e.event === 'drawing_started');
  assert.equal(started.payload.difficulty, 'hard');
  assert.equal(ctx.manager.roomOf(ids[0]).game.phase, Phase.DRAWING);
  assert.equal(ctx.manager.getSnapshot(ids[1]).difficulty, 'hard'); // snapshot giữa trận
});

test('hard mode does not change scoring', () => {
  const run = (difficulty) => {
    const ctx = makeCtx();
    const { ids } = lobby(ctx, { drawMinutes: 1, maxPlayers: 6, difficulty });
    ctx.manager.startGame(ids[0]);
    const game = ctx.manager.roomOf(ids[0]).game;
    const guesser = ids.find(id => id !== game.turn.drawerId);
    ctx.advance(10_000);
    return ctx.manager.submitGuess(guesser, game.turn.word).points;
  };
  assert.equal(run('hard'), run('normal'));
});

test('tutorial mentions the difficulty setting', () => {
  assert.ok(buildTutorial().some(l => l.includes('Độ khó')));
});

// ---------------------------------------------------------------------------
// Socket layer
// ---------------------------------------------------------------------------
function fakeIo() {
  const log = [];
  const target = (id) => ({
    emit: (event, payload) => log.push({ id, event, payload }),
    except: () => ({ emit: () => {} }),
  });
  return { log, to: target, in: () => ({ socketsLeave: () => {} }) };
}

test('viewRoom exposes doKho and chuyen_luot_ve carries it to every player', () => {
  assert.equal(viewRoom({ id: '1', difficulty: 'hard' }).doKho, 'hard');
  const io = fakeIo();
  const emit = makeEmitter(io);
  const players = [
    { id: 'a', name: 'A', connected: true }, { id: 'b', name: 'B', connected: true },
  ];
  emit('r1', 'drawing_started', {
    drawerId: 'a', players, hint: '_ _', turnNo: 1, deadline: Date.now() + 1000,
    drawDeadline: Date.now() + 1000, wordLength: 2, difficulty: 'hard',
  }, null);
  const turn = io.log.filter(l => l.event === 'chuyen_luot_ve');
  assert.equal(turn.length, 2);
  assert.ok(turn.every(t => t.payload.doKho === 'hard'));
  assert.equal(turn.find(t => t.id === 'a').payload.vaiTro, 'nguoi_ve');
});

test('join / leave events emit sound-cue messages', () => {
  const io = fakeIo();
  const emit = makeEmitter(io);
  emit('r1', 'player_joined', { id: 'a', name: 'A', players: [] }, null);
  emit('r1', 'player_left', { id: 'a', name: 'A', players: [] }, null);
  assert.ok(io.log.some(l => l.event === 'nguoi_choi_vao' && l.payload.id === 'a'));
  assert.ok(io.log.some(l => l.event === 'nguoi_choi_roi' && l.payload.id === 'a'));
});

test('cap_nhat_cai_dat forwards only the keys the client sent', () => {
  const handlers = new Map();
  const socket = { id: 's', nsp: { sockets: new Map() }, on: (e, f) => handlers.set(e, f), join() {}, leave() {}, emit() {} };
  let received;
  const manager = {
    playerOf: () => 'p1', roomOfPlayer: () => null,
    updateSettings: (pid, input) => { received = input; return { ok: true, room: { id: '1', difficulty: 'hard' } }; },
  };
  registerSocket(socket, manager);
  let ack;
  handlers.get('cap_nhat_cai_dat')({ doKho: 'hard' }, (r) => { ack = r; });
  assert.deepEqual(received, { difficulty: 'hard' });
  assert.equal(ack.phong.doKho, 'hard');
  handlers.get('cap_nhat_cai_dat')({ thoiGianPhut: 2, soNguoiToiDa: 5 }, () => {});
  assert.deepEqual(received, { drawMinutes: 2, maxPlayers: 5 });
});

// ---------------------------------------------------------------------------
// Âm thanh
// ---------------------------------------------------------------------------
function fakeAudio({ state = 'running' } = {}) {
  const made = { osc: 0, gains: 0 };
  class Param { setValueAtTime() {} exponentialRampToValueAtTime() {} setTargetAtTime(v) { this.target = v; } }
  class FakeAudioContext {
    constructor() { this.state = state; this.currentTime = 0; this.destination = {}; this.resumed = 0; }
    createGain() { made.gains += 1; return { gain: Object.assign(new Param(), { value: 1 }), connect() {}, disconnect() {} }; }
    createOscillator() {
      made.osc += 1;
      return { type: '', frequency: new Param(), connect() {}, disconnect() {}, start() {}, stop() {} };
    }
    createBiquadFilter() { return { type: '', frequency: new Param(), connect() {} }; }
    resume() { this.resumed += 1; this.state = 'running'; return Promise.resolve(); }
  }
  return { FakeAudioContext, made };
}
const memoryStorage = (init = {}) => {
  const data = { ...init };
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, data };
};

test('sound: every required event has a tone and playing creates oscillators', () => {
  for (const name of ['click', 'turnStart', 'correct', 'hint', 'finalGuess', 'turnEnd', 'join', 'leave', 'hardMode']) {
    assert.ok(SOUNDS[name], `missing sound ${name}`);
  }
  const { FakeAudioContext, made } = fakeAudio();
  let t = 0;
  const fx = createSoundFX({ AudioContextClass: FakeAudioContext, storage: memoryStorage(), now: () => (t += 1000) });
  assert.equal(fx.play('correct'), true);
  assert.equal(made.osc, SOUNDS.correct.notes.length);
  assert.equal(fx.play('does-not-exist'), false);
});

test('sound: mute persists in storage, silences playback and notifies listeners', () => {
  const { FakeAudioContext, made } = fakeAudio();
  const storage = memoryStorage();
  let t = 0;
  const fx = createSoundFX({ AudioContextClass: FakeAudioContext, storage, now: () => (t += 1000) });
  const seen = [];
  fx.onChange((m) => seen.push(m));
  assert.equal(fx.isMuted(), false);
  fx.setMuted(true);
  assert.equal(storage.data[SOUND_STORAGE_KEY], '1');
  assert.equal(fx.play('click'), false);
  assert.equal(made.osc, 0);
  assert.deepEqual(seen, [true]);
  // Phiên sau đọc lại đúng trạng thái đã lưu.
  const again = createSoundFX({ AudioContextClass: FakeAudioContext, storage });
  assert.equal(again.isMuted(), true);
  assert.equal(again.toggleMute(), false);
  assert.equal(storage.data[SOUND_STORAGE_KEY], '0');
});

test('sound: throttles rapid repeats, never throws, respects autoplay lock', () => {
  const { FakeAudioContext } = fakeAudio();
  let t = 0;
  const fx = createSoundFX({ AudioContextClass: FakeAudioContext, storage: memoryStorage(), now: () => t });
  assert.equal(fx.play('hint'), true);
  assert.equal(fx.play('hint'), false); // cùng mốc thời gian → bị chặn dội
  t += 500;
  assert.equal(fx.play('hint'), true);

  // Không hỗ trợ Web Audio → im lặng, không lỗi.
  assert.equal(createSoundFX({ AudioContextClass: null, storage: null }).play('click'), false);
  // Context còn bị khoá: bỏ qua âm và thử mở khoá, không phát trễ.
  const locked = fakeAudio({ state: 'suspended' });
  const fx2 = createSoundFX({ AudioContextClass: locked.FakeAudioContext, storage: null, now: () => (t += 1000) });
  assert.equal(fx2.play('click'), false);
  assert.equal(fx2.play('click'), true); // lần sau context đã chạy
  assert.ok(fx.getVolume() > 0 && fx.getVolume() <= 0.6, 'âm lượng mặc định vừa phải');
});

// ---------------------------------------------------------------------------
// Đèn pin
// ---------------------------------------------------------------------------
function fakeCanvas() {
  const calls = [];
  const ctx = {
    calls,
    setTransform() {}, clearRect() { calls.push(['clear']); },
    fillRect(...a) { calls.push(['fillRect', ctx.globalCompositeOperation, ctx.fillStyle, a]); },
    createRadialGradient(...a) { const g = { a, stops: [], addColorStop(o, c) { g.stops.push([o, c]); } }; calls.push(['gradient', g]); return g; },
    globalCompositeOperation: 'source-over', fillStyle: '',
  };
  return { canvas: { style: { display: 'none' }, getContext: () => ctx }, ctx, calls };
}
function harness() {
  const fc = fakeCanvas();
  const queue = [];
  let ts = 0;
  const sp = createSpotlight({
    canvas: fc.canvas,
    getMetrics: () => ({ width: 800, height: 600, ratio: 1 }),
    requestFrame: (cb) => { queue.push(cb); return queue.length; },
    cancelFrame: () => { queue.length = 0; },
  });
  const step = (n = 1) => { for (let i = 0; i < n && queue.length; i += 1) { ts += 16; queue.shift()(ts); } };
  const settle = () => { let guard = 0; while (queue.length && guard++ < 400) step(); return guard; };
  return { sp, fc, queue, step, settle };
}

test('spotlight: enabling blacks out the canvas immediately with no hole until a pointer shows', () => {
  const h = harness();
  h.sp.setEnabled(true);
  assert.equal(h.fc.canvas.style.display, 'block');
  const fill = h.fc.calls.find(c => c[0] === 'fillRect');
  assert.ok(fill, 'đã tô lớp tối');
  assert.match(fill[2], /1\.0000/, 'ngoài vùng sáng đen kín 100%');
  assert.equal(h.fc.calls.some(c => c[0] === 'gradient'), false);
});

test('spotlight: pointer position cuts a soft radial hole within 90-120px', () => {
  assert.ok(DEFAULTS.radius >= 90 && DEFAULTS.radius <= 120);
  assert.ok(DEFAULTS.touchRadius >= 90 && DEFAULTS.touchRadius <= 120);
  const h = harness();
  h.sp.setEnabled(true);
  h.sp.setPosition(300, 200);
  h.settle();
  const grad = h.fc.calls.filter(c => c[0] === 'gradient').pop()[1];
  assert.equal(grad.a[0], 300);
  assert.equal(grad.a[1], 200);
  assert.ok(grad.a[5] >= 90 && grad.a[5] <= 120);
  assert.ok(grad.stops.length >= 3, 'gradient mềm nhiều điểm dừng');
  const hole = h.fc.calls.filter(c => c[0] === 'fillRect' && c[1] === 'destination-out');
  assert.ok(hole.length > 0, 'đục lỗ bằng destination-out');
});

test('spotlight: follows smoothly and the loop stops when settled', () => {
  const h = harness();
  h.sp.setEnabled(true);
  h.sp.setPosition(100, 100);
  h.settle();
  h.sp.setPosition(500, 400);
  h.step(1);
  const mid = h.sp.getState();
  assert.ok(mid.x > 100 && mid.x < 500, 'đang trượt dần, không nhảy tức thời');
  h.settle();
  assert.equal(h.sp.getState().x, 500);
  assert.equal(h.sp.getState().animating, false, 'hết hoạt hoạ thì không còn rAF');
});

test('spotlight: pointer leaving darkens the whole canvas', () => {
  const h = harness();
  h.sp.setEnabled(true);
  h.sp.setPosition(300, 200);
  h.settle();
  assert.ok(h.sp.getState().light > 0.9);
  h.sp.hide();
  h.settle();
  assert.equal(h.sp.getState().light, 0);
  h.fc.calls.length = 0;
  h.sp.renderNow();
  assert.equal(h.fc.calls.some(c => c[0] === 'gradient'), false, 'không còn vùng sáng');
  assert.equal(h.sp.getState().cover, 1);
});

test('spotlight: disabling reveals the full canvas (fade or immediate)', () => {
  const h = harness();
  h.sp.setEnabled(true);
  h.sp.setPosition(10, 10);
  h.settle();
  h.sp.setEnabled(false); // mờ dần (TURN_END)
  assert.equal(h.sp.getState().enabled, false);
  h.step(2);
  assert.ok(h.sp.getState().cover < 1, 'đang mờ dần');
  h.settle();
  assert.equal(h.sp.getState().cover, 0);
  assert.equal(h.fc.canvas.style.display, 'none');

  const h2 = harness();
  h2.sp.setEnabled(true);
  h2.sp.setEnabled(false, { immediate: true }); // người vẽ / phòng chờ
  assert.equal(h2.fc.canvas.style.display, 'none');
  assert.equal(h2.sp.getState().cover, 0);
});

test('spotlight: ignores positions while disabled (drawer never gets a spotlight)', () => {
  const h = harness();
  h.sp.setPosition(100, 100);
  h.sp.hide();
  assert.equal(h.queue.length, 0);
  assert.equal(h.fc.canvas.style.display, 'none');
  assert.equal(h.fc.calls.some(c => c[0] === 'fillRect'), false);
});

// ---------------------------------------------------------------------------
// Đèn pin đi theo con trỏ NGƯỜI VẼ (server relay)
// ---------------------------------------------------------------------------
function startedGame(difficulty = 'hard') {
  const ctx = makeCtx();
  const { ids } = lobby(ctx, { drawMinutes: 1, maxPlayers: 6, difficulty });
  ctx.manager.startGame(ids[0]);
  const game = ctx.manager.roomOf(ids[0]).game;
  const drawer = game.turn.drawerId;
  const guesser = ids.find(id => id !== drawer);
  return { ctx, game, drawer, guesser };
}

test('cursor: only the drawer can move the spotlight, and it is relayed to others', () => {
  const { ctx, drawer, guesser } = startedGame();
  assert.equal(ctx.manager.setCursor(guesser, 0.5, 0.5), false, 'người đoán không được điều khiển');
  ctx.events.length = 0;
  assert.equal(ctx.manager.setCursor(drawer, 0.25, 0.75), true);
  const ev = ctx.events.find(e => e.event === 'draw:cursor');
  assert.deepEqual({ x: ev.payload.x, y: ev.payload.y, from: ev.payload.from }, { x: 0.25, y: 0.75, from: drawer });
});

test('cursor: validates range, allows null (left canvas), throttles spam', () => {
  const { ctx, drawer } = startedGame();
  assert.equal(ctx.manager.setCursor(drawer, 1.5, 0.5), false);
  assert.equal(ctx.manager.setCursor(drawer, NaN, 0.5), false);
  assert.equal(ctx.manager.setCursor(drawer, 0.2, 0.2), true);
  assert.equal(ctx.manager.setCursor(drawer, 0.3, 0.3), false, 'cùng thời điểm → bị giới hạn tần suất');
  ctx.advance(40);
  assert.equal(ctx.manager.setCursor(drawer, 0.3, 0.3), true);
  assert.equal(ctx.manager.setCursor(drawer, null, null), true, 'null luôn được chấp nhận');
  assert.equal(ctx.manager.roomOf(drawer).game.turn.cursor, null);
});

test('cursor: works in FINAL_GUESS, rejected after the turn ends; snapshot carries it', () => {
  const { ctx, game, drawer, guesser } = startedGame();
  ctx.advance(40);
  ctx.manager.setCursor(drawer, 0.6, 0.4);
  assert.deepEqual(ctx.manager.getSnapshot(guesser).cursor, { x: 0.6, y: 0.4 });
  ctx.advance(60_001); ctx.manager.tick();
  assert.equal(game.phase, Phase.FINAL_GUESS);
  ctx.advance(40);
  assert.equal(ctx.manager.setCursor(drawer, 0.1, 0.9), true);
  ctx.advance(60_001); ctx.manager.tick();
  assert.equal(game.phase, Phase.TURN_END);
  assert.equal(ctx.manager.setCursor(drawer, 0.2, 0.2), false);
});

test('cursor: socket handler forwards draw:cursor and emitter excludes the drawer', () => {
  const handlers = new Map();
  const socket = { id: 's', nsp: { sockets: new Map() }, on: (e, f) => handlers.set(e, f), join() {}, leave() {}, emit() {} };
  const calls = [];
  registerSocket(socket, { playerOf: () => 'p1', roomOfPlayer: () => null, setCursor: (...a) => calls.push(a) });
  handlers.get('draw:cursor')({ x: 0.5, y: 0.25 });
  handlers.get('draw:cursor')({ x: null, y: null });
  handlers.get('draw:cursor')({ x: 'abc', y: 1 });
  assert.deepEqual(calls[0], ['p1', 0.5, 0.25]);
  assert.deepEqual(calls[1], ['p1', null, null]);
  assert.ok(Number.isNaN(calls[2][1]), 'giá trị rác thành NaN để engine từ chối');

  const sent = [];
  const io = { to: () => ({ except: (who) => ({ emit: (ev, pl) => sent.push({ who, ev, pl }) }), emit() {} }) };
  makeEmitter(io)('r1', 'draw:cursor', { x: 0.4, y: 0.6, from: 'drawer1' }, null);
  assert.deepEqual(sent, [{ who: 'drawer1', ev: 'draw:cursor', pl: { x: 0.4, y: 0.6 } }]);
});
