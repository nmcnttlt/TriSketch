'use strict';
// Kiểm thử phần xếp chồng lớp phía client (public/layered.js) bằng canvas giả.

const test = require('node:test');
const assert = require('node:assert/strict');
const { artworkSize, renderArtwork, paintLayer, createPointBatcher, releaseCanvas } = require('../public/layered');

/** Canvas giả: ghi lại mọi lệnh gọi và mọi phép gán thuộc tính lên context. */
function fakeCanvas(name = 'canvas') {
  const log = [];
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (...args) => { log.push([prop, ...args]); };
    },
    set(target, prop, value) { target[prop] = value; log.push(['set', prop, value]); return true; },
  });
  return { name, width: 0, height: 0, log, getContext: () => ctx };
}

const stroke = (id, tool = 'brush', color = '#ff0000') => ({
  id, tool, color: tool === 'eraser' ? '#ffffff' : color, size: 0.01,
  points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }],
});
const layer = (i, strokes) => ({ playerId: `p${i}`, playerName: `P${i}`, strokes });

test('artwork size: 4:3 and within the safe pixel budget', () => {
  assert.deepEqual(artworkSize(1200), { W: 1200, H: 900 });
  const huge = artworkSize(20000);
  assert.ok(huge.W * huge.H <= 16_000_000);
  assert.ok(Math.abs(huge.W / huge.H - 4 / 3) < 0.01);
});

test('stacking: white background, then each non-empty layer painted on ONE reused bitmap and composited in order', () => {
  const main = fakeCanvas('main');
  const bitmaps = [];
  const make = (W, H) => { const b = fakeCanvas(`layer${bitmaps.length}`); b.width = W; b.height = H; bitmaps.push(b); return b; };
  const out = renderArtwork(main, [
    layer(0, [stroke('a')]),
    layer(1, []),                       // lớp rỗng: bị bỏ qua
    layer(2, [stroke('b'), stroke('c')]),
  ], 1200, make);

  assert.equal(main.width, 1200);
  assert.equal(main.height, 900);
  assert.equal(out.layers, 3);
  assert.equal(bitmaps.length, 1, 'one scratch bitmap is reused (no per-layer allocation)');
  const bm = bitmaps[0];
  assert.equal(bm.log.filter(e => e[0] === 'clearRect').length, 1, 'cleared once between the two painted layers');
  assert.equal(bm.width, 0, 'scratch bitmap memory released afterwards');
  assert.equal(bm.height, 0);

  const fillIdx = main.log.findIndex(e => e[0] === 'fillRect');
  assert.deepEqual(main.log[fillIdx], ['fillRect', 0, 0, 1200, 900]);
  const drawn = main.log.filter(e => e[0] === 'drawImage');
  assert.equal(drawn.length, 2);                                   // hai lớp có nét → hai lần ghép, đúng thứ tự dưới → trên
  assert.ok(main.log.findIndex(e => e[0] === 'drawImage') > fillIdx); // nền trắng vẽ trước các lớp
  // Nét không được vẽ trực tiếp lên canvas chính — chỉ lên bitmap của từng lớp.
  assert.equal(main.log.filter(e => e[0] === 'stroke' || e[0] === 'moveTo').length, 0);
});

test('stacking: an eraser only cuts its own layer (destination-out on that layer\'s bitmap, never on the main canvas)', () => {
  const main = fakeCanvas('main');
  const bitmaps = [];
  const make = () => { const b = fakeCanvas(`layer${bitmaps.length}`); bitmaps.push(b); return b; };
  renderArtwork(main, [
    layer(0, [stroke('a')]),
    layer(1, [stroke('b'), stroke('e', 'eraser'), stroke('c')]),
  ], 1200, make);

  const ops = (log) => log.filter(e => e[0] === 'set' && e[1] === 'globalCompositeOperation').map(e => e[2]);
  assert.equal(bitmaps.length, 1);
  const log = bitmaps[0].log;
  const firstErase = log.findIndex(e => e[0] === 'set' && e[1] === 'globalCompositeOperation' && e[2] === 'destination-out');
  const clearIdx = log.findIndex(e => e[0] === 'clearRect');
  // Bitmap dùng lại được XOÁ SẠCH trước khi vẽ lớp 1 → tẩy của lớp 1 không thể chạm vào điểm ảnh của lớp 0.
  assert.ok(clearIdx >= 0 && firstErase > clearIdx, 'eraser only runs after the bitmap was cleared');
  assert.ok(ops(log).includes('destination-out'));
  assert.equal(ops(log).at(-1), 'source-over');                                          // luôn trả về source-over
  assert.equal(ops(main.log).length, 0);                                                // canvas chính không bị đổi chế độ ghép
});

