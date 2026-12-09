'use strict';
// Kiểm thử từ vựng vẽ (chủ đề của ván) cho hai chế độ Vẽ nối tiếp và Vẽ chồng lớp.

const test = require('node:test');
const assert = require('node:assert/strict');
const { TOPICS_BY_MODE, SEQUENTIAL_VOCAB, LAYERED_VOCAB, pickTopic } = require('../src/drawing-vocab');
const { SequentialGame } = require('../src/sequential-game');
const { LayeredGame } = require('../src/layered-game');
const { RoomManager } = require('../src/gartic-room');
const { makeEmitter, viewSnapshot, viewTopic } = require('../src/socket-server');

// ---------------------------------------------------------------------------
// Kho từ vựng
// ---------------------------------------------------------------------------
test('vocab: both modes have a decent pool, every topic has a category and 3+ hint words', () => {
  for (const mode of ['sequential', 'layered']) {
    const pool = TOPICS_BY_MODE[mode];
    assert.ok(pool.length >= 20, `${mode}: ít nhất 20 chủ đề`);
    for (const t of pool) {
      assert.ok(t.word && t.word === t.word.normalize('NFC'), `${t.word}: NFC`);
      assert.ok(t.category, `${t.word}: có nhóm`);
      assert.ok(t.hints.length >= 3, `${t.word}: ít nhất 3 từ gợi ý`);
      assert.equal(new Set(t.hints).size, t.hints.length, `${t.word}: gợi ý không trùng`);
    }
  }
});

test('vocab: topic words are unique within a mode (no accidental duplicates)', () => {
  for (const mode of ['sequential', 'layered']) {
    const words = TOPICS_BY_MODE[mode].map(t => t.word);
    assert.equal(new Set(words).size, words.length, mode);
  }
  assert.ok(SEQUENTIAL_VOCAB.length >= 2 && LAYERED_VOCAB.length >= 2, 'nhiều nhóm chủ đề');
});

test('pickTopic: deterministic with rng, returns a copy, handles unknown mode and rng() === 1', () => {
  const a = pickTopic('sequential', () => 0);
  assert.equal(a.word, TOPICS_BY_MODE.sequential[0].word);
  a.hints.push('x');
  a.word = 'đã sửa';
  assert.notEqual(TOPICS_BY_MODE.sequential[0].word, 'đã sửa');
  assert.equal(TOPICS_BY_MODE.sequential[0].hints.includes('x'), false, 'sửa bản sao không làm bẩn kho');

  const last = TOPICS_BY_MODE.layered[TOPICS_BY_MODE.layered.length - 1];
  assert.equal(pickTopic('layered', () => 1).word, last.word, 'rng() = 1 không ra ngoài mảng');
  assert.equal(pickTopic('draw-guess', () => 0), null, 'chế độ không có kho → null');
});

test('pickTopic: never repeats the excluded word while another choice exists', () => {
  const pool = [{ word: 'a', category: 'g', hints: ['1'] }, { word: 'b', category: 'g', hints: ['2'] }];
  for (const r of [0, 0.3, 0.6, 0.99]) assert.equal(pickTopic('x', () => r, 'a', pool).word, 'b');
  const single = [{ word: 'a', category: 'g', hints: ['1'] }];
  assert.equal(pickTopic('x', () => 0, 'a', single).word, 'a', 'chỉ còn 1 chủ đề thì vẫn dùng được');
});

// ---------------------------------------------------------------------------
// Engine: chọn chủ đề, gửi cho cả phòng, giữ trong snapshot / kết quả
// ---------------------------------------------------------------------------
function makeEngine(Engine, extra = {}) {
  const events = [];
  let now = 1_000_000;
  const game = new Engine({
    emit: (event, payload, to) => events.push({ event, payload, to }),
    clock: () => now, rng: () => 0.37, getHostId: () => 'a',
    config: { drawTime: 60, handoffTime: 1, replayTime: 1, replayGraceTime: 1 },
    ...extra,
  });
  for (const id of ['a', 'b', 'c']) game.addPlayer(id, id.toUpperCase());
  return { game, events, advance: (ms) => { now += ms; game.tick(); } };
}

