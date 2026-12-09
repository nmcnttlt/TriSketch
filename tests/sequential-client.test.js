'use strict';
// Kiểm thử phần ghép tranh phía client (public/sequential.js) bằng canvas giả.

const test = require('node:test');
const assert = require('node:assert/strict');
const { artworkLayout, renderArtwork } = require('../public/sequential');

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

const artwork = (n, strokesPerSection) => ({
  stripRatio: 0.18,
  aspect: 4 / 3,
  sections: Array.from({ length: n }, (_, i) => ({
    index: i, playerId: `p${i}`, name: `P${i}`,
    strokes: strokesPerSection(i),
  })),
});

test('layout: total height = one canvas + (n-1) sections without the shared strip', () => {
  for (const n of [1, 3, 10]) {
    const L = artworkLayout(artwork(n, () => []), 1200);
    assert.equal(L.W, 1200);
    assert.equal(L.H, 900);
    assert.equal(L.totalH, Math.ceil(900 * (1 + (n - 1) * 0.82)));
  }
  // 10 người ≈ 7542 px cao × 1200 = 9.05 triệu pixel: nằm trong giới hạn canvas của điện thoại.
  const L10 = artworkLayout(artwork(10, () => []), 1200);
  assert.ok(L10.W * L10.totalH < 16_000_000);
});

test('layout: absurdly tall artworks are scaled down to a safe pixel budget', () => {
  const L = artworkLayout(artwork(60, () => []), 1200);
  assert.ok(L.W < 1200);
  assert.ok(L.W * L.totalH <= 16_000_000);
});

test('stitching: each section is clipped to its own region and regions tile with no gap or overlap', () => {
  const { canvas, log } = fakeCanvas();
  const L = renderArtwork(canvas, artwork(3, () => [
    { id: 's', tool: 'brush', color: '#ff0000', size: 0.01, points: [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 1 }] },
  ]));
  assert.equal(canvas.width, 1200);
  assert.equal(canvas.height, L.totalH);
  // Mỗi phần: save → beginPath → rect → clip → ... → restore. Lấy các rect dùng để cắt.
  const rects = [];
  for (let i = 0; i < log.length; i += 1) if (log[i][0] === 'clip') rects.push(log[i - 1].slice(1));
  assert.equal(rects.length, 3);
  const [r0, r1, r2] = rects.map(([x, y, w, h]) => ({ top: y, bottom: y + h, w }));
  assert.equal(r0.top, 0);                       // phần đầu: vẽ từ mép trên
  assert.equal(r0.bottom, 900);
  assert.equal(Math.round(r1.top), 900);         // phần 2 bắt đầu đúng chỗ phần 1 kết thúc (bỏ dải tham chiếu)
  assert.equal(Math.round(r1.bottom), Math.round(900 * 1.82));
  assert.equal(Math.round(r2.top), Math.round(r1.bottom));
  assert.equal(Math.round(r2.bottom), L.totalH);
});

test('stitching: strokes are translated to the global position of their section', () => {
  const { canvas, log } = fakeCanvas();
  renderArtwork(canvas, artwork(2, (i) => [
    { id: `s${i}`, tool: 'brush', color: '#000000', size: 0.01, points: [{ x: 0.25, y: 0.5 }, { x: 0.25, y: 0.75 }] },
  ]));
  const moves = log.filter(e => e[0] === 'moveTo').map(e => ({ x: e[1], y: e[2] }));
  assert.equal(moves.length, 2);
  assert.equal(moves[0].x, 300);
  assert.equal(moves[0].y, 450);                           // phần 1: y = 0.5 × 900
  assert.ok(Math.abs(moves[1].y - (900 * 0.82 + 450)) < 1e-6); // phần 2: dịch xuống 0.82 × 900
});

test('stitching: empty artwork renders a blank canvas without throwing', () => {
  const { canvas } = fakeCanvas();
  const L = renderArtwork(canvas, { stripRatio: 0.18, aspect: 4 / 3, sections: [] });
  assert.equal(L.n, 1);
  assert.equal(canvas.height, 900);
});
