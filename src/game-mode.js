'use strict';
// game-mode.js — Các chế độ chơi của một phòng.
// Tách riêng để room / game / socket dùng chung mà không import vòng tròn.

const GameMode = Object.freeze({
  DRAW_GUESS: 'draw-guess',   // Chế độ 1: Vẽ & Đoán (logic gốc, giữ nguyên)
  SEQUENTIAL: 'sequential',   // Chế độ 2: Vẽ nối tiếp (Exquisite Corpse / tảng băng trôi)
  LAYERED: 'layered',         // Chế độ 3: Vẽ chồng lớp — server (LayeredGame) + client (public/layered.js); REPLAY do client phát, server chờ mọi người báo xong
});
const GAME_MODE_VALUES = Object.freeze(Object.values(GameMode));
const DEFAULT_GAME_MODE = GameMode.DRAW_GUESS;

/**
 * Chế độ đã có lối chơi hoàn chỉnh. Chế độ nào có trong GAME_MODE_VALUES mà KHÔNG nằm ở đây
 * vẫn tạo phòng / vào phòng / hiển thị bình thường, nhưng server từ chối bắt đầu trận
 * (MODE_NOT_READY).
 * 'layered': máy trạng thái LOBBY → DRAWING (lượt nối thẳng lượt) → REPLAY → RESULT (src/layered-game.js) và màn hình
 * chơi / kết quả phía client (public/layered.js) đã có; nút Bắt đầu mở khoá ở public/client.js: PLAYABLE_MODES.
 */
const PLAYABLE_GAME_MODES = Object.freeze([GameMode.DRAW_GUESS, GameMode.SEQUENTIAL, GameMode.LAYERED]);

/** Thời gian vẽ (phút) host được chọn, theo từng chế độ. */
const TIME_OPTIONS_BY_MODE = Object.freeze({
  [GameMode.DRAW_GUESS]: Object.freeze([1, 2, 3, 4, 5, 6]),
  // Hai chế độ vẽ lâu: mỗi người 5–15 phút, bước nhảy 2 phút.
  [GameMode.SEQUENTIAL]: Object.freeze([5, 7, 9, 11, 13, 15]),
  [GameMode.LAYERED]: Object.freeze([5, 7, 9, 11, 13, 15]),
});

module.exports = { GameMode, GAME_MODE_VALUES, DEFAULT_GAME_MODE, PLAYABLE_GAME_MODES, TIME_OPTIONS_BY_MODE };