test('paintLayer: eraser strokes use destination-out, brush strokes use source-over, state is restored', () => {
  const c = fakeCanvas();
  const ctx = c.getContext();
  paintLayer(ctx, [stroke('a'), stroke('e', 'eraser'), stroke('b')], 1000, 750);
  const ops = c.log.filter(e => e[0] === 'set' && e[1] === 'globalCompositeOperation').map(e => e[2]);
  assert.deepEqual(ops, ['source-over', 'destination-out', 'source-over', 'source-over']);
});

test('stacking: no layers → plain white canvas, no throw; malformed layers / strokes are tolerated', () => {
  const main = fakeCanvas('main');
  const out = renderArtwork(main, [], 1200, () => fakeCanvas());
  assert.equal(out.layers, 0);
  assert.equal(main.log.filter(e => e[0] === 'drawImage').length, 0);

  const main2 = fakeCanvas('main2');
  assert.doesNotThrow(() => renderArtwork(main2, [null, { strokes: null }, layer(1, [null, { points: [] }])], 1200, () => fakeCanvas()));
});

// ---------------------------------------------------------------------------
// Phát lại time-lapse: mô hình thời gian + bộ phát
// ---------------------------------------------------------------------------
const {
  buildReplayTimeline, partialStroke, createReplayPlayer, REPLAY_TIMING: RP,
} = require('../public/layered');

const longStroke = (id, n = 40, tool = 'brush') => ({
  id, tool, color: '#336699', size: 0.01,
  points: Array.from({ length: n }, (_, i) => ({ x: i / n, y: 0.5 })),
});

test('timeline: layers are sequential and CONTINUOUS (no name card, no pause), strokes are ordered inside their layer', () => {
  const tl = buildReplayTimeline([
    layer(0, [stroke('a'), stroke('b')]),
    layer(1, []),
    layer(2, [longStroke('c')]),
  ]);
  assert.equal(tl.segments.length, 3);
  assert.equal(tl.segments[0].start, 0);
  for (let i = 1; i < 3; i += 1) assert.equal(tl.segments[i].start, tl.segments[i - 1].end);
  for (const seg of tl.segments) {
    let prev = seg.start;                       // nét đầu tiên bắt đầu ngay khi lớp bắt đầu — không thẻ tên
    for (const it of seg.strokes) { assert.ok(it.start >= prev - 1e-9 && it.end > it.start); prev = it.end; }
    assert.ok(seg.end >= prev);
  }
  assert.equal(tl.total, tl.segments[2].end + RP.END_HOLD);
  assert.equal(tl.hasStrokes, true);
});

test('timeline: a huge layer is compressed to LAYER_MAX, a tiny one stretched to LAYER_MIN (replay stays fast but readable)', () => {
  const many = Array.from({ length: 800 }, (_, i) => longStroke(`m${i}`, 200));
  const [big] = buildReplayTimeline([layer(0, many)]).segments;
  assert.ok(Math.abs((big.strokes.at(-1).end - big.start) - RP.LAYER_MAX) < 1);
  const [small] = buildReplayTimeline([layer(0, [stroke('x')])]).segments;
  assert.ok(Math.abs((small.strokes.at(-1).end - small.start) - RP.LAYER_MIN) < 1);
});

