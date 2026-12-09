'use strict';

// ============================================================================
// spotlight.js — Hiệu ứng "đèn pin" cho chế độ Khó (Hard Mode)
//
// Một canvas phủ lên bảng vẽ: tô gần như đen hoàn toàn, rồi "đục" một lỗ tròn mềm
// (radial gradient + globalCompositeOperation = 'destination-out') quanh con trỏ.
// Nhờ đó canvas vẽ bên dưới không bị đụng tới — tắt hiệu ứng là thấy lại nguyên vẹn.
//
// • Mượt: vị trí được làm mượt theo thời gian (exponential smoothing) trong vòng lặp
//   requestAnimationFrame; vòng lặp TỰ DỪNG khi mọi thứ đã ổn định → không tốn CPU lúc nghỉ.
// • Tâm đèn là con trỏ của NGƯỜI VẼ (server relay); người vẽ rời canvas → ánh sáng tắt dần, canvas đen kín.
// • Tắt chế độ (vd. TURN_END) → lớp phủ mờ dần rồi ẩn hẳn, hiện toàn bộ canvas.
//
// Module thuần (không đụng DOM ngoài canvas được truyền vào) nên test được bằng canvas giả.
// ============================================================================

(function (global) {
  const DEFAULTS = Object.freeze({
    radius: 105,        // px — bán kính vùng sáng, nằm trong khoảng yêu cầu 90–120
    touchRadius: 120,   // px — ngón tay che mất tâm nên dùng vùng sáng lớn hơn
    darkness: 1,        // ngoài vùng sáng đen KÍN hoàn toàn: không lộ bất kỳ nét vẽ nào
    followMs: 38,       // hằng số thời gian làm mượt vị trí (nhỏ = bám sát hơn)
    fadeMs: 85,         // hằng số thời gian bật/tắt ánh sáng và lớp phủ
    maxFrameMs: 64,     // chặn bước thời gian khi tab bị treo để không "nhảy" bất thường
  });

  // Điểm dừng gradient: [vị trí 0..1, độ "đục" (alpha) của lỗ sáng].
  // Tâm sáng hoàn toàn, rìa mờ dần về tối → vùng sáng mềm, không có viền cứng.
  const GRADIENT_STOPS = Object.freeze([
    [0, 1],
    [0.45, 0.92],
    [0.75, 0.45],
    [1, 0],
  ]);

  /**
   * @param {object} opts
   * @param {HTMLCanvasElement} opts.canvas      canvas lớp phủ
   * @param {()=>{width:number,height:number,ratio:number}} opts.getMetrics  kích thước logic (CSS px) + devicePixelRatio
   * @param {(cb:Function)=>number} [opts.requestFrame]
   * @param {(id:number)=>void} [opts.cancelFrame]
   * @param {object} [opts.config]  ghi đè DEFAULTS
   */
  function createSpotlight({
    canvas,
    getMetrics,
    requestFrame = (cb) => global.requestAnimationFrame(cb),
    cancelFrame = (id) => global.cancelAnimationFrame(id),
    config = {},
  }) {
    const cfg = { ...DEFAULTS, ...config };
    const ctx = canvas.getContext('2d');

    let enabled = false;
    let rafId = 0;
    let lastTs = 0;

    // Trạng thái hoạt hoạ: *Target là đích, giá trị còn lại tiến dần tới đích.
    const pos = { x: 0, y: 0 };
    const target = { x: 0, y: 0 };
    let radius = cfg.radius;
    let light = 0;        // 0..1 — độ sáng của vùng đèn pin (0 = con trỏ ngoài canvas)
    let lightTarget = 0;
    let cover = 0;        // 0..1 — độ phủ của lớp tối (0 = hiện toàn bộ canvas)
    let coverTarget = 0;

    function setVisible(visible) {
      if (canvas.style) canvas.style.display = visible ? 'block' : 'none';
    }

    function clearAll() {
      const { width, height, ratio } = getMetrics();
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, width, height);
    }

    /** Vẽ đúng một khung hình theo trạng thái hiện tại. */
    function draw() {
      const { width, height, ratio } = getMetrics();
      if (!width || !height) return;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, width, height);

      const alpha = cfg.darkness * cover;
      if (alpha <= 0.002) return;
      ctx.fillStyle = `rgba(0, 0, 0, ${alpha.toFixed(4)})`;
      ctx.fillRect(0, 0, width, height);

      if (light > 0.01) {
        // Co nhẹ vùng sáng khi đang tắt dần để hiệu ứng "tắt đèn" tự nhiên hơn.
        const r = radius * (0.7 + 0.3 * light);
        const grad = ctx.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, r);
        for (const [offset, a] of GRADIENT_STOPS) grad.addColorStop(offset, `rgba(0, 0, 0, ${(a * light).toFixed(4)})`);
        ctx.globalCompositeOperation = 'destination-out'; // đục lỗ trên lớp tối
        ctx.fillStyle = grad;
        ctx.fillRect(pos.x - r, pos.y - r, r * 2, r * 2);
        ctx.globalCompositeOperation = 'source-over';
      }
    }

    const approach = (value, goal, dt, tau) => value + (goal - value) * (1 - Math.exp(-dt / tau));

    function frame(ts) {
      rafId = 0;
      const dt = lastTs ? Math.min(cfg.maxFrameMs, Math.max(0, ts - lastTs)) : 16;
      lastTs = ts;

      pos.x = approach(pos.x, target.x, dt, cfg.followMs);
      pos.y = approach(pos.y, target.y, dt, cfg.followMs);
      light = approach(light, lightTarget, dt, cfg.fadeMs);
      cover = approach(cover, coverTarget, dt, cfg.fadeMs);

      // Chốt về đích khi đã đủ gần → vòng lặp dừng được.
      const settledPos = Math.abs(pos.x - target.x) < 0.25 && Math.abs(pos.y - target.y) < 0.25;
      const settledLight = Math.abs(light - lightTarget) < 0.01;
      const settledCover = Math.abs(cover - coverTarget) < 0.01;
      if (settledPos) { pos.x = target.x; pos.y = target.y; }
      if (settledLight) light = lightTarget;
      if (settledCover) cover = coverTarget;

      draw();

      if (!enabled && cover <= 0) {
        clearAll();
        setVisible(false);
        lastTs = 0;
        return; // đã tắt hẳn
      }
      if (settledPos && settledLight && settledCover) {
        lastTs = 0;
        return; // ổn định — chờ sự kiện kế tiếp mới chạy lại
      }
      schedule();
    }

    function schedule() {
      if (!rafId) rafId = requestFrame(frame);
    }

    return {
      /**
       * Bật/tắt chế độ đèn pin.
       * Bật: tối ngay lập tức (không để lộ canvas 1 khung hình). Tắt: mờ dần, trừ khi immediate.
       */
      setEnabled(value, { immediate = false } = {}) {
        const next = Boolean(value);
        if (next) {
          const wasOn = enabled;
          enabled = true;
          coverTarget = 1;
          cover = 1;
          if (!wasOn) { light = 0; lightTarget = 0; } // mới bật: con trỏ chưa ở trên canvas
          setVisible(true);
          draw();
          schedule();
          return;
        }
        if (!enabled && cover <= 0) return;
        enabled = false;
        lightTarget = 0;
        coverTarget = 0;
        if (immediate) {
          if (rafId) { cancelFrame(rafId); rafId = 0; }
          cover = 0;
          light = 0;
          lastTs = 0;
          clearAll();
          setVisible(false);
          return;
        }
        schedule();
      },

      isEnabled: () => enabled,

      /** Đặt tâm đèn pin theo toạ độ CSS px tính từ góc trái-trên của canvas. */
      setPosition(x, y, { radius: r } = {}) {
        if (!enabled || !Number.isFinite(x) || !Number.isFinite(y)) return;
        target.x = x;
        target.y = y;
        if (Number.isFinite(r) && r > 0) radius = r;
        // Vừa xuất hiện (ánh sáng đang tắt) thì xuất hiện ngay tại con trỏ, không "trượt" từ vị trí cũ.
        if (lightTarget === 0 || light < 0.02) { pos.x = x; pos.y = y; }
        lightTarget = 1;
        schedule();
      },

      /** Con trỏ rời canvas / nhấc ngón tay: tắt dần ánh sáng, canvas gần như đen kịt. */
      hide() {
        if (!enabled) return;
        lightTarget = 0;
        schedule();
      },

      /** Gọi sau khi kích thước backing của canvas thay đổi (đặt width/height xoá sạch nội dung). */
      resize() {
        if (enabled || cover > 0) draw();
      },

      /** Chạy một khung ngay (dùng cho test / khi cần ép vẽ lại). */
      renderNow: draw,

      getState: () => ({
        enabled, light, lightTarget, cover, coverTarget, radius,
        x: pos.x, y: pos.y, animating: rafId !== 0,
      }),
    };
  }

  const api = { createSpotlight, DEFAULTS, GRADIENT_STOPS };
  global.DrawingSpotlight = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
