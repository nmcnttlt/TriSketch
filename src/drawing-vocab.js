'use strict';
// ============================================================================
// drawing-vocab.js — Kho TỪ VỰNG VẼ cho hai chế độ không có từ khoá bí mật:
//   • Vẽ nối tiếp  (sequential): chủ đề theo chiều DỌC — đầu → thân → chân, đỉnh → chân núi...
//     để mỗi người nối một phần của cùng một hình.
//   • Vẽ chồng lớp (layered): chủ đề theo CẢNH — nền → vật chính → chi tiết...
//     để mỗi người thêm một lớp vào cùng một khung cảnh.
//
// Khác chế độ Vẽ & Đoán (src/words.js): chủ đề ở đây KHÔNG bí mật. Server chọn một chủ đề
// cho mỗi ván và gửi cho cả phòng — đây chỉ là gợi ý chung để bức tranh có chủ đề thống nhất.
// Mỗi chủ đề kèm `gợi ý` (từ vựng vẽ: bộ phận / thành phần nên vẽ) để người chơi biết bắt đầu từ đâu.
// Chuỗi dùng NFC cho thống nhất với words.js.
// ============================================================================

const nfc = (s) => s.normalize('NFC');

/**
 * Mỗi nhóm: { category, topics: [{ word, hints: [...] }] }.
 * `hints` là từ vựng vẽ liên quan tới chủ đề (tối đa vài từ, hiện ở khung gợi ý).
 */
const SEQUENTIAL_VOCAB = [
  {
    category: 'Sinh vật & nhân vật',
    topics: [
      { word: 'con rồng', hints: ['sừng', 'cổ', 'thân', 'cánh', 'vảy', 'đuôi'] },
      { word: 'người máy khổng lồ', hints: ['đầu', 'ăng-ten', 'ngực', 'cánh tay', 'bánh răng', 'bàn chân'] },
      { word: 'nàng tiên cá', hints: ['mái tóc', 'khuôn mặt', 'vỏ sò', 'thân', 'vây', 'đuôi cá'] },
      { word: 'con hươu cao cổ', hints: ['sừng', 'đầu', 'cổ', 'đốm', 'thân', 'chân'] },
      { word: 'hiệp sĩ', hints: ['mũ giáp', 'khuôn mặt', 'khiên', 'áo giáp', 'thanh kiếm', 'giày sắt'] },
      { word: 'phù thuỷ', hints: ['mũ nhọn', 'khuôn mặt', 'áo choàng', 'cây đũa phép', 'chổi bay', 'giày'] },
      { word: 'người ngoài hành tinh', hints: ['ăng-ten', 'mắt to', 'đầu', 'thân', 'xúc tu', 'đĩa bay'] },
      { word: 'nhà du hành vũ trụ', hints: ['mũ bảo hiểm', 'kính', 'bình oxy', 'găng tay', 'ủng', 'tên lửa'] },
      { word: 'con khủng long', hints: ['đầu', 'răng', 'cổ dài', 'thân', 'chân', 'đuôi'] },
      { word: 'ông già noel', hints: ['mũ đỏ', 'râu trắng', 'bụng', 'túi quà', 'thắt lưng', 'ủng'] },
      { word: 'chú hề', hints: ['tóc xù', 'mũi đỏ', 'cổ áo', 'bóng bay', 'quần rộng', 'giày to'] },
      { word: 'quái vật ba đầu', hints: ['sừng', 'ba cái đầu', 'cổ', 'thân', 'móng vuốt', 'đuôi'] },
    ],
  },
  {
    category: 'Công trình & cảnh dựng đứng',
    topics: [
      { word: 'toà tháp cổ', hints: ['cờ', 'mái nhọn', 'cửa sổ', 'tường gạch', 'cánh cổng', 'bậc thềm'] },
      { word: 'ngọn hải đăng', hints: ['ánh đèn', 'ban công', 'thân tháp', 'cửa sổ', 'vách đá', 'sóng biển'] },
      { word: 'cây thần khổng lồ', hints: ['tán lá', 'cành', 'tổ chim', 'thân cây', 'rễ', 'nấm'] },
      { word: 'lâu đài trên mây', hints: ['cầu vồng', 'đám mây', 'tháp chuông', 'tường thành', 'cổng', 'bậc thang'] },
      { word: 'ngọn núi lửa', hints: ['khói', 'miệng núi', 'dung nham', 'sườn núi', 'rừng thông', 'chân núi'] },
      { word: 'thác nước', hints: ['mây', 'vách đá', 'dòng nước', 'sương', 'hồ', 'cá'] },
      { word: 'toà nhà chọc trời', hints: ['ăng-ten', 'mái nhà', 'cửa sổ', 'tầng', 'sảnh', 'vỉa hè'] },
      { word: 'tên lửa lên mặt trăng', hints: ['mặt trăng', 'chóp tên lửa', 'cửa sổ tròn', 'thân', 'cánh đuôi', 'lửa phụt'] },
      { word: 'cầu thang lên trời', hints: ['thiên đường', 'đám mây', 'bậc thang', 'tay vịn', 'chân thang', 'bãi cỏ'] },
      { word: 'từ đáy biển lên bầu trời', hints: ['chim', 'mây', 'mặt biển', 'cá', 'san hô', 'đáy cát'] },
    ],
  },
];