test('timeline: the footage never pauses — the next layer starts drawing the instant the previous one stops', () => {
  assert.equal(RP.INTRO, undefined, 'không còn thời gian dành cho thẻ tên');
  assert.equal(RP.LAYER_HOLD, undefined, 'không còn khoảng nghỉ giữa các lớp');
  const tl = buildReplayTimeline([layer(0, [stroke('a'), stroke('b')]), layer(1, [longStroke('c')]), layer(2, [stroke('d')])]);
  const [s0, s1, s2] = tl.segments;
  assert.equal(s0.start, 0);
  assert.equal(s0.strokes[0].start, 0, 'lớp đầu vẽ ngay từ giây 0');
  assert.equal(s0.end, s0.strokes.at(-1).end, 'lớp kết thúc đúng lúc nét cuối xong');
  assert.equal(s1.start, s0.strokes.at(-1).end);
  assert.equal(s1.strokes[0].start, s1.start, 'lớp 2 vẽ nét đầu ngay khi lớp 1 xong');
  assert.equal(s2.strokes[0].start, s1.strokes.at(-1).end, 'lớp 3 nối liền lớp 2');
  assert.equal(tl.total, s2.end + RP.END_HOLD, 'chỉ còn khung hình cuối giữ lại một lúc');
});

test('timeline: a layer with no strokes takes zero time, and the player glides straight through it without stalling', () => {
  const layers = [layer(0, [stroke('a')]), layer(1, []), layer(2, [stroke('c')])];
  const tl = buildReplayTimeline(layers);
  assert.equal(tl.segments[1].end - tl.segments[1].start, 0);
  assert.equal(tl.segments[2].strokes[0].start, tl.segments[0].end, 'lớp rỗng không chèn thời gian nào');
  const seen = [];
  let ended = 0;
  const { player } = makePlayer(layers, { onLayer: (seg, i) => seen.push(i), onEnd: () => { ended += 1; } });
  let guard = 0;
  while (!player.finished && guard < 5000) { player.tick(50); guard += 1; }
  assert.equal(player.finished, true);
  assert.equal(ended, 1);
  assert.deepEqual(seen.filter(i => i !== 1), [0, 2], 'các lớp có nét đều được phát theo thứ tự');
  assert.ok(Math.abs(player.total - (tl.segments[0].strokes[0].end - 0 + (tl.segments[2].strokes[0].end - tl.segments[2].strokes[0].start) + RP.END_HOLD)) < 1);
});

test('replay UI: no artist name is ever drawn over the footage (no title card, no name tag)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const html = pub('index.html');
  const stage = html.slice(html.indexOf('class="ly-replay-stage"'), html.indexOf('class="ly-replay-bar"'));
  assert.ok(stage.includes('lyReplayCanvas') && stage.includes('lyReplayPaused'), 'khung hình vẫn có canvas và nút tạm dừng');
  assert.ok(!/ly-replay-(title|tag)|lyReplay(Title|Tag)/.test(stage), 'không có lớp phủ tên trong khung hình');
  assert.ok(!/ly-replay-(title|tag)/.test(pub('styles.css')), 'CSS của thẻ tên đã được gỡ');
  assert.ok(!/lyReplay(Title|Tag)/.test(pub('layered.js')), 'client không còn ghi tên lên khung hình');
});

test('timeline: nothing to draw → total 0 and hasStrokes false; malformed input tolerated', () => {
  assert.deepEqual(buildReplayTimeline([]), { segments: [], total: 0, hasStrokes: false });
  const tl = buildReplayTimeline([layer(0, []), layer(1, [])]);
  assert.equal(tl.total, 0);
  assert.equal(tl.hasStrokes, false);
  assert.doesNotThrow(() => buildReplayTimeline([null, { strokes: null }, layer(1, [null, { points: [] }])]));
});

test('partialStroke: grows along the path, keeps endpoints exact, dots stay whole', () => {
  const s = { ...stroke('s'), points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }] };
  assert.equal(partialStroke(s, 1), s);
  const half = partialStroke(s, 0.25);
  assert.deepEqual(half.points[half.points.length - 1], { x: 0.5, y: 0 });
  const most = partialStroke(s, 0.75);
  assert.deepEqual(most.points, [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 0.5 }]);
  assert.ok(partialStroke(s, 0).points.length >= 2);
  const dot = { ...stroke('d'), points: [{ x: 0.3, y: 0.3 }] };
  assert.equal(partialStroke(dot, 0.2), dot);
});

