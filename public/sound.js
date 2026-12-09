'use strict';

// ============================================================================
// sound.js — Hệ thống âm thanh nhẹ cho TriSketch
//
// • Toàn bộ âm báo là các nốt ngắn sinh bằng Web Audio API → KHÔNG cần file âm thanh.
// • Nốt được lên lịch trên luồng audio của trình duyệt nên không bao giờ chặn UI;
//   mọi lệnh đều bọc try/catch — lỗi âm thanh không được phép làm hỏng game.
// • Âm lượng mặc định vừa phải; trạng thái tắt/bật tiếng lưu ở localStorage.
// • Trình duyệt chỉ cho phát âm thanh sau một thao tác của người dùng (autoplay policy):
//   AudioContext được tạo lười và "mở khoá" ở lần chạm/nhấn phím đầu tiên.
//
// Dùng:  SoundFX.play('correct');  SoundFX.toggleMute();  SoundFX.isMuted();
// File này cũng chạy được trong Node (module.exports) để unit test với AudioContext giả.
// ============================================================================

// Bọc IIFE để các hằng số cấp cao không va chạm với client.js (cùng phạm vi script toàn cục).
(function () {
  const SOUND_STORAGE_KEY = 'dcts.muted';
  const DEFAULT_VOLUME = 0.4;      // âm lượng tổng (0..1) — vừa phải, không gây khó chịu
  const MIN_GAP_MS = 70;           // chống "dội" cùng một âm liên tục (vd. nhiều tin đến cùng lúc)

  /**
   * Bảng âm. Mỗi nốt:
   *  f: tần số Hz · t: lệch bắt đầu (giây) · d: độ dài (giây) · g: biên độ tương đối (0..1)
   *  type: dạng sóng · slideTo: trượt tần số tới giá trị này · lowpass: cắt tần số cao (Hz)
   */
  const SOUNDS = Object.freeze({
    // Nhấn nút quan trọng (bắt đầu, gửi đáp án...) — tiếng "tick" ngắn.
    click: { gap: 90, notes: [{ f: 880, d: 0.05, g: 0.5, type: 'sine' }] },

    // Bắt đầu lượt vẽ — hai nốt đi lên, tươi sáng.
    turnStart: {
      notes: [
        { f: 523.25, t: 0, d: 0.14, g: 0.55, type: 'triangle' },
        { f: 783.99, t: 0.11, d: 0.24, g: 0.55, type: 'triangle' },
      ],
    },

    // Bạn đoán đúng — arpeggio C-E-G-C đi lên.
    correct: {
      notes: [
        { f: 523.25, t: 0, d: 0.12, g: 0.55, type: 'triangle' },
        { f: 659.25, t: 0.09, d: 0.12, g: 0.55, type: 'triangle' },
        { f: 783.99, t: 0.18, d: 0.12, g: 0.55, type: 'triangle' },
        { f: 1046.5, t: 0.27, d: 0.3, g: 0.6, type: 'sine' },
      ],
    },
    // Người khác đoán đúng — một nốt nhỏ, kín đáo hơn.
    correctOther: { notes: [{ f: 659.25, d: 0.16, g: 0.3, type: 'sine' }] },

    // Lộ thêm một chữ cái gợi ý — tiếng "ting" nhỏ.
    hint: {
      notes: [
        { f: 1318.5, t: 0, d: 0.1, g: 0.4, type: 'sine' },
        { f: 1760, t: 0.07, d: 0.16, g: 0.3, type: 'sine' },
      ],
    },

    // Hết giờ vẽ → chuyển sang đoán bonus — ba nốt đi xuống, báo hiệu.
    finalGuess: {
      notes: [
        { f: 659.25, t: 0, d: 0.12, g: 0.5, type: 'triangle' },
        { f: 493.88, t: 0.14, d: 0.12, g: 0.5, type: 'triangle' },
        { f: 392, t: 0.28, d: 0.3, g: 0.55, type: 'triangle' },
      ],
    },

    // Kết thúc lượt / lộ đáp án — hợp âm êm, kéo dài hơn.
    turnEnd: {
      notes: [
        { f: 392, t: 0, d: 0.55, g: 0.4, type: 'sine' },
        { f: 523.25, t: 0.02, d: 0.55, g: 0.32, type: 'sine' },
        { f: 659.25, t: 0.04, d: 0.55, g: 0.26, type: 'sine' },
      ],
    },

    // Có người vào / rời phòng — rất nhẹ.
    join: {
      gap: 150,
      notes: [
        { f: 587.33, t: 0, d: 0.07, g: 0.28, type: 'sine' },
        { f: 880, t: 0.06, d: 0.1, g: 0.24, type: 'sine' },
      ],
    },
    leave: {
      gap: 150,
      notes: [
        { f: 587.33, t: 0, d: 0.07, g: 0.28, type: 'sine' },
        { f: 392, t: 0.06, d: 0.12, g: 0.24, type: 'sine' },
      ],
    },

    // Bật chế độ Khó — tiếng "tắt đèn": quét tần số trầm đi xuống + tick.
    hardMode: {
      notes: [
        { f: 880, t: 0, d: 0.04, g: 0.35, type: 'sine' },
        { f: 220, t: 0.03, d: 0.5, g: 0.5, type: 'sawtooth', slideTo: 80, lowpass: 650 },
      ],
    },
  });

  /**
   * Tạo bộ điều khiển âm thanh. Tách thành factory để test được với phụ thuộc giả.
   * @param {object} deps
   * @param {Function|null} deps.AudioContextClass  constructor AudioContext (hoặc null nếu không hỗ trợ)
   * @param {{getItem:Function,setItem:Function}|null} [deps.storage]
   * @param {()=>number} [deps.now]  đồng hồ ms (để test throttle)
   */
  function createSoundFX({ AudioContextClass = null, storage = null, now = () => Date.now() } = {}) {
    let ctx = null;
    let master = null;
    let volume = DEFAULT_VOLUME;
    let muted = false;
    const lastPlayed = new Map();
    const listeners = new Set();

    try { muted = storage ? storage.getItem(SOUND_STORAGE_KEY) === '1' : false; } catch (_) { muted = false; }

    const notify = () => { for (const fn of listeners) { try { fn(muted); } catch (_) { /* bỏ qua */ } } };

    /** Tạo AudioContext lần đầu cần dùng (bắt buộc sau thao tác người dùng ở nhiều trình duyệt). */
    function ensureContext() {
      if (ctx) return ctx;
      if (!AudioContextClass) return null;
      try {
        ctx = new AudioContextClass();
        master = ctx.createGain();
        master.gain.value = muted ? 0 : volume;
        master.connect(ctx.destination);
      } catch (_) {
        ctx = null;
        master = null;
      }
      return ctx;
    }

    /** Gọi sau một thao tác người dùng để trình duyệt cho phép phát tiếng. */
    function unlock() {
      const c = ensureContext();
      if (c && c.state === 'suspended' && typeof c.resume === 'function') {
        try { const p = c.resume(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* bỏ qua */ }
      }
      return Boolean(c);
    }

    /** Lên lịch một nốt. Không đồng bộ chặn gì — chỉ đặt lịch cho luồng audio. */
    function scheduleNote(note, t0) {
      const start = t0 + (note.t || 0);
      const dur = Math.max(0.02, note.d || 0.1);
      const peak = Math.max(0.0002, note.g ?? 0.4);

      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = note.type || 'sine';
      osc.frequency.setValueAtTime(note.f, start);
      if (note.slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(1, note.slideTo), start + dur);

      // Envelope: attack rất ngắn rồi tắt dần → tránh tiếng "tạch" ở đầu/cuối nốt.
      amp.gain.setValueAtTime(0.0001, start);
      amp.gain.exponentialRampToValueAtTime(peak, start + Math.min(0.012, dur / 3));
      amp.gain.exponentialRampToValueAtTime(0.0001, start + dur);

      if (note.lowpass) {
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(note.lowpass, start);
        osc.connect(filter);
        filter.connect(amp);
      } else {
        osc.connect(amp);
      }
      amp.connect(master);

      osc.start(start);
      osc.stop(start + dur + 0.03);
      osc.onended = () => {
        try { osc.disconnect(); amp.disconnect(); } catch (_) { /* đã ngắt */ }
      };
    }

    /**
     * Phát một âm theo tên. Trả về true nếu đã lên lịch phát.
     * Im lặng (false) khi: đang tắt tiếng, tên không có, bị throttle, trình duyệt chưa cho phát.
     */
    function play(name) {
      try {
        if (muted) return false;
        const def = SOUNDS[name];
        if (!def) return false;

        const t = now();
        const gap = def.gap ?? MIN_GAP_MS;
        if (t - (lastPlayed.get(name) ?? -Infinity) < gap) return false;

        const c = ensureContext();
        if (!c) return false;
        if (c.state !== 'running') {
          // Chưa có thao tác người dùng (hoặc tab nền): thử mở khoá và bỏ qua âm này
          // thay vì để nó phát trễ hàng giây sau khi context chạy lại.
          unlock();
          return false;
        }
        lastPlayed.set(name, t);
        const t0 = c.currentTime + 0.005;
        for (const note of def.notes) scheduleNote(note, t0);
        return true;
      } catch (_) {
        return false; // âm thanh không bao giờ được làm hỏng luồng game
      }
    }

    function setMuted(value) {
      muted = Boolean(value);
      try { if (storage) storage.setItem(SOUND_STORAGE_KEY, muted ? '1' : '0'); } catch (_) { /* storage bị chặn */ }
      if (master && ctx) {
        try { master.gain.setTargetAtTime(muted ? 0 : volume, ctx.currentTime, 0.015); } catch (_) { /* bỏ qua */ }
      }
      notify();
      return muted;
    }

    function toggleMute() {
      const next = setMuted(!muted);
      if (!next) { unlock(); play('click'); } // phản hồi nhỏ xác nhận đã bật tiếng
      return next;
    }

    function setVolume(v) {
      const n = Number(v);
      volume = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_VOLUME;
      if (master && ctx && !muted) {
        try { master.gain.setTargetAtTime(volume, ctx.currentTime, 0.015); } catch (_) { /* bỏ qua */ }
      }
      return volume;
    }

    return {
      play,
      unlock,
      isMuted: () => muted,
      setMuted,
      toggleMute,
      setVolume,
      getVolume: () => volume,
      has: (name) => Object.prototype.hasOwnProperty.call(SOUNDS, name),
      names: () => Object.keys(SOUNDS),
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
  }

  // ----- Trình duyệt: tạo bản dùng chung + mở khoá âm thanh ở thao tác đầu tiên -----
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    let storage = null;
    try { storage = window.localStorage; } catch (_) { storage = null; }
    const fx = createSoundFX({
      AudioContextClass: window.AudioContext || window.webkitAudioContext || null,
      storage,
    });
    window.SoundFX = fx;

    const unlockOnce = () => {
      fx.unlock();
      for (const ev of ['pointerdown', 'touchstart', 'keydown']) window.removeEventListener(ev, unlockOnce, true);
    };
    for (const ev of ['pointerdown', 'touchstart', 'keydown']) window.addEventListener(ev, unlockOnce, true);
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { createSoundFX, SOUNDS, SOUND_STORAGE_KEY, DEFAULT_VOLUME };
  }
})();