for (const [label, Engine, mode, startEvent] of [
  ['sequential', SequentialGame, 'sequential', 'seq_turn_started'],
  ['layered', LayeredGame, 'layered', 'layered_turn_started'],
]) {
  test(`${label}: start() picks a topic only the first drawer receives while playing`, () => {
    const { game, events, advance } = makeEngine(Engine);
    assert.equal(game.start(), true);
    assert.ok(TOPICS_BY_MODE[mode].some(t => t.word === game.topic.word), 'chủ đề thuộc kho của chế độ');
    const firstId = (game.sections || game.order)[0].playerId;
    assert.equal(game.topicViewerId, firstId, 'người vẽ đầu tiên là người giữ chủ đề');
    const started = events.find(e => e.event === 'game_started');
    assert.equal(started.payload.topic.word, game.topic.word);

    const turns = () => events.filter(e => e.event === startEvent);
    assert.equal(turns()[0].payload.topic.word, game.topic.word);
    assert.equal(turns()[0].payload.topicViewerId, firstId);
    assert.equal('announceTopic' in turns()[0].payload, false, 'không còn báo chủ đề vào chat chung');
    // Hết lượt đầu → lượt kế: payload vẫn mang chủ đề để emitter lọc, nhưng người xem không đổi.
    game.finishTurn(firstId);
    advance(1500);
    const second = turns()[1];
    assert.ok(second, 'có lượt thứ hai');
    assert.equal(second.payload.topic.word, game.topic.word);
    assert.equal(second.payload.topicViewerId, firstId);
  });

  test(`${label}: only the first drawer sees the topic in snapshots; everyone sees it at the result`, () => {
    const { game } = makeEngine(Engine);
    assert.equal(game.snapshotFor('a').topic, null, 'phòng chờ chưa có chủ đề');
    game.start();
    const firstId = game.topicViewerId;
    assert.equal(game.snapshotFor(firstId).topic.word, game.topic.word, 'người vẽ đầu tiên thấy chủ đề');
    for (const id of ['a', 'b', 'c'].filter(id => id !== firstId)) {
      assert.equal(game.snapshotFor(id).topic, null, `${id} không thấy chủ đề khi chơi`);
    }
    game.endGame('not_enough_players');
    assert.equal(game.lastResult.topic.word, game.topic.word, 'kết quả mang chủ đề');
    for (const id of ['a', 'b', 'c']) {
      assert.equal(game.snapshotFor(id).topic.word, game.topic.word, `${id} thấy chủ đề ở màn kết quả`);
    }
    game.returnToLobby();
    assert.equal(game.topic, null);
    assert.equal(game.topicViewerId, null);
    assert.equal(game.snapshotFor('a').topic, null);
  });

  test(`${label}: the next game never repeats the previous topic`, () => {
    // rng cố định luôn rơi vào phần tử đầu → nếu không loại trừ thì hai ván trùng nhau.
    const { game } = makeEngine(Engine, { rng: () => 0 });
    game.start();
    const first = game.topic.word;
    game.endGame('not_enough_players');
    game.start();
    assert.notEqual(game.topic.word, first);
  });

  test(`${label}: a custom topic pool is honoured`, () => {
    const pool = [{ word: 'chủ đề thử', category: 'Thử', hints: ['một', 'hai', 'ba'] }];
    const { game } = makeEngine(Engine, { topics: pool });
    game.start();
    assert.equal(game.topic.word, 'chủ đề thử');
  });

  test(`${label}: picking a topic does not change the drawing order`, () => {
    const order = (g) => (g.sections || g.order).map(s => s.playerId);
    const a = makeEngine(Engine, { rng: () => 0.37 });
    a.game.start();
    const b = makeEngine(Engine, { rng: () => 0.37, topics: [{ word: 'x', category: 'y', hints: ['1'] }] });
    b.game.start();
    assert.deepEqual(order(a.game), order(b.game));
  });
}

test('RoomManager: topic appears for a sequential room and the draw-guess mode is untouched', () => {
  const events = [];
  let seed = 7;
  const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const manager = new RoomManager({
    words: ['con mèo', 'mặt trời', 'xe đạp'],
    emit: (roomId, event, payload, to) => events.push({ event, payload, to }),
    rng, clock: () => 1_000_000, engineConfig: {},
  });
  const c = manager.createRoom('s1', 'A', { drawMinutes: 5, maxPlayers: 6, gameMode: 'sequential' });
  const ids = [c.playerId, manager.joinRoom(c.room.id, 's2', 'B').playerId, manager.joinRoom(c.room.id, 's3', 'C').playerId];
  assert.equal(manager.startGame(ids[0]).ok, true);
  const game = manager.rooms.get(c.room.id).game;
  const firstId = game.topicViewerId;
  assert.ok(firstId, 'có người vẽ đầu tiên');
  assert.ok(manager.getSnapshot(firstId).topic && manager.getSnapshot(firstId).topic.word, 'người vẽ đầu tiên thấy chủ đề');
  const otherId = ids.find(id => id !== firstId);
  assert.equal(manager.getSnapshot(otherId).topic, null, 'người khác không thấy chủ đề khi đang chơi');

  const d = manager.createRoom('d1', 'D', { drawMinutes: 3, maxPlayers: 6 });
  manager.joinRoom(d.room.id, 'd2', 'E'); manager.joinRoom(d.room.id, 'd3', 'F');
  assert.equal(manager.startGame(d.playerId).ok, true);
  assert.equal(manager.getSnapshot(d.playerId).topic, undefined, 'Vẽ & Đoán không có chủ đề công khai (từ khoá vẫn bí mật)');
});