function makePlayer(layers, hooks = {}) {
  const bitmaps = [];
  const makeBitmap = (W, H) => { const b = fakeCanvas(`bmp${bitmaps.length}`); b.width = W; b.height = H; bitmaps.push(b); return b; };
  const canvas = fakeCanvas('stage');
  const player = createReplayPlayer({ canvas, layers, makeBitmap, width: 960, hooks });
  return { player, canvas, bitmaps };
}

test('player: announces layers in order with the right player names, then ends exactly once', () => {
  const seen = [];
  let ended = 0;
  const { player } = makePlayer(
    [layer(0, [stroke('a')]), layer(1, [stroke('b')]), layer(2, [stroke('c')])],
    { onLayer: (seg, i) => seen.push([i, seg.name]), onEnd: () => { ended += 1; } },
  );
  assert.deepEqual(seen, [[0, 'P0']]);
  let guard = 0;
  while (!player.finished && guard < 5000) { player.tick(50); guard += 1; }
  assert.deepEqual(seen, [[0, 'P0'], [1, 'P1'], [2, 'P2']]);
  assert.equal(ended, 1);
  assert.equal(player.tick(50), false);
  assert.equal(ended, 1);
});

test('player: pause freezes time, resume continues; speed scales progress; dt spikes are clamped', () => {
  const layers = [layer(0, [longStroke('a', 80)])];
  const a = makePlayer(layers).player;
  a.tick(100);
  const t1 = a.t;
  assert.equal(t1, 100);
  a.pause();
  assert.equal(a.tick(100), false);
  assert.equal(a.t, t1);
  a.resume();
  a.tick(100);
  assert.equal(a.t, 200);

  const fast = makePlayer(layers).player;
  fast.setSpeed(4);
  fast.tick(50);
  assert.equal(fast.t, 200);                 // 4x

  const spike = makePlayer(layers).player;
  spike.tick(60_000);                         // tab bị treo: không được nhảy cóc
  assert.equal(spike.t, RP.MAX_DT);
});

test('player: 4x finishes in a quarter of the 1x time', () => {
  const layers = [layer(0, [longStroke('a', 60)]), layer(1, [longStroke('b', 60)])];
  const run = (speed) => {
    const { player } = makePlayer(layers);
    player.setSpeed(speed);
    let real = 0;
    while (!player.finished) { player.tick(16); real += 16; }
    return real;
  };
  const t1 = run(1);
  const t4 = run(4);
  assert.ok(Math.abs(t1 / t4 - 4) < 0.35, `${t1} vs ${t4}`);
});

test('player: layers compose bottom-to-top; each finished layer is flattened onto the base once; eraser stays inside its layer', () => {
  const { player, bitmaps } = makePlayer([
    layer(0, [stroke('a')]),
    layer(1, [stroke('b'), stroke('e', 'eraser')]),
  ]);
  const [base, cur] = bitmaps;
  player.finishNow();
  const flattened = base.log.filter(e => e[0] === 'drawImage' && e[1] === cur).length;
  assert.equal(flattened, 2);                                              // đúng 1 lần cho mỗi lớp
  const ops = (b) => b.log.filter(e => e[0] === 'set' && e[1] === 'globalCompositeOperation').map(e => e[2]);
  assert.ok(ops(cur).includes('destination-out'));                          // tẩy cắt trong bitmap của lớp
  assert.equal(ops(base).length, 0);                                        // …và không bao giờ đụng nền / các lớp dưới
  assert.equal(player.finished, true);
});

test('player: the final frame draws exactly what the result screen draws (same strokes, same order)', () => {
  const layers = [layer(0, [longStroke('a', 30), stroke('b')]), layer(1, [stroke('c', 'eraser'), longStroke('d', 12)])];
  const { player, bitmaps } = makePlayer(layers);
  player.finishNow();
  const strokeCalls = (b) => b.log.filter(e => e[0] === 'stroke' || e[0] === 'arc').length;
  const art = fakeCanvas('art');
  const res = [];
  renderArtwork(art, layers, 960, (W, H) => { const b = fakeCanvas('r'); res.push(b); return b; });
  assert.equal(strokeCalls(bitmaps[1]), res.reduce((n, b) => n + strokeCalls(b), 0));
});

