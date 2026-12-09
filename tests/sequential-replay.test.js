'use strict';
// Kiểm thử phần PHÁT LẠI time-lapse của chế độ Vẽ nối tiếp (public/sequential.js) bằng canvas giả.

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReplayTimeline, createReplayPlayer, partialStroke, renderArtwork, artworkLayout } = require('../public/sequential');

function fakeCanvas() {
  const log = [];
  const ctx = new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return (...args) => { log.push([prop, ...args]); };
    },
    set(target, prop, value) { target[prop] = value; return true; },
  });
  return { canvas: { width: 0, height: 0, getContext: () => ctx }, log };
}

const line = (id, x, y0, y1, extra = {}) => ({
  id, tool: 'brush', color: '#112233', size: 0.01, points: [{ x, y: y0 }, { x, y: (y0 + y1) / 2 }, { x, y: y1 }], ...extra,
});
const artwork = (sections) => ({
  stripRatio: 0.18, aspect: 4 / 3,
  sections: sections.map((strokes, i) => ({ index: i, playerId: `p${i}`, name: `P${i}`, strokes })),
});

function makePlayer(art, extra = {}) {
  const win = fakeCanvas();
  const bitmaps = [];
  const makeBitmap = (W, H) => { const b = fakeCanvas(); b.canvas.width = W; b.canvas.height = H; bitmaps.push(b); return b.canvas; };
  const sections = []; let ended = 0;
  const player = createReplayPlayer({
    canvas: win.canvas, artwork: art, makeBitmap, width: 1200,
    hooks: { onSection: (seg, i) => sections.push(i), onEnd: () => { ended += 1; } },
    ...extra,
  });
  return { player, win, bitmaps, sections, get ended() { return ended; } };
}

// ---------------------------------------------------------------------------
// Mốc thời gian
// ---------------------------------------------------------------------------
test('timeline: strokes are sequential, in section order, and every section is at least SECTION_MIN long', () => {
  const tl = buildReplayTimeline(artwork([
    [line('a', 0.2, 0.1, 0.9)],
    [line('b', 0.5, 0.2, 0.9), line('c', 0.6, 0.3, 0.8)],
    [line('d', 0.7, 0.3, 0.9)],
  ]));
  assert.equal(tl.hasStrokes, true);
  assert.equal(tl.items.length, 4);
  for (let i = 1; i < tl.items.length; i += 1) {
    assert.ok(tl.items[i].start >= tl.items[i - 1].end, 'các nét không chồng lên nhau');
    assert.ok(tl.items[i].section >= tl.items[i - 1].section, 'theo thứ tự phần');
  }
  for (const seg of tl.segments) assert.ok(seg.end - seg.strokeStart >= 1200 - 1e-6, `phần ${seg.index} đủ dài để nhìn thấy`);
  assert.ok(Math.abs(tl.total - (tl.items[3].end + 1500)) < 1e-6, 'giữ khung cuối 1,5 giây');
});

test('timeline: sections after the first get a camera-pan lead before their first stroke', () => {
  const tl = buildReplayTimeline(artwork([[line('a', 0.2, 0.1, 0.9)], [line('b', 0.5, 0.2, 0.9)]]));
  const [s0, s1] = tl.segments;
  assert.equal(s0.strokeStart, s0.start, 'phần đầu: vẽ ngay');
  assert.ok(Math.abs(s1.strokeStart - s1.start - 550) < 1e-6, 'phần sau: trượt 550 ms rồi mới vẽ');
});

test('timeline: empty sections take no time, empty artwork has no strokes and total 0', () => {
  const tl = buildReplayTimeline(artwork([[line('a', 0.2, 0.1, 0.9)], [], [line('b', 0.4, 0.3, 0.8)]]));
  assert.equal(tl.segments[1].end, tl.segments[1].start, 'phần trống dài 0 ms');
  assert.equal(tl.active.length, 2, 'máy quay chỉ dừng ở phần có nét');
  const none = buildReplayTimeline(artwork([[], []]));
  assert.equal(none.hasStrokes, false);
  assert.equal(none.total, 0);
  assert.equal(buildReplayTimeline(null).hasStrokes, false);
  assert.equal(buildReplayTimeline({ sections: [{ strokes: [{ id: 'x', points: [] }] }] }).hasStrokes, false, 'nét rỗng bị bỏ');
});

test('timeline: a huge section is capped so replay stays quick (SECTION_MAX)', () => {
  const many = Array.from({ length: 400 }, (_, i) => line(`s${i}`, 0.5, 0.1, 0.9));
  const tl = buildReplayTimeline(artwork([many]));
  const seg = tl.segments[0];
  assert.ok(seg.end - seg.strokeStart <= 5500 + 1e-6);
});