// ---------------------------------------------------------------------------
// Socket: định dạng gửi cho client
// ---------------------------------------------------------------------------
test('socket: turn events hide the topic from everyone except the first drawer; result reveals it', () => {
  const log = [];
  const io = { to: (id) => ({ emit: (ev, pl) => log.push({ id, ev, pl }), except: () => ({ emit() {} }) }) };
  const emit = makeEmitter(io);
  const players = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase(), connected: true }));
  const topic = { word: 'con rồng', category: 'Sinh vật & nhân vật', hints: ['sừng', 'cổ', 'thân'] };
  const expectedTopic = { tu: 'con rồng', nhom: 'Sinh vật & nhân vật', goiY: ['sừng', 'cổ', 'thân'] };

  emit('r', 'seq_turn_started', {
    index: 0, total: 3, drawerId: 'a', drawerName: 'A', order: [], stripRatio: 0.18, strip: null,
    deadline: Date.now() + 5000, totalMs: 5000, audience: ['a'], players, topic, topicViewerId: 'a',
  }, null);
  const turns = log.filter(l => l.ev === 'seq:turn_started');
  assert.equal(turns.length, 3);
  for (const t of turns) {
    if (t.id === 'a') assert.deepEqual(t.pl.chuDe, expectedTopic, 'người vẽ đầu tiên thấy chủ đề');
    else assert.equal(t.pl.chuDe, null, `${t.id} không được thấy chủ đề`);
  }
  const chat = log.filter(l => l.ev === 'tin_nhan_tu_server' && /Chủ đề/.test(l.pl.noiDungChat));
  assert.equal(chat.length, 0, 'không báo chủ đề vào chat chung');

  log.length = 0;
  emit('r', 'seq_turn_started', {
    index: 1, total: 3, drawerId: 'b', drawerName: 'B', order: [], stripRatio: 0.18, strip: null,
    deadline: Date.now() + 5000, totalMs: 5000, audience: ['a', 'b'], players, topic, topicViewerId: 'a',
  }, null);
  for (const t of log.filter(l => l.ev === 'seq:turn_started')) {
    if (t.id === 'a') assert.deepEqual(t.pl.chuDe, expectedTopic);
    else assert.equal(t.pl.chuDe, null, 'người vẽ lượt sau cũng không thấy chủ đề');
  }

  log.length = 0;
  emit('r', 'seq_game_ended', { reason: 'completed', topic, artwork: { sections: [] }, contributors: [], players }, null);
  assert.equal(log.find(l => l.ev === 'seq:game_ended').pl.chuDe.tu, 'con rồng', 'màn kết quả công bố chủ đề');

  log.length = 0;
  emit('r', 'layered_turn_started', {
    index: 0, total: 3, drawerId: 'a', drawerName: 'A', order: [], layers: [], deadline: Date.now() + 5000, totalMs: 5000,
    players, topic, topicViewerId: 'a',
  }, null);
  for (const t of log.filter(l => l.ev === 'layered:turn_started')) {
    if (t.id === 'a') assert.deepEqual(t.pl.chuDe, expectedTopic);
    else assert.equal(t.pl.chuDe, null);
  }
  log.length = 0;
  emit('r', 'layered_replay_started', { layers: [], order: [], deadline: Date.now() + 5000, totalMs: 5000, players, topic }, null);
  assert.equal(log.find(l => l.ev === 'layered:replay_started').pl.chuDe, null, 'pha xem lại chưa lộ chủ đề');
  log.length = 0;
  emit('r', 'layered_game_ended', { reason: 'completed', topic, layers: [], contributors: [], order: [], players }, null);
  assert.equal(log.find(l => l.ev === 'layered:game_ended').pl.chuDe.tu, 'con rồng');
});

test('socket: events without a topic (draw-guess, old payloads) send chuDe = null and never crash', () => {
  const log = [];
  const io = { to: (id) => ({ emit: (ev, pl) => log.push({ id, ev, pl }), except: () => ({ emit() {} }) }) };
  const emit = makeEmitter(io);
  const players = [{ id: 'a', name: 'A', connected: true }];
  emit('r', 'layered_turn_started', { index: 0, total: 1, drawerId: 'a', drawerName: 'A', order: [], layers: [], deadline: Date.now(), totalMs: 1, players }, null);
  assert.equal(log.find(l => l.ev === 'layered:turn_started').pl.chuDe, null);
  assert.equal(viewTopic(null), null);
  assert.equal(viewTopic(undefined), null);
});

test('socket: viewSnapshot maps topic (and lastResult.topic) to the client label', () => {
  const topic = { word: 'khu chợ quê', category: 'Đời sống & lễ hội', hints: ['mái che'] };
  const out = viewSnapshot({ phase: 'RESULT', players: [], topic, lastResult: { reason: 'completed', topic } });
  assert.deepEqual(out.chuDe, { tu: 'khu chợ quê', nhom: 'Đời sống & lễ hội', goiY: ['mái che'] });
  assert.equal(out.lastResult.chuDe.tu, 'khu chợ quê');
  const plain = viewSnapshot({ phase: 'DRAWING', players: [] });
  assert.equal('chuDe' in plain, false, 'snapshot của Vẽ & Đoán không có thêm trường');
});