test('player: empty canvas has nothing to play', () => {
  const { player } = makePlayer([layer(0, []), layer(1, [])]);
  assert.equal(player.total, 0);
  assert.equal(player.timeline.hasStrokes, false);
});

// ----- Gia cố: gộp gói điểm, giải phóng canvas -----
function fakeTimers() {
  let next = 1; const pending = new Map();
  return {
    setTimer: (fn) => { const id = next++; pending.set(id, fn); return id; },
    clearTimer: (id) => pending.delete(id),
    fire: () => { const fns = [...pending.values()]; pending.clear(); fns.forEach(f => f()); },
    get count() { return pending.size; },
  };
}

test('point batcher: many touch samples become one packet per tick, order and content preserved', () => {
  const t = fakeTimers(); const sent = [];
  const b = createPointBatcher({ send: (d) => sent.push(d), setTimer: t.setTimer, clearTimer: t.clearTimer });
  for (let i = 0; i < 30; i += 1) b.add({ id: 's1', points: [{ x: i / 100, y: 0.5 }] });
  assert.equal(sent.length, 0);
  assert.equal(t.count, 1, 'a single timer, not one per sample');
  t.fire();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 's1');
  assert.deepEqual(sent[0].points.map(p => p.x), Array.from({ length: 30 }, (_, i) => i / 100));
});

test('point batcher: flush() before another event keeps ordering; a new stroke id never mixes with the old', () => {
  const t = fakeTimers(); const sent = [];
  const b = createPointBatcher({ send: (d) => sent.push(d), setTimer: t.setTimer, clearTimer: t.clearTimer });
  b.add({ id: 'a', points: [{ x: 0.1, y: 0.1 }] });
  b.add({ id: 'b', points: [{ x: 0.9, y: 0.9 }] });            // id khác → gói của 'a' phải đi trước
  assert.deepEqual(sent.map(d => d.id), ['a']);
  b.flush();
  assert.deepEqual(sent.map(d => d.id), ['a', 'b']);
  b.flush();                                                     // rỗng: không gửi gì
  assert.equal(sent.length, 2);
});

test('point batcher: oversize buffers flush immediately (stay under the server batch cap) and cancel() drops stale points', () => {
  const t = fakeTimers(); const sent = [];
  const b = createPointBatcher({ send: (d) => sent.push(d), maxBatch: 50, setTimer: t.setTimer, clearTimer: t.clearTimer });
  b.add({ id: 'a', points: Array.from({ length: 60 }, () => ({ x: 0.5, y: 0.5 })) });
  assert.equal(sent.length, 1);
  b.add({ id: 'a', points: [{ x: 0.2, y: 0.2 }] });
  b.cancel();
  t.fire();
  assert.equal(sent.length, 1, 'cancelled points never go out (e.g. after losing the connection)');
  assert.equal(b.pending, 0);
});

test('releaseCanvas frees the backing store and tolerates null', () => {
  const c = { width: 960, height: 720 };
  assert.equal(releaseCanvas(c), null);
  assert.deepEqual(c, { width: 0, height: 0 });
  assert.equal(releaseCanvas(null), null);
});

test('replay player: dispose() releases all three working canvases', () => {
  const made = [];
  const make = (W, H) => { const b = fakeCanvas(`bm${made.length}`); b.width = W; b.height = H; made.push(b); return b; };
  const canvas = fakeCanvas('visible');
  const p = createReplayPlayer({ canvas, layers: [layer(0, [stroke('a')])], makeBitmap: make, width: 480 });
  assert.equal(made.length, 3);
  assert.ok(made.every(b => b.width === 480));
  p.dispose();
  assert.ok(made.every(b => b.width === 0 && b.height === 0));
  assert.equal(p.finished, true);
  assert.equal(p.tick(16), false, 'a disposed player never touches freed canvases again');
});