test('partialStroke: keeps only the drawn fraction, single-point dots are untouched', () => {
  const s = { id: 'p', points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }] };
  assert.equal(partialStroke(s, 1), s);
  const half = partialStroke(s, 0.25);
  assert.equal(half.points.length, 2);
  assert.ok(Math.abs(half.points[1].x - 0.5) < 1e-9);
  const dot = { id: 'd', points: [{ x: 0.5, y: 0.5 }] };
  assert.equal(partialStroke(dot, 0.1), dot);
});

// ---------------------------------------------------------------------------
// Bộ phát lại
// ---------------------------------------------------------------------------
test('player: ticking to the end fires onSection in order and onEnd exactly once', () => {
  const art = artwork([[line('a', 0.2, 0.1, 0.9)], [line('b', 0.5, 0.2, 0.9)], [line('c', 0.7, 0.3, 0.9)]]);
  const h = makePlayer(art);
  assert.deepEqual(h.sections, [0], 'khung hình đầu đã báo phần 0');
  for (let i = 0; i < 2000 && !h.player.finished; i += 1) h.player.tick(100);
  assert.equal(h.player.finished, true);
  assert.deepEqual(h.sections, [0, 1, 2]);
  assert.equal(h.ended, 1);
  assert.equal(h.player.tick(100), false, 'xong rồi thì không tick nữa');
  assert.equal(h.ended, 1);
});

test('player: the window canvas is one 4:3 board, and the camera slides down one section at a time', () => {
  const art = artwork([[line('a', 0.2, 0.1, 0.9)], [line('b', 0.5, 0.2, 0.9)], [line('c', 0.7, 0.3, 0.9)]]);
  const h = makePlayer(art);
  const L = artworkLayout(art, 1200);
  assert.equal(h.win.canvas.width, 1200);
  assert.equal(h.win.canvas.height, 900);
  const camYs = [];
  const seen = new Set();
  for (let i = 0; i < 2000 && !h.player.finished; i += 1) {
    h.win.log.length = 0;
    h.player.tick(40);
    const d = h.win.log.find(e => e[0] === 'drawImage');
    if (d) { camYs.push(d[3]); seen.add(Math.round(d[3])); }
  }
  assert.equal(Math.min(...camYs), 0, 'bắt đầu ở phần đầu');
  assert.ok(Math.abs(Math.max(...camYs) - 2 * L.step) < 1e-6, 'kết thúc ở phần cuối');
  for (let i = 1; i < camYs.length; i += 1) assert.ok(camYs[i] >= camYs[i - 1] - 1e-9, 'máy quay không bao giờ trượt ngược');
  assert.ok(seen.has(Math.round(L.step)) || camYs.some(y => y > 0 && y < L.step), 'có trượt qua vị trí giữa');
  assert.ok(camYs.every(y => y + L.H <= L.totalH + 1e-6), 'ô cửa không vượt khỏi bức tranh');
});

test('player: the finished picture equals the result artwork (same strokes, same positions, same clipping)', () => {
  const art = artwork([
    [line('a', 0.25, 0.1, 0.95), line('b', 0.75, 0.2, 1)],
    [line('c', 0.5, 0.0, 0.6, { tool: 'eraser', color: '#ffffff', size: 0.03 }), line('d', 0.4, 0.3, 0.9)],
    [line('e', 0.6, 0.25, 0.95)],
  ]);
  const h = makePlayer(art);
  h.player.finishNow();
  const full = h.bitmaps[0]; // bitmap lớn của phần phát lại
  const ref = fakeCanvas();
  const L = renderArtwork(ref.canvas, art, 1200);
  assert.equal(full.canvas.width, L.W);
  assert.equal(full.canvas.height, L.totalH);
  // Đường đi của từng nét phải giống hệt, theo cùng thứ tự (đây là phần quyết định hình ảnh).
  const paths = (log) => log.filter(e => ['moveTo', 'lineTo', 'quadraticCurveTo', 'arc'].includes(e[0])).map(e => e.slice(0, 6));
  assert.deepEqual(paths(full.log), paths(ref.log));
  // Vùng cắt: phát lại cắt theo từng nét (để vẽ được nét đang dở), kết quả cắt theo từng phần — nhưng tập hình chữ nhật phải trùng.
  const rects = (log) => [...new Set(log.filter(e => e[0] === 'rect').map(e => e.slice(1).map(v => Math.round(v * 1000) / 1000).join(',')))].sort();
  assert.deepEqual(rects(full.log), rects(ref.log));
  assert.equal(rects(full.log).length, 3, 'mỗi phần một vùng riêng, khít nhau');
});

test('player: speed multiplies progress, pause freezes it, resume continues', () => {
  const art = artwork([[line('a', 0.2, 0.1, 0.9)], [line('b', 0.5, 0.2, 0.9)]]);
  const a = makePlayer(art); a.player.tick(50);
  const b = makePlayer(art); b.player.setSpeed(4); b.player.tick(50);
  assert.ok(Math.abs(b.player.t - a.player.t * 4) < 1e-6);

  a.player.pause();
  const t0 = a.player.t;
  assert.equal(a.player.tick(80), false);
  assert.equal(a.player.t, t0);
  a.player.resume();
  assert.equal(a.player.tick(80), true);
  assert.ok(a.player.t > t0);
});