const LAYERED_VOCAB = [
  {
    category: 'Phong cảnh',
    topics: [
      { word: 'bãi biển lúc hoàng hôn', hints: ['bầu trời', 'mặt trời', 'biển', 'cát', 'dừa', 'thuyền'] },
      { word: 'khu rừng ban đêm', hints: ['trăng', 'sao', 'thân cây', 'đom đóm', 'bụi cây', 'cú mèo'] },
      { word: 'cánh đồng hoa', hints: ['bầu trời', 'đồi', 'cánh đồng', 'bông hoa', 'bướm', 'hàng rào'] },
      { word: 'ngôi làng bên sông', hints: ['núi xa', 'dòng sông', 'mái nhà', 'cây cầu', 'thuyền', 'bờ cỏ'] },
      { word: 'đỉnh núi tuyết', hints: ['mây', 'tuyết', 'sườn núi', 'cây thông', 'lều trại', 'người leo núi'] },
      { word: 'sa mạc có ốc đảo', hints: ['cồn cát', 'mặt trời', 'cây cọ', 'hồ nước', 'lạc đà', 'bóng râm'] },
      { word: 'khu vườn mùa xuân', hints: ['cây ăn quả', 'luống hoa', 'lối đi', 'ghế đá', 'chim', 'tổ ong'] },
      { word: 'hòn đảo giữa biển', hints: ['sóng', 'bãi cát', 'cây cọ', 'kho báu', 'tàu', 'hải âu'] },
    ],
  },
  {
    category: 'Đời sống & lễ hội',
    topics: [
      { word: 'khu chợ quê', hints: ['mái che', 'sạp hàng', 'rổ trái cây', 'người bán', 'gánh hàng', 'mặt đường'] },
      { word: 'sân trường giờ ra chơi', hints: ['cột cờ', 'dãy lớp', 'cây phượng', 'học sinh', 'quả bóng', 'sân gạch'] },
      { word: 'phố cổ về đêm', hints: ['đèn lồng', 'mái ngói', 'biển hiệu', 'xe đạp', 'người đi bộ', 'vỉa hè'] },
      { word: 'công viên ngày hội', hints: ['bóng bay', 'cây xanh', 'sân khấu', 'xích đu', 'gia đình', 'bãi cỏ'] },
      { word: 'bến cảng', hints: ['cần cẩu', 'tàu', 'container', 'cột buồm', 'hải âu', 'cầu tàu'] },
      { word: 'lễ hội đèn lồng', hints: ['bầu trời', 'đèn lồng', 'mặt hồ', 'cổng làng', 'đoàn người', 'thuyền hoa'] },
      { word: 'đêm giáng sinh', hints: ['tuyết', 'cây thông', 'ngôi nhà', 'ống khói', 'hộp quà', 'người tuyết'] },
      { word: 'rạp xiếc', hints: ['mái lều', 'cờ hiệu', 'sân khấu', 'nghệ sĩ', 'thú', 'khán giả'] },
    ],
  },
  {
    category: 'Thế giới tưởng tượng',
    topics: [
      { word: 'thành phố tương lai', hints: ['xe bay', 'toà tháp', 'đường ray', 'biển quảng cáo', 'robot', 'mặt đường'] },
      { word: 'dưới đáy đại dương', hints: ['ánh nắng', 'cá', 'rong biển', 'san hô', 'tàu đắm', 'đáy cát'] },
      { word: 'hành tinh xa lạ', hints: ['vì sao', 'mặt trăng', 'núi lạ', 'cây phát sáng', 'phi thuyền', 'miệng hố'] },
      { word: 'vườn thú kỳ lạ', hints: ['cổng vườn', 'chuồng', 'thú lạ', 'cây cối', 'người chăm thú', 'lối đi'] },
      { word: 'lâu đài phép thuật', hints: ['bầu trời', 'tháp', 'tường thành', 'cổng', 'rồng', 'hào nước'] },
      { word: 'thế giới trong chiếc bánh', hints: ['kem', 'dâu tây', 'tầng bánh', 'nến', 'bánh quy', 'đĩa'] },
    ],
  },
];

/** Chế độ → kho từ vựng. Khoá trùng với GameMode (src/game-mode.js). */
const VOCAB_BY_MODE = Object.freeze({
  sequential: SEQUENTIAL_VOCAB,
  layered: LAYERED_VOCAB,
});

/** Làm phẳng một kho thành danh sách chủ đề { word, category, hints } (đã chuẩn hoá NFC). */
function flattenVocab(groups) {
  const out = [];
  for (const g of groups) {
    for (const t of g.topics) {
      out.push({ word: nfc(t.word), category: nfc(g.category), hints: t.hints.map(nfc) });
    }
  }
  return out;
}

const TOPICS_BY_MODE = Object.freeze(Object.fromEntries(
  Object.entries(VOCAB_BY_MODE).map(([mode, groups]) => [mode, Object.freeze(flattenVocab(groups))]),
));

/**
 * Chọn ngẫu nhiên một chủ đề cho `mode`, tránh trùng `excludeWord` (chủ đề của ván trước) khi còn lựa chọn khác.
 * Trả về BẢN SAO { word, category, hints } để bên nhận không sửa được kho; null nếu chế độ không có kho.
 * @param {string} mode
 * @param {()=>number} [rng]
 * @param {string|null} [excludeWord]
 * @param {Array<{word:string,category:string,hints:string[]}>} [pool]  kho tuỳ chỉnh (dùng khi test)
 */
function pickTopic(mode, rng = Math.random, excludeWord = null, pool = null) {
  const all = pool || TOPICS_BY_MODE[mode];
  if (!all || !all.length) return null;
  const candidates = all.length > 1 && excludeWord ? all.filter(t => t.word !== excludeWord) : all;
  const i = Math.min(candidates.length - 1, Math.floor(rng() * candidates.length));
  const t = candidates[i];
  return { word: t.word, category: t.category, hints: [...t.hints] };
}

module.exports = { SEQUENTIAL_VOCAB, LAYERED_VOCAB, VOCAB_BY_MODE, TOPICS_BY_MODE, pickTopic };