test('player: a long frame (tab was hidden) is clamped so strokes are not skipped', () => {
  const h = makePlayer(artwork([[line('a', 0.2, 0.1, 0.9)]]));
  h.player.tick(60_000);
  assert.ok(h.player.t <= 100 + 1e-9, 'MAX_DT = 100 ms');
});

test('player: finishNow jumps to the end without waiting, and dispose frees the big bitmap', () => {
  const art = artwork([[line('a', 0.2, 0.1, 0.9)], [line('b', 0.5, 0.2, 0.9)]]);
  const h = makePlayer(art);
  h.player.finishNow();
  assert.equal(h.player.finished, true);
  assert.equal(h.player.t, h.player.total);
  assert.deepEqual(h.sections, [0, 1]);
  const big = h.bitmaps[0].canvas;
  assert.ok(big.width > 0);
  h.player.dispose();
  assert.equal(big.width, 0);
  assert.equal(big.height, 0);
});

test('player: artworks too tall for a phone are scaled to the pixel budget (and the window keeps 4:3)', () => {
  const art = artwork(Array.from({ length: 60 }, () => [line('a', 0.5, 0.1, 0.9)]));
  const h = makePlayer(art);
  const big = h.bitmaps[0].canvas;
  assert.ok(big.width * big.height <= 16_000_000);
  assert.ok(Math.abs(h.win.canvas.width / h.win.canvas.height - 4 / 3) < 0.01);
});

test('player: default width keeps a 10-player replay light on memory', () => {
  const art = artwork(Array.from({ length: 10 }, () => [line('a', 0.5, 0.1, 0.9)]));
  const bitmaps = [];
  const makeBitmap = (W, H) => { const b = fakeCanvas(); b.canvas.width = W; b.canvas.height = H; bitmaps.push(b.canvas); return b.canvas; };
  createReplayPlayer({ canvas: fakeCanvas().canvas, artwork: art, makeBitmap });
  assert.ok(bitmaps[0].width * bitmaps[0].height < 4_000_000, 'dưới ~16 MB bộ nhớ');
});

// ---------------------------------------------------------------------------
// Giao diện: HTML / CSS / client khớp nhau
// ---------------------------------------------------------------------------
test('UI: the sequential replay has its own controls with unique ids, reusing the shared replay styling', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const pub = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  const html = pub('index.html');
  const js = pub('sequential.js');
  const ids = ['seqReplay', 'seqReplayCanvas', 'seqReplayPaused', 'seqReplayPlay', 'seqReplayProgress', 'seqReplayFill',
    'seqReplayTicks', 'seqReplaySpeed', 'seqReplaySkip', 'seqReplayAgainBtn', 'seqTopic', 'seqTopicWord', 'seqTopicCat',
    'seqTopicHints', 'seqResultTopic'];
  for (const id of ids) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, `${id}: đúng một lần trong index.html`);
    assert.ok(js.includes(`'${id}'`), `${id}: được sequential.js tra cứu`);
  }
  assert.ok(/data-speed="1"/.test(html) && /data-speed="2"/.test(html) && /data-speed="4"/.test(html));
  // Không lớp phủ tên người vẽ trên khung hình phát lại (giống chế độ Vẽ chồng lớp).
  const a = html.indexOf('id="seqReplay"');
  const stage = html.slice(html.indexOf('seq-replay-stage', a), html.indexOf('seq-replay-bar', a));
  assert.ok(stage.includes('seqReplayCanvas') && stage.includes('seqReplayPaused'));
  assert.ok(!/replay-(title|tag)/.test(stage));
  assert.ok(!/seqReplay(Title|Tag)/.test(js));
});

test('UI: both play screens have a topic strip and both result screens have a topic line', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const ly = fs.readFileSync(path.join(__dirname, '..', 'public', 'layered.js'), 'utf8');
  for (const id of ['lyTopic', 'lyTopicWord', 'lyTopicCat', 'lyTopicHints', 'lyResultTopic']) {
    assert.equal((html.match(new RegExp(`id="${id}"`, 'g')) || []).length, 1, id);
    assert.ok(ly.includes(`'${id}'`), `${id}: được layered.js tra cứu`);
  }
  // Dữ liệu từ server chỉ được gán qua textContent, không bao giờ innerHTML.
  for (const f of ['layered.js', 'sequential.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    const fn = src.slice(src.indexOf('function renderTopic'), src.indexOf('function showPlayPage'));
    assert.ok(fn.includes('textContent') && !fn.includes('innerHTML'), `${f}: renderTopic dùng textContent`);
  }
});
